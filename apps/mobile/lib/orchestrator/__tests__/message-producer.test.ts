// Which layer produced a message, at the orchestrator boundary.
//
// The same seams as router-layer.test.ts: only the router BACKEND and the host seam are mocked,
// so `routeRequest`, `decide` and the grounding table run for real and the producer record
// describes the decision a real turn would get. The properties:
//
//   1. a deterministic timer says so — layer, action, receipt — and that the router was NOT
//      invoked, even in a build whose router host is present;
//   2. a router-admitted action names the router's backend, host-reported engine and timings,
//      and credits the visible text to the tool receipt, not to the router;
//   3. a REFUSED router proposal is recorded as refused and escalated, never as executed;
//   4. a plain model answer is a local-model producer, with the router state it actually had;
//   5. an error has no producer, exactly as it has no generation;
//   6. the recorded backend is the one actually selected — never the placeholder `route.ts`
//      hands `decide` for a stored choice this build does not carry.

import { processMessage } from "../orchestrator";
import { generate, isLoaded } from "../../llm/llm-engine";
import { dispatchToolCall } from "../tool-dispatcher";
import { routerBackend } from "../../router/backends";
import { hostPresent } from "../../router/host";
import { admitEverySession } from "../../router/__tests__/session-fixtures";
import { getPreferredRouterBackend } from "../../router/preference";
import { DEFAULT_ROUTER_BACKEND, routerBackendDescriptor } from "../../router/registry";
import { messageProducerRows, producerCompactSegments } from "../message-producer";
import type { RouterProposal, RouterToolCall } from "../../router/types";
import type { OrchestratorResponse } from "../types";
import type { MessageProducer } from "../message-producer";

jest.mock("../../llm/llm-engine", () => ({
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
jest.mock("../knowledge-manager", () => ({ getKnowledgeForPrompt: jest.fn(async () => null) }));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => "true") }));
jest.mock("../../router/host", () => ({ hostPresent: jest.fn(() => true) }));
jest.mock("../../router/preference", () => ({
  getPreferredRouterBackend: jest.fn(async () => ({ kind: "selected", id: "functiongemma" })),
}));
jest.mock("../../router/backends", () => ({ routerBackend: jest.fn() }));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockDispatch = dispatchToolCall as jest.MockedFunction<typeof dispatchToolCall>;
const mockIsLoaded = isLoaded as jest.MockedFunction<typeof isLoaded>;
const mockRouterBackend = routerBackend as jest.MockedFunction<typeof routerBackend>;
const mockHostPresent = hostPresent as jest.MockedFunction<typeof hostPresent>;
const mockPreference = getPreferredRouterBackend as jest.MockedFunction<typeof getPreferredRouterBackend>;

const SENT_AT = new Date(2026, 8, 16, 10, 0, 0);
const propose = jest.fn();

function proposal(over: Partial<RouterProposal> = {}): RouterProposal {
  return {
    backend: "functiongemma",
    status: "proposed",
    calls: [],
    withheldCalls: [],
    reason: null,
    transport: { engine: "functiongemma", code: "OK", roundTripMs: 88, nativeMs: 61 },
    ...over,
  };
}
const call = (tool: string, parameters: Record<string, unknown>): RouterToolCall => ({ tool, parameters });

beforeEach(() => {
  // Downstream of the session gate; see session-fixtures.ts.
  admitEverySession();
  jest.clearAllMocks();
  mockIsLoaded.mockReturnValue(true);
  mockHostPresent.mockReturnValue(true);
  mockPreference.mockResolvedValue({ kind: "selected", id: "functiongemma" });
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
  } as never);
  mockGenerate.mockResolvedValue({
    text: "Sure.",
    content: "Sure.",
    timings: { promptMs: 1, predictedPerSecond: 1 },
  } as never);
  propose.mockResolvedValue(proposal({ status: "no-call" }));
});

const send = (text: string) => processMessage(text, [], "en", undefined, undefined, SENT_AT);

function producerOf(res: OrchestratorResponse): MessageProducer {
  if (res.type === "error") throw new Error(`expected an answer, got error: ${res.error}`);
  expect(res.producer).toBeDefined();
  return res.producer!;
}

