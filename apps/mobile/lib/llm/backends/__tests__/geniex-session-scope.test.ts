// Whose tokens are in the ONE native GenieX session.
//
// The bug this locks down, in the order it happened:
//
//   1. A one-hop fallback moved the live session from the QAIRT primary to the
//      GenieX llama.cpp lane. Both drive the same native `LlmWrapper`.
//   2. That lane read no `conversationId` and defined no `resetSession`, so
//      neither the per-generation check nor the session boundary's reset ever
//      fired on it.
//   3. A background memory-extraction pass — a standalone prompt whose
//      instruction is "reply with ONLY a valid JSON array", sent with
//      `conversationId: null` — was appended to the live KV and never cleared.
//   4. GenieX's chat template is incremental after the first turn, so every
//      later ordinary message added only a tail onto that context, and the
//      model kept answering in extraction JSON. Repeatedly, and identically.
//
// So the rules are tested as rules, in one place, for both lanes: a lane
// handoff, a conversation change, the `null` background pass, a dirty session,
// and the reuse that must still happen inside one conversation — because a
// scope that reset every turn would throw away the incremental path that makes
// a turn ~30-60ms instead of ~2.8s.

import {
  clearGenieXScope,
  genieXIncrementalReuse,
  genieXScopeDecision,
  genieXScopeDiagnostics,
  genieXScopeLastDecision,
  genieXScopeSnapshot,
  markGenieXScopeDirty,
  markGenieXScopeHistoryTrimmed,
  noteGenieXScopeTurn,
  recordGenieXScopeDecision,
  GENIEX_DIRTY_REASONS,
  __resetGenieXScopeForTests,
} from "../geniex-session-scope";

beforeEach(() => {
  __resetGenieXScopeForTests();
});

describe("an empty session", () => {
  it("needs no reset: the wrapper is on its first turn and renders the whole array", () => {
    const decision = genieXScopeDecision("qualcomm_npu", "c1");
    expect(decision).toMatchObject({ reset: false, rule: "empty" });
  });

  it("reports holding nothing", () => {
    expect(genieXScopeSnapshot()).toMatchObject({
      lane: null,
      conversationId: undefined,
      dirty: false,
      turnsHeld: 0,
    });
  });
});

describe("inside one conversation on one lane", () => {
  it("reuses the session, which is what the incremental path is for", () => {
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    const decision = genieXScopeDecision("geniex_llama_cpp", "c1");
    expect(decision).toMatchObject({ reset: false, rule: "reuse" });
  });

  it("counts the turns it is holding, so a long-lived session is visible", () => {
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    expect(genieXScopeSnapshot()).toMatchObject({ turnsHeld: 3, lane: "geniex_llama_cpp" });
  });
});

describe("a different conversation", () => {
  it("resets, because the template would render only this turn's tail onto it", () => {
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    expect(genieXScopeDecision("geniex_llama_cpp", "c2")).toMatchObject({
      reset: true,
      rule: "conversation-changed",
    });
  });

  it("treats the background extraction pass as a different owner", () => {
    // THE case from the bug: `conversationId: null` is memory extraction
    // declaring that it belongs to no conversation. Appending it to a live chat
    // is how the extraction prompt came to condition every later answer.
    //
    // The rule that catches it is now `unowned` rather than
    // `conversation-changed`, and the difference is not cosmetic: a pass that
    // owns no conversation cannot continue ANY session, including one left by
    // another unowned pass. See the assist case below.
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    expect(genieXScopeDecision("geniex_llama_cpp", null)).toMatchObject({
      reset: true,
      rule: "unowned",
    });
  });

  it("resets again when the chat resumes after that pass", () => {
    // The other half, and the half that was actually missing: it is not enough
    // for the extraction pass to reset on its way IN. The foreground turn after
    // it must reset on its way in too, or the extraction prompt is still there.
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    noteGenieXScopeTurn("geniex_llama_cpp", null); // the extraction pass
    expect(genieXScopeDecision("geniex_llama_cpp", "c1")).toMatchObject({
      reset: true,
      rule: "conversation-changed",
    });
  });

  it("keeps `undefined` and `null` apart in its WORDING, and resets for both", () => {
    // `undefined` is a caller that never said; `null` is a caller declaring the
    // pass belongs to nothing. Neither may continue a session — a caller who
    // did not say cannot be known to be continuing anything either — so both
    // take the same rule, and the distinction survives where it is useful: in
    // the sentence Diagnostics prints.
    noteGenieXScopeTurn("geniex_llama_cpp", null);
    const decision = genieXScopeDecision("geniex_llama_cpp", undefined);
    expect(decision).toMatchObject({ reset: true, rule: "unowned" });
    expect(decision.reason).toMatch(/no conversation state/);
    expect(decision.reason).toMatch(/belonging to no conversation/);
  });
});

