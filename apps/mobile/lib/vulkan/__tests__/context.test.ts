// The Vulkan engine behind the calls of a llama.rn context, with a server that is only pretended.

import type { VulkanNative, VulkanStatus } from "../../native/vulkan";
import type { HttpFetch } from "../../openai-chat/client";
import { nextWords } from "../../compute/check";
import { VulkanContext } from "../context";
import { vulkanState } from "../device";

type Answer = { status?: number; body: unknown } | { stream: unknown[]; hang?: boolean } | Error;
let handle: (path: string, body: Record<string, unknown>) => Answer;
let status: VulkanStatus;
let starts: number;
/** So many looks at the status before the port is known. */
let slow = 0;
/** What a start ends in. */
let dies: VulkanStatus | null = null;
let requests: { path: string; body: Record<string, unknown>; auth?: string }[];
const busy: boolean[] = [];

const native: VulkanNative = {
  devices: async () => ({ engineFile: true, cpuSupported: true, lines: [] }),
  start: async () => { starts++; if (dies) status = dies; else status = { ...status, running: true, exit: null }; return { key: "secret" }; },
  stop: async () => { status.running = false; return { gone: true, forced: false }; },
  status: async () => ({ ...status, port: slow > 0 ? (slow--, null) : 4000 }),
  setBusy: async (on) => { busy.push(on); },
  delay: async () => {},
};

const fetch: HttpFetch = async (url, init) => {
  const path = url.replace("http://127.0.0.1:4000", "");
  const body = init.body ? JSON.parse(init.body) : {};
  requests.push({ path, body, auth: init.headers.Authorization });
  const answer = path === "/health" ? { body: { status: "ok" } } : handle(path, body);
  if (answer instanceof Error) throw answer;
  const headers = { get: () => null };
  if ("body" in answer) return { status: answer.status ?? 200, headers, body: null, text: async () => JSON.stringify(answer.body) };
  const chunks = [...answer.stream.map((c) => `data: ${JSON.stringify(c)}\n\n`), ...(answer.hang ? [] : ["data: [DONE]\n\n"])];
  return { status: 200, headers, text: async () => "", body: { getReader: () => ({
    read: async () => {
      const next = chunks.shift();
      if (next) return { done: false, value: new TextEncoder().encode(next) };
      if (!answer.hang) return { done: true };
      if (init.signal!.aborted) throw new Error("aborted");
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  }) } };
};

const OPTIONS = { modelPath: "/m/a.gguf", device: "Vulkan0", contextSize: 100, gpuLayers: 999, threads: 4 };
const open = () => VulkanContext.open({ native, fetch }, OPTIONS);
const delta = (d: object, more = {}) => ({ choices: [{ delta: d, finish_reason: null }], ...more });
const end = (reason = "stop") => ({ choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: 12 },
  timings: { prompt_n: 4, cache_n: 8, prompt_ms: 20, prompt_per_second: 200, predicted_n: 2, predicted_per_second: 9 } });
const chat = (stream: unknown[], hang = false, tokens = 10) => {
  handle = (path) => path === "/apply-template" ? { body: { prompt: "p" } }
    : path === "/tokenize" ? { body: { tokens: Array(tokens).fill(1) } } : { stream, hang };
};
const ask = (context: VulkanContext, more = {}, onToken?: (t: { token: string }) => void) =>
  context.completion({ messages: [{ role: "user", content: "Hi" }], n_predict: 50, penalty_repeat: 1.1, ...more } as never, onToken as never);

beforeEach(() => {
  status = { running: false, port: null, exit: null, log: [], buffers: ["load_tensors: Vulkan0 model buffer size = 700.00 MiB"] };
  starts = 0; requests = []; busy.length = 0; slow = 0; dies = null;
  handle = () => ({ body: {} });
});

it("waits for as long as the model is read, and hands on where the weights are", async () => {
  slow = 200;
  const context = await open();
  expect(slow).toBe(0);
  expect(context.log).toEqual(status.buffers);
});

it("streams thoughts and answer as llama.rn's raw text, with the engine's own figures", async () => {
  const context = await open();
  chat([delta({ reasoning_content: "hm" }), delta({ content: "Hello" }), end()]);
  const tokens: string[] = [];
  const result = await ask(context, { enable_thinking: true }, (t) => tokens.push(t.token));
  expect(result.text).toBe("<think>hm</think>\nHello");
  expect(tokens.join("")).toBe(result.text);
  expect(result).toMatchObject({ content: "Hello", reasoning_content: "hm", tokens_evaluated: 12, tokens_predicted: 2,
    stopped_eos: true, timings: { cache_n: 8, prompt_ms: 20 } });
  const sent = requests.at(-1)!;
  expect(sent.auth).toBe("Bearer secret");
  expect(sent.body).toMatchObject({ max_tokens: 50, repeat_penalty: 1.1, chat_template_kwargs: { enable_thinking: true } });
  expect(busy).toEqual([true, false]);
});