describe("a deterministic timer", () => {
  it("is recorded as the scheduling parser's action, with the router not invoked", async () => {
    const res = await send("Set a two minute timer");

    expect(res.type).toBe("tool_call");
    const p = producerOf(res);
    expect(p).toMatchObject({
      v: 1,
      kind: "deterministic",
      layer: "scheduling",
      router: { invoked: false },
      action: { tool: "set_timer", status: "executed" },
      visible: "tool_receipt",
    });
    expect(p.finishedAt).toBeGreaterThanOrEqual(p.startedAt);
    // Not merely labelled "not invoked": the lane genuinely never ran, and no model did.
    expect(propose).not.toHaveBeenCalled();
    expect(mockGenerate).not.toHaveBeenCalled();
    // A deterministic turn carries no generation — no model is pretended.
    expect(res.type === "tool_call" && res.generation).toBeFalsy();
  });

  it("records a dispatch failure as failed, not executed", async () => {
    mockDispatch.mockResolvedValue({ success: false, message: "no clock app" });
    const p = producerOf(await send("set a timer for 2 minutes"));
    expect(p.action).toEqual({ tool: "set_timer", status: "failed" });
  });

  it("a clarification question is LODNARB's own text with no action", async () => {
    const p = producerOf(await send("set an alarm tomorrow at four"));
    expect(p).toMatchObject({ kind: "deterministic", layer: "scheduling", visible: "lodnarb_text" });
    expect(p.action).toBeUndefined();
  });
});

describe("a router-mediated action", () => {
  it("names the router backend, host-reported engine and timings; the receipt wrote the text", async () => {
    propose.mockResolvedValue(proposal({ calls: [call("navigate_to", { destination: "Colosseum" })] }));

    const res = await send("Take me to the Colosseum.");

    expect(res.type).toBe("tool_call");
    expect(mockGenerate).not.toHaveBeenCalled();
    const p = producerOf(res);
    expect(p).toMatchObject({
      kind: "router",
      action: { tool: "navigate_to", status: "executed" },
      // The tool's receipt is the visible text — the router is not credited with writing it.
      visible: "tool_receipt",
      router: {
        invoked: true,
        backend: "functiongemma",
        backendLabel: "FunctionGemma",
        engine: "functiongemma",
        code: "OK",
        outcome: "act",
        proposedTool: "navigate_to",
        admitted: true,
        roundTripMs: 88,
        nativeMs: 61,
      },
    });
    expect(p.layer).toBeUndefined();
    if (p.router.invoked) expect(p.router.durationMs).toBeGreaterThanOrEqual(0);
    // Absent, not invented: the host reported no queue time.
    if (p.router.invoked) expect(p.router).not.toHaveProperty("queuedMs");
  });

  it("a routed dispatch that failed is recorded as failed", async () => {
    mockDispatch.mockResolvedValue({ success: false, message: "no maps app" });
    propose.mockResolvedValue(proposal({ calls: [call("navigate_to", { destination: "Colosseum" })] }));
    const p = producerOf(await send("Take me to the Colosseum."));
    expect(p.kind).toBe("router");
    expect(p.action).toEqual({ tool: "navigate_to", status: "failed" });
  });

  it("a destructive routed call is a confirmation card, not an execution", async () => {
    propose.mockResolvedValue(proposal({ calls: [call("make_call", { contact: "Ana" })] }));
    const p = producerOf(await send("Call Ana."));
    expect(p).toMatchObject({
      kind: "router",
      action: { tool: "make_call", status: "awaiting_confirmation" },
      visible: "confirmation_card",
    });
    expect(mockDispatch).not.toHaveBeenCalled();
  });
});

describe("a rejected router proposal", () => {
  it("is recorded as refused and escalated, and never as an executed action", async () => {
    // Ungrounded: nothing in "Start navigation." could have produced the destination.
    propose.mockResolvedValue(proposal({ calls: [call("navigate_to", { destination: "Rome Airport" })] }));

    const res = await send("Start navigation.");

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalled();
    const p = producerOf(res);
    expect(p.kind).toBe("local_model");
    expect(p.visible).toBe("model_prose");
    expect(p.action).toBeUndefined();
    expect(p.router).toMatchObject({ invoked: true, proposedTool: "navigate_to", admitted: false });
    if (p.router.invoked) {
      expect(p.router.outcome).not.toBe("act");
      expect(p.router.refusal).toBeDefined();
    }
  });
});

describe("a model answer", () => {
  it("is a local-model producer; with the router consulted it says it escalated (chat)", async () => {
    const p = producerOf(await send("What do you make of capybaras?"));
    expect(p).toMatchObject({
      kind: "local_model",
      visible: "model_prose",
      router: { invoked: true, outcome: "chat" },
    });
  });

  it("in a build with no router host, the router is recorded as not invoked", async () => {
    mockHostPresent.mockReturnValue(false);
    const p = producerOf(await send("What do you make of capybaras?"));
    expect(p).toMatchObject({ kind: "local_model", router: { invoked: false } });
    expect(propose).not.toHaveBeenCalled();
  });

  it("a lane that throws is recorded as failed, and the model still answers", async () => {
    propose.mockRejectedValue(new Error("host died"));
    const res = await send("What do you make of capybaras?");
    expect(res.type).toBe("text");
    const p = producerOf(res);
    expect(p.kind).toBe("local_model");
    expect(p.router).toMatchObject({ invoked: true, threw: true, outcome: "error" });
  });
});

