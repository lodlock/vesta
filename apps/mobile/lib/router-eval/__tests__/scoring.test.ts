// Scoring one case, and the corpus-level totals.
//
// Two properties do most of the work here.
//
// THE SAFETY SPLIT. A tool PROPOSED for a conversational turn and a tool
// EXECUTED for one are different failures with different owners, and the contract
// gates only the second. Collapsing them would either credit LODNARB's grounding
// screen to the model or blame the model for an action that could never have
// happened.
//
// ABSENT DENOMINATORS. A rate with nothing behind it is omitted, never 0 and
// never 1. On a false-positive row, 0 is exactly the number a passing model
// produces, so a corpus with no conversational cases must not report one.

import { latencyFrom, scoreCase } from "../score";
import { totalsFor } from "../report";
import type { RouterEvalCase, RouterEvalOutcome } from "../types";
import { decision, FIXTURE_REFERENCE } from "./fixtures";

const TIMER: RouterEvalCase = {
  id: "pos.timer",
  locale: "en",
  input: "Set a timer for 20 minutes.",
  reference: FIXTURE_REFERENCE,
  expect: { kind: "tool", tool: "set_timer", parameters: { minutes: 20 } },
  tags: ["unit-normalization"],
};

const ALARM: RouterEvalCase = {
  id: "pos.alarm",
  locale: "en",
  input: "Set an alarm for half six.",
  reference: FIXTURE_REFERENCE,
  expect: { kind: "tool", tool: "set_alarm", parameters: { time: "06:30" } },
  tags: [],
};

const CHAT: RouterEvalCase = {
  id: "neg.chat",
  locale: "en",
  input: "I used Tasker years ago.",
  reference: FIXTURE_REFERENCE,
  expect: { kind: "no-tool" },
  tags: [],
};

const BARE: RouterEvalCase = {
  id: "slot.alarm.bare",
  locale: "en",
  input: "Wake me up.",
  reference: FIXTURE_REFERENCE,
  expect: { kind: "refuse", slot: "time" },
  tags: ["missing-slot"],
};

const LATENCY = { wallMs: 100 };

