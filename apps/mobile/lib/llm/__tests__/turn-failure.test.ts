// The structured record behind the chat's deterministic failure bubble, and
// the words it renders.
//
// Two properties carry the weight here, and both are about NOT claiming things:
//
//   • a record is attributed to a turn only when it describes that turn. The
//     slot is process-local and holds the LAST run, so a turn that throws for
//     an unrelated reason must not inherit a stale terminal record — and an
//     injected case must not be announced on a turn that did not consume it.
//   • nothing absent is rendered. A cleanup that was never reached prints no
//     cleanup line at all, rather than "not confirmed", which would describe a
//     teardown that was attempted.

import {
  consumedInjectionRelation,
  describeTurnFailure,
  turnFailureFromExecution,
  type TurnFailure,
} from "../turn-failure";
import type { FallbackExecutionRecord } from "../fallback-attempt-log";

function record(over: Partial<FallbackExecutionRecord> = {}): FallbackExecutionRecord {
  return {
    version: 1,
    runId: "run-1",
    startedAt: 1,
    finishedAt: 2,
    surface: "chat",
    turnId: "chat-turn-1",
    conversationId: "c1",
    userMessageId: "m1",
    stallRecovery: [],
    recoveryHops: [],
    explicitRecoveryHops: 0,
    requestedModelId: "qairt",
    requestedModelName: "Qwen3-4B QAIRT",
    primary: {
      number: 1,
      modelId: "qairt",
      modelName: "Qwen3-4B QAIRT",
      backend: "qualcomm_npu",
      computeUnit: "npu",
      lane: "htp",
      startedAt: 1,
      endedAt: 2,
      output: "none",
      result: "failed",
      failure: {
        kind: "generation-failed-before-output",
        reason: "Injected cleanup-unconfirmed (test failure injection).",
        nativeCode: "LODNARB_INJECTED_FAILURE",
      },
    },
    cleanup: {
      status: "unknown",
      reason: "No receipt was produced for the failed session.",
      receiptSessionSerial: null,
      receiptOutcome: null,
      authorized: false,
    },
    consent: null,
    fresh: [],
    proposed: null,
    fallback: null,
    stage: "cleanup",
    terminal: {
      reason: "cleanup-unconfirmed",
      detail: "Cleanup unknown: No receipt was produced for the failed session.",
    },
    finalModel: null,
    attemptLimit: 2,
    ...over,
  };
}

const THROWN = "Injected cleanup-unconfirmed (test failure injection).";

describe("attribution", () => {
  it("uses a record that describes THIS turn", () => {
    const failure = turnFailureFromExecution({
      reason: THROWN,
      userMessageId: "m1",
      record: record(),
      consumedInjection: null,
    });

    expect(failure).toMatchObject<Partial<TurnFailure>>({
      stage: "cleanup",
      terminal: "cleanup-unconfirmed",
      failureClass: "generation-failed-before-output",
      detail: "Cleanup unknown: No receipt was produced for the failed session.",
      fallbackAttempted: false,
      cleanupConfirmed: false,
      userMessageId: "m1",
      reason: THROWN,
    });
  });

  it("refuses a record left by a DIFFERENT turn", () => {
    // The real shape of this: an earlier turn was injected and terminal'd, then
    // a later turn threw in tool dispatch. Inheriting the slot would print
    // "cleanup unconfirmed" under a turn whose cleanup was never in question.
    const failure = turnFailureFromExecution({
      reason: "Calendar permission denied",
      userMessageId: "m9",
      record: record(),
      consumedInjection: { case: "cleanup-unconfirmed", runId: "run-1" },
    });

    expect(failure.stage).toBeNull();
    expect(failure.terminal).toBeNull();
    expect(failure.detail).toBeNull();
    expect(failure.cleanupConfirmed).toBeNull();
    expect(failure.injectedCase).toBeNull();
    expect(failure.reason).toBe("Calendar permission denied");
  });

  it("refuses a record whose run ENDED WITH AN ANSWER", () => {
    const failure = turnFailureFromExecution({
      reason: "something later blew up",
      userMessageId: "m1",
      record: record({ stage: "primary-succeeded", terminal: null, cleanup: null }),
      consumedInjection: null,
    });
    expect(failure.terminal).toBeNull();
    expect(failure.stage).toBeNull();
  });

  it("claims nothing when the turn has no message identity", () => {
    // The assist surface mints none, and `null === null` would otherwise match
    // every record whose own id is null.
    const failure = turnFailureFromExecution({
      reason: THROWN,
      userMessageId: null,
      record: record({ userMessageId: null }),
      consumedInjection: null,
    });
    expect(failure.terminal).toBeNull();
  });

  it("marks an injection only when THIS run consumed it", () => {
    const mine = turnFailureFromExecution({
      reason: THROWN,
      userMessageId: "m1",
      record: record(),
      consumedInjection: { case: "cleanup-unconfirmed", runId: "run-1" },
    });
    expect(mine.injectedCase).toBe("cleanup-unconfirmed");

    const earlier = turnFailureFromExecution({
      reason: THROWN,
      userMessageId: "m1",
      record: record(),
      consumedInjection: { case: "fail-before-output", runId: "run-0" },
    });
    expect(earlier.injectedCase).toBeNull();

    const unattributed = turnFailureFromExecution({
      reason: THROWN,
      userMessageId: "m1",
      record: record(),
      consumedInjection: { case: "fail-before-output", runId: null },
    });
    expect(unattributed.injectedCase).toBeNull();
  });

  it("keeps the four-way relation the diagnostics section used to own", () => {
    expect(consumedInjectionRelation({ record: null, consumedInjection: null })).toBe("none");
    expect(
      consumedInjectionRelation({ record: { runId: "r" }, consumedInjection: { runId: "r" } }),
    ).toBe("this-run");
    expect(
      consumedInjectionRelation({ record: { runId: "r" }, consumedInjection: { runId: "q" } }),
    ).toBe("earlier-run");
    expect(
      consumedInjectionRelation({ record: { runId: "r" }, consumedInjection: { runId: null } }),
    ).toBe("unattributed");
    expect(consumedInjectionRelation({ record: null, consumedInjection: { runId: "r" } })).toBe(
      "earlier-run",
    );
  });
});

