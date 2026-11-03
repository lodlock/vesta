// The session gate at `routeRequest` — the boundary every chat turn's router call
// crosses.
//
// The backends are mocks and the gate is either absent, a scripted fake, or a
// refusal; the coordinator behind a real gate is tested in
// lib/router-lifecycle/__tests__/session.test.ts. What is pinned here is what the
// routing lane does with the gate's answer: nothing is sent without an admission,
// a refusal is attributed to the backend that was SELECTED and never answered by
// another, an answer the gate will not settle is discarded, and the cheap paths
// (no host, a bad request) still never reach the gate.

import { mintRouterDeveloperBypass, type RouterDeveloperBypass } from "../developer-bypass";
import { routeRequest } from "../route";
import { hostPresent } from "../host";
import { routerBackend } from "../backends";
import { getPreferredRouterBackend } from "../preference";
import { setRouterSessionGate, type RouterSessionGate } from "../session-gate";
import { captureRouterTemporalContext } from "../temporal-context";
import { ROUTER_ERRORS } from "../../router-spike/errors";
import type { RouterBackend, RouterBackendId, RouterProposal } from "../types";

jest.mock("../host", () => ({ hostPresent: jest.fn(() => true) }));
jest.mock("../preference", () => ({ getPreferredRouterBackend: jest.fn() }));
jest.mock("../backends", () => ({ routerBackend: jest.fn() }));

const mockHostPresent = hostPresent as jest.MockedFunction<typeof hostPresent>;
const mockRouterBackend = routerBackend as jest.MockedFunction<typeof routerBackend>;
const mockPreference = getPreferredRouterBackend as jest.MockedFunction<typeof getPreferredRouterBackend>;

const CONTEXT = captureRouterTemporalContext(new Date(2026, 9, 31, 10, 0, 0));
const ask = (text = "Take me to the Colosseum.") => routeRequest({ text, temporal: CONTEXT });

const NAVIGATE = { tool: "navigate_to", parameters: { destination: "Colosseum" } };

/** One mock backend per id, so a call to the wrong one is visible. */
const proposeBy: Record<string, jest.Mock> = {};

function backendFor(id: RouterBackendId): RouterBackend {
  return {
    descriptor: {
      id,
      label: id,
      description: "",
      engine: `${id}-engine`,
      artifactExtension: ".bin",
      runtimeVersion: null,
      manifestVersions: [2],
      experimental: false,
      systemPrompt: null,
    },
    probe: async () => ({ available: true, reason: null }),
    propose: proposeBy[id],
  };
}

function proposal(id: RouterBackendId, over: Partial<RouterProposal> = {}): RouterProposal {
  return {
    backend: id,
    status: "proposed",
    calls: [NAVIGATE],
    withheldCalls: [],
    reason: null,
    transport: { engine: `${id}-engine`, code: ROUTER_ERRORS.OK, routerPid: 4100 },
    ...over,
  };
}

function gate(over: Partial<RouterSessionGate> = {}): { admit: jest.Mock; settle: jest.Mock } {
  const admit = jest.fn(async (backend: RouterBackendId) => ({
    ok: true as const,
    ticket: { backend, generation: 7 },
  }));
  const settle = jest.fn(() => ({ ok: true as const }));
  const g = { admit, settle, ...over } as unknown as RouterSessionGate;
  setRouterSessionGate(g);
  return { admit: g.admit as jest.Mock, settle: g.settle as jest.Mock };
}

beforeEach(() => {
  jest.clearAllMocks();
  setRouterSessionGate(null);
  mockHostPresent.mockReturnValue(true);
  for (const id of ["needle3", "functiongemma"]) {
    proposeBy[id] = jest.fn(async () => proposal(id as RouterBackendId));
  }
  mockRouterBackend.mockImplementation((id: RouterBackendId) => backendFor(id));
  mockPreference.mockResolvedValue({ kind: "selected", id: "functiongemma" });
});

