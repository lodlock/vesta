// A streaming chat client in OpenAI's format, for any server that speaks it.
//
// It knows an address, headers and the wire format, and nothing about who is answering: not the
// BigMoE engine, not a model file, not a process. Whatever a server adds to the format is read by
// its own caller through `onChunk` and `replaces`. The transport is passed in, because React
// Native's own `fetch` does not stream.

export interface StreamReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(): Promise<void>;
}

export interface HttpResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: { getReader(): StreamReaderLike } | null;
  text(): Promise<string>;
}

export interface HttpRequestInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type HttpFetch = (url: string, init: HttpRequestInit) => Promise<HttpResponseLike>;

export interface ChatEndpoint {
  /** Up to and including the version: `http://127.0.0.1:8765/v1`. */
  baseUrl: string;
  /** Sent with every request; an `Authorization` header goes here. */
  headers?: Record<string, string>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** Fields of the format this client names. Extra ones are passed through as they are. */
export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string[];
  [extension: string]: unknown;
}

export interface TextRequest {
  model: string;
  prompt: string;
  max_tokens?: number;
  [extension: string]: unknown;
}

export interface ChatUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedPromptTokens?: number;
}

export interface ChatCompletion {
  content: string;
  reasoning: string;
  /** The server's word for why it ended ("stop", "length", ...), or null when it gave none. */
  finishReason: string | null;
  usage: ChatUsage;
}

export interface ChatDelta {
  content: string;
  reasoning: string;
  /** The two texts replace what came before instead of adding to it. */
  replace: boolean;
}

export type ChatErrorKind =
  /** The server answered with an error, before or inside the stream. */
  | "server"
  /** No connection, or it broke. */
  | "network"
  /** The stream ended without saying that the answer is complete. */
  | "truncated"
  /** The caller's own abort signal. */
  | "aborted";

