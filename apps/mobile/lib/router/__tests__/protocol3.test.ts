// Protocol 3 at the seams: what `decide` does with a temporal context, what
// `routeRequest` refuses to send, and the one property the whole lane rests on —
//
//     the temporal context is CONTEXT, never evidence.
//
// THE FAILURE THIS FILE EXISTS TO PREVENT
//
// Protocol 3's context block contains digits: a four-digit year, two dates, a clock
// reading to the second, an offset. LODNARB's grounding screen decides whether a
// model-produced argument could have come from the user by looking for it in the
// user's own words — and `significantTokens` keeps digits at any length, because "7"
// is content in "flat 7".
//
// So if the context were ever folded into the text the screen searches, an invented
// `07:00`, an invented `2026-10-01` or an invented house number could be "grounded"
// by the system's own note. The guard would still pass every one of its tests and
// would have stopped guarding anything.
//
// The structural answer is that `text` and `temporal` are separate fields all the way
// down, and the HOST renders the block for the model. These tests pin that from both
// directions: the screen must not be reachable with a context in its haystack, and it
// must refuse an invented value on a request whose words carry no such number even
// when the request's context is full of them.

import { decide } from "../decide";
import { screenToolCallV2 } from "../grounding";
import { captureRouterTemporalContext } from "../temporal-context";
import { routeRequest } from "../route";
import { admitEverySession } from "./session-fixtures";
import { hostPresent } from "../host";
import { routerBackend } from "../backends";
import { ROUTER_ERRORS } from "../../router-spike/errors";
import type { RouterProposal, RouterTemporalContext, RouterToolCall } from "../types";

jest.mock("../host", () => ({ hostPresent: jest.fn(() => true) }));
jest.mock("../preference", () => ({
  getPreferredRouterBackend: jest.fn(async () => "needle3"),
}));
jest.mock("../backends", () => ({ routerBackend: jest.fn() }));

const mockHostPresent = hostPresent as jest.MockedFunction<typeof hostPresent>;
const mockRouterBackend = routerBackend as jest.MockedFunction<typeof routerBackend>;

/** 2026-09-24 is a Thursday, in whatever zone this machine is in. */
const CONTEXT = captureRouterTemporalContext(new Date(2026, 8, 24, 10, 0, 0));

function proposal(over: Partial<RouterProposal> = {}): RouterProposal {
  return {
    backend: "needle3",
    status: "proposed",
    calls: [],
    withheldCalls: [],
    reason: null,
    transport: { engine: "needle", code: "OK" },
    ...over,
  };
}

const call = (tool: string, parameters: Record<string, unknown> = {}): RouterToolCall => ({
  tool,
  parameters,
});

const propose = jest.fn<Promise<RouterProposal>, [unknown]>();

beforeEach(() => {
  // Downstream of the session gate; see session-fixtures.ts.
  admitEverySession();
  jest.clearAllMocks();
  mockHostPresent.mockReturnValue(true);
  mockRouterBackend.mockReturnValue({
    descriptor: {
      id: "needle3",
      label: "Needle 3",
      description: "",
      engine: "needle",
      artifactExtension: ".cact",
      runtimeVersion: null,
      manifestVersions: [1, 2],
      experimental: false,
      systemPrompt: null,
    },
    probe: async () => ({ available: true, reason: null }),
    propose,
  });
  propose.mockResolvedValue(proposal({ status: "no-call" }));
});

// ── the screen's haystack ───────────────────────────────────────────────────

