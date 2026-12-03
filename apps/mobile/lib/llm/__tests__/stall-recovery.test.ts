/**
 * The stall-recovery vocabulary: the matcher and the visibility rule.
 *
 * Both are pure and both exist because the alternative is a second copy. The
 * matcher is asked twice for every decision — once by the store, which holds
 * the resolver, and once by the executor, which does not trust it — and a
 * prompt that can be on screen for minutes needs an identity that survives a
 * turn ending, a session being replaced and another interval opening. The
 * visibility rule is asked by the dialog and by diagnostics, and a screen that
 * decided for itself where a prompt belongs is how the responding placeholder
 * came to be drawn in every thread (`docs/BUGS.md` #68).
 */

import {
  STALL_CANCEL_SETTLE_GRACE_MS,
  STALL_RECOVERY_CHOICES,
  STALL_RECOVERY_INTERVAL_MS,
  describeStallRecoveryChoice,
  stallRecoveryChoiceLabel,
  stallRecoveryResponse,
  stallRecoveryResponseMatches,
  stallRecoveryVisibleIn,
  type StallRecoveryChoice,
  type StallRecoveryPrompt,
} from "../stall-recovery";

function prompt(over: Partial<StallRecoveryPrompt> = {}): StallRecoveryPrompt {
  return {
    promptId: "run-1-stall-1",
    runId: "run-1",
    turnId: "chat-7-abc",
    surface: "chat",
    conversationId: "conv-1",
    sessionSerial: 2,
    attemptNumber: 2,
    intervalNumber: 1,
    modelName: "Qwen3-4B HiFi",
    laneLabel: "llama / HTP NPU",
    primaryModelName: "Qwen3-4B QAIRT",
    primaryLaneLabel: "QAIRT / NPU",
    generationStartedAt: 1_000,
    intervalStartedAt: 1_000,
    openedAt: 181_000,
    waitedThisIntervalMs: 180_000,
    totalWaitedMs: 180_000,
    tokensObserved: 0,
    progress: "lane-dispatch for 180.0s (foreground #4, geniex_llama_cpp, no tokens observed)",
    waitCount: 0,
    explicitRecoveryHops: 0,
    nextCandidate: { modelName: "Qwen3-1.7B", laneLabel: "CPU" },
    nextCandidateRefusal: null,
    ...over,
  };
}

describe("the threshold and the grace", () => {
  it("bounds the first token at three minutes, and the cancellation proof at thirty seconds", () => {
    // The threshold is unchanged from when crossing it ended the run; what
    // changed is that it now asks. The grace is a different wait with a
    // different job, so the two are different numbers on purpose.
    expect(STALL_RECOVERY_INTERVAL_MS).toBe(180_000);
    expect(STALL_CANCEL_SETTLE_GRACE_MS).toBe(30_000);
    expect(STALL_CANCEL_SETTLE_GRACE_MS).toBeLessThan(STALL_RECOVERY_INTERVAL_MS);
  });

  it("offers exactly four answers, and every one of them has words of its own", () => {
    expect(STALL_RECOVERY_CHOICES).toEqual([
      "stop",
      "stop-and-unload",
      "next-fallback",
      "wait",
    ]);
    for (const choice of STALL_RECOVERY_CHOICES) {
      expect(stallRecoveryChoiceLabel(choice).length).toBeGreaterThan(0);
      expect(describeStallRecoveryChoice(choice).length).toBeGreaterThan(0);
    }
    // No two buttons may read alike: these are four different consequences for
    // a native call that is still in flight.
    expect(new Set(STALL_RECOVERY_CHOICES.map(stallRecoveryChoiceLabel)).size).toBe(4);
  });

  it("promises nothing in the wording of the three decisive answers", () => {
    // `stop-and-unload` must not say the model WILL be unloaded: LODNARB claims
    // that only when a receipt confirms it, and a confident verb here would
    // undo the distinction the executor works to keep.
    expect(describeStallRecoveryChoice("stop-and-unload")).toMatch(/only if the runtime/);
    expect(describeStallRecoveryChoice("next-fallback")).toMatch(/authorized by you/);
    expect(describeStallRecoveryChoice("wait")).toMatch(/Change nothing/);
  });
});

