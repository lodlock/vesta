// The client alone: OpenAI's format from any server, split at any byte.

import { ChatClientError, streamChat, type HttpFetch } from "../client";

function server(text: string, { status = 200, size = 1 << 20 } = {}) {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const bytes = new TextEncoder().encode(text);
  const fetch: HttpFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body ?? "{}") });
    let at = 0;
    return {
      status,
      headers: { get: () => null },
      text: async () => text,
      body: { getReader: () => ({
        read: async () => at >= bytes.length ? { done: true }
          : { done: false, value: bytes.slice(at, (at += size)) },
      }) },
    };
  };
  return { fetch, calls };
}
const endpoint = { baseUrl: "http://server.test/v1", headers: { Authorization: "Bearer k" } };
const request = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };
const data = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
const delta = (d: object, finish: string | null = null) => data({ choices: [{ delta: d, finish_reason: finish }] });
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("no failure"); }, (e: ChatClientError) => e);

it.each([1, 3, 1000])("reads a stream cut into pieces of %i bytes", async (size) => {
  const text = ": ping\r\n\r\n" + delta({ role: "assistant", content: "" }) + delta({ content: "Grüße " }) +
    delta({ content: "🌍" }) + delta({}, "stop") +
    data({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }) + "data: [DONE]\n\n";
  const { fetch, calls } = server(text, { size });
  const parts: string[] = [];
  const out = await streamChat(fetch, endpoint, request, { onDelta: (d) => parts.push(d.content) });
  expect(out).toMatchObject({ content: "Grüße 🌍", finishReason: "stop", usage: { promptTokens: 7, completionTokens: 2 } });
  expect(parts).toEqual(["Grüße ", "🌍"]);
  expect(calls[0].url).toBe("http://server.test/v1/chat/completions");
  expect(calls[0].headers.Authorization).toBe("Bearer k");
  expect(calls[0].body).toMatchObject({ model: "m", stream: true });
});

it("a stream that just ends is not a finished answer", async () => {
  expect((await fails(streamChat(server(delta({ content: "Half" })).fetch, endpoint, request))).kind).toBe("truncated");
});

it("accepts a server that gives a finish reason and no [DONE]", async () => {
  expect((await streamChat(server(delta({ content: "All" }, "stop")).fetch, endpoint, request)).content).toBe("All");
});

it.each([
  ['{"error":{"message":"no such model","code":"model_not_found"}}', "no such model", "model_not_found"],
  ['{"error":"busy","code":"busy"}', "busy", "busy"],
  ["Bad gateway", "Bad gateway", null],
])("reads the error %s", async (body, message, code) => {
  const err = await fails(streamChat(server(body, { status: 500 }).fetch, endpoint, request));
  expect(err).toMatchObject({ kind: "server", status: 500, message, code });
});

it("tells a missing server from an abort", async () => {
  const down: HttpFetch = async () => { throw new Error("refused"); };
  expect((await fails(streamChat(down, endpoint, request))).kind).toBe("network");
  const abort = new AbortController();
  abort.abort();
  expect((await fails(streamChat(down, endpoint, request, { signal: abort.signal }))).kind).toBe("aborted");
});
