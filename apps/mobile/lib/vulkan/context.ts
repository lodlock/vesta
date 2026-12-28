// A model in the Vulkan engine, with the calls LODNARB makes on a llama.rn context. The rest of the
// llama.cpp lane does not see a difference: the entry, its choice of processor and the comparison
// with the CPU stay as they are.
//
// The engine is a process of its own. A fault of the graphics driver ends that process and not the
// app. The next request then starts it again with the same model. Every request carries the whole
// conversation, so nothing is lost with the process, and there is no conversation state to clear.

import type { LlamaContext, NativeCompletionResult, TokenData } from "llama.rn";
import { redactSecrets } from "../diagnostics/secret-redaction";
import { estimateTokens, trimHistoryToFit } from "../llm/context-budget";
import type { VulkanNative, VulkanStartOptions, VulkanStatus } from "../native/vulkan";
import { ChatClientError, requestJson, streamChat, type ChatMessage, type HttpFetch } from "../openai-chat/client";
import { t } from "../strings";

export class VulkanError extends Error {
  constructor(message: string, /** The process ended by itself. */ readonly engineEnded = false) {
    super(redactSecrets(message));
    this.name = "VulkanError";
  }
}

export interface VulkanPorts {
  native: VulkanNative;
  fetch: HttpFetch;
}

/** Of llama.rn's result, what LODNARB reads. */
type Result = Pick<NativeCompletionResult, "text" | "content" | "reasoning_content" | "tokens_predicted" | "tokens_evaluated" |
  "stopped_limit" | "stopped_eos" | "stopped_word" | "stopping_word" | "interrupted"> & {
  timings: Partial<NativeCompletionResult["timings"]>;
  /** The oldest messages were left out, because the conversation no longer fitted. */
  historyTrimmed: boolean;
};

type Params = Parameters<LlamaContext["completion"]>[0];
type Json = Record<string, unknown>;
const object = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const defined = (value: Json): Json => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));

const POLL_MS = 300;
/** After trimming, this part of the context is used, so that the answer has room and not every turn trims. */
const TRIM_TO = 0.6;

export class VulkanContext {
  readonly gpu = true;
  private access: { root: string; headers: Record<string, string> } | null = null;
  private running: AbortController | null = null;
  private buffers: string[] = [];

  private constructor(private readonly ports: VulkanPorts, private readonly options: VulkanStartOptions) {}

  /** On any failure the process is stopped again, so a failed load leaves nothing behind. */
  static async open(ports: VulkanPorts, options: VulkanStartOptions): Promise<VulkanContext> {
    const context = new VulkanContext(ports, options);
    await context.start();
    return context;
  }

  /** The engine's own lines about where the weights are. */
  get log(): readonly string[] {
    return this.buffers;
  }

  private async start(): Promise<void> {
    const { native } = this.ports;
    try {
      const { key } = await native.start(this.options);
      let status = await native.status();
      // As long as the process lives: a large model takes its time, and the engine says no more than that.
      while (status.running && status.port === null) {
        await native.delay(POLL_MS);
        status = await native.status();
      }
      if (!status.running) throw this.ended(status);
      this.access = { root: `http://127.0.0.1:${status.port}`, headers: { Authorization: `Bearer ${key}` } };
      await this.api("GET", "/health");
      this.buffers = status.buffers;
    } catch (err) {
      const error = await this.explain(err);
      await native.stop().catch(() => undefined);
      this.access = null;
      throw error;
    }
  }

  private async api(method: "GET" | "POST", path: string, body?: unknown): Promise<Json> {
    if (!this.access) throw new VulkanError(t("vulkan.error.notRunning"), true);
    return object((await requestJson(this.ports.fetch, `${this.access.root}${path}`, { method, headers: this.access.headers, body })).body);
  }

  /** The process is gone, or this is the error that came with a living one. */
  private async explain(err: unknown): Promise<VulkanError> {
    if (err instanceof VulkanError) return err;
    const message = err instanceof Error ? err.message : String(err);
    const broke = err instanceof ChatClientError && (err.kind === "network" || err.kind === "truncated");
    let status = await this.ports.native.status().catch(() => null);
    // A broken connection arrives a moment before the process counts as ended.
    for (let i = 0; broke && status?.running && i < 5; i++) {
      await this.ports.native.delay(100);
      status = await this.ports.native.status().catch(() => null);
    }
    return status && !status.running && this.access ? this.ended(status) : new VulkanError(message);
  }