describe("no gate, or a refusing gate", () => {
  it("sends nothing when no gate is registered, and says so", async () => {
    const decision = await ask();

    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(decision.outcome).toBe("unavailable");
    expect(decision.call).toBeNull();
    expect(decision.backend).toBe("functiongemma");
    expect(decision.diagnostics.transport).toMatchObject({
      engine: null,
      code: ROUTER_ERRORS.SESSION_NOT_READY,
    });
  });

  it("sends nothing when the gate refuses, and carries its reason", async () => {
    const g = gate({
      admit: jest.fn(async () => ({ ok: false as const, code: "no-model-installed", reason: "nothing is active" })),
    });

    const decision = await ask();

    expect(g.admit).toHaveBeenCalledWith("functiongemma");
    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(decision.outcome).toBe("unavailable");
    expect(decision.reason).toContain("no-model-installed");
    expect(decision.diagnostics.transport.code).toBe(ROUTER_ERRORS.SESSION_NOT_READY);
  });
});

describe("Needle selected", () => {
  it("asks the gate about Needle and never calls FunctionGemma when it refuses", async () => {
    mockPreference.mockResolvedValue({ kind: "selected", id: "needle3" });
    const g = gate({
      admit: jest.fn(async () => ({ ok: false as const, code: "backend-changed", reason: "the session is functiongemma" })),
    });

    const decision = await ask();

    expect(g.admit).toHaveBeenCalledWith("needle3");
    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(proposeBy.needle3).not.toHaveBeenCalled();
    expect(decision.backend).toBe("needle3");
    expect(decision.outcome).toBe("unavailable");
  });

  it("does not consult the gate at all for an unknown stored backend", async () => {
    mockPreference.mockResolvedValue({ kind: "unknown", stored: "tiny-router" });
    const g = gate();

    const decision = await ask();

    expect(g.admit).not.toHaveBeenCalled();
    expect(decision.backendPlaceholder).toBe(true);
  });
});

describe("an admitted request", () => {
  it("calls the selected backend exactly once and settles against the pid it reported", async () => {
    const g = gate();

    const decision = await ask();

    expect(proposeBy.functiongemma).toHaveBeenCalledTimes(1);
    expect(proposeBy.needle3).not.toHaveBeenCalled();
    expect(g.settle).toHaveBeenCalledWith({ backend: "functiongemma", generation: 7 }, {
      code: ROUTER_ERRORS.OK,
      routerPid: 4100,
      // The proposal carried no host-control identity; the gate is told so.
      execution: null,
    });
    expect(decision.outcome).toBe("act");
    expect(decision.call?.tool).toBe("navigate_to");
  });

  it("discards the proposal when the gate will not settle it", async () => {
    gate({
      settle: jest.fn(() => ({ ok: false as const, code: "process-changed", reason: "another process answered" })),
    });

    const decision = await ask();

    expect(proposeBy.functiongemma).toHaveBeenCalledTimes(1);
    expect(decision.outcome).toBe("error");
    expect(decision.call).toBeNull();
    expect(decision.diagnostics.transport).toMatchObject({
      // What was observed is kept: the host named its engine.
      engine: "functiongemma-engine",
      code: ROUTER_ERRORS.SESSION_STALE,
    });
  });

  it("keeps the host's own error code when a failed call settles", async () => {
    gate();
    proposeBy.functiongemma.mockResolvedValue(
      proposal("functiongemma", {
        status: "error",
        calls: [],
        reason: "the :router process went away",
        transport: { engine: null, code: ROUTER_ERRORS.SERVICE_DIED },
      }),
    );

    const decision = await ask();

    expect(decision.outcome).toBe("error");
    expect(decision.diagnostics.transport.code).toBe(ROUTER_ERRORS.SERVICE_DIED);
  });
});

