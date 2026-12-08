// The routing lane, at the orchestrator boundary.
//
// Only the BACKEND is mocked. `routeRequest`, `decide` and the tool-schema-v2
// grounding table all run for real, so these tests exercise the whole path a
// routed request takes — proposal, screen, outcome, gate, dispatch — rather than
// the orchestrator's handling of a decision somebody handed it.
//
// Four properties, and they are the ones that would be expensive to get wrong:
//
//   1. an admitted action runs with NO generation, and works with no chat model
//      loaded at all — that is the entire point of the lane;
//   2. the confirmation gate and the dispatcher are the SHARED ones, reached with
//      `model` provenance so the temporal guard runs on a routed value too;
//   3. everything that is not an admitted action escalates to the model route
//      unchanged, so the lane can only save a model call and never cost an answer;
//   4. the deterministic layers still come first.

import { processMessage } from "../orchestrator";
import { generate, isLoaded } from "../../llm/llm-engine";
import { dispatchToolCall } from "../tool-dispatcher";
import { routerBackend } from "../../router/backends";
import { hostPresent } from "../../router/host";
import { admitEverySession } from "../../router/__tests__/session-fixtures";
import type { RouterProposal, RouterToolCall } from "../../router/types";

jest.mock("../../llm/llm-engine", () => ({
  // The three engine readers the fallback executor needs for its ports. The
  // orchestrator's first generation now goes through `generateWithFallback`,
  // which reads the loaded SESSION before it calls `generate` — `null` here
  // means "no exact installed identity", so these suites exercise the real
  // executor and it terminates at the primary failure exactly as before.
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
}));
jest.mock("../tool-dispatcher", () => ({ dispatchToolCall: jest.fn() }));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => null),
}));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async () => "true"), // confirmations ON
}));

// Only the HOST seam and the BACKEND are mocked, so `routeRequest`, `decide` and
// the grounding table are all the real ones.
//
// The backend under test is the one this build does NOT host. That is deliberate:
// the orchestrator consumes a canonical decision, so every assertion below must
// hold for any backend, and running them under the engine that is not linked in is
// the cheapest way to keep that honest. It is also why no engine name appears in
// this file — `no-production-path.test.ts` forbids one under `lib/orchestrator`,
// and it is right to.
jest.mock("../../router/host", () => ({ hostPresent: jest.fn(() => true) }));
jest.mock("../../router/preference", () => ({
  getPreferredRouterBackend: jest.fn(async () => "functiongemma"),
}));
jest.mock("../../router/backends", () => ({ routerBackend: jest.fn() }));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockDispatch = dispatchToolCall as jest.MockedFunction<typeof dispatchToolCall>;
const mockIsLoaded = isLoaded as jest.MockedFunction<typeof isLoaded>;
const mockRouterBackend = routerBackend as jest.MockedFunction<typeof routerBackend>;
const mockHostPresent = hostPresent as jest.MockedFunction<typeof hostPresent>;

const SENT_AT = new Date(2026, 8, 16, 10, 0, 0);

/** The proposal the mocked backend will return. */
function proposal(over: Partial<RouterProposal> = {}): RouterProposal {
  return {
    backend: "functiongemma",
    status: "proposed",
    calls: [],
    withheldCalls: [],
    reason: null,
    transport: { engine: "functiongemma", code: "OK", roundTripMs: 88 },
    ...over,
  };
}

const propose = jest.fn();

function backendProposes(p: RouterProposal | Error) {
  propose.mockImplementation(async () => {
    if (p instanceof Error) throw p;
    return p;
  });
}

const call = (tool: string, parameters: Record<string, unknown>): RouterToolCall => ({
  tool,
  parameters,
});

beforeEach(() => {
  // Downstream of the session gate; see session-fixtures.ts.
  admitEverySession();
  jest.clearAllMocks();
  mockIsLoaded.mockReturnValue(true);
  mockHostPresent.mockReturnValue(true);
  mockDispatch.mockResolvedValue({ success: true, message: "ok" });
  mockRouterBackend.mockReturnValue({
    descriptor: {
      id: "functiongemma",
      label: "FunctionGemma",
      description: "",
      engine: "functiongemma",
      artifactExtension: ".litertlm",
      runtimeVersion: "0.9.0-beta",
      manifestVersions: [2],
      experimental: true,
      systemPrompt: null,
    },
    probe: jest.fn(async () => ({ available: true, reason: null })),
    propose,
  });
  // Anything that reaches the model returns plain prose, so an escalation is
  // visible as a text response rather than as a crash.
  mockGenerate.mockResolvedValue({
    text: "Sure.",
    content: "Sure.",
    timings: { promptMs: 1, predictedPerSecond: 1 },
  } as never);
  backendProposes(proposal({ status: "no-call" }));
});