describe("which prompt instance a tap belongs to", () => {
  it("accepts the response built for that exact prompt", () => {
    const p = prompt();
    for (const choice of STALL_RECOVERY_CHOICES) {
      expect(stallRecoveryResponseMatches(p, stallRecoveryResponse(p, choice))).toBe(true);
    }
  });

  it("refuses a response that differs in ANY identity field", () => {
    const p = prompt();
    const differences: Partial<StallRecoveryPrompt>[] = [
      // A later interval on the same attempt: the one case where every other
      // field is identical, and the reason the prompt id and the interval
      // number both exist.
      { promptId: "run-1-stall-2" },
      { intervalNumber: 2 },
      // Another run in the same process.
      { runId: "run-2" },
      // The same conversation, a later turn. Turn ids are never reused, which
      // is what makes this decidable at all.
      { turnId: "chat-8-def" },
      { surface: "assist" },
      { conversationId: "conv-2" },
      // A session replaced while the prompt was open — a load from Manage
      // Models, or the user's own recovery hop.
      { sessionSerial: 3 },
      { attemptNumber: 3 },
    ];
    for (const over of differences) {
      const stale = stallRecoveryResponse(prompt(over), "next-fallback");
      expect(stallRecoveryResponseMatches(p, stale)).toBe(false);
    }
  });

  it("refuses a missing response, which is what a rejected or dropped ask produces", () => {
    expect(stallRecoveryResponseMatches(prompt(), null)).toBe(false);
  });

  it("distinguishes a null session serial from a serial of its own", () => {
    // A lane that names no session gets a null serial, and null matches only
    // null: a prompt opened against an unidentified session must not be
    // answerable by a tap about a real one.
    const unnamed = prompt({ sessionSerial: null });
    expect(
      stallRecoveryResponseMatches(unnamed, stallRecoveryResponse(unnamed, "stop")),
    ).toBe(true);
    expect(
      stallRecoveryResponseMatches(unnamed, stallRecoveryResponse(prompt(), "stop")),
    ).toBe(false);
  });
});

describe("where a prompt is drawn", () => {
  it("is drawn in its OWN conversation and nowhere else", () => {
    expect(stallRecoveryVisibleIn(prompt(), "conv-1")).toBe(true);
    expect(stallRecoveryVisibleIn(prompt(), "conv-2")).toBe(false);
  });

  it("is drawn nowhere when nothing is pending", () => {
    expect(stallRecoveryVisibleIn(null, "conv-1")).toBe(false);
  });

  it("is never drawn for a surface that cannot answer four buttons", () => {
    // The spoken assist overlay never reaches a fallback at all — an
    // unobservable output state is `unknown`, which the contract refuses — and
    // a background extraction has no screen. Both are resolved as `stop` by
    // the store's non-interactive path instead.
    expect(stallRecoveryVisibleIn(prompt({ surface: "assist" }), "conv-1")).toBe(false);
    expect(stallRecoveryVisibleIn(prompt({ surface: "background" }), "conv-1")).toBe(false);
    expect(stallRecoveryVisibleIn(prompt({ surface: "system" }), "conv-1")).toBe(false);
  });

  it("treats a null id on either side as 'not this conversation', never as a wildcard", () => {
    expect(stallRecoveryVisibleIn(prompt({ conversationId: null }), "conv-1")).toBe(false);
    expect(stallRecoveryVisibleIn(prompt(), null)).toBe(false);
    expect(stallRecoveryVisibleIn(prompt({ conversationId: null }), null)).toBe(false);
  });
});

describe("the response builder", () => {
  it("copies the identity and adds only the choice", () => {
    const p = prompt();
    const response = stallRecoveryResponse(p, "wait");
    expect(response).toEqual({
      promptId: p.promptId,
      runId: p.runId,
      turnId: p.turnId,
      surface: p.surface,
      conversationId: p.conversationId,
      sessionSerial: p.sessionSerial,
      attemptNumber: p.attemptNumber,
      intervalNumber: p.intervalNumber,
      choice: "wait" as StallRecoveryChoice,
    });
    // None of the prompt's descriptive fields travel back: a response is an
    // answer, not a second copy of the question.
    expect(response).not.toHaveProperty("progress");
    expect(response).not.toHaveProperty("nextCandidate");
  });
});