  private ended({ exit, log }: VulkanStatus): VulkanError {
    // The engine says why it cannot use a model and then ends in good order. That is no crash.
    if (exit && exit.signal === null) {
      const said = log.map((l) => /(?:error|failed|exception).*/i.exec(l)?.[0]).find((l) => l) ?? log.at(-1) ?? "";
      return new VulkanError(t("vulkan.error.refused", { reason: said.replace(/\/[^\s'"]*\//g, "") }));
    }
    if (exit?.signal === 9) return new VulkanError(t("vulkan.error.killed"), true);
    return new VulkanError(t("vulkan.error.ended", { signal: exit?.signal ?? "?" }), true);
  }

  async completion(params: Params, onToken?: (data: TokenData) => void): Promise<NativeCompletionResult> {
    const { native } = this.ports;
    const status = await native.status().catch(() => null);
    if (status && !status.running) await this.start();
    // The processor would otherwise sleep with the screen off, in the middle of a sentence.
    await native.setBusy(true).catch(() => undefined);
    try {
      const result = params.messages ? await this.chat(params, onToken) : await this.plain(params);
      return result as unknown as NativeCompletionResult;
    } catch (err) {
      throw await this.explain(err);
    } finally {
      await native.setBusy(false).catch(() => undefined);
    }
  }

  private sampling(p: Params): Json {
    return defined({ max_tokens: p.n_predict, temperature: p.temperature, top_k: p.top_k, top_p: p.top_p, min_p: p.min_p, seed: p.seed,
      repeat_penalty: p.penalty_repeat, repeat_last_n: p.penalty_last_n, stop: p.stop });
  }

  /** A text as it is, without a chat around it: the comparison with the CPU. */
  private async plain(p: Params): Promise<Result> {
    const { max_tokens: n_predict, ...sampling } = this.sampling(p);
    const answer = await this.api("POST", "/completion", { prompt: p.prompt, n_predict, ...sampling });
    const text = str(answer.content);
    return { ...figures(object(answer.timings), num(answer.tokens_evaluated)), text, content: text, reasoning_content: "",
      stopped_limit: answer.stop_type === "limit" ? 1 : 0, stopped_eos: answer.stop_type === "eos",
      stopped_word: answer.stop_type === "word" ? str(answer.stopping_word) : "", stopping_word: str(answer.stopping_word), interrupted: false, historyTrimmed: false };
  }

  private async chat(p: Params, onToken?: (data: TokenData) => void): Promise<Result> {
    const all = (p.messages ?? []).map((m) => ({ role: m.role, content: String(m.content ?? "") })) as ChatMessage[];
    const kwargs = p.enable_thinking === undefined ? undefined : { enable_thinking: p.enable_thinking };
    // From here on, also while the prompt is counted, a stop has something to stop.
    const abort = new AbortController();
    this.running = abort;
    const { messages, trimmed } = await this.fit(all, kwargs);
    let reasoning = "";
    let content = "";
    let shown = 0;
    let timings: Json = {};
    // As llama.rn's raw text has it: the thoughts in <think>, then the answer.
    const text = () => (reasoning ? `<think>${reasoning}${content ? "</think>\n" : ""}${content}` : content);
    let finish: string | null = "stop";
    let prompt: number | undefined;
    try {
      const done = await streamChat(this.ports.fetch, { baseUrl: `${this.access!.root}/v1`, headers: this.access!.headers },
        { model: "local", messages, ...this.sampling(p), ...(kwargs ? { chat_template_kwargs: kwargs } : {}) }, {
          signal: abort.signal,
          onChunk: (chunk) => { if (chunk.timings) timings = object(chunk.timings); },
          onDelta: (delta) => {
            reasoning += delta.reasoning;
            content += delta.content;
            const token = text().slice(shown);
            shown += token.length;
            if (token) onToken?.({ token } as TokenData);
          },
        });
      finish = done.finishReason;
      prompt = done.usage.promptTokens;
    } catch (err) {
      // Closing the connection is how the engine is told to stop. The text so far is the answer.
      if (!abort.signal.aborted) throw err;
    } finally {
      this.running = null;
    }
    const interrupted = abort.signal.aborted;
    const closed = reasoning && !content && !interrupted ? `${text()}</think>\n` : text();
    return { ...figures(timings, prompt), text: closed, content, reasoning_content: reasoning, stopped_limit: finish === "length" ? 1 : 0,
      stopped_eos: finish === "stop" && !interrupted, stopped_word: "", stopping_word: "", interrupted, historyTrimmed: trimmed } as unknown as Result;
  }

  /** The engine refuses a conversation larger than its context, so the oldest messages go first. */
  private async fit(messages: ChatMessage[], kwargs?: Json): Promise<{ messages: ChatMessage[]; trimmed: boolean }> {
    const size = this.options.contextSize;
    const tokens = await this.count(messages, kwargs).catch(() => null);
    if (tokens === null || tokens < size) return { messages, trimmed: false };
    // The trim works with an estimate; the count says how far that is off for this text.
    const scale = estimateTokens(messages) / Math.max(1, tokens);
    const trim = trimHistoryToFit(messages, Math.floor(size * TRIM_TO * scale), 0);
    // Many templates refuse a conversation that opens with an answer.
    const open = trim.messages.findIndex((m) => m.role !== "system");
    if (trim.trimmed && trim.messages[open]?.role === "assistant") trim.messages.splice(open, 1);
    return { messages: trim.messages, trimmed: trim.trimmed };
  }

  private async count(messages: ChatMessage[], kwargs?: Json): Promise<number> {
    const { prompt } = await this.template(messages, kwargs);
    return (await this.tokenize(prompt)).tokens.length;
  }

  private async template(messages: unknown, kwargs?: Json): Promise<{ prompt: string }> {
    const answer = await this.api("POST", "/apply-template", { messages, ...(kwargs ? { chat_template_kwargs: kwargs } : {}) });
    return { prompt: str(answer.prompt) };
  }

  async getFormattedChat(messages: unknown, _template?: string | null, params?: { enable_thinking?: boolean }): Promise<{ prompt: string }> {
    return this.template(messages, params?.enable_thinking === undefined ? undefined : { enable_thinking: params.enable_thinking });
  }

  async tokenize(text: string): Promise<{ tokens: number[] }> {
    const { tokens } = await this.api("POST", "/tokenize", { content: text, add_special: false, parse_special: true });
    return { tokens: Array.isArray(tokens) ? (tokens as number[]) : [] };
  }

  async stopCompletion(): Promise<void> {
    this.running?.abort();
  }

  /** Nothing to clear: the engine compares every request with what it has read. */
  async clearCache(): Promise<void> {}

  /** Rejects when the process is still there. */
  async release(): Promise<void> {
    if (!(await this.ports.native.stop()).gone) throw new VulkanError(t("vulkan.error.notStopped"));
    this.access = null;
  }
}

function figures(timings: Json, prompt: number | undefined): Pick<Result, "tokens_predicted" | "tokens_evaluated" | "timings"> {
  const read = num(timings.prompt_n);
  const cached = num(timings.cache_n);
  return {
    tokens_predicted: num(timings.predicted_n) ?? 0,
    tokens_evaluated: prompt ?? (read ?? 0) + (cached ?? 0),
    timings: { cache_n: cached, prompt_n: read, prompt_ms: num(timings.prompt_ms), prompt_per_second: num(timings.prompt_per_second),
      predicted_n: num(timings.predicted_n), predicted_ms: num(timings.predicted_ms), predicted_per_second: num(timings.predicted_per_second) },
  };
}

/** For the engine (lib/llm/llm-engine.ts). */
export async function openVulkan(options: Omit<VulkanStartOptions, "modelPath"> & { model: string }): Promise<VulkanContext> {
  const { vulkanNative } = require("../native/vulkan") as typeof import("../native/vulkan");
  const { plainPath } = require("../native/bigmoe") as typeof import("../native/bigmoe");
  // React Native's own `fetch` does not stream.
  const { fetch } = require("expo/fetch") as typeof import("expo/fetch");
  const native = vulkanNative();
  if (!native) throw new VulkanError(t("compute.no.gpu"));
  const { model, ...rest } = options;
  return VulkanContext.open({ native, fetch: ((url, init) => fetch(url, init)) as HttpFetch }, { ...rest, modelPath: plainPath(model) });
}