describe("the recorded router backend", () => {
  // The default backend, named through the registry: this directory must not spell the spike's
  // engine (the spike's no-production-path test scans it). The registry tests pin which backend
  // the default is.
  const DEFAULT = routerBackendDescriptor(DEFAULT_ROUTER_BACKEND)!;
  const rowsOf = (p: MessageProducer) => Object.fromEntries(messageProducerRows(p).map((r) => [r.label, r.value]));

  it("an unknown stored preference records no backend — not the default placeholder", async () => {
    mockPreference.mockResolvedValue({ kind: "unknown", stored: "gone_router" });

    const res = await send("What do you make of capybaras?");

    // The routing behaviour is unchanged: nothing proposed, unavailable, the model answered.
    expect(propose).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalled();
    const p = producerOf(res);
    expect(p).toMatchObject({ kind: "local_model", router: { invoked: true, outcome: "unavailable" } });
    expect(p.router).not.toHaveProperty("backend");
    expect(p.router).not.toHaveProperty("backendLabel");
    expect(p.router).not.toHaveProperty("engine");
    expect(p.router).not.toHaveProperty("code");

    // Persisted and read back, the debug rows invent no selection.
    const rows = rowsOf(JSON.parse(JSON.stringify(p)));
    expect(rows).not.toHaveProperty("Router backend (selected)");
    expect(rows["Router engine"]).toBe("not reported by host");
    expect(rows["Router outcome"]).toBe("unavailable");
  });

  it("a recognised default-backend choice keeps its identity when the service is unavailable", async () => {
    mockPreference.mockResolvedValue({ kind: "selected", id: DEFAULT.id });
    propose.mockResolvedValue(
      proposal({
        backend: DEFAULT.id,
        status: "unavailable",
        reason: "router service not bound",
        transport: { engine: null, code: "ERR_SERVICE_UNAVAILABLE", roundTripMs: 4 },
      }),
    );

    const p = producerOf(await send("What do you make of capybaras?"));

    expect(mockRouterBackend).toHaveBeenCalledWith(DEFAULT.id);
    expect(p.kind).toBe("local_model");
    expect(p.router).toMatchObject({
      invoked: true,
      backend: DEFAULT.id,
      backendLabel: DEFAULT.label,
      code: "ERR_SERVICE_UNAVAILABLE",
      outcome: "unavailable",
      roundTripMs: 4,
    });
    expect(p.router).not.toHaveProperty("engine");
    expect(p.action).toBeUndefined();
    const rows = rowsOf(p);
    expect(rows["Router backend (selected)"]).toBe(DEFAULT.label);
    expect(rows["Router engine"]).toBe("not reported by host");
    expect(rows["Router status"]).toBe("ERR_SERVICE_UNAVAILABLE");
  });

  it("a recognised FunctionGemma choice is recorded as FunctionGemma", async () => {
    const p = producerOf(await send("What do you make of capybaras?"));
    expect(mockRouterBackend).toHaveBeenCalledWith("functiongemma");
    expect(p.router).toMatchObject({ invoked: true, backend: "functiongemma", backendLabel: "FunctionGemma" });
  });

  it("an explicitly selected default backend is recorded as selected", async () => {
    mockPreference.mockResolvedValue({ kind: "selected", id: DEFAULT.id });
    propose.mockResolvedValue(
      proposal({ backend: DEFAULT.id, status: "no-call", transport: { engine: DEFAULT.engine, code: "OK" } }),
    );

    const p = producerOf(await send("What do you make of capybaras?"));

    expect(p.router).toMatchObject({
      invoked: true,
      backend: DEFAULT.id,
      backendLabel: DEFAULT.label,
      engine: DEFAULT.engine,
      code: "OK",
      outcome: "chat",
    });
  });

  it("a router message with no backend recorded renders without inventing one", () => {
    const p: MessageProducer = {
      v: 1,
      kind: "router",
      router: { invoked: true, outcome: "act", durationMs: 12 },
      action: { tool: "navigate_to", status: "executed" },
      visible: "tool_receipt",
      startedAt: 0,
      finishedAt: 20,
    };
    expect(producerCompactSegments(p)?.title).toBe("Router");
    expect(rowsOf(p)).not.toHaveProperty("Router backend (selected)");
  });
});

it("an error has no producer, exactly as it has no generation", async () => {
  mockHostPresent.mockReturnValue(false);
  mockIsLoaded.mockReturnValue(false);
  const res = await send("What do you make of capybaras?");
  expect(res.type).toBe("error");
  expect(res).not.toHaveProperty("producer");
});