describe("the temporal context is context, not evidence", () => {
  const WORDS = "Wake me up.";
  const INVENTED = call("set_alarm", { time: "07:00" });

  it("refuses an invented time on a request whose words carry no time", () => {
    // The spike's headline failure, unchanged by protocol 3: a fabricated 07:00 for
    // "Wake me up." On device it arrived at confidence 1.00 and was emitted.
    const verdict = screenToolCallV2(INVENTED, WORDS);
    expect(verdict.admitted).toBe(false);
    expect(verdict.refusal).toBe("ungrounded");
  });

  it("still refuses it when the request's context is full of digits", () => {
    // The context exists and is passed alongside. `decide` hands the SCREEN only
    // `text`, so a context with a year, two dates and a clock in it changes nothing
    // about what counts as evidence.
    const decision = decide(proposal({ calls: [INVENTED] }), WORDS, "en", undefined, CONTEXT);
    expect(decision.outcome).not.toBe("act");
    expect(decision.call).toBeNull();
    expect(decision.diagnostics.verdicts[0].refusal).toBe("ungrounded");
  });

  it("would be grounded if the context were folded into the words — which is why it is not", () => {
    // The negative control, and the reason the separation is structural rather than a
    // convention. Rendered exactly as the host renders it for the model, the block's
    // own digits ground the invented value: `07` appears in the offset, and a bare
    // `2026` or `10` would ground an invented date or a house number just as well.
    //
    // This assertion is a WARNING, not a requirement. If it ever starts failing
    // because a context stopped containing digits, delete it; if it starts failing
    // because the screen stopped matching digits, that is a separate decision. What
    // must never change is that nothing on the production path builds this string and
    // hands it to the screen.
    const rendered = `[Time context: Thursday 2026-09-24 10:00:07+02:00 Europe/Rome. Today: 2026-09-24. Tomorrow: 2026-09-25]\n${WORDS}`;
    const leaked = screenToolCallV2(call("navigate_to", { destination: "2026" }), rendered);
    expect(leaked.admitted).toBe(true);
  });

  it("passes the user's words to the backend and the context beside them", async () => {
    await routeRequest({ text: WORDS, temporal: CONTEXT }, { backend: "needle3" });
    expect(propose).toHaveBeenCalledWith({ text: WORDS, temporal: CONTEXT });
    const request = propose.mock.calls[0][0] as { text: string };
    expect(request.text).toBe(WORDS);
    expect(request.text).not.toMatch(/\d/);
  });
});

// ── decide, with a context ──────────────────────────────────────────────────

describe("decide runs LODNARB's temporal screen on the admitted call", () => {
  const TEXT = "Don't let me forget to call the vet Thursday at 3pm.";
  const RIGHT = call("set_reminder", { text: "call the vet", datetime: "2026-10-01T15:00:00" });
  const WRONG = call("set_reminder", { text: "call the vet", datetime: "2026-09-24T15:00:00" });

  it("acts on a call whose temporal value it re-derives, and records the agreement", () => {
    const decision = decide(proposal({ calls: [RIGHT] }), TEXT, "en", undefined, CONTEXT);
    expect(decision.outcome).toBe("act");
    expect(decision.call).toEqual(RIGHT);
    // Present even on agreement: an absent field would make "the two agreed"
    // indistinguishable from "the screen never ran".
    expect(decision.diagnostics.temporal).toMatchObject({ state: "agreed" });
  });

  it("refuses a call whose temporal value disagrees with its own reading", () => {
    const decision = decide(proposal({ calls: [WRONG] }), TEXT, "en", undefined, CONTEXT);
    expect(decision.outcome).toBe("ask");
    expect(decision.call).toBeNull();
    expect(decision.diagnostics.verdicts[0].refusal).toBe("temporal");
    expect(decision.diagnostics.verdicts[0].admitted).toBe(false);
    expect(decision.reason).toMatch(/datetime/);
    expect(decision.diagnostics.temporal).toMatchObject({ state: "disagreed" });
  });

  it("refuses with a clarify verdict when its own rules say the hour is two-way", () => {
    const decision = decide(
      proposal({ calls: [call("set_alarm", { time: "04:00" })] }),
      "I need an alarm tomorrow at four.",
      "en",
      undefined,
      CONTEXT,
    );
    expect(decision.outcome).toBe("ask");
    expect(decision.diagnostics.temporal).toMatchObject({
      state: "clarify",
      reason: "ambiguous-meridiem",
    });
  });

  it("runs no temporal screen, and records none, when no context is given", () => {
    // The shape every pre-existing outcome test relies on. Production cannot reach it:
    // `RouterRequest.temporal` is required and `routeRequest` refuses a bad one.
    const decision = decide(proposal({ calls: [WRONG] }), TEXT);
    expect(decision.outcome).toBe("act");
    expect(decision.diagnostics.temporal).toBeNull();
  });

  it("does not screen a call the grounding screen already refused", () => {
    // Ordered so the stronger finding is the reported one. A fabricated argument is a
    // more basic problem than one that is merely resolved differently, and burying it
    // under a temporal note would send a reader to the wrong place.
    const decision = decide(
      proposal({ calls: [call("set_alarm", { time: "07:00" })] }),
      "Wake me up.",
      "en",
      undefined,
      CONTEXT,
    );
    expect(decision.diagnostics.verdicts[0].refusal).toBe("ungrounded");
    expect(decision.diagnostics.temporal).toBeNull();
  });

  it("leaves a non-scheduling tool alone", () => {
    const decision = decide(
      proposal({ calls: [call("navigate_to", { destination: "the station" })] }),
      "Take me to the station.",
      "en",
      undefined,
      CONTEXT,
    );
    expect(decision.outcome).toBe("act");
    expect(decision.diagnostics.temporal).toMatchObject({ state: "not-temporal" });
  });
});

