// A chat turn, through the real orchestrator, the real `routeRequest` and a real
// session coordinator — with every native boundary faked.
//
// It lives here rather than under lib/orchestrator because the orchestrator's own
// directory may not import the lifecycle (not-wired.test.ts), and it should not:
// the orchestrator consumes a decision and never learns a session exists. What is
// asserted is what the user would see: deterministic answers first, a not-ready
// router costing the turn nothing and never blocking it, and a ready one making
// exactly one proposal call. SIMULATED: no physical router ran.

import { processMessage } from "../../orchestrator/orchestrator";
import { generate, isLoaded } from "../../llm/llm-engine";
import { dispatchToolCall } from "../../orchestrator/tool-dispatcher";
import { routerBackend } from "../../router/backends";
import { hostPresent } from "../../router/host";
import { getPreferredRouterBackend } from "../../router/preference";
import { setRouterSessionGate } from "../../router/session-gate";
import { ROUTER_ERRORS } from "../../router-spike/errors";
import { validateRouterManifest } from "../../router-model/manifest";
import type { RouterBackend, RouterBackendId, RouterProposal } from "../../router/types";
import { sha256Utf8 } from "../../crypto/sha256";
import type { RouterHostControlIdentity } from "../../router/host-control";
import {
  createRouterSessionCoordinator,
  type RouterHostControlPort,
  type RouterSessionCoordinator,
} from "../session";
import { hostedRouterEngines } from "../host";
import {
  FakeSlotStore,
  FIXTURE_SYSTEM_PROMPT,
  FIXTURE_TOOL_SURFACE,
  host as fixtureHost,
  manifestDoc,
} from "./fixtures";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
}));
jest.mock("../../orchestrator/tool-dispatcher", () => ({ dispatchToolCall: jest.fn() }));
jest.mock("../../orchestrator/memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../../orchestrator/knowledge-manager", () => ({ getKnowledgeForPrompt: jest.fn(async () => null) }));
jest.mock("../../orchestrator/session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => "true") }));
jest.mock("../../router/host", () => ({ hostPresent: jest.fn(() => true) }));
jest.mock("../../router/preference", () => ({ getPreferredRouterBackend: jest.fn() }));
jest.mock("../../router/backends", () => ({ routerBackend: jest.fn() }));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockIsLoaded = isLoaded as jest.MockedFunction<typeof isLoaded>;
const mockDispatch = dispatchToolCall as jest.MockedFunction<typeof dispatchToolCall>;
const mockRouterBackend = routerBackend as jest.MockedFunction<typeof routerBackend>;
const mockHostPresent = hostPresent as jest.MockedFunction<typeof hostPresent>;
const mockPreference = getPreferredRouterBackend as jest.MockedFunction<typeof getPreferredRouterBackend>;

const SENT_AT = new Date(2026, 9, 31, 10, 0, 0);
const GEMMA_PATH = "/files/router/functiongemma/models/0.1.0-exp.1/vesta-router-0.1.0-exp.1.litertlm";
const send = (text: string) => processMessage(text, [], "en", undefined, undefined, SENT_AT);

/** The `:router` process, reduced to what the coordinator observes, speaking host-control v1. */
const proc = {
  pid: null as number | null,
  nextPid: 4100,
  instance: 0,
  generation: 0,
  engine: null as string | null,
  path: null as string | null,
  artifact: null as { sha256: string; sizeBytes: number } | null,
  initialized: false,
  promptSha: null as string | null,
  toolsSha: null as string | null,
};
let foreign = 0;
let loadHold: Promise<void> | null = null;

function identity(): RouterHostControlIdentity {
  return {
    version: 1,
    evidence: "service-observed",
    instanceId: `instance-${proc.instance}`,
    pid: proc.pid ?? 1,
    initGeneration: proc.generation,
    engine: proc.engine,
    modelPath: proc.path,
    modelLoaded: proc.path !== null,
    artifact: proc.artifact,
    initialized: proc.initialized,
    systemPromptSha256: proc.promptSha,
    toolSurfaceSha256: proc.toolsSha,
    sessionPrepared: proc.initialized,
    retired: false,
  };
}

const control: RouterHostControlPort = {
  present: () => true,
  async restart() {
    proc.pid = proc.nextPid++;
    proc.instance += 1;
    Object.assign(proc, { generation: 0, engine: null, path: null, artifact: null, initialized: false });
  },
  async prepare(request) {
    if (loadHold) await loadHold;
    proc.generation += 1;
    proc.engine = request.engine;
    proc.path = request.artifact.path;
    proc.artifact = { sha256: request.artifact.sha256, sizeBytes: request.artifact.sizeBytes };
    proc.initialized = true;
    proc.promptSha = sha256Utf8(request.systemPrompt);
    proc.toolsSha = sha256Utf8(request.toolsJson);
    return { code: ROUTER_ERRORS.OK, requestId: request.requestId, hostControl: { kind: "ok", identity: identity() } };
  },
};

let slots: FakeSlotStore;
let coordinator: RouterSessionCoordinator;
let admitSpy: jest.Mock;
const proposeBy: Record<string, jest.Mock> = {};

function backendFor(id: RouterBackendId): RouterBackend {
  return {
    descriptor: {
      id,
      label: id,
      description: "",
      engine: id === "functiongemma" ? "functiongemma" : "other-engine",
      artifactExtension: ".bin",
      runtimeVersion: null,
      manifestVersions: [2],
      experimental: true,
      systemPrompt: null,
    },
    probe: async () => ({ available: true, reason: null }),
    propose: proposeBy[id],
  };
}

function navigateProposal(id: RouterBackendId): RouterProposal {
  return {
    backend: id,
    status: "proposed",
    calls: [{ tool: "navigate_to", parameters: { destination: "Colosseum" } }],
    withheldCalls: [],
    reason: null,
    // The pid and identity of whatever process is resident when the call is answered.
    transport: {
      engine: proc.engine,
      code: ROUTER_ERRORS.OK,
      routerPid: proc.pid ?? undefined,
      execution: identity(),
    },
  };
}

async function activateGemma(): Promise<void> {
  const parsed = validateRouterManifest(
    manifestDoc({ engine: "functiongemma", modelVersion: "0.1.0-exp.1", status: "experimental" }),
  );
  if (!parsed.ok) throw new Error("fixture manifest is invalid");
  await slots.write("functiongemma", {
    active: {
      manifest: parsed.manifest,
      source: "downloaded",
      filePath: GEMMA_PATH,
      artifactState: "verified",
      provenLoadable: true,
      lastActivatedAt: "2026-10-31T09:00:00Z",
      lastLoadError: null,
    },
    previous: null,
    candidate: null,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(proc, { pid: null, instance: 0, generation: 0, engine: null, path: null, artifact: null, initialized: false });
  foreign = 0;
  loadHold = null;
  slots = new FakeSlotStore();
  coordinator = createRouterSessionCoordinator({
    present: () => true,
    slots,
    control,
    inferenceInput: () => ({ systemPrompt: FIXTURE_SYSTEM_PROMPT, toolsJson: FIXTURE_TOOL_SURFACE }),
    status: async () => ({
      hostedEngines: ["needle", "functiongemma"],
      routerPid: proc.pid,
      engine: proc.engine,
      modelLoaded: proc.path !== null,
      modelPath: proc.path,
      initialized: proc.initialized,
      hostControlVersion: 1,
      hostControl: { kind: "ok" as const, identity: identity() },
    }),
    foreignMutations: () => foreign,
    host: (_engine, hosted) => fixtureHost({ engines: hostedRouterEngines(hosted, { needle: "3.0.0" }) }),
    selected: async () => ({ kind: "selected", id: "functiongemma" }),
    now: () => "2026-10-31T10:00:00.000Z",
  });
  admitSpy = jest.fn((b: RouterBackendId) => coordinator.admit(b));
  setRouterSessionGate({ admit: admitSpy, settle: (t, e) => coordinator.settle(t, e) });

  mockHostPresent.mockReturnValue(true);
  mockIsLoaded.mockReturnValue(true);
  mockPreference.mockResolvedValue({ kind: "selected", id: "functiongemma" });
  for (const id of ["needle3", "functiongemma"] as const) {
    proposeBy[id] = jest.fn(async () => navigateProposal(id));
  }
  mockRouterBackend.mockImplementation((id: RouterBackendId) => backendFor(id));
  mockDispatch.mockResolvedValue({ success: true, message: "ok" });
  mockGenerate.mockResolvedValue({
    text: "Sure.",
    content: "Sure.",
    timings: { promptMs: 1, predictedPerSecond: 1 },
  } as never);
});

afterAll(() => setRouterSessionGate(null));

describe("deterministic fast paths keep precedence", () => {
  it("answers a timer from the parser without asking the gate or the router", async () => {
    await activateGemma();
    await coordinator.prepare("functiongemma");

    const res = await send("set a five minute timer");

    expect(admitSpy).not.toHaveBeenCalled();
    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(res.type).toBe("tool_call");
    expect(mockDispatch).toHaveBeenCalledWith(
      "set_timer",
      { minutes: 5 },
      "en",
      expect.objectContaining({ source: "parser" }),
    );
  });
});

describe("a router that is not ready", () => {
  it("escalates to the chat model and records why, with nothing sent", async () => {
    await activateGemma(); // installed and active — and still never prepared

    const res = await send("Take me to the Colosseum.");

    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalled();
    if (res.type === "error") throw new Error(res.error);
    expect(res.producer?.router).toMatchObject({
      invoked: true,
      backend: "functiongemma",
      outcome: "unavailable",
      code: ROUTER_ERRORS.SESSION_NOT_READY,
    });
    // Nothing ran, so no engine is claimed.
    expect(res.producer?.router).not.toHaveProperty("engine");
  });

  it("does not wait for a preparation that is still loading", async () => {
    await activateGemma();
    let open!: () => void;
    loadHold = new Promise<void>((resolve) => {
      open = resolve;
    });
    const preparing = coordinator.prepare("functiongemma");

    const res = await send("Take me to the Colosseum.");

    // The turn finished while the load was still held.
    expect(coordinator.state().phase).toBe("preparing");
    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(res.type).toBe("text");
    open();
    expect((await preparing).phase).toBe("ready");
  });

  it("escalates after the developer screen re-initialized the host", async () => {
    await activateGemma();
    await coordinator.prepare("functiongemma");
    foreign += 1;

    await send("Take me to the Colosseum.");

    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalled();
  });

  it("escalates after a native re-init this JS runtime never saw", async () => {
    // Another JS runtime (or a developer tool) re-initialized `:router`: this
    // runtime's foreign count is untouched; the host's generation moved.
    await activateGemma();
    await coordinator.prepare("functiongemma");
    proc.generation += 1;
    proc.promptSha = sha256Utf8("the spike prompt");

    const res = await send("Take me to the Colosseum.");

    expect(foreign).toBe(0);
    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalled();
    if (res.type === "error") throw new Error(res.error);
    expect(res.producer?.router).toMatchObject({ outcome: "unavailable", code: ROUTER_ERRORS.SESSION_NOT_READY });
  });

  it("never answers a Needle selection with the FunctionGemma session", async () => {
    await activateGemma();
    await coordinator.prepare("functiongemma");
    mockPreference.mockResolvedValue({ kind: "selected", id: "needle3" });

    const res = await send("Take me to the Colosseum.");

    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(proposeBy.needle3).not.toHaveBeenCalled();
    if (res.type === "error") throw new Error(res.error);
    expect(res.producer?.router).toMatchObject({ backend: "needle3", outcome: "unavailable" });
  });
});

describe("a ready router", () => {
  it("makes exactly one proposal call and dispatches the admitted action without generating", async () => {
    await activateGemma();
    await coordinator.prepare("functiongemma");

    const res = await send("Take me to the Colosseum.");

    expect(proposeBy.functiongemma).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(res.type).toBe("tool_call");
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(mockDispatch).toHaveBeenCalledWith(
      "navigate_to",
      { destination: "Colosseum" },
      "en",
      { source: "model", utterance: "Take me to the Colosseum.", lang: "en" },
    );
  });

  it("discards the answer of a process that died and respawned during the call", async () => {
    await activateGemma();
    await coordinator.prepare("functiongemma");
    proposeBy.functiongemma.mockImplementation(async () => {
      proc.pid = 9999;
      return navigateProposal("functiongemma");
    });

    const res = await send("Take me to the Colosseum.");

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalled();
    if (res.type === "error") throw new Error(res.error);
    expect(res.producer?.router).toMatchObject({ outcome: "error", code: ROUTER_ERRORS.SESSION_STALE });
    expect(coordinator.state()).toMatchObject({ phase: "not-ready", code: "process-changed" });
  });

  it("discards an answer produced under a later host generation", async () => {
    await activateGemma();
    await coordinator.prepare("functiongemma");
    proposeBy.functiongemma.mockImplementation(async () => {
      // A mutation queued ahead of this completion on the native worker.
      proc.generation += 1;
      return navigateProposal("functiongemma");
    });

    const res = await send("Take me to the Colosseum.");

    expect(mockDispatch).not.toHaveBeenCalled();
    if (res.type === "error") throw new Error(res.error);
    expect(res.producer?.router).toMatchObject({ outcome: "error", code: ROUTER_ERRORS.SESSION_STALE });
    expect(coordinator.state()).toMatchObject({ phase: "not-ready", code: "host-identity-changed" });
  });

  it("never dispatches calls that came back with a non-OK code", async () => {
    await activateGemma();
    await coordinator.prepare("functiongemma");
    proposeBy.functiongemma.mockImplementation(async () => ({
      ...navigateProposal("functiongemma"),
      // An adapter regression: an error envelope that still carries a proposal.
      transport: { ...navigateProposal("functiongemma").transport, code: ROUTER_ERRORS.ENGINE_FAILED },
    }));

    const res = await send("Take me to the Colosseum.");

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalled();
    if (res.type === "error") throw new Error(res.error);
    expect(res.producer?.router).toMatchObject({ outcome: "error", code: ROUTER_ERRORS.ENGINE_FAILED });
  });
});
