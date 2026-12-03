// The two failures a host must be able to report, and what LODNARB does with them.
//
// WHY THIS FILE EXISTS
//
// `ERR_ENGINE_FAILED` (the engine was loaded and the run failed) and
// `ERR_MALFORMED_OUTPUT` (the run succeeded and its output could not be read as a
// routing result) are both easy to lose, and they are lost in two different
// directions:
//
//   - collapsed into `OK` with an empty `decision.calls`, which is the shape of a
//     SUCCESSFUL classification of conversation. Downstream, both escalate to the
//     model and the user sees no difference — which is exactly why the collapse is
//     tempting and exactly why it is wrong. A crashed engine and an engine that
//     decided there was nothing to do are one row apart in a diagnostics screen
//     and worlds apart in a bug report, and after the fact nothing can separate
//     them again.
//   - collapsed into `ERR_ENGINE_UNSUPPORTED`, which asserts a compile-time fact
//     about what this build hosts. A runtime fault reported that way sends a
//     reader to the build configuration for a problem that is not there.
//
// So the assertions come in pairs: the failure is an `error`, AND it is not the
// thing it would have been collapsed into. A test that only asserted the first
// would keep passing through exactly the regression this guards.
//
// Both adapters are exercised, because the property is about the CONTRACT rather
// than about either engine: a host reports these codes, and neither adapter may
// treat one as a routing answer.

import { ROUTER_ERRORS } from "../../router-spike/errors";
import { completeRouter, isRouterAvailable, routerStatus } from "../../native/router-spike";
import { needle3Backend } from "../backends/needle3";
import { functionGemmaBackend } from "../backends/functiongemma";
import { decide } from "../decide";
import type { RouterBackend } from "../types";

jest.mock("../../native/router-spike", () => ({
  isRouterAvailable: jest.fn(() => true),
  routerStatus: jest.fn(),
  completeRouter: jest.fn(),
}));

const mockAvailable = isRouterAvailable as jest.MockedFunction<typeof isRouterAvailable>;
const mockStatus = routerStatus as jest.MockedFunction<typeof routerStatus>;
const mockComplete = completeRouter as jest.MockedFunction<typeof completeRouter>;

/** A host that runs both engines, so `probe()` passes and `propose()` is reached. */
function hostRunsEverything() {
  mockAvailable.mockReturnValue(true);
  mockStatus.mockResolvedValue({
    hostedEngines: ["needle", "functiongemma"],
    engine: null,
    protocolVersion: 2,
  } as never);
}

/** What the host put on the wire for this call. */
function hostReplies(envelope: Record<string, unknown>) {
  mockComplete.mockResolvedValue(envelope as never);
}

const BACKENDS: Array<[string, RouterBackend, string]> = [
  ["needle3", needle3Backend, "needle"],
  ["functiongemma", functionGemmaBackend, "functiongemma"],
];

/** The request text is a real action, so nothing here passes because it was chat. */
const TEXT = "Set a timer for 20 minutes.";

/**
 * Router protocol 3's frozen context. Any valid one does: none of the assertions
 * below turn on the instant, and a request without one is a type error, which is
 * the point — a caller cannot forget it.
 */
const CONTEXT = { referenceTime: "2026-09-16T09:00:00+02:00", timeZone: "Europe/Rome" };

beforeEach(() => {
  jest.clearAllMocks();
  hostRunsEverything();
});