export class ChatClientError extends Error {
  constructor(
    readonly kind: ChatErrorKind,
    message: string,
    readonly status: number | null = null,
    /** The server's machine-readable code, when it sent one. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "ChatClientError";
  }
}

export interface StreamOptions {
  onDelta?: (delta: ChatDelta) => void;
  /** Every decoded chunk, for a server's own additions. */
  onChunk?: (chunk: Record<string, unknown>) => void;
  /** Whether this chunk's text replaces the text so far (not part of OpenAI's format). */
  replaces?: (chunk: Record<string, unknown>) => boolean;
  signal?: AbortSignal;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** `{"error": "text", "code": "x"}` and `{"error": {"message": "text", "code": "x"}}` are both in use. */
export function readServerError(body: unknown): { message: string; code: string | null } | null {
  if (!isObject(body) || body.error === undefined || body.error === null) return null;
  const inner = isObject(body.error) ? body.error : null;
  const message = inner ? str(inner.message) : str(body.error);
  const code = inner?.code ?? body.code;
  return { message: message || "The server reported an error without a text.", code: typeof code === "string" ? code : null };
}

function serverError(status: number | null, text: string): ChatClientError {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not every server answers an error in JSON.
  }
  const error = readServerError(parsed);
  const message = error?.message ?? (text.trim().slice(0, 300) || `The server answered with status ${status}.`);
  return new ChatClientError("server", message, status, error?.code ?? null);
}

function transportError(err: unknown, signal: AbortSignal | undefined): ChatClientError {
  if (err instanceof ChatClientError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new ChatClientError(signal?.aborted ? "aborted" : "network", message);
}

/** Server-sent events: hands each event's data to `onData`. Comments are skipped. */
export function sseParser(onData: (data: string) => void): { push(text: string): void; end(): void } {
  let buffer = "";
  let data: string[] = [];
  const line = (raw: string) => {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (text === "") {
      if (data.length) onData(data.join("\n"));
      data = [];
    } else if (text.startsWith("data:")) {
      data.push(text.slice(text.charAt(5) === " " ? 6 : 5));
    }
  };
  return {
    push(text) {
      buffer += text;
      let at: number;
      while ((at = buffer.indexOf("\n")) !== -1) {
        const one = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        line(one);
      }
    },
    end() {
      if (buffer) line(buffer);
      buffer = "";
      line("");
    },
  };
}

/** One JSON request. Used for everything that is not a stream. */
export async function requestJson(
  fetch: HttpFetch,
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal },
): Promise<{ status: number; body: unknown }> {
  try {
    const res = await fetch(url, {
      method: init.method,
      headers: { ...(init.method === "POST" ? { "Content-Type": "application/json" } : {}), ...init.headers },
      ...(init.method === "POST" ? { body: JSON.stringify(init.body ?? {}) } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
    const text = await res.text();
    if (res.status < 200 || res.status > 299) throw serverError(res.status, text);
    return { status: res.status, body: text.trim() ? JSON.parse(text) : null };
  } catch (err) {
    throw transportError(err, init.signal);
  }
}

/**
 * One streamed answer. Resolves with the whole text once the server says it is complete; a
 * stream that just ends is an error, because a cut answer must not pass for a finished one.
 */
export function streamChat(
  fetch: HttpFetch, endpoint: ChatEndpoint, request: ChatRequest, options?: StreamOptions,
): Promise<ChatCompletion> {
  return streamAnswer(fetch, endpoint, "/chat/completions", request, options);
}

/** Reads a stream of events until it ends or is aborted. */
export async function readEvents(
  fetch: HttpFetch, url: string, headers: Record<string, string> | undefined, onEvent: (value: Record<string, unknown>) => void,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(url, { method: "GET", headers: { Accept: "text/event-stream", ...headers }, signal });
  const reader = res.status === 200 ? res.body?.getReader() : null;
  if (!reader) return;
  const parser = sseParser((data) => {
    const value: unknown = JSON.parse(data);
    if (isObject(value)) onEvent(value);
  });
  const utf8 = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      if (value) parser.push(utf8.decode(value, { stream: true }));
    }
  } finally {
    reader.cancel?.().catch(() => undefined);
  }
}

/** The same for a text that the model goes on writing, without a chat around it. */
export function streamText(
  fetch: HttpFetch, endpoint: ChatEndpoint, request: TextRequest, options?: StreamOptions,
): Promise<ChatCompletion> {
  return streamAnswer(fetch, endpoint, "/completions", request, options);
}

async function streamAnswer(
  fetch: HttpFetch,
  endpoint: ChatEndpoint,
  path: string,
  request: object,
  options: StreamOptions = {},
): Promise<ChatCompletion> {
  const { signal } = options;
  const out: ChatCompletion = { content: "", reasoning: "", finishReason: null, usage: {} };
  let complete = false;

  const chunk = (value: unknown) => {
    if (!isObject(value)) return;
    const error = readServerError(value);
    if (error) throw new ChatClientError("server", error.message, null, error.code);
    options.onChunk?.(value);
    if (isObject(value.usage)) {
      const cached = isObject(value.usage.prompt_tokens_details) ? value.usage.prompt_tokens_details.cached_tokens : undefined;
      out.usage = {
        promptTokens: num(value.usage.prompt_tokens) ?? out.usage.promptTokens,
        completionTokens: num(value.usage.completion_tokens) ?? out.usage.completionTokens,
        totalTokens: num(value.usage.total_tokens) ?? out.usage.totalTokens,
        cachedPromptTokens: num(cached) ?? out.usage.cachedPromptTokens,
      };
    }
    const choice = Array.isArray(value.choices) && isObject(value.choices[0]) ? value.choices[0] : null;
    if (!choice) return;
    const delta = isObject(choice.delta) ? choice.delta : {};
    // Some servers say `reasoning`, most say `reasoning_content`.
    const part: ChatDelta = {
      content: str(delta.content) || str(choice.text),
      reasoning: str(delta.reasoning_content) || str(delta.reasoning),
      replace: options.replaces?.(value) === true,
    };
    if (part.replace) {
      out.content = part.content;
      out.reasoning = part.reasoning;
    } else {
      out.content += part.content;
      out.reasoning += part.reasoning;
    }
    if (part.replace || part.content || part.reasoning) options.onDelta?.(part);
    if (typeof choice.finish_reason === "string") out.finishReason = choice.finish_reason;
  };

  try {
    const res = await fetch(`${endpoint.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...endpoint.headers },
      body: JSON.stringify({ ...request, stream: true, stream_options: { include_usage: true } }),
      ...(signal ? { signal } : {}),
    });
    if (res.status < 200 || res.status > 299) throw serverError(res.status, await res.text());
    const reader = res.body?.getReader();
    if (!reader) throw new ChatClientError("network", "The server's answer has no body to read.");

    const parser = sseParser((data) => {
      if (data.trim() === "[DONE]") {
        complete = true;
        return;
      }
      let value: unknown;
      try {
        value = JSON.parse(data);
      } catch {
        throw new ChatClientError("server", "The server sent a chunk that is not JSON.");
      }
      chunk(value);
    });
    // One decoder for the whole stream: a letter may be split over two reads.
    const utf8 = new TextDecoder();
    try {
      while (!complete) {
        const { done, value } = await reader.read();
        if (done) {
          parser.push(utf8.decode());
          parser.end();
          break;
        }
        if (value) parser.push(utf8.decode(value, { stream: true }));
      }
    } finally {
      reader.cancel?.().catch(() => undefined);
    }
  } catch (err) {
    throw transportError(err, signal);
  }
  if (!complete && out.finishReason === null) {
    throw new ChatClientError("truncated", "The connection ended before the answer was complete.");
  }
  return out;
}
