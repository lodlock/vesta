// Turn ownership through `processMessage`, end to end.
//
// `engine-ownership.test.ts` pins the claim module's rules. This pins the
// orchestrator actually TAKING the claim: that a turn holds it from the first
// thing that needs the engine until the turn ends, that every terminal path
// gives it back exactly once, that the other surface is refused rather than
// run concurrently, and that neither surface's turn trace can be closed or
// filled in by the other's — which is what `docs/BUGS.md` #43 was.
//
// Mocked: the native-touching modules only, as in the structured-output
// suite. The user text must be something the deterministic scheduling parser
// does NOT claim, or the turn returns before any generation.

import { processMessage } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import { dispatchToolCall } from "../tool-dispatcher";
import { turnTraces, __resetTurnTracesForTests } from "../turn-trace";
import { __setEventLogSettingsForTests } from "../../diagnostics/event-log";
import {
  acquireEngine,
  currentEngineOwner,
  releaseEngine,
  __resetEngineOwnerForTests,
} from "../../llm/engine-owner";

// This suite is about protocol plumbing and uses a model-proposed set_timer as
// its example action. Whether the USER asked for one is a separate question —
// on the model route almost never yes, since the parser answers real timer
// requests itself — and it is tested in unrequested-action.test.ts. Every other
// admission rule stays real.
jest.mock("../../guards/admission", () => ({
  ...jest.requireActual("../../guards/admission"),
  unrequestedActionRefusal: jest.fn(() => null),
}));
jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  stopRequestedBy: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
}));
jest.mock("../tool-dispatcher", () => ({
  dispatchToolCall: jest.fn(),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => null),
}));
jest.mock("../session-warmer", () => ({
  schedulePrefixPersist: jest.fn(),
}));
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async () => "false"),
}));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockDispatch = dispatchToolCall as jest.MockedFunction<typeof dispatchToolCall>;

function gen(text: string) {
  return {
    text,
    content: "",
    reasoningContent: "",
    tokensPredicted: 0,
    tokensEvaluated: 0,
    timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 },
    stoppedByLimit: false,
    stoppedByUser: false,
  };
}

/** A generation that does not resolve until the test lets it. */
function parked() {
  let release!: (text: string) => void;
  const promise = new Promise<ReturnType<typeof gen>>((resolve) => {
    release = (text: string) => resolve(gen(text));
  });
  return { promise, release };
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetTurnTracesForTests();
  __resetEngineOwnerForTests();
  // The trace's raw text is asserted below, which it keeps only under the
  // diagnostic content opt-in (BUGS #126).
  __setEventLogSettingsForTests({ enabled: true, contentUntil: Number.MAX_SAFE_INTEGER });
  mockDispatch.mockResolvedValue({ success: true, message: "Done" });
});
afterAll(() => __setEventLogSettingsForTests(null));

describe("a turn takes the engine and gives it back", () => {
  it("holds it across the generation and releases it on success", async () => {

    // Read INSIDE the generation, which is the only moment that matters and
    // the only one that needs no guess about microtask ordering.
    let ownerDuringGeneration!: ReturnType<typeof currentEngineOwner>;
    mockGenerate.mockImplementationOnce(async () => {
      ownerDuringGeneration = currentEngineOwner();
      return gen("Capybaras are large rodents.");
    });

    await processMessage("tell me about capybaras", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });
    expect(ownerDuringGeneration?.surface).toBe("chat");
    expect(ownerDuringGeneration?.conversationId).toBe("c1");
    expect(ownerDuringGeneration?.state).toBe("generating");
    expect(currentEngineOwner()).toBeNull();
  });

  it("releases it when the turn renders a tool call", async () => {
    mockGenerate.mockResolvedValueOnce(
      gen('{"tool":"set_timer","parameters":{"minutes":5},"message":"Timer set"}'),
    );
    const res = await processMessage("do the thing", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });
    expect(res.type).toBe("tool_call");
    expect(currentEngineOwner()).toBeNull();
  });

  it("releases it when the generation THREW", async () => {
    mockGenerate.mockRejectedValueOnce(new Error("the runtime fell over"));
    const res = await processMessage("tell me about capybaras", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });
    expect(res.type).toBe("error");
    expect(currentEngineOwner()).toBeNull();
  });

  it("never takes it for a turn that runs no generation", async () => {
    // "No model loaded" returns before the acquisition, which is the point:
    // a turn that needs no engine must not be able to make another surface
    // wait for one.
    const engine = jest.requireMock("../../llm/llm-engine");
    engine.isLoaded.mockReturnValueOnce(false);
    const res = await processMessage("tell me about capybaras", [], "en");
    expect(res).toEqual({ type: "error", error: "No model loaded" });
    expect(currentEngineOwner()).toBeNull();
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});