it("keeps the text so far after a stop", async () => {
  const context = await open();
  chat([delta({ content: "Hel" })], true);
  const result = await ask(context, {}, () => { void context.stopCompletion(); });
  expect(result).toMatchObject({ text: "Hel", interrupted: true, stopped_limit: 0 });
});

it("a stop while the prompt is still counted stops the answer", async () => {
  const context = await open();
  chat([delta({ content: "never" })], true);
  const counting = handle;
  handle = (path, body) => {
    if (path === "/tokenize") void context.stopCompletion();
    return counting(path, body);
  };
  expect(await ask(context)).toMatchObject({ interrupted: true });
});

it("leaves out the oldest messages when the conversation no longer fits, and says so", async () => {
  const context = await open();
  chat([delta({ content: "ok" }), end("length")], false, 400);
  const messages = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i} `.repeat(12) }));
  const result = await ask(context, { messages });
  expect(result).toMatchObject({ historyTrimmed: true, stopped_limit: 1 });
  const sent = requests.at(-1)!.body.messages as { role: string; content: string }[];
  expect(sent.length).toBeLessThan(9);
  expect(sent[0].role).toBe("user");
  expect(sent.at(-1)!.content).toBe(messages[8].content);
});

it("answers the comparison with the CPU", async () => {
  const context = await open();
  handle = (path, body) => ({ body: path === "/completion" ? { content: ` ${String(body.prompt).split(" ").length}`, timings: {}, stop_type: "limit" } : {} });
  expect((await nextWords(context as never))[0]).toBe(" 60");
  expect(requests.at(-1)!.body).toMatchObject({ n_predict: 1, temperature: 0, top_k: 1, repeat_penalty: 1 });
});

it("names a driver crash as the engine's end, and starts again with the next request", async () => {
  const context = await open();
  chat([]);
  const working = handle;
  handle = (path, body) => {
    if (path !== "/v1/chat/completions") return working(path, body);
    status = { ...status, running: false, exit: { code: 139, signal: 11, requested: false } };
    return new Error("connection reset");
  };
  await expect(ask(context)).rejects.toMatchObject({ engineEnded: true, message: expect.stringContaining("signal 11") });
  chat([delta({ content: "back" }), end()]);
  expect((await ask(context)).text).toBe("back");
  expect(starts).toBe(2);
});

it("a model the engine refuses is no crash, a crash while loading is one, and nothing stays behind", async () => {
  dies = { ...status, exit: { code: 1, signal: null, requested: false }, log: ["error loading model /data/user/a.gguf: unknown architecture"] };
  const refused = await open().catch((e) => e);
  expect(refused.engineEnded).toBe(false);
  expect(refused.message).toContain("unknown architecture");
  expect(refused.message).not.toContain("/data/user");
  dies = { ...status, exit: { code: 139, signal: 11, requested: false } };
  expect(await open().catch((e) => e)).toMatchObject({ engineEnded: true });
  expect(status.running).toBe(false);
});

it("says when the process is still there after a stop", async () => {
  const context = await VulkanContext.open({ native: { ...native, stop: async () => ({ gone: false, forced: true }) }, fetch }, OPTIONS);
  await expect(context.release()).rejects.toThrow("still there");
});

describe("which graphics chip there is", () => {
  const listed = (lines: string[], more = {}) =>
    vulkanState({ ...native, devices: async () => ({ engineFile: true, cpuSupported: true, lines, ...more }) });
  it("comes from the engine's own list", async () => {
    expect(await listed(["Available devices:", "  Vulkan0: Mali-G715 (7500 MiB, 7000 MiB free)"])).toEqual({ device: "Vulkan0", vulkan: "Mali-G715" });
    expect(await listed(["Available devices:", "  (none)"])).toMatchObject({ device: null, why: expect.stringContaining("Vulkan 1.2") });
    expect(await listed([], { cpuSupported: false })).toMatchObject({ device: null, why: expect.stringContaining("dotprod") });
    expect(await listed([], { engineFile: false })).toBeNull();
    expect(await vulkanState(null)).toBeNull();
  });
});