describe("a pass that owns no conversation", () => {
  it("cannot continue the session another unowned pass left behind", () => {
    // The assist surface passes no conversation id at all, so every assist turn
    // arrives as `null`. Reusing the session for the second one appended a
    // SECOND whole system prompt onto the first turn's KV: an array with no
    // assistant message in it renders in full even on a non-first turn, because
    // "the messages after the last assistant one" is all of them.
    noteGenieXScopeTurn("qualcomm_npu", null);
    expect(genieXScopeDecision("qualcomm_npu", null)).toMatchObject({
      reset: true,
      rule: "unowned",
    });
  });

  it("still needs no reset as the FIRST pass on an empty session", () => {
    // Nothing to clear, and the wrapper renders the whole array on its first
    // turn anyway. Resetting here would buy a re-prefill for nothing.
    expect(genieXScopeDecision("qualcomm_npu", null)).toMatchObject({
      reset: false,
      rule: "empty",
    });
  });

  it("refuses an empty-string id, which is not an owner either", () => {
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    expect(genieXScopeDecision("qualcomm_npu", "")).toMatchObject({
      reset: true,
      rule: "unowned",
    });
  });
});

describe("a pass that is not a continuation of what the session produced", () => {
  it("resets when the caller requires a full render", () => {
    // The malformed-JSON correction retry: its array replaces the runaway
    // assistant output with a capped copy, so continuing incrementally would
    // never send the cap and would leave the model attending to the full bad
    // output already resident in the KV (`docs/BUGS.md` #47).
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    const decision = genieXScopeDecision("qualcomm_npu", "c1", {
      requireFullRender: true,
    });
    expect(decision).toMatchObject({ reset: true, rule: "full-render-required" });
    expect(decision.reason).toMatch(/not a continuation/);
  });

  it("reuses the session when the caller does not ask", () => {
    // The flag is per pass, never sticky: an ordinary next turn in the same
    // conversation must stay on the incremental path.
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    genieXScopeDecision("qualcomm_npu", "c1", { requireFullRender: true });
    expect(genieXScopeDecision("qualcomm_npu", "c1")).toMatchObject({
      reset: false,
      rule: "reuse",
    });
  });

  it("needs no reset on an empty session: the whole array renders anyway", () => {
    expect(
      genieXScopeDecision("qualcomm_npu", "c1", { requireFullRender: true }),
    ).toMatchObject({ reset: false, rule: "empty" });
  });
});

describe("a lane handoff — what a fallback performs", () => {
  it("resets when the other lane takes over the same conversation", () => {
    // The rule neither backend had. A fallback hands the session from QAIRT to
    // GenieX llama.cpp inside ONE conversation, with the same id throughout, so
    // no conversation check can catch it — and the wrapper still holds the
    // other lane's tokens, rendered by the other lane's template.
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    const decision = genieXScopeDecision("geniex_llama_cpp", "c1");
    expect(decision.reset).toBe(true);
    expect(decision.rule).toBe("lane-changed");
    expect(decision.reason).toMatch(/one native wrapper, two templates/);
  });

  it("resets on the way back, too", () => {
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    expect(genieXScopeDecision("qualcomm_npu", "c1")).toMatchObject({
      reset: true,
      rule: "lane-changed",
    });
  });
});