describe("the codes this build speaks", () => {
  it("carries both names verbatim, as the host sends them", () => {
    // The names are the contract. A rename here is a wire break, and it would
    // otherwise be invisible until a host answered with a code nothing matched.
    expect(ROUTER_ERRORS.ENGINE_FAILED).toBe("ERR_ENGINE_FAILED");
    expect(ROUTER_ERRORS.MALFORMED_OUTPUT).toBe("ERR_MALFORMED_OUTPUT");
  });

  it("keeps them distinct from each other and from the unsupported-engine code", () => {
    const codes = [
      ROUTER_ERRORS.ENGINE_FAILED,
      ROUTER_ERRORS.MALFORMED_OUTPUT,
      ROUTER_ERRORS.ENGINE_UNSUPPORTED,
      ROUTER_ERRORS.OK,
    ];
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("has a developer line for each, so a code never renders as bare shouting", () => {
    const { explain } = jest.requireActual("../../router-spike/errors");
    expect(explain(ROUTER_ERRORS.ENGINE_FAILED)).toBeTruthy();
    expect(explain(ROUTER_ERRORS.MALFORMED_OUTPUT)).toBeTruthy();
  });
});

describe.each(BACKENDS)("%s: a host failure is an error, never a routing answer", (
  id,
  backend,
  engine,
) => {
  it.each([ROUTER_ERRORS.ENGINE_FAILED, ROUTER_ERRORS.MALFORMED_OUTPUT])(
    "reports %s as an error proposal with no calls",
    async (code) => {
      hostReplies({ code, engine, error: "the host said what went wrong", nativeMs: 41 });

      const proposal = await backend.propose({ text: TEXT, temporal: CONTEXT });

      expect(proposal.status).toBe("error");
      expect(proposal.calls).toEqual([]);
      expect(proposal.withheldCalls).toEqual([]);
      // Not null: a lane whose only visible record today is a __DEV__ log line
      // must at least say which failure it was.
      expect(proposal.reason).toBeTruthy();
    },
  );

  it.each([ROUTER_ERRORS.ENGINE_FAILED, ROUTER_ERRORS.MALFORMED_OUTPUT])(
    "preserves %s in transport, rather than flattening it to one failure code",
    async (code) => {
      hostReplies({ code, engine, error: "…" });
      const proposal = await backend.propose({ text: TEXT, temporal: CONTEXT });
      expect(proposal.transport.code).toBe(code);
      // The engine that ran is echoed and kept, so a diagnostics row can say which
      // engine failed rather than which one was selected.
      expect(proposal.transport.engine).toBe(engine);
    },
  );

  it.each([ROUTER_ERRORS.ENGINE_FAILED, ROUTER_ERRORS.MALFORMED_OUTPUT])(
    "turns %s into outcome `error`, not `chat`",
    async (code) => {
      hostReplies({ code, engine, error: "…" });
      const decision = decide(await backend.propose({ text: TEXT, temporal: CONTEXT }), TEXT);

      expect(decision.outcome).toBe("error");
      expect(decision.call).toBeNull();
      // `chat` is what a successful no-call classification produces. If either
      // failure ever lands there, the lane has started reporting a fault as an
      // answer — and `error` and `chat` are the two outcomes that look identical
      // from the orchestrator, which escalates both.
      expect(decision.outcome).not.toBe("chat");
      expect(decision.outcome).not.toBe("unavailable");
    },
  );

  it("does not report an engine fault as an unsupported engine", async () => {
    hostReplies({ code: ROUTER_ERRORS.ENGINE_FAILED, engine, error: "runtime threw" });
    const decision = decide(await backend.propose({ text: TEXT, temporal: CONTEXT }), TEXT);
    expect(decision.diagnostics.transport.code).not.toBe(ROUTER_ERRORS.ENGINE_UNSUPPORTED);
  });
});

describe("the contrast that makes the codes worth having", () => {
  // Without these, "everything becomes an error" would satisfy every assertion
  // above. A successful classification of conversation must still be `chat`.

  it("a normalizing host answering OK with no calls is chat, not an error", async () => {
    hostReplies({ code: ROUTER_ERRORS.OK, engine: "functiongemma", decision: { calls: [] } });
    const decision = decide(await functionGemmaBackend.propose({ text: TEXT, temporal: CONTEXT }), TEXT);
    expect(decision.outcome).toBe("chat");
    expect(decision.reason).toBeNull();
  });

  it("a normalizing host answering OK with a grounded call still acts", async () => {
    hostReplies({
      code: ROUTER_ERRORS.OK,
      engine: "functiongemma",
      decision: { calls: [{ tool: "set_timer", parameters: { minutes: 20 } }] },
    });
    const decision = decide(await functionGemmaBackend.propose({ text: TEXT, temporal: CONTEXT }), TEXT);
    expect(decision.outcome).toBe("act");
    expect(decision.call).toEqual({ tool: "set_timer", parameters: { minutes: 20 } });
  });

  it("an unreadable decision under OK is still an error, from this side", async () => {
    // The host did not report the malformation, so LODNARB's reader found it. Same
    // conclusion, reached one layer later — which is why the code exists at all:
    // a host that knows its own output failed to parse should say so rather than
    // leave it to be inferred.
    hostReplies({ code: ROUTER_ERRORS.OK, engine: "functiongemma", decision: "not an object" });
    const decision = decide(await functionGemmaBackend.propose({ text: TEXT, temporal: CONTEXT }), TEXT);
    expect(decision.outcome).toBe("error");
  });
});

describe("the documented compatibility exception", () => {
  it("reports unparseable raw output under the same code the wire uses", async () => {
    // Needle returns `raw` and this side parses it. When that parse fails, the
    // reported code is ERR_MALFORMED_OUTPUT — the same name a normalizing host
    // sends — so one code covers the finding wherever it was made.
    hostReplies({ code: ROUTER_ERRORS.OK, engine: "needle", raw: "{not json" });

    const proposal = await needle3Backend.propose({ text: TEXT, temporal: CONTEXT });

    expect(proposal.status).toBe("error");
    expect(proposal.transport.code).toBe(ROUTER_ERRORS.MALFORMED_OUTPUT);
    // The bytes are kept here even unasked: this is the one case where there is no
    // other record of them.
    expect(proposal.raw).toBe("{not json");
  });
});

describe.each(BACKENDS)("%s: the engine is only ever what the host reported", (
  id,
  backend,
  engine,
) => {
  it("keeps a host-reported engine and its timings on success", async () => {
    hostReplies(
      id === "needle3"
        ? { code: ROUTER_ERRORS.OK, engine, raw: '{"function_calls":[]}', roundTripMs: 90, nativeMs: 61, queuedMs: 3 }
        : { code: ROUTER_ERRORS.OK, engine, decision: { calls: [] }, roundTripMs: 90, nativeMs: 61, queuedMs: 3 },
    );
    const decision = decide(await backend.propose({ text: TEXT, temporal: CONTEXT }), TEXT);
    expect(decision.diagnostics.engine).toBe(engine);
    expect(decision.diagnostics.transport).toMatchObject({ roundTripMs: 90, nativeMs: 61, queuedMs: 3 });
  });

  it("names no engine for ERR_SERVICE_UNAVAILABLE, which never reached a host", async () => {
    // What lib/native/router-spike.ts makes of the native "router is not bound" rejection.
    hostReplies({ code: ROUTER_ERRORS.SERVICE_UNAVAILABLE, error: "router is not bound" });

    const proposal = await backend.propose({ text: TEXT, temporal: CONTEXT });
    const decision = decide(proposal, TEXT);

    expect(proposal.transport.engine).toBeNull();
    expect(decision.diagnostics.engine).toBeNull();
    // The selection survives on its own field.
    expect(decision.backend).toBe(id);
    // Status, outcome and missing timings are unchanged.
    expect(proposal.status).toBe("error");
    expect(proposal.transport.code).toBe(ROUTER_ERRORS.SERVICE_UNAVAILABLE);
    expect(decision.outcome).toBe("error");
    expect(proposal.transport.roundTripMs).toBeUndefined();
    expect(proposal.transport.nativeMs).toBeUndefined();
    expect(proposal.transport.queuedMs).toBeUndefined();
  });

  it("names no engine for a host error that omitted one", async () => {
    hostReplies({ code: ROUTER_ERRORS.ENGINE_FAILED, error: "runtime threw" });
    const proposal = await backend.propose({ text: TEXT, temporal: CONTEXT });
    expect(proposal.transport.engine).toBeNull();
    expect(proposal.transport.code).toBe(ROUTER_ERRORS.ENGINE_FAILED);
  });

  it("names no engine when probe refuses before any call", async () => {
    mockAvailable.mockReturnValue(false);
    const proposal = await backend.propose({ text: TEXT, temporal: CONTEXT });
    expect(proposal.status).toBe("unavailable");
    expect(proposal.transport.engine).toBeNull();
    expect(mockComplete).not.toHaveBeenCalled();
  });
});
