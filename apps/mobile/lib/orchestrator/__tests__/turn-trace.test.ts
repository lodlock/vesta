// raw → parsed → rendered, per turn.
//
// The investigation this exists for: a conversation kept showing the same
// structured object for unrelated messages, and nothing in the app could say
// whether the backend was re-generating it or something was replaying it. The
// run record says what ran most recently per purpose; generation metadata says
// what produced a stored message. Neither keeps the raw text, the parse
// outcome, or the turn a value belongs to.
//
// So what is asserted here is that the three artifacts stay separable, that
// each is attributed to the turn that produced it, and that a turn which ran NO
// generation is distinguishable from one that ran one — because "no generation
// ran and text appeared anyway" is a different bug from "the model said it
// again".

import {
  beginTurn,
  finishTurn,
  FINGERPRINT_NO_OUTPUT,
  noteTurnParse,
  noteTurnPass,
  openTurnId,
  turnTraces,
  TRACE_TEXT_LIMIT,
  TURN_TRACE_CAPACITY,
  __resetTurnTracesForTests,
} from "../turn-trace";

beforeEach(() => {
  __resetTurnTracesForTests();
});

const turn = (over: Partial<Parameters<typeof beginTurn>[0]> = {}) =>
  beginTurn({
    conversationId: "c1",
    userMessageId: "m1",
    userText: "This is a follow-up message",
    ...over,
  });

describe("turn identity", () => {
  it("stamps every pass with the turn that produced it", () => {
    const first = turn({ userMessageId: "m1" });
    noteTurnPass({ kind: "primary", raw: "one" });
    finishTurn({ kind: "text", content: "one" });

    const second = turn({ userMessageId: "m2" });
    noteTurnPass({ kind: "primary", raw: "two" });
    finishTurn({ kind: "text", content: "two" });

    expect(first).not.toBe(second);
    const traces = turnTraces();
    expect(traces.map((t) => t.turnId)).toEqual([first, second]);
    expect(traces.map((t) => t.userMessageId)).toEqual(["m1", "m2"]);
    expect(traces[0].passes[0].rawPreview).toBe("one");
    expect(traces[1].passes[0].rawPreview).toBe("two");
  });

  it("closes an abandoned turn rather than nesting the next one inside it", () => {
    // A turn that never reached finishTurn threw or was cancelled. Left open,
    // the NEXT turn's passes would be attributed to it — exactly the confusion
    // this module exists to remove.
    turn();
    noteTurnPass({ kind: "primary", raw: "abandoned" });
    const second = turn();
    noteTurnPass({ kind: "primary", raw: "fresh" });

    const traces = turnTraces();
    expect(traces).toHaveLength(2);
    expect(traces[0].finishedAt).not.toBeNull();
    expect(traces[0].rendered).toBeNull();
    expect(traces[0].passes.map((p) => p.rawPreview)).toEqual(["abandoned"]);
    expect(traces[1].turnId).toBe(second);
    expect(traces[1].passes.map((p) => p.rawPreview)).toEqual(["fresh"]);
  });

  it("reports the open turn, and nothing once it closes", () => {
    const id = turn();
    expect(openTurnId()).toBe(id);
    finishTurn({ kind: "text", content: "done" });
    expect(openTurnId()).toBeNull();
  });

  it("drops a pass that belongs to no turn instead of attributing it to the last one", () => {
    turn();
    noteTurnPass({ kind: "primary", raw: "mine" });
    finishTurn({ kind: "text", content: "mine" });

    noteTurnPass({ kind: "primary", raw: "orphan" });
    noteTurnParse({ tool: "set_alarm", parameters: { time: "07:00" } });

    expect(turnTraces()[0].passes).toHaveLength(1);
    expect(turnTraces()[0].passes[0].rawPreview).toBe("mine");
  });
});

describe("a turn that ran no generation", () => {
  it("records zero passes, which is what distinguishes it from a model answer", () => {
    turn({ userText: "set a timer for 5 minutes" });
    finishTurn({ kind: "tool_call", content: "Timer set for 5 minutes." });

    const trace = turnTraces()[0];
    expect(trace.passes).toEqual([]);
    expect(trace.rendered).toMatchObject({ kind: "tool_call" });
  });
});