describe("the other surface is refused, not run concurrently", () => {
  it("refuses an assist turn while a chat turn holds the engine", async () => {
    const hold = parked();
    mockGenerate.mockReturnValueOnce(hold.promise as never);

    const chat = processMessage("tell me about capybaras", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const assist = await processMessage("tell me about wombats", [], "en", undefined, undefined, undefined, {
      assistMode: true,
    });
    expect(assist.type).toBe("error");
    if (assist.type !== "error") throw new Error("unreachable");
    expect(assist.error).toContain("busy");
    expect(assist.error).toContain("chat turn");
    // No structured failure: nothing was generated, so there is nothing to
    // attribute and no attempt to report.
    expect(assist.failure).toBeUndefined();
    // One generation in total — the chat's.
    expect(mockGenerate).toHaveBeenCalledTimes(1);

    hold.release("Capybaras are large rodents.");
    await chat;
  });

  it("refuses a chat turn while an assist turn holds the engine", async () => {
    const hold = parked();
    mockGenerate.mockReturnValueOnce(hold.promise as never);

    const assist = processMessage("tell me about wombats", [], "en", undefined, undefined, undefined, {
      assistMode: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const chat = await processMessage("tell me about capybaras", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });
    expect(chat.type).toBe("error");
    if (chat.type !== "error") throw new Error("unreachable");
    expect(chat.error).toContain("assistant turn");

    hold.release("Wombats are marsupials.");
    await assist;
  });

  it("runs the refused surface's turn normally once the engine is free", async () => {
    mockGenerate.mockResolvedValueOnce(gen("Capybaras are large rodents."));
    await processMessage("tell me about capybaras", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });
    mockGenerate.mockResolvedValueOnce(gen("Wombats are marsupials."));
    const assist = await processMessage("tell me about wombats", [], "en", undefined, undefined, undefined, {
      assistMode: true,
    });
    expect(assist.type).toBe("text");
  });

  it("refuses a turn while a background pass it did not start holds the engine", async () => {
    // Not reachable through `processMessage`, which pre-empts background —
    // this is the claim module's rule, asserted here so the two cannot drift:
    // only a pre-emptible owner is pre-empted.
    const system = acquireEngine({ surface: "system" });
    if (!system.acquired) throw new Error("unreachable");

    const res = await processMessage("tell me about capybaras", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });
    expect(res.type).toBe("error");
    if (res.type !== "error") throw new Error("unreachable");
    expect(res.error).toContain("model operation");
    expect(mockGenerate).not.toHaveBeenCalled();
    releaseEngine(system.claim);
  });
});

describe("neither surface's trace is the other's", () => {
  it("an assist turn does not close a chat turn's trace or take its passes", async () => {
    const hold = parked();
    mockGenerate.mockReturnValueOnce(hold.promise as never);

    const chat = processMessage("tell me about capybaras", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // A whole assist turn, opened and closed, while the chat turn is open.
    await processMessage("tell me about wombats", [], "en", undefined, undefined, undefined, {
      assistMode: true,
    });

    hold.release("Capybaras are large rodents.");
    await chat;

    const traces = turnTraces();
    const chatTurns = traces.filter((t) => t.surface === "chat");
    const assistTurns = traces.filter((t) => t.surface === "assist");
    expect(chatTurns).toHaveLength(1);
    expect(assistTurns).toHaveLength(1);
    // The chat turn kept its own pass and finished.
    expect(chatTurns[0].passes).toHaveLength(1);
    expect(chatTurns[0].passes[0].rawPreview).toBe("Capybaras are large rodents.");
    expect(chatTurns[0].finishedAt).not.toBeNull();
    // The assist turn ran no generation at all — it was refused — so it has
    // no passes, which is the honest record rather than the chat's.
    expect(assistTurns[0].passes).toHaveLength(0);
    expect(assistTurns[0].rendered?.source).toBe("engine-busy");
  });

  it("stamps each turn's trace with the surface that ran it", async () => {
    mockGenerate.mockResolvedValueOnce(gen("Capybaras are large rodents."));
    await processMessage("tell me about capybaras", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });
    mockGenerate.mockResolvedValueOnce(gen("Wombats are marsupials."));
    await processMessage("tell me about wombats", [], "en", undefined, undefined, undefined, {
      assistMode: true,
    });

    expect(turnTraces().map((t) => t.surface)).toEqual(["chat", "assist"]);
    // And the ids say it too, so a record quoted on its own is attributable.
    expect(turnTraces()[0].turnId.startsWith("chat-")).toBe(true);
    expect(turnTraces()[1].turnId.startsWith("assist-")).toBe(true);
  });
});