describe("the paths that never reach the gate", () => {
  it("does not consult it in a build with no router host", async () => {
    mockHostPresent.mockReturnValue(false);
    const g = gate();

    await ask();

    expect(g.admit).not.toHaveBeenCalled();
  });

  it("does not consult it for a request that is refused before any IPC", async () => {
    const g = gate();

    await routeRequest({ text: "hi", temporal: { referenceTime: "yesterday", timeZone: "Nowhere/Zone" } });

    expect(g.admit).not.toHaveBeenCalled();
    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
  });

  it("is skipped only by a minted developer bypass", async () => {
    const g = gate();

    await routeRequest({ text: "Take me to the Colosseum.", temporal: CONTEXT }, {
      backend: "functiongemma",
      developerBypass: mintRouterDeveloperBypass("router-spike-screen"),
    });

    expect(g.admit).not.toHaveBeenCalled();
    expect(proposeBy.functiongemma).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a cast object", { holder: "router-spike-screen" }],
    ["a copy of a minted bypass", { ...mintRouterDeveloperBypass("router-device-eval") }],
    ["a JSON round trip", JSON.parse(JSON.stringify(mintRouterDeveloperBypass("router-device-eval")))],
    ["the Phase 1 string", "developer-bypass"],
  ])("refuses %s as a bypass, and sends nothing", async (_label, forged) => {
    const g = gate();

    const decision = await routeRequest({ text: "Take me to the Colosseum.", temporal: CONTEXT }, {
      backend: "functiongemma",
      developerBypass: forged as unknown as RouterDeveloperBypass,
    });

    expect(g.admit).not.toHaveBeenCalled();
    expect(proposeBy.functiongemma).not.toHaveBeenCalled();
    expect(decision.outcome).toBe("unavailable");
    expect(decision.diagnostics.transport.code).toBe(ROUTER_ERRORS.SESSION_NOT_READY);
  });
});

describe("a non-OK answer that carries proposed calls", () => {
  // Both adapters return no calls on a non-OK code, and `settle` relies on it. The
  // routing seam makes it hold for any adapter: these calls are never screened,
  // admitted or returned as an action.
  it.each([ROUTER_ERRORS.ENGINE_FAILED, ROUTER_ERRORS.MALFORMED_OUTPUT, ROUTER_ERRORS.TIMEOUT, null])(
    "drops the calls of a %p answer and settles it as the error it is",
    async (code) => {
      const g = gate();
      proposeBy.functiongemma.mockResolvedValue(
        proposal("functiongemma", { transport: { engine: "functiongemma-engine", code, routerPid: 4100 } }),
      );

      const decision = await ask();

      expect(decision.outcome).toBe("error");
      expect(decision.call).toBeNull();
      expect(decision.diagnostics.verdicts).toEqual([]);
      expect(g.settle).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code }));
    },
  );

  it("drops them on the developer bypass path too", async () => {
    proposeBy.functiongemma.mockResolvedValue(
      proposal("functiongemma", {
        transport: { engine: "functiongemma-engine", code: ROUTER_ERRORS.ENGINE_FAILED, routerPid: 4100 },
      }),
    );

    const decision = await routeRequest({ text: "Take me to the Colosseum.", temporal: CONTEXT }, {
      backend: "functiongemma",
      developerBypass: mintRouterDeveloperBypass("router-spike-screen"),
    });

    expect(decision.outcome).toBe("error");
    expect(decision.call).toBeNull();
  });

  it("passes the answer's host-control identity to the gate", async () => {
    const g = gate();
    const execution = {
      version: 1 as const,
      evidence: "service-observed" as const,
      instanceId: "instance-1",
      pid: 4100,
      initGeneration: 3,
      engine: "functiongemma-engine",
      modelPath: "/files/router/functiongemma/models/1/x.litertlm",
      modelLoaded: true,
      artifact: { sha256: "a".repeat(64), sizeBytes: 10 },
      initialized: true,
      systemPromptSha256: "b".repeat(64),
      toolSurfaceSha256: "c".repeat(64),
      sessionPrepared: true,
      retired: false,
    };
    proposeBy.functiongemma.mockResolvedValue(
      proposal("functiongemma", {
        transport: { engine: "functiongemma-engine", code: ROUTER_ERRORS.OK, routerPid: 4100, execution },
      }),
    );

    await ask();

    expect(g.settle).toHaveBeenCalledWith(expect.anything(), { code: ROUTER_ERRORS.OK, routerPid: 4100, execution });
  });
});