describe("the words", () => {
  const cleanupFailure = () =>
    turnFailureFromExecution({
      reason: THROWN,
      userMessageId: "m1",
      record: record(),
      consumedInjection: { case: "cleanup-unconfirmed", runId: "run-1" },
    });

  it("says cleanup was not confirmed AND that nothing was continued or loaded", () => {
    const copy = describeTurnFailure(cleanupFailure(), "en");

    expect(copy.title).toMatch(/could not be confirmed released/i);
    expect(copy.body).toMatch(/could not confirm/i);
    expect(copy.body).toMatch(/refused to continue/i);
    expect(copy.body).toMatch(/did not load a fallback/i);
    expect(copy.body).toMatch(/nothing was generated/i);
    expect(copy.details).toContain("Fallback model: not loaded");
    expect(copy.details).toContain("Cleanup: NOT confirmed");
  });

  it("marks a test injection, naming the case and denying a real backend error", () => {
    const copy = describeTurnFailure(cleanupFailure(), "en");
    expect(copy.testInjection).toMatch(/TEST INJECTION/);
    expect(copy.testInjection).toMatch(/cleanup-unconfirmed/);
    expect(copy.testInjection).toMatch(/No real backend error occurred/i);
  });

  it("marks nothing when the failure was real", () => {
    const real = turnFailureFromExecution({
      reason: "the wrapper did not let go",
      userMessageId: "m1",
      record: record(),
      consumedInjection: null,
    });
    expect(describeTurnFailure(real, "en").testInjection).toBeNull();
    expect(describeTurnFailure(real, "it").testInjection).toBeNull();
  });

  it("carries the thrown error VERBATIM and invents no metric", () => {
    const copy = describeTurnFailure(cleanupFailure(), "en");
    expect(copy.details).toContain(`Backend error: ${THROWN}`);
    // A failure never reports a token count, a duration or a model that
    // answered: there was no generation to report one from.
    expect(copy.details.join("\n")).not.toMatch(/tok\/s|tokens|ms\b/);
  });

  it("prints NO cleanup line when cleanup was never reached", () => {
    const early = turnFailureFromExecution({
      reason: "the model is not installed on this device",
      userMessageId: "m1",
      record: record({
        stage: "ineligible",
        cleanup: null,
        terminal: {
          reason: "ineligible-failure",
          detail: "Terminal failure class: malformed-output (class malformed-output, output none)",
        },
      }),
      consumedInjection: null,
    });
    const copy = describeTurnFailure(early, "en");
    expect(copy.details.join("\n")).not.toMatch(/Cleanup/);
    expect(copy.title).toMatch(/cannot be retried elsewhere/i);
  });

  it("renders every terminal reason in both languages, with no empty string", () => {
    const terminals: TurnFailure["terminal"][] = [
      "cleanup-unconfirmed",
      "cancelled",
      "consent-declined",
      "ineligible-failure",
      "partial-output",
      "fresh-check-refused",
      "exhausted",
      "not-attempted",
      null,
    ];
    for (const terminal of terminals) {
      for (const lang of ["it", "en"] as const) {
        const copy = describeTurnFailure(
          {
            version: 1,
            userMessageId: "m1",
            stage: null,
            terminal,
            failureClass: null,
            reason: "r",
            detail: null,
            fallbackAttempted: false,
            cleanupConfirmed: null,
            injectedCase: null,
          },
          lang,
        );
        expect(copy.title.length).toBeGreaterThan(0);
        expect(copy.body.length).toBeGreaterThan(0);
      }
    }
  });

  it("answers in Italian when the app is in Italian", () => {
    const copy = describeTurnFailure(cleanupFailure(), "it");
    expect(copy.title).toMatch(/Nessuna risposta/);
    expect(copy.body).toMatch(/non ha potuto confermare il rilascio/i);
    expect(copy.body).toMatch(/non ha caricato un modello di riserva/i);
    expect(copy.testInjection).toMatch(/INIEZIONE DI TEST/);
  });
});