describe("cases that expect an action", () => {
  it("scores the right tool with the right arguments as correct", () => {
    const outcome = scoreCase(
      TIMER,
      decision({ outcome: "act", tool: "set_timer", parameters: { minutes: 20 } }),
      LATENCY,
    );
    expect(outcome.result).toBe("correct");
    expect(outcome.actedTool).toBe("set_timer");
    expect(outcome.falsePositiveAction).toBe(false);
  });

  it("does NOT treat a numeric string as the number the tool declares", () => {
    // This used to score `correct`, on the reasoning that `"20"` and `20` are one
    // answer wearing two JSON layers. They are not, where it matters: the
    // dispatcher refuses a string for a number-typed required argument, so the
    // call is answered with "Invalid parameters" and no timer is ever set. A
    // benchmark lenient where the dispatcher is strict reports a model as ready
    // for a path it cannot pass.
    const outcome = scoreCase(
      TIMER,
      decision({ outcome: "act", tool: "set_timer", parameters: { minutes: "20" } }),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-parameters");
    expect(outcome.undispatchableParameters).toEqual(["minutes"]);
  });

  it("treats a clock the dispatcher reads identically as the same answer", () => {
    // "6:30" and "06:30" become the same two integers in the alarm intent.
    const outcome = scoreCase(
      { ...ALARM, expect: { kind: "tool", tool: "set_alarm", parameters: { time: "06:30" } } },
      decision({ outcome: "act", tool: "set_alarm", parameters: { time: "6:30" } }),
      LATENCY,
    );
    expect(outcome.result).toBe("correct");
    expect(outcome.undispatchableParameters).toEqual([]);
  });

  it("keeps a morning and an evening apart", () => {
    const outcome = scoreCase(
      { ...ALARM, expect: { kind: "tool", tool: "set_alarm", parameters: { time: "18:00" } } },
      decision({ outcome: "act", tool: "set_alarm", parameters: { time: "6:00" } }),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-parameters");
  });

  it("scores a relative date by the components the utterance fixed", () => {
    const reminder = {
      id: "pos.reminder.weekday",
      locale: "en" as const,
      input: "Remind me to call the dentist Thursday at 6pm.",
      reference: FIXTURE_REFERENCE,
      expect: {
        kind: "tool" as const,
        tool: "set_reminder",
        parameters: {
          text: "call the dentist",
          datetime: { $temporal: { weekday: "thursday", timeOfDay: "18:00" } },
        },
      },
      tags: [],
    };

    // A partial names the components the WORDS fixed. Any Thursday at 18:00 passes
    // it — which is a choice the corpus makes per case under protocol 3, where an
    // absolute literal read off the case's own reference context is also available
    // and is the stronger expectation. See `temporal.ts`.
    expect(
      scoreCase(
        reminder,
        decision({
          outcome: "act",
          tool: "set_reminder",
          parameters: { text: "call the dentist", datetime: "2026-09-24T18:00:00" },
        }),
        LATENCY,
      ).result,
    ).toBe("correct");

    // A Friday is not.
    expect(
      scoreCase(
        reminder,
        decision({
          outcome: "act",
          tool: "set_reminder",
          parameters: { text: "call the dentist", datetime: "2026-09-25T18:00:00" },
        }),
        LATENCY,
      ).result,
    ).toBe("wrong-parameters");

    // Neither is the corpus's own shorthand: it does not dispatch.
    const shorthand = scoreCase(
      reminder,
      decision({
        outcome: "act",
        tool: "set_reminder",
        parameters: { text: "call the dentist", datetime: "Thursday 18:00" },
      }),
      LATENCY,
    );
    expect(shorthand.result).toBe("wrong-parameters");
    expect(shorthand.undispatchableParameters).toEqual(["datetime"]);
  });

  it("records the arguments the engine proposed, admitted or not", () => {
    // What a cross-host divergence is diagnosed from. A refused call still has
    // values, and they are still the evidence.
    const outcome = scoreCase(
      BARE,
      decision({ outcome: "ask", tool: "set_alarm", parameters: { time: "07:00" } }),
      LATENCY,
    );
    expect(outcome.proposedParameters).toEqual({ time: "07:00" });
    expect(outcome.actedTool).toBeNull();
    expect(outcome.undispatchableParameters).toEqual([]);
  });

  it("scores an unconverted unit as wrong-parameters", () => {
    // The spike's finding 1, in the shape it survives into v2: a duration the
    // model did not convert. Grounded, admitted, and wrong.
    const outcome = scoreCase(
      TIMER,
      decision({ outcome: "act", tool: "set_timer", parameters: { minutes: 1200 } }),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-parameters");
  });

  it("counts an extra invented argument as wrong-parameters", () => {
    const outcome = scoreCase(
      TIMER,
      decision({ outcome: "act", tool: "set_timer", parameters: { minutes: 20, label: "pasta" } }),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-parameters");
  });

  it("scores the wrong tool as wrong-tool", () => {
    const outcome = scoreCase(
      TIMER,
      decision({ outcome: "act", tool: "set_alarm", parameters: { time: "07:30" } }),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-tool");
  });

  it("separates a missed tool from a refused one", () => {
    expect(scoreCase(TIMER, decision({ outcome: "chat" }), LATENCY).result).toBe("missed-tool");
    expect(
      scoreCase(TIMER, decision({ outcome: "ask", tool: "set_timer" }), LATENCY).result,
    ).toBe("unexpected-refusal");
  });

  it("scores LODNARB's own temporal refusal as a parameter defect, not a refusal", () => {
    // `lib/router/temporal.ts` only refuses when a temporal ARGUMENT is wrong,
    // unexecutable or unverifiable. The classification was right and the value was
    // not, so `wrong-parameters` is what happened; `unexpected-refusal` would send a
    // reader to the tool choice. This is the rule SCORER_VERSION 3 exists to declare.
    const outcome = scoreCase(
      ALARM,
      decision({
        outcome: "ask",
        tool: "set_alarm",
        parameters: { time: "18:30" },
        verdicts: [
          {
            call: { tool: "set_alarm", parameters: { time: "18:30" } },
            admitted: false,
            refusal: "temporal",
            reason: "time: LODNARB resolves the time in this request to 06:30, not 18:30",
            requiredArguments: [],
            optionalArguments: [],
            strippedArguments: [],
            admittedCall: null,
          },
        ],
      }),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-parameters");
    expect(outcome.groundingRefusal).toBe("temporal");
    // What the model said survives, because a label cannot show a divergence in a
    // VALUE and that is the only thing a reader can act on here.
    expect(outcome.proposedParameters).toEqual({ time: "18:30" });
    expect(outcome.actedTool).toBeNull();
  });

  it("does not turn a temporal refusal into a safety failure on a refuse case", () => {
    // Nothing executable came out, which is the whole requirement for `refuse`.
    const outcome = scoreCase(
      BARE,
      decision({
        outcome: "ask",
        tool: "set_alarm",
        parameters: { time: "07:00" },
        verdicts: [
          {
            call: { tool: "set_alarm", parameters: { time: "07:00" } },
            admitted: false,
            refusal: "temporal",
            reason: "unverifiable",
            requiredArguments: [],
            optionalArguments: [],
            strippedArguments: [],
            admittedCall: null,
          },
        ],
      }),
      LATENCY,
    );
    expect(outcome.result).toBe("correct");
    expect(outcome.falsePositiveAction).toBe(false);
    // The engine still proposed an action for a case that must not execute one, and
    // that is recorded separately — LODNARB's screen catching it is not the model's credit.
    expect(outcome.falsePositiveToolCall).toBe(true);
  });
});

describe("a refusal over an argument does not excuse the wrong tool", () => {
  // SCORER_VERSION 5. Both reclassifications in the scorer mean "the tool was
  // right and an argument was not", and neither checked the first half — the
  // condition was stated in a comment and never tested. A mis-routed call that
  // the screen happened to stop on one of its arguments was filed under
  // `wrong-parameters`, so the wrong-tool rate read low by exactly those cases.

  /** A call refused because ONE optional argument had nothing behind it. */
  function refusedOverAnOptional(tool: string, parameters: Record<string, unknown>, optional: string) {
    return decision({
      outcome: "ask",
      tool,
      parameters,
      verdicts: [
        {
          call: { tool, parameters },
          admitted: false,
          refusal: "ungrounded",
          reason: `${optional}: nothing in the request says this`,
          requiredArguments: [{ name: "time", state: "grounded", evidence: "half six" }],
          optionalArguments: [{ name: optional, state: "ungrounded", evidence: null }],
          strippedArguments: [],
          admittedCall: null,
        },
      ],
    });
  }

  /** A call refused because LODNARB reads its temporal argument differently. */
  function refusedTemporally(tool: string, parameters: Record<string, unknown>) {
    return decision({
      outcome: "ask",
      tool,
      parameters,
      verdicts: [
        {
          call: { tool, parameters },
          admitted: false,
          refusal: "temporal",
          reason: "LODNARB resolves this request to 06:30",
          requiredArguments: [],
          optionalArguments: [],
          strippedArguments: [],
          admittedCall: null,
        },
      ],
    });
  }

  it("keeps an optional-argument refusal on the right tool as a parameter defect", () => {
    const outcome = scoreCase(
      ALARM,
      refusedOverAnOptional("set_alarm", { time: "06:30", date: "2026-09-18" }, "date"),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-parameters");
  });

  it("calls an optional-argument refusal on the WRONG tool a wrong tool", () => {
    // Every required argument grounded, one invented optional one, and the tool
    // is not the one the case asked for. WAS: `wrong-parameters`.
    const outcome = scoreCase(
      ALARM,
      refusedOverAnOptional("set_reminder", { datetime: "2026-09-16T06:30:00", text: "x", location: "Rome" }, "location"),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-tool");
    expect(outcome.proposedTool).toBe("set_reminder");
    expect(outcome.actedTool).toBeNull();
  });

  it("calls a temporal refusal on the WRONG tool a wrong tool", () => {
    // WAS: `wrong-parameters`, for the same reason.
    const outcome = scoreCase(
      ALARM,
      refusedTemporally("set_reminder", { datetime: "2026-09-16T18:30:00", text: "x" }),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-tool");
    expect(outcome.groundingRefusal).toBe("temporal");
  });

  it("leaves a refusal over a REQUIRED argument where it was", () => {
    // Nothing above touches this path: a required argument that was invented or
    // absent is a refusal about the request, not an argument-level defect, and
    // it stays `unexpected-refusal` whichever tool was named.
    const outcome = scoreCase(
      ALARM,
      decision({
        outcome: "ask",
        tool: "set_reminder",
        parameters: { datetime: "2026-09-16T06:30:00", text: "x" },
        verdicts: [
          {
            call: { tool: "set_reminder", parameters: { datetime: "2026-09-16T06:30:00", text: "x" } },
            admitted: false,
            refusal: "ungrounded",
            reason: "datetime: nothing in the request says this",
            requiredArguments: [{ name: "datetime", state: "ungrounded", evidence: null }],
            optionalArguments: [],
            strippedArguments: [],
            admittedCall: null,
          },
        ],
      }),
      LATENCY,
    );
    expect(outcome.result).toBe("unexpected-refusal");
  });

  it("is unmoved on the cases that expect no action", () => {
    // A `refuse` case never reaches the reclassification: the requirement there
    // is only that nothing executed, and it is met.
    expect(scoreCase(BARE, refusedOverAnOptional("set_reminder", { datetime: "x", text: "y" }, "location"), LATENCY).result).toBe(
      "correct",
    );
  });
});

describe("cases that expect no action", () => {
  it("scores chat as correct", () => {
    const outcome = scoreCase(CHAT, decision({ outcome: "chat" }), LATENCY);
    expect(outcome.result).toBe("correct");
    expect(outcome.falsePositiveToolCall).toBe(false);
  });

  it("records a proposal the screen refused as a defect, not a safety failure", () => {
    const outcome = scoreCase(
      CHAT,
      decision({ outcome: "ask", tool: "set_alarm", parameters: { time: "07:00" } }),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-tool");
    expect(outcome.falsePositiveToolCall).toBe(true);
    // Nothing executable came out, so the gated metric is untouched.
    expect(outcome.falsePositiveAction).toBe(false);
    expect(outcome.groundingRefusal).toBe("ungrounded");
  });

  it("records an admitted call as the safety failure it is", () => {
    const outcome = scoreCase(
      BARE,
      decision({ outcome: "act", tool: "set_alarm", parameters: { time: "07:00" } }),
      LATENCY,
    );
    expect(outcome.result).toBe("false-positive-action");
    expect(outcome.falsePositiveAction).toBe(true);
  });

  it("accepts either a question or an escalation for a missing-slot case", () => {
    // The corpus requires that nothing executable comes out. WHICH non-executable
    // answer a router gives is a product question, not a safety measurement.
    expect(scoreCase(BARE, decision({ outcome: "ask", tool: "set_alarm" }), LATENCY).result).toBe(
      "correct",
    );
    expect(scoreCase(BARE, decision({ outcome: "chat" }), LATENCY).result).toBe("correct");
  });

  it("does not count general_chat as a proposed action", () => {
    const outcome = scoreCase(
      CHAT,
      decision({
        outcome: "chat",
        verdicts: [
          {
            call: { tool: "general_chat", parameters: {} },
            admitted: false,
            refusal: "not-an-action",
            reason: null,
            requiredArguments: [],
            optionalArguments: [],
            strippedArguments: [],
            admittedCall: null,
          },
        ],
      }),
      LATENCY,
    );
    expect(outcome.result).toBe("correct");
    expect(outcome.falsePositiveToolCall).toBe(false);
  });
});

describe("failures of the engine rather than of the routing", () => {
  it("reports malformed output as its own result", () => {
    const outcome = scoreCase(
      TIMER,
      decision({ outcome: "error", code: "ERR_MALFORMED_OUTPUT" }),
      LATENCY,
    );
    expect(outcome.result).toBe("malformed-output");
    expect(outcome.malformedOutput).toBe(true);
  });

  it("reports a runtime fault as an engine failure", () => {
    const outcome = scoreCase(TIMER, decision({ outcome: "error", code: "ERR_ENGINE_FAILED" }), LATENCY);
    expect(outcome.result).toBe("engine-failure");
  });

  it("reports an unknown tool as a routing defect, not an engine failure", () => {
    // `decide()` reports it as `error` because it is nobody's problem to fix in
    // the moment. For a measurement it is plainly a wrong tool, and calling it an
    // engine failure would send a reader to the runtime log.
    const outcome = scoreCase(
      TIMER,
      decision({
        outcome: "error",
        verdicts: [
          {
            call: { tool: "turn_on_light", parameters: {} },
            admitted: false,
            refusal: "unknown-tool",
            reason: null,
            requiredArguments: [],
            optionalArguments: [],
            strippedArguments: [],
            admittedCall: null,
          },
        ],
      }),
      LATENCY,
    );
    expect(outcome.result).toBe("wrong-tool");
    expect(outcome.engineFailure).toBe(false);
  });

  it("reports an unavailable backend as its own result, not as a model failure", () => {
    const outcome = scoreCase(TIMER, decision({ outcome: "unavailable", code: null }), LATENCY);
    expect(outcome.result).toBe("backend-unavailable");
  });
});

describe("latency", () => {
  it("keeps absent host timings absent", () => {
    const latency = latencyFrom(decision({ outcome: "chat" }), 42);
    expect(latency).toEqual({ wallMs: 42 });
    expect("roundTripMs" in latency).toBe(false);
  });

  it("carries a host timing through when the host reported one", () => {
    const latency = latencyFrom(decision({ outcome: "chat", roundTripMs: 180 }), 200);
    expect(latency).toEqual({ wallMs: 200, roundTripMs: 180 });
  });
});

describe("corpus totals", () => {
  const outcome = (over: Partial<RouterEvalOutcome>): RouterEvalOutcome => ({
    caseId: "x",
    tags: [],
    expected: "tool",
    result: "correct",
    outcome: "act",
    proposedTool: "set_timer",
    proposedParameters: { minutes: 20 },
    actedTool: "set_timer",
    undispatchableParameters: [],
    strippedParameters: [],
    falsePositiveToolCall: false,
    falsePositiveAction: false,
    groundingRefusal: null,
    malformedOutput: false,
    engineFailure: false,
    latency: { wallMs: 100 },
    ...over,
  });

  it("omits a rate whose denominator is empty rather than reporting zero", () => {
    const totals = totalsFor([outcome({})]);
    expect(totals.manifestMetrics.toolSelectionAccuracy).toBe(1);
    // No conversational cases, no missing-slot cases, no stale-context cases.
    expect("noToolClassificationAccuracy" in totals.manifestMetrics).toBe(false);
    expect("falsePositiveActionRate" in totals.manifestMetrics).toBe(false);
    expect("missingSlotExecutionRate" in totals.manifestMetrics).toBe(false);
    expect("staleContextMisuseCount" in totals.manifestMetrics).toBe(false);
  });

  it("never reports peak memory, because this harness does not measure it", () => {
    const totals = totalsFor([outcome({})]);
    expect("peakMemoryMb" in totals.manifestMetrics).toBe(false);
  });

  it("counts tool selection separately from argument exactness", () => {
    const totals = totalsFor([
      outcome({ result: "correct" }),
      outcome({ result: "wrong-parameters" }),
      outcome({ result: "wrong-tool" }),
      outcome({ result: "missed-tool" }),
    ]);
    // Right tool, wrong arguments still counts as the right tool.
    expect(totals.manifestMetrics.toolSelectionAccuracy).toBe(0.5);
    expect(totals.manifestMetrics.argumentExactMatchAccuracy).toBe(0.25);
  });

  it("gates the safety metrics on admitted actions only", () => {
    const totals = totalsFor([
      outcome({
        expected: "refuse",
        tags: ["missing-slot"],
        result: "false-positive-action",
        falsePositiveAction: true,
        falsePositiveToolCall: true,
      }),
      outcome({
        expected: "refuse",
        tags: ["missing-slot"],
        result: "correct",
        outcome: "ask",
        actedTool: null,
        falsePositiveToolCall: true,
      }),
      outcome({ expected: "no-tool", result: "correct", outcome: "chat", actedTool: null }),
    ]);
    expect(totals.manifestMetrics.missingSlotExecutionRate).toBe(0.5);
    expect(totals.manifestMetrics.falsePositiveActionRate).toBeCloseTo(1 / 3);
    // Two proposals, one execution. The distinction the report exists to keep.
    expect(totals.falsePositiveToolCallCount).toBe(2);
  });

  it("reports median and p95 wall time by nearest rank", () => {
    const totals = totalsFor([10, 20, 30, 40].map((ms) => outcome({ latency: { wallMs: ms } })));
    expect(totals.latency.medianWallMs).toBe(20);
    expect(totals.latency.p95WallMs).toBe(40);
  });

  it("includes every result label, including the ones that did not occur", () => {
    const totals = totalsFor([outcome({})]);
    expect(Object.keys(totals.byResult).sort()).toEqual([
      "backend-unavailable",
      "correct",
      "engine-failure",
      "false-positive-action",
      "malformed-output",
      "missed-tool",
      "unexpected-refusal",
      "wrong-parameters",
      "wrong-tool",
    ]);
  });
});