describe("raw, parsed and rendered stay separable", () => {
  it("keeps all three when they disagree", () => {
    // The case where the parser, not the model, produced what the user saw.
    turn();
    noteTurnPass({ kind: "primary", raw: '{"tool":"get_time","parameters":{}}' });
    noteTurnParse({ tool: "get_time", parameters: {} });
    noteTurnPass({ kind: "query-followup", raw: "It is 14:05." });
    noteTurnParse(null);
    finishTurn({ kind: "text", content: "It is 14:05." });

    const trace = turnTraces()[0];
    expect(trace.passes).toHaveLength(2);
    expect(trace.passes[0].parsed).toEqual({ tool: "get_time", parameterKeys: [] });
    expect(trace.passes[1].parsed).toBeNull();
    expect(trace.rendered?.contentPreview).toBe("It is 14:05.");
  });

  it("records parameter KEYS, never their values", () => {
    turn();
    noteTurnPass({ kind: "primary", raw: "{}" });
    noteTurnParse({
      tool: "send_sms",
      parameters: { contact: "Noemi", message: "see you at 6" },
    });

    const parsed = turnTraces()[0].passes[0].parsed;
    expect(parsed).toEqual({ tool: "send_sms", parameterKeys: ["contact", "message"] });
    expect(JSON.stringify(parsed)).not.toMatch(/Noemi|see you/);
  });

  it("distinguishes prose from JSON the parser rejected, by keeping the raw text", () => {
    turn();
    noteTurnPass({ kind: "primary", raw: '{"tool": "set_alarm", ' });
    noteTurnParse(null);

    const pass = turnTraces()[0].passes[0];
    expect(pass.parsed).toBeNull();
    expect(pass.rawPreview).toContain('"tool"');
  });
});

describe("fingerprints", () => {
  it("match for identical raw output and differ otherwise", () => {
    turn();
    noteTurnPass({ kind: "primary", raw: "same" });
    finishTurn({ kind: "text", content: "same" });
    turn();
    noteTurnPass({ kind: "primary", raw: "same" });
    noteTurnPass({ kind: "query-followup", raw: "different" });
    finishTurn({ kind: "text", content: "same" });

    const [a, b] = turnTraces();
    expect(a.passes[0].rawFingerprint).toBe(b.passes[0].rawFingerprint);
    expect(b.passes[1].rawFingerprint).not.toBe(b.passes[0].rawFingerprint);
  });

  it("are taken over the FULL text, so truncation cannot fake a repeat", () => {
    // Two long outputs identical up to the preview limit and different after.
    // Compared on the preview they would look like a repeat, which would point
    // the reader at a cache that does not exist.
    const shared = "x".repeat(TRACE_TEXT_LIMIT + 50);
    turn();
    noteTurnPass({ kind: "primary", raw: `${shared}FIRST` });
    finishTurn({ kind: "text", content: "a" });
    turn();
    noteTurnPass({ kind: "primary", raw: `${shared}SECOND` });
    finishTurn({ kind: "text", content: "b" });

    const [a, b] = turnTraces();
    expect(a.passes[0].rawPreview).toBe(b.passes[0].rawPreview);
    expect(a.passes[0].rawFingerprint).not.toBe(b.passes[0].rawFingerprint);
  });
});

describe("bounds and honesty", () => {
  it("keeps only the most recent turns", () => {
    for (let i = 0; i < TURN_TRACE_CAPACITY + 4; i++) {
      turn({ userText: `message ${i}` });
      noteTurnPass({ kind: "primary", raw: `answer ${i}` });
      finishTurn({ kind: "text", content: `answer ${i}` });
    }
    const traces = turnTraces();
    expect(traces).toHaveLength(TURN_TRACE_CAPACITY);
    expect(traces[traces.length - 1].userTextPreview).toBe(
      `message ${TURN_TRACE_CAPACITY + 3}`,
    );
  });

  it("truncates long text but reports the untruncated length", () => {
    const long = "y".repeat(TRACE_TEXT_LIMIT + 100);
    turn({ userText: long });
    noteTurnPass({ kind: "primary", raw: long });
    finishTurn({ kind: "text", content: long });

    const trace = turnTraces()[0];
    expect(trace.passes[0].rawLength).toBe(long.length);
    expect(trace.passes[0].rawPreview.length).toBe(TRACE_TEXT_LIMIT + 1); // + the ellipsis
    expect(trace.rendered?.contentLength).toBe(long.length);
  });

  it("leaves an unreported token count undefined rather than 0", () => {
    // A 0 on this screen would read as "generated nothing", which is a claim.
    turn();
    noteTurnPass({ kind: "primary", raw: "answer" });
    const pass = turnTraces()[0].passes[0];
    expect(pass.promptTokens).toBeUndefined();
    expect(pass.generatedTokens).toBeUndefined();
    expect("promptTokens" in pass).toBe(false);
  });

  it("keeps a reported count of 0", () => {
    turn();
    noteTurnPass({ kind: "primary", raw: "", generatedTokens: 0, promptTokens: 12 });
    expect(turnTraces()[0].passes[0]).toMatchObject({
      generatedTokens: 0,
      promptTokens: 12,
    });
  });

  it("hands out copies, so a reader cannot mutate the log", () => {
    turn();
    noteTurnPass({ kind: "primary", raw: "answer" });
    const copy = turnTraces();
    copy[0].passes[0].rawPreview = "tampered";
    copy[0].turnId = "tampered";
    expect(turnTraces()[0].passes[0].rawPreview).toBe("answer");
    expect(turnTraces()[0].turnId).not.toBe("tampered");
  });
});