// ── routeRequest, before any IPC ────────────────────────────────────────────

describe("an unusable request is refused before anything runs", () => {
  const bad: [string, RouterTemporalContext][] = [
    ["a naive reference time", { referenceTime: "2026-09-24T10:00:00", timeZone: "Europe/Rome" }],
    ["no seconds", { referenceTime: "2026-09-24T10:00+02:00", timeZone: "Europe/Rome" }],
    ["an abbreviation for a zone", { referenceTime: "2026-09-24T10:00:00+02:00", timeZone: "CEST" }],
    ["a bare offset for a zone", { referenceTime: "2026-09-24T10:00:00+02:00", timeZone: "+02:00" }],
    [
      "an offset the zone was not at",
      { referenceTime: "2026-09-24T10:00:00+05:00", timeZone: "Europe/Rome" },
    ],
  ];

  it.each(bad)("refuses %s with ERR_INVALID_REQUEST and no IPC", async (_label, temporal) => {
    const decision = await routeRequest({ text: "Set a timer.", temporal }, { backend: "needle3" });
    expect(decision.outcome).toBe("error");
    expect(decision.diagnostics.transport.code).toBe(ROUTER_ERRORS.INVALID_REQUEST);
    // Nothing was sent. The answer needed no engine, so no engine was asked.
    expect(propose).not.toHaveBeenCalled();
  });

  it("does not report an unusable request as an unsupported engine or an engine fault", async () => {
    // Both would send a reader somewhere innocent: one to the build configuration,
    // the other to a runtime log for a run that never happened.
    const decision = await routeRequest(
      { text: "Set a timer.", temporal: { referenceTime: "nonsense", timeZone: "Europe/Rome" } },
      { backend: "needle3" },
    );
    expect(decision.diagnostics.transport.code).not.toBe(ROUTER_ERRORS.ENGINE_UNSUPPORTED);
    expect(decision.diagnostics.transport.code).not.toBe(ROUTER_ERRORS.ENGINE_FAILED);
    expect(decision.diagnostics.transport.code).not.toBe(ROUTER_ERRORS.MALFORMED_OUTPUT);
    expect(decision.diagnostics.transport.code).not.toBe(ROUTER_ERRORS.OK);
    // And it is an `error`, not `unavailable`: nothing is wrong with this backend.
    expect(decision.outcome).toBe("error");
  });

  it("sends a well-formed context through untouched", async () => {
    const decision = await routeRequest(
      { text: "Set a timer.", temporal: CONTEXT },
      { backend: "needle3" },
    );
    expect(propose).toHaveBeenCalledWith({ text: "Set a timer.", temporal: CONTEXT });
    expect(decision.diagnostics.transport.code).not.toBe(ROUTER_ERRORS.INVALID_REQUEST);
  });

  it("still answers `unavailable` when the build has no host, without validating anything", async () => {
    // Order matters: a build that cannot route must pay no validation, no database
    // read and no promise per message.
    mockHostPresent.mockReturnValue(false);
    const decision = await routeRequest(
      { text: "Set a timer.", temporal: { referenceTime: "nonsense", timeZone: "nope" } },
      { backend: "needle3" },
    );
    expect(decision.outcome).toBe("unavailable");
  });
});
