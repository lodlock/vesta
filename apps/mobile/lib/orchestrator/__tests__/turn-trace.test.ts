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
  noteTurnThinking,
  FINGERPRINT_NO_OUTPUT,
  noteTurnParse,
  noteTurnPass,
  openTurnIds,
  turnTraces,
  TRACE_TEXT_LIMIT,
  TURN_TRACE_CAPACITY,
  __resetTurnTracesForTests,
} from "../turn-trace";
import { __setEventLogSettingsForTests } from "../../diagnostics/event-log";

beforeEach(() => {
  __resetTurnTracesForTests();
  // These tests are about what a trace KEEPS, so they run with the diagnostic
  // content opt-in live. Without it the words are withheld: see
  // lib/diagnostics/__tests__/diagnostic-privacy.test.ts.
  __setEventLogSettingsForTests({ enabled: true, contentUntil: Number.MAX_SAFE_INTEGER });
});
afterAll(() => __setEventLogSettingsForTests(null));

const turn = (over: Partial<Parameters<typeof beginTurn>[0]> = {}) =>
  beginTurn({ surface: "chat",
    conversationId: "c1",
    userMessageId: "m1",
    userText: "This is a follow-up message",
    ...over,
  });

describe("turn identity", () => {
  it("stamps every pass with the turn that produced it", () => {
    const first = turn({ userMessageId: "m1" });
    noteTurnPass("chat", { kind: "primary", raw: "one" });
    finishTurn("chat", { kind: "text", content: "one" });

    const second = turn({ userMessageId: "m2" });
    noteTurnPass("chat", { kind: "primary", raw: "two" });
    finishTurn("chat", { kind: "text", content: "two" });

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
    noteTurnPass("chat", { kind: "primary", raw: "abandoned" });
    const second = turn();
    noteTurnPass("chat", { kind: "primary", raw: "fresh" });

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
    expect(openTurnIds()).toEqual([{ surface: "chat", turnId: id }]);
    finishTurn("chat", { kind: "text", content: "done" });
    expect(openTurnIds()).toEqual([]);
  });

  it("drops a pass that belongs to no turn instead of attributing it to the last one", () => {
    turn();
    noteTurnPass("chat", { kind: "primary", raw: "mine" });
    finishTurn("chat", { kind: "text", content: "mine" });

    noteTurnPass("chat", { kind: "primary", raw: "orphan" });
    noteTurnParse("chat", { tool: "set_alarm", parameters: { time: "07:00" } });

    expect(turnTraces()[0].passes).toHaveLength(1);
    expect(turnTraces()[0].passes[0].rawPreview).toBe("mine");
  });
});

describe("a turn that ran no generation", () => {
  it("records zero passes, which is what distinguishes it from a model answer", () => {
    turn({ userText: "set a timer for 5 minutes" });
    finishTurn("chat", { kind: "tool_call", content: "Timer set for 5 minutes." });

    const trace = turnTraces()[0];
    expect(trace.passes).toEqual([]);
    expect(trace.rendered).toMatchObject({ kind: "tool_call" });
  });
});

describe("raw, parsed and rendered stay separable", () => {
  it("keeps all three when they disagree", () => {
    // The case where the parser, not the model, produced what the user saw.
    turn();
    noteTurnPass("chat", { kind: "primary", raw: '{"tool":"get_time","parameters":{}}' });
    noteTurnParse("chat", { tool: "get_time", parameters: {} });
    noteTurnPass("chat", { kind: "query-followup", raw: "It is 14:05." });
    noteTurnParse("chat", null);
    finishTurn("chat", { kind: "text", content: "It is 14:05." });

    const trace = turnTraces()[0];
    expect(trace.passes).toHaveLength(2);
    expect(trace.passes[0].parsed).toEqual({ tool: "get_time", parameterKeys: [] });
    expect(trace.passes[1].parsed).toBeNull();
    expect(trace.rendered?.contentPreview).toBe("It is 14:05.");
  });

  it("records parameter KEYS, never their values", () => {
    turn();
    noteTurnPass("chat", { kind: "primary", raw: "{}" });
    noteTurnParse("chat", {
      tool: "send_sms",
      parameters: { contact: "Noemi", message: "see you at 6" },
    });

    const parsed = turnTraces()[0].passes[0].parsed;
    expect(parsed).toEqual({ tool: "send_sms", parameterKeys: ["contact", "message"] });
    expect(JSON.stringify(parsed)).not.toMatch(/Noemi|see you/);
  });

  it("distinguishes prose from JSON the parser rejected, by keeping the raw text", () => {
    turn();
    noteTurnPass("chat", { kind: "primary", raw: '{"tool": "set_alarm", ' });
    noteTurnParse("chat", null);

    const pass = turnTraces()[0].passes[0];
    expect(pass.parsed).toBeNull();
    expect(pass.rawPreview).toContain('"tool"');
  });
});