describe("a dirty session", () => {
  it("resets whatever else matches", () => {
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    markGenieXScopeDirty("the previous generation was cancelled mid-decode");
    const decision = genieXScopeDecision("geniex_llama_cpp", "c1");
    expect(decision).toMatchObject({ reset: true, rule: "dirty" });
    expect(decision.reason).toMatch(/cancelled mid-decode/);
  });

  it("is cleared only by an actual reset, never by a later turn deciding it is fine", () => {
    markGenieXScopeDirty("a teardown did not confirm release of this session");
    // Asking does not clear it: the decision is pure with respect to the state.
    genieXScopeDecision("qualcomm_npu", "c1");
    expect(genieXScopeSnapshot().dirty).toBe(true);
    clearGenieXScope();
    expect(genieXScopeSnapshot().dirty).toBe(false);
  });

  it("is NOT cleared by recording a turn — one authority clears it", () => {
    // `noteGenieXScopeTurn` used to clear the flag, on the grounds that it runs
    // after any required reset succeeded. In every correct flow that is true
    // and there was nothing to clear; what it also did was erase a mark that
    // landed in between. A Stop pressed during the awaited native reset is
    // exactly that window — `stop()` is called outside the engine lock — and
    // the generation that followed then took the incremental path over tokens
    // the cancel may have left. The flag is cleared only by the code that
    // watched the native reset return.
    markGenieXScopeDirty(GENIEX_DIRTY_REASONS.generationFailed);
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    expect(genieXScopeSnapshot().dirty).toBe(true);
    expect(genieXScopeDecision("qualcomm_npu", "c1")).toMatchObject({
      reset: true,
      rule: "dirty",
    });
  });

  it("is cleared by a reset that actually happened", () => {
    markGenieXScopeDirty(GENIEX_DIRTY_REASONS.cancelRequested);
    clearGenieXScope();
    expect(genieXScopeSnapshot()).toMatchObject({ dirty: false, dirtyReason: null });
  });

  it("words one event once, so the two lanes cannot describe it differently", () => {
    // Both lanes drive the SAME wrapper, and `docs/BUGS.md` #45 was one lane
    // marking a cancellation dirty while the other did not. The reasons are a
    // shared table so neither can invent a second sentence for the same event
    // either.
    expect(Object.values(GENIEX_DIRTY_REASONS)).toEqual(
      expect.arrayContaining([
        GENIEX_DIRTY_REASONS.cancelRequested,
        GENIEX_DIRTY_REASONS.cancelled,
        GENIEX_DIRTY_REASONS.generationFailed,
        GENIEX_DIRTY_REASONS.resetFailed,
        GENIEX_DIRTY_REASONS.teardownUnconfirmed,
        GENIEX_DIRTY_REASONS.notAContinuation,
      ]),
    );
    expect(new Set(Object.values(GENIEX_DIRTY_REASONS)).size).toBe(
      Object.values(GENIEX_DIRTY_REASONS).length,
    );
  });
});

describe("a trimmed session", () => {
  it("records the trim on the SESSION, not on the turn", () => {
    // `docs/BUGS.md` #46: the QAIRT lane reset its per-turn flag at the top of
    // every generation, so `History trimmed: no` was reported for every turn
    // after a trim while the session was still short of the sent history.
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    markGenieXScopeHistoryTrimmed(2);
    noteGenieXScopeTurn("qualcomm_npu", "c1");

    expect(genieXScopeSnapshot()).toMatchObject({
      historyTrimmed: true,
      historyTrimmedMessages: 2,
      turnsHeld: 2,
    });
  });

  it("accumulates, because a long chat can be trimmed more than once", () => {
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    markGenieXScopeHistoryTrimmed(2);
    markGenieXScopeHistoryTrimmed(3);
    expect(genieXScopeSnapshot().historyTrimmedMessages).toBe(5);
  });

  it("still reuses the session, and says so in the reason", () => {
    // The trim drops the OLDEST messages and always keeps the final one, so
    // the KV stays a valid prefix of the array LODNARB sends and the incremental
    // render stays correct. Forcing a full re-render instead would re-send an
    // array already known not to fit, and be re-trimmed every single turn.
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    markGenieXScopeHistoryTrimmed(2);
    const decision = genieXScopeDecision("qualcomm_npu", "c1");
    expect(decision).toMatchObject({ reset: false, rule: "reuse" });
    expect(decision.reason).toMatch(/trimmed by 2 message\(s\)/);
  });

  it("is forgotten by a reset, which rebuilds the KV from the whole array", () => {
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    markGenieXScopeHistoryTrimmed(2);
    clearGenieXScope();
    expect(genieXScopeSnapshot()).toMatchObject({
      historyTrimmed: false,
      historyTrimmedMessages: 0,
    });
  });
});

