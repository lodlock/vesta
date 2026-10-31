// The Responses SSE stream: decoding (chunk boundaries, line ends, partial final event) and the
// event reducer (text, exactly one terminal, malformed isolation, usage as reported).

import {
  createResponsesReducer,
  createSseDecoder,
  parseResponsesUsage,
  type SseEvent,
} from "../responses-stream";

const ev = (type: string, extra: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;

function decodeAll(chunks: string[]): SseEvent[] {
  const d = createSseDecoder();
  return [...chunks.flatMap((c) => d.push(c)), ...d.end()];
}

describe("SSE decoding", () => {
  const stream = ev("response.output_text.delta", { delta: "Hel" }) + ev("response.output_text.delta", { delta: "lo" });

  it("multiple events in one chunk", () => {
    expect(decodeAll([stream]).map((e) => JSON.parse(e.data).delta)).toEqual(["Hel", "lo"]);
  });

  it("fragmented at every byte gives the same events", () => {
    const whole = decodeAll([stream]);
    expect(decodeAll(stream.split(""))).toEqual(whole);
  });

  it("CRLF, CR and LF line ends, including a CRLF split across chunks", () => {
    const crlf = stream.replace(/\n/g, "\r\n");
    const cr = stream.replace(/\n/g, "\r");
    const whole = decodeAll([stream]);
    expect(decodeAll([crlf])).toEqual(whole);
    expect(decodeAll([cr])).toEqual(whole);
    const at = crlf.indexOf("\r\n") + 1; // split between \r and \n
    expect(decodeAll([crlf.slice(0, at), crlf.slice(at)])).toEqual(whole);
  });

  it("comments are skipped; multi-line data is joined; the event field is kept", () => {
    const out = decodeAll([": keep-alive\n\nevent: x\ndata: a\ndata: b\n\n"]);
    expect(out).toEqual([{ event: "x", data: "a\nb" }]);
  });

  it("a final event without its terminating blank line is still delivered at end of stream", () => {
    const d = createSseDecoder();
    expect(d.push('data: {"type":"response.completed"}')).toEqual([]);
    expect(d.end()).toEqual([{ event: null, data: '{"type":"response.completed"}' }]);
  });
});

describe("Responses events", () => {
  function run(events: string[]) {
    const r = createResponsesReducer();
    const shown: string[] = [];
    for (const e of decodeAll([events.join("")])) {
      const t = r.apply(e);
      if (t) shown.push(t);
    }
    return { state: r.state(), shown };
  }
  const completed = (usage?: Record<string, unknown>) =>
    ev("response.completed", { response: { id: "resp_1", model: "gpt-6.1-terra-2026", usage } });

  it("deltas render in order; only response.completed is success; id, model and usage are taken from it", () => {
    const { state, shown } = run([
      ev("response.created", { response: { id: "resp_1", model: "gpt-6.1-terra" } }),
      ev("response.output_text.delta", { delta: "Hi" }),
      ev("response.output_item.added", {}),
      ev("response.output_text.delta", { delta: " there" }),
      ev("response.output_text.done", { text: "Hi there" }),
      completed({ input_tokens: 1842, input_tokens_details: { cached_tokens: 1200 }, output_tokens: 312,
        output_tokens_details: { reasoning_tokens: 96 }, total_tokens: 2154 }),
    ]);
    expect(shown).toEqual(["Hi", " there"]);
    expect(state.text).toBe("Hi there");
    expect(state.terminal).toEqual({ kind: "completed" });
    expect(state.responseId).toBe("resp_1");
    expect(state.responseModel).toBe("gpt-6.1-terra-2026");
    expect(state.usage).toEqual({ inputTokens: 1842, cachedInputTokens: 1200, outputTokens: 312, reasoningTokens: 96, totalTokens: 2154 });
    // output_text.done repeats text the deltas delivered; it is ignored, not appended.
    expect(state.ignored).toBe(2);
  });

  it("no terminal event: terminal stays null (the caller reports transport_interrupted)", () => {
    const { state } = run([ev("response.output_text.delta", { delta: "partial" })]);
    expect(state.terminal).toBeNull();
    expect(state.text).toBe("partial");
  });

  it("response.failed carries its code; response.incomplete its reason; a stream error event its code", () => {
    expect(run([ev("response.failed", { response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } })]).state.terminal)
      .toEqual({ kind: "failed", code: "subscription_sharing_usage_limit_exceeded" });
    expect(run([ev("response.incomplete", { response: { incomplete_details: { reason: "max_output_tokens" } } })]).state.terminal)
      .toEqual({ kind: "incomplete", reason: "max_output_tokens" });
    expect(run([ev("error", { code: "server_error" })]).state.terminal).toEqual({ kind: "error", code: "server_error" });
  });

  it("exactly one terminal: anything after the first is ignored and counted", () => {
    const { state, shown } = run([
      completed(),
      ev("response.output_text.delta", { delta: "late" }),
      ev("response.failed", { response: { error: { code: "x" } } }),
    ]);
    expect(state.terminal).toEqual({ kind: "completed" });
    expect(shown).toEqual([]);
    expect(state.afterTerminal).toBe(2);
  });

  it("a malformed event is isolated: later events still apply", () => {
    const { state } = run([
      "data: {not json\n\n",
      "data: 42\n\n",
      ev("response.output_text.delta", { delta: 7 }),
      ev("response.output_text.delta", { delta: "ok" }),
      completed(),
    ]);
    expect(state.malformed).toBe(3);
    expect(state.text).toBe("ok");
    expect(state.terminal).toEqual({ kind: "completed" });
  });

  it("usage: only reported fields; absent stays absent; nonsense is dropped", () => {
    expect(parseResponsesUsage({ input_tokens: 5, output_tokens: -1, total_tokens: "9" })).toEqual({ inputTokens: 5 });
    expect(parseResponsesUsage({})).toBeNull();
    expect(parseResponsesUsage(null)).toBeNull();
  });
});
