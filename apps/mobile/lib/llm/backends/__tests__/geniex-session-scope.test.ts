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
  genieXScopeDecision,
  genieXScopeSnapshot,
  markGenieXScopeDirty,
  noteGenieXScopeTurn,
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
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");
    expect(genieXScopeDecision("geniex_llama_cpp", null)).toMatchObject({
      reset: true,
      rule: "conversation-changed",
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

  it("keeps `undefined` and `null` apart", () => {
    // `undefined` is a caller that never said; `null` is a caller declaring the
    // pass belongs to nothing. Collapsing them would make a background pass
    // look like a continuation of whichever conversation came before it.
    noteGenieXScopeTurn("geniex_llama_cpp", null);
    expect(genieXScopeDecision("geniex_llama_cpp", undefined)).toMatchObject({
      reset: true,
      rule: "conversation-changed",
    });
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

  it("is cleared by recording a turn, because that follows a completed reset", () => {
    // `noteGenieXScopeTurn` runs after any required reset succeeded, so the
    // session is known-clean at that point.
    markGenieXScopeDirty("the previous generation failed part-way through");
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    expect(genieXScopeSnapshot()).toMatchObject({ dirty: false, dirtyReason: null });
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
      "background:conversation-changed",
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