// ── A fallback turn: two generations, two lanes ───────────────────────────
//
// The device report this exists for: the first turn after a QAIRT → GenieX
// fallback rendered a GenieX/HTP answer whose trace said
// `Session: qualcomm_npu · empty · continued`. The scope had been read before
// the executor started, on the lane that then failed, and printed above output
// another lane had generated.

describe("a fallback turn", () => {
  const scope = (backend: string, rule: string, reset: boolean) => ({
    backend,
    rule,
    reset,
    reason: `${rule} on ${backend}.`,
  });

  it("keeps the failed primary and the answering fallback as separate passes", () => {
    turn();
    noteTurnPass({
      kind: "primary",
      raw: "",
      failure: { class: "generation-failed-before-output", reason: "no tokens" },
      sessionScope: scope("qualcomm_npu", "empty", false),
    });
    noteTurnPass({
      kind: "fallback",
      raw: "the fallback's answer",
      sessionScope: scope("geniex_llama_cpp", "lane-changed", true),
      generatedTokens: 12,
    });
    finishTurn({ kind: "text", content: "the fallback's answer" });

    const [trace] = turnTraces();
    expect(trace.passes.map((p) => p.kind)).toEqual(["primary", "fallback"]);
    // Each pass's session line belongs to that pass's own output.
    expect(trace.passes[0].sessionScope?.backend).toBe("qualcomm_npu");
    expect(trace.passes[0].rawLength).toBe(0);
    expect(trace.passes[0].failure).toEqual({
      class: "generation-failed-before-output",
      reason: "no tokens",
    });
    expect(trace.passes[1].sessionScope?.backend).toBe("geniex_llama_cpp");
    expect(trace.passes[1].rawPreview).toBe("the fallback's answer");
    expect(trace.passes[1].failure).toBeUndefined();
  });

  it("attaches the parse to the pass that produced text, not to the failed one", () => {
    turn();
    noteTurnPass({ kind: "primary", raw: "", failure: { class: "x", reason: "y" } });
    noteTurnPass({ kind: "fallback", raw: '{"tool":"set_alarm"}' });
    noteTurnParse({ tool: "set_alarm", parameters: { time: "07:00" } });
    finishTurn({ kind: "tool", content: "ok" });

    const [trace] = turnTraces();
    expect(trace.passes[0].parsed).toBeNull();
    expect(trace.passes[1].parsed).toEqual({ tool: "set_alarm", parameterKeys: ["time"] });
  });

  it("gives a pass that emitted nothing a sentinel, never a digest of the empty string", () => {
    // sha256("") is a perfectly good constant, which is the problem: two
    // attempts that each failed before emitting a byte would compare equal and
    // be reported as one answer the backend produced twice.
    turn();
    noteTurnPass({ kind: "primary", raw: "", failure: { class: "a", reason: "b" } });
    finishTurn(null);
    turn({ userMessageId: "m2" });
    noteTurnPass({ kind: "primary", raw: "", failure: { class: "a", reason: "b" } });
    finishTurn(null);

    const prints = turnTraces().map((t) => t.passes[0].rawFingerprint);
    expect(prints).toEqual([FINGERPRINT_NO_OUTPUT, FINGERPRINT_NO_OUTPUT]);
    expect(prints[0]).not.toMatch(/^[0-9a-f]{12}$/);
  });
});