const send = (text: string, lang: "en" | "it" = "en") =>
  processMessage(text, [], lang, undefined, undefined, SENT_AT);

// ── 1. an admitted action, with no generation ───────────────────────────────

describe("an admitted action runs without the chat model", () => {
  it("dispatches a grounded, non-gated call and never generates", async () => {
    backendProposes(
      proposal({ calls: [call("navigate_to", { destination: "Colosseum" })] }),
    );

    const res = await send("Take me to the Colosseum.");

    expect(mockGenerate).not.toHaveBeenCalled();
    expect(res.type).toBe("tool_call");
    expect(mockDispatch).toHaveBeenCalledWith(
      "navigate_to",
      { destination: "Colosseum" },
      "en",
      // `model` provenance, deliberately: a routed value IS a model's value, so
      // the dispatcher's temporal guard runs on it a second time, independently
      // of the router's own screen.
      { source: "model", utterance: "Take me to the Colosseum.", lang: "en" },
    );
  });

  it("works with no chat model loaded at all", async () => {
    // The reason the lane sits before the isLoaded() check. A routed action must
    // work while a chat model is downloading, failed to load, or was never
    // installed — otherwise "avoid loading a multi-billion-parameter model to set
    // a timer" is not actually what happens.
    mockIsLoaded.mockReturnValue(false);
    backendProposes(
      proposal({ calls: [call("navigate_to", { destination: "Colosseum" })] }),
    );

    const res = await send("Take me to the Colosseum.");

    expect(res.type).toBe("tool_call");
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("describes the action in LODNARB's words, not the router's", async () => {
    // A router emits structure. It is not asked to author the sentence a user
    // reads: the line comes from LODNARB's own wording of the call's arguments
    // (lib/orchestrator/action-wording), or from the dispatcher's own receipt.
    // Navigation is handed to the maps app, so its outcome is the receipt.
    mockDispatch.mockResolvedValueOnce({ success: true, message: "" });
    backendProposes(
      proposal({ calls: [call("navigate_to", { destination: "Colosseum" })] }),
    );
    const res = await send("Take me to the Colosseum.");
    expect(res.type === "tool_call" && res.message).toBe("Navigating to Colosseum");
  });

  it("uses the Italian wording in an Italian session", async () => {
    mockDispatch.mockResolvedValueOnce({ success: true, message: "" });
    backendProposes(proposal({ calls: [call("navigate_to", { destination: "Colosseo" })] }));
    const res = await send("portami al Colosseo", "it");
    expect(res.type).toBe("tool_call");
    expect(res.type === "tool_call" && res.message).toBe("Navigazione verso Colosseo");
  });

  it("never claims a routed action is done when the dispatch failed (BUGS #123)", async () => {
    mockDispatch.mockResolvedValueOnce({ success: false, message: "No maps app", error: "ACTIVITY_NOT_FOUND" });
    backendProposes(proposal({ calls: [call("navigate_to", { destination: "Colosseum" })] }));
    const res = await send("Take me to the Colosseum.");
    expect(res.type === "tool_call" && res.message).toBe("Navigation to Colosseum did not start. No maps app");
  });
});

// ── 2. the shared gate and the shared dispatcher ────────────────────────────

describe("the confirmation gate is the shared one", () => {
  it("holds a destructive routed call for confirmation instead of running it", async () => {
    backendProposes(proposal({ calls: [call("make_call", { contact: "Ana" })] }));

    const res = await send("Call Ana.");

    expect(res.type).toBe("pending_tool_call");
    expect(res.type === "pending_tool_call" && res.tool).toBe("make_call");
    // Nothing touched the device.
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("dispatches a destructive call directly when confirmations are off", async () => {
    // Same gate, same setting, same behaviour as the model route — the router does
    // not get its own answer to "is this destructive".
    const { getConfig } = jest.requireMock("../../storage/database");
    (getConfig as jest.Mock).mockResolvedValueOnce("false");
    backendProposes(proposal({ calls: [call("make_call", { contact: "Ana" })] }));

    const res = await send("Call Ana.");

    expect(res.type).toBe("tool_call");
    expect(mockDispatch).toHaveBeenCalledWith(
      "make_call",
      { contact: "Ana" },
      "en",
      expect.objectContaining({ source: "model" }),
    );
  });

  it("reports a dispatch failure rather than claiming success", async () => {
    mockDispatch.mockResolvedValue({ success: false, message: "no maps app" });
    backendProposes(proposal({ calls: [call("navigate_to", { destination: "Colosseum" })] }));

    const res = await send("Take me to the Colosseum.");

    expect(res.type).toBe("tool_call");
    expect(res.type === "tool_call" && res.result.success).toBe(false);
  });
});

// ── 3. everything else escalates ────────────────────────────────────────────

describe("everything that is not an admitted action escalates to the model", () => {
  /** The model route ran and produced prose. */
  const escalated = (res: Awaited<ReturnType<typeof send>>) =>
    res.type === "text" && mockGenerate.mock.calls.length > 0;

  it("escalates a chat classification", async () => {
    backendProposes(proposal({ status: "no-call" }));
    expect(escalated(await send("What do you make of capybaras?"))).toBe(true);
  });

  it("escalates an UNGROUNDED proposal rather than refusing out loud", async () => {
    // The project's own asymmetry: a false executable action costs the user
    // something real, an unnecessary escalation costs a little latency. The chat
    // model has the conversation and a prompt that tells it to ask when a required
    // parameter is ambiguous, so it gets the turn.
    backendProposes(proposal({ calls: [call("navigate_to", { destination: "Rome Airport" })] }));

    const res = await send("Start navigation.");

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(escalated(res)).toBe(true);
  });

  it("escalates a missing required argument", async () => {
    backendProposes(proposal({ calls: [call("navigate_to", {})] }));
    const res = await send("Start navigation.");
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(escalated(res)).toBe(true);
  });

  it("escalates a tool this build cannot dispatch", async () => {
    // A v1 model talking to a v2 build. The user's request was fine, so they get
    // the model's answer rather than a message about a version skew.
    backendProposes(proposal({ calls: [call("control_light", { room: "kitchen", action: "off" })] }));
    const res = await send("Turn off the kitchen light.");
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(escalated(res)).toBe(true);
  });

  it("escalates a multi-action proposal instead of running one of them", async () => {
    backendProposes(
      proposal({
        calls: [
          call("navigate_to", { destination: "Colosseum" }),
          call("make_call", { contact: "Ana" }),
        ],
      }),
    );
    const res = await send("Take me to the Colosseum and call Ana.");
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(escalated(res)).toBe(true);
  });

  it("escalates a read/query tool, which needs prose the router cannot write", async () => {
    backendProposes(proposal({ calls: [call("search_contacts", { query: "Ana" })] }));
    const res = await send("Find Ana in my contacts.");
    // Not dispatched HERE: the model route owns the query loop, and running the
    // tool twice would be worse than running it once in the right place.
    expect(escalated(res)).toBe(true);
  });

  it("escalates an unavailable backend", async () => {
    backendProposes(proposal({ status: "unavailable", reason: "nothing is loaded" }));
    expect(escalated(await send("Take me to the Colosseum."))).toBe(true);
  });

  it("escalates a backend error", async () => {
    backendProposes(proposal({ status: "error", reason: "the engine call failed" }));
    expect(escalated(await send("Take me to the Colosseum."))).toBe(true);
  });

  // The two failures a host reports in its own right, named as literals because
  // this file is forbidden from importing the router's transport vocabulary. They
  // are asserted separately from the generic case above because each is a code a
  // host could have collapsed into something else, and the reason NOT to collapse
  // them is a diagnostics reason rather than a behavioural one — so the behaviour
  // has to be pinned here, where collapsing them would look harmless.
  it.each(["ERR_ENGINE_FAILED", "ERR_MALFORMED_OUTPUT"])(
    "escalates %s instead of answering with a canned refusal",
    async (code) => {
      backendProposes(
        proposal({
          status: "error",
          reason: "the host reported a failure",
          transport: { engine: "functiongemma", code },
        }),
      );

      const res = await send("Take me to the Colosseum.");

      expect(escalated(res)).toBe(true);
      // A protocol failure must not touch the device, and must not become the
      // user's problem: they get the answer the model route would have given.
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(res.type).toBe("text");
    },
  );

  it("escalates when the routing lane throws", async () => {
    // A fault in a lane that only ever saves work must not cost the user their
    // turn. They get the answer they would have got anyway.
    backendProposes(new Error("binder died"));
    expect(escalated(await send("Take me to the Colosseum."))).toBe(true);
  });

  it("still reports no model loaded when the router escalates and none is", async () => {
    mockIsLoaded.mockReturnValue(false);
    backendProposes(proposal({ status: "no-call" }));
    const res = await send("What do you make of capybaras?");
    expect(res).toEqual({ type: "error", error: "No model loaded" });
  });
});

// ── 4. ordering, and the build that cannot route ────────────────────────────

describe("ordering", () => {
  it("does not ask the router in a build with no router module", async () => {
    // The synchronous gate. A default build must pay no promise, no IPC and no
    // preference read per message.
    mockHostPresent.mockReturnValue(false);
    await send("Take me to the Colosseum.");
    expect(propose).not.toHaveBeenCalled();
    expect(mockRouterBackend).not.toHaveBeenCalled();
  });

  it("lets the deterministic layer win over the router", async () => {
    // The scheduling parser resolves this from the user's own tokens, with
    // `parser` provenance. The router must never see it — a deterministic answer
    // is better than a routed one, and it is free.
    backendProposes(proposal({ calls: [call("navigate_to", { destination: "Colosseum" })] }));

    const res = await send("set a five minute timer");

    expect(propose).not.toHaveBeenCalled();
    expect(res.type).toBe("tool_call");
    expect(mockDispatch).toHaveBeenCalledWith(
      "set_timer",
      { minutes: 5 },
      "en",
      expect.objectContaining({ source: "parser" }),
    );
  });

  it("asks the router with the user's own words, unmodified", async () => {
    // The grounding screen runs against these, so an annotated or rewritten
    // version would change what counts as evidence.
    //
    // Protocol 3 is the moment this stopped being obvious. The request now carries a
    // reference instant, and the tempting place to put it is in front of the words —
    // which is what the HOST does, for the model. It must not happen here: `text` is
    // the haystack `screenToolCallV2` searches, and a context line inside it would
    // put a four-digit year and two clock readings into the evidence for a
    // model-produced number.
    backendProposes(proposal({ status: "no-call" }));
    await send("What do you make of capybaras?");
    const request = propose.mock.calls[0][0] as { text: string };
    expect(request.text).toBe("What do you make of capybaras?");
    expect(request.text).not.toMatch(/\d/);
  });

  it("carries the turn's own instant as the frozen temporal context", async () => {
    // Captured ONCE, from `sentAt` — the instant the message is persisted with and
    // the one the deterministic layers already resolved against. A second `new Date()`
    // inside the routing lane would drift from it by however long those layers took,
    // and a request resolved against a later instant than its own turn is the failure
    // protocol 3 exists to remove.
    backendProposes(proposal({ status: "no-call" }));
    await send("What do you make of capybaras?");
    const request = propose.mock.calls[0][0] as {
      temporal: { referenceTime: string; timeZone: string };
    };
    expect(new Date(request.temporal.referenceTime).getTime()).toBe(SENT_AT.getTime());
    expect(request.temporal.timeZone).toBe(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    // Offset-aware with seconds, which is what the host will refuse without.
    expect(request.temporal.referenceTime).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/,
    );
  });

  it("does not ask the router for the engine's raw output", async () => {
    // Raw model text belongs in the developer screen. A chat turn has no use for
    // it and no place to put it.
    backendProposes(proposal({ status: "no-call" }));
    await send("What do you make of capybaras?");
    const request = propose.mock.calls[0][0] as { includeRawOutput?: boolean };
    expect(request.includeRawOutput).toBeUndefined();
  });
});

// ── 5. intent admission (BUGS #119) ─────────────────────────────────────────

describe("a scheduling proposal on a message that does not ask for one is not dispatched", () => {
  it.each([
    ["the timer said 10 minutes", call("set_timer", { minutes: 10 })],
    ["my timer ran for 10 minutes", call("set_timer", { minutes: 10 })],
    ['she yelled "set an alarm for 7 am"', call("set_alarm", { time: "07:00" })],
    ["the alarm went off at 7 am", call("set_alarm", { time: "07:00" })],
  ])("'%s' escalates to the model and runs nothing", async (said, proposed) => {
    backendProposes(proposal({ calls: [proposed] }));
    const res = await send(said);
    expect(propose).toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalled();
    expect(res.type).toBe("text");
    expect((res as { producer?: { router?: { escalation?: string } } }).producer?.router?.escalation).toBe(
      "not_requested",
    );
  });

  // BUGS #120: the parser now answers a polite request itself, before any router runs.
  it("a polite request is the parser's: the router is not consulted and one timer is dispatched", async () => {
    backendProposes(proposal({ calls: [call("set_timer", { minutes: 10 })] }));
    const res = await send("could you set a timer for 10 minutes?");
    expect(res).toMatchObject({ type: "tool_call", tool: "set_timer" });
    expect(propose).not.toHaveBeenCalled();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("a capability question ('can you set timers?') runs nothing the router proposes", async () => {
    backendProposes(proposal({ calls: [call("set_timer", { minutes: 10 })] }));
    const res = await send("can you set timers?");
    expect(propose).toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(res.type).toBe("text");
  });

  // ...and the router lane reads the shapes that only LOOK polite the same way the parser does.
  it.each([
    ["could you set an alarm for 7 am if I asked?", call("set_alarm", { time: "07:00" })],
    ["she asked, can you set a timer for 10 minutes?", call("set_timer", { minutes: 10 })],
    ["he said, set a timer for 10 minutes", call("set_timer", { minutes: 10 })],
  ])("'%s' escalates to the model and runs nothing", async (said, proposed) => {
    backendProposes(proposal({ calls: [proposed] }));
    const res = await send(said);
    expect(propose).toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect((res as { producer?: { router?: { escalation?: string } } }).producer?.router?.escalation).toBe(
      "not_requested",
    );
  });
});