describe("what diagnostics may read", () => {
  it("answers whether the session it holds could be continued right now", () => {
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    expect(genieXIncrementalReuse()).toMatchObject({ allowed: true });

    markGenieXScopeDirty(GENIEX_DIRTY_REASONS.cancelled);
    const blocked = genieXIncrementalReuse();
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toMatch(/cancelled mid-decode/);
  });

  it("says an empty session cannot be continued, and why that is not a fault", () => {
    const answer = genieXIncrementalReuse();
    expect(answer.allowed).toBe(false);
    expect(answer.reason).toMatch(/renders in full anyway/);
  });

  it("keeps the last rule the shared session acted on, for either lane", () => {
    // Per-instance before, on both backends — so two probe screens could name
    // two different "last rule" values for one native wrapper.
    expect(genieXScopeLastDecision()).toBeNull();
    const decision = genieXScopeDecision("qualcomm_npu", "c1");
    recordGenieXScopeDecision(decision);
    expect(genieXScopeLastDecision()).toMatchObject({ rule: "empty" });
  });

  it("survives a reset, because it describes what was last DONE to the wrapper", () => {
    recordGenieXScopeDecision(genieXScopeDecision("qualcomm_npu", "c1"));
    clearGenieXScope();
    expect(genieXScopeLastDecision()).not.toBeNull();
  });

  it("reports one block of rows, read the same way by both lanes", () => {
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    markGenieXScopeHistoryTrimmed(1);
    markGenieXScopeDirty(GENIEX_DIRTY_REASONS.cancelRequested);
    recordGenieXScopeDecision(genieXScopeDecision("qualcomm_npu", "c1"));

    expect(genieXScopeDiagnostics()).toMatchObject({
      sessionScopeLane: "qualcomm_npu",
      sessionConversation: "c1",
      sessionTurnsHeld: 1,
      sessionDirty: true,
      sessionDirtyReason: GENIEX_DIRTY_REASONS.cancelRequested,
      sessionHistoryTrimmed: true,
      sessionHistoryTrimmedMessages: 1,
      sessionScopeRule: "dirty",
      sessionScopeReset: true,
      sessionIncrementalReuse: false,
    });
  });
});

describe("the repeated-unrelated-follow-up sequence", () => {
  it("resets once after the extraction pass and then reuses the session", () => {
    // The device sequence that produced the bug, as decisions. Three ordinary
    // messages in one conversation, with a background extraction pass in the
    // middle. Expected: exactly one reset, at the first turn after the pass —
    // and NOT one per turn, which would throw away the incremental path.
    const decisions: string[] = [];
    const turn = (lane: "qualcomm_npu" | "geniex_llama_cpp", id: string | null) => {
      const d = genieXScopeDecision(lane, id);
      decisions.push(`${id ?? "background"}:${d.rule}`);
      if (d.reset) clearGenieXScope();
      noteGenieXScopeTurn(lane, id);
    };

    turn("geniex_llama_cpp", "c1"); // the fallback test's own message
    turn("geniex_llama_cpp", null); // the queued memory extraction drains
    turn("geniex_llama_cpp", "c1"); // "This is a follow-up message"
    turn("geniex_llama_cpp", "c1"); // "So, how's it going?"

    expect(decisions).toEqual([
      "c1:empty",
      "background:unowned",
      "c1:conversation-changed",
      "c1:reuse",
    ]);
  });

  it("resets after a fallback hands the lane over mid-conversation", () => {
    const decisions: string[] = [];
    const turn = (lane: "qualcomm_npu" | "geniex_llama_cpp", id: string | null) => {
      const d = genieXScopeDecision(lane, id);
      decisions.push(`${lane}:${d.rule}`);
      if (d.reset) clearGenieXScope();
      noteGenieXScopeTurn(lane, id);
    };

    turn("qualcomm_npu", "c1"); // the primary answers
    turn("geniex_llama_cpp", "c1"); // it fails; the fallback answers
    turn("geniex_llama_cpp", "c1"); // the next turn stays on the fallback

    expect(decisions).toEqual([
      "qualcomm_npu:empty",
      "geniex_llama_cpp:lane-changed",
      "geniex_llama_cpp:reuse",
    ]);
  });
});