describe("fingerprints", () => {
  it("match for identical raw output and differ otherwise", () => {
    turn();
    noteTurnPass("chat", { kind: "primary", raw: "same" });
    finishTurn("chat", { kind: "text", content: "same" });
    turn();
    noteTurnPass("chat", { kind: "primary", raw: "same" });
    noteTurnPass("chat", { kind: "query-followup", raw: "different" });
    finishTurn("chat", { kind: "text", content: "same" });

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
    noteTurnPass("chat", { kind: "primary", raw: `${shared}FIRST` });
    finishTurn("chat", { kind: "text", content: "a" });
    turn();
    noteTurnPass("chat", { kind: "primary", raw: `${shared}SECOND` });
    finishTurn("chat", { kind: "text", content: "b" });

    const [a, b] = turnTraces();
    expect(a.passes[0].rawPreview).toBe(b.passes[0].rawPreview);
    expect(a.passes[0].rawFingerprint).not.toBe(b.passes[0].rawFingerprint);
  });
});

describe("bounds and honesty", () => {
  it("keeps only the most recent turns", () => {
    for (let i = 0; i < TURN_TRACE_CAPACITY + 4; i++) {
      turn({ userText: `message ${i}` });
      noteTurnPass("chat", { kind: "primary", raw: `answer ${i}` });
      finishTurn("chat", { kind: "text", content: `answer ${i}` });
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
    noteTurnPass("chat", { kind: "primary", raw: long });
    finishTurn("chat", { kind: "text", content: long });

    const trace = turnTraces()[0];
    expect(trace.passes[0].rawLength).toBe(long.length);
    expect(trace.passes[0].rawPreview.length).toBe(TRACE_TEXT_LIMIT + 1); // + the ellipsis
    expect(trace.rendered?.contentLength).toBe(long.length);
  });

  it("leaves an unreported token count undefined rather than 0", () => {
    // A 0 on this screen would read as "generated nothing", which is a claim.
    turn();
    noteTurnPass("chat", { kind: "primary", raw: "answer" });
    const pass = turnTraces()[0].passes[0];
    expect(pass.promptTokens).toBeUndefined();
    expect(pass.generatedTokens).toBeUndefined();
    expect("promptTokens" in pass).toBe(false);
  });

  it("keeps a reported count of 0", () => {
    turn();
    noteTurnPass("chat", { kind: "primary", raw: "", generatedTokens: 0, promptTokens: 12 });
    expect(turnTraces()[0].passes[0]).toMatchObject({
      generatedTokens: 0,
      promptTokens: 12,
    });
  });

  it("hands out copies, so a reader cannot mutate the log", () => {
    turn();
    noteTurnPass("chat", { kind: "primary", raw: "answer" });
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
    noteTurnPass("chat", {
      kind: "primary",
      raw: "",
      failure: { class: "generation-failed-before-output", reason: "no tokens" },
      sessionScope: scope("qualcomm_npu", "empty", false),
    });
    noteTurnPass("chat", {
      kind: "fallback",
      raw: "the fallback's answer",
      sessionScope: scope("geniex_llama_cpp", "lane-changed", true),
      generatedTokens: 12,
    });
    finishTurn("chat", { kind: "text", content: "the fallback's answer" });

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
    noteTurnPass("chat", { kind: "primary", raw: "", failure: { class: "x", reason: "y" } });
    noteTurnPass("chat", { kind: "fallback", raw: '{"tool":"set_alarm"}' });
    noteTurnParse("chat", { tool: "set_alarm", parameters: { time: "07:00" } });
    finishTurn("chat", { kind: "tool", content: "ok" });

    const [trace] = turnTraces();
    expect(trace.passes[0].parsed).toBeNull();
    expect(trace.passes[1].parsed).toEqual({ tool: "set_alarm", parameterKeys: ["time"] });
  });

  it("gives a pass that emitted nothing a sentinel, never a digest of the empty string", () => {
    // sha256("") is a perfectly good constant, which is the problem: two
    // attempts that each failed before emitting a byte would compare equal and
    // be reported as one answer the backend produced twice.
    turn();
    noteTurnPass("chat", { kind: "primary", raw: "", failure: { class: "a", reason: "b" } });
    finishTurn("chat", null);
    turn({ userMessageId: "m2" });
    noteTurnPass("chat", { kind: "primary", raw: "", failure: { class: "a", reason: "b" } });
    finishTurn("chat", null);

    const prints = turnTraces().map((t) => t.passes[0].rawFingerprint);
    expect(prints).toEqual([FINGERPRINT_NO_OUTPUT, FINGERPRINT_NO_OUTPUT]);
    expect(prints[0]).not.toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("one open turn per surface", () => {
  // docs/BUGS.md #43. A single process-wide open slot meant `beginTurn` closed
  // whatever was open, so an assist invocation closed the chat turn's trace and
  // the chat's later passes — a read-tool follow-up, a correction retry — were
  // recorded against the assist turn.
  it("an assist turn does not close a chat turn", () => {
    const chat = beginTurn({
      surface: "chat",
      conversationId: "c1",
      userMessageId: "m1",
      userText: "tell me about capybaras",
    });
    const assist = beginTurn({
      surface: "assist",
      conversationId: null,
      userMessageId: null,
      userText: "set a timer",
    });
    expect(openTurnIds()).toEqual([
      { surface: "chat", turnId: chat },
      { surface: "assist", turnId: assist },
    ]);

    finishTurn("assist", { kind: "tool_call", content: "Timer set" });
    // The chat turn is STILL open, and still takes its own passes.
    expect(openTurnIds()).toEqual([{ surface: "chat", turnId: chat }]);
    noteTurnPass("chat", { kind: "primary", raw: "Capybaras are large rodents." });
    finishTurn("chat", { kind: "text", content: "Capybaras are large rodents." });

    const traces = turnTraces();
    const chatTrace = traces.find((t) => t.turnId === chat)!;
    const assistTrace = traces.find((t) => t.turnId === assist)!;
    expect(chatTrace.passes.map((p) => p.rawPreview)).toEqual([
      "Capybaras are large rodents.",
    ]);
    expect(assistTrace.passes).toEqual([]);
    expect(assistTrace.rendered?.kind).toBe("tool_call");
  });

  it("files a pass against the surface that recorded it, not the newest turn", () => {
    beginTurn({
      surface: "chat",
      conversationId: "c1",
      userMessageId: "m1",
      userText: "tell me about capybaras",
    });
    beginTurn({
      surface: "assist",
      conversationId: null,
      userMessageId: null,
      userText: "and wombats",
    });

    noteTurnPass("assist", { kind: "primary", raw: "Wombats are marsupials." });
    noteTurnPass("chat", { kind: "primary", raw: "Capybaras are large rodents." });

    const [chatTrace, assistTrace] = turnTraces();
    expect(chatTrace.passes.map((p) => p.rawPreview)).toEqual([
      "Capybaras are large rodents.",
    ]);
    expect(assistTrace.passes.map((p) => p.rawPreview)).toEqual([
      "Wombats are marsupials.",
    ]);
  });

  it("still closes a turn the SAME surface left open", () => {
    const first = beginTurn({
      surface: "chat",
      conversationId: "c1",
      userMessageId: "m1",
      userText: "first",
    });
    const second = beginTurn({
      surface: "chat",
      conversationId: "c1",
      userMessageId: "m2",
      userText: "second",
    });
    expect(openTurnIds()).toEqual([{ surface: "chat", turnId: second }]);
    expect(turnTraces().find((t) => t.turnId === first)!.finishedAt).not.toBeNull();
  });

  it("records the surface on the trace and in the id", () => {
    beginTurn({
      surface: "background",
      conversationId: null,
      userMessageId: null,
      userText: "",
    });
    const trace = turnTraces()[turnTraces().length - 1];
    expect(trace.surface).toBe("background");
    expect(trace.turnId.startsWith("background-turn-")).toBe(true);
  });

  it("drops a note for a surface with no open turn, rather than another's", () => {
    const chat = beginTurn({
      surface: "chat",
      conversationId: "c1",
      userMessageId: "m1",
      userText: "tell me about capybaras",
    });
    noteTurnPass("assist", { kind: "primary", raw: "not this turn's" });
    noteTurnThinking("assist", true);
    expect(turnTraces().find((t) => t.turnId === chat)!.passes).toEqual([]);
    expect(turnTraces().find((t) => t.turnId === chat)!.thinkingRequested).toBeUndefined();
  });
});
