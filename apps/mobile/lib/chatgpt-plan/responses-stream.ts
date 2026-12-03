/**
 * The Responses API event stream, decoded. Pure: no fetch, no store, no clock.
 *
 * Two layers, kept apart so each can be tested on its own:
 *
 *   {@link createSseDecoder}      bytes-as-text → SSE events. Fragmented chunks, several events
 *                                 in one chunk, CRLF / LF / CR line ends, comment lines, and a
 *                                 final event the server did not terminate with a blank line.
 *   {@link createResponsesReducer} SSE events → visible text + exactly one terminal outcome.
 *
 * ## What counts as success
 *
 * Only `response.completed`. An HTTP 200 is not success, and neither is a first text delta:
 * a usage limit can arrive as `response.failed` after text has streamed. A stream that ends
 * without a terminal event is `transport_interrupted`, never "probably fine".
 *
 * ## Events this reads, and the rest
 *
 *   response.output_text.delta   visible text, appended in arrival order
 *   response.created /
 *   response.in_progress         response id and server model, when present
 *   response.completed           terminal: success; final id, model and usage
 *   response.failed              terminal: failure; `response.error.code`
 *   response.incomplete          terminal: incomplete; `response.incomplete_details.reason`
 *   error                        terminal: a stream-level error object
 *
 * Every other event type (output item / content part lifecycle, `output_text.done`, reasoning
 * summaries, refusals' own lifecycle, …) is counted and ignored: none of them is needed to
 * render text, and `output_text.done` repeats text the deltas already delivered. A refusal's
 * text arrives as `response.refusal.delta`, which is rendered like output text so a refusal is
 * not shown as an empty answer.
 *
 * A malformed event (unparseable JSON, a non-object) is isolated: counted and skipped. It
 * cannot end the stream or poison later events. Anything after the first terminal event is
 * ignored and counted as a duplicate.
 */

// ---------------------------------------------------------------------------
// SSE decoding
// ---------------------------------------------------------------------------

export interface SseEvent {
  /** The `event:` field, or null when the server sent none (the type is then in the data). */
  readonly event: string | null;
  readonly data: string;
}

export interface SseDecoder {
  /** Feed the next text chunk; returns the events it completed. */
  push(chunk: string): SseEvent[];
  /** End of stream: returns a final event the server left unterminated, if it has data. */
  end(): SseEvent[];
}

export function createSseDecoder(): SseDecoder {
  let buffer = "";
  let event: string | null = null;
  let data: string[] = [];
  // A chunk that ends in "\r" may be the first half of "\r\n"; the "\n" that starts the next
  // chunk must not then be read as a second, empty line (which would dispatch early).
  let skipLeadingLf = false;

  const dispatch = (out: SseEvent[]) => {
    if (data.length > 0) out.push({ event, data: data.join("\n") });
    event = null;
    data = [];
  };

  const line = (text: string, out: SseEvent[]) => {
    if (text === "") {
      dispatch(out);
      return;
    }
    if (text.startsWith(":")) return; // comment / keep-alive
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    // `id`, `retry` and unknown fields carry nothing LODNARB uses.
  };

  return {
    push(chunk) {
      const out: SseEvent[] = [];
      let text = chunk;
      if (skipLeadingLf && text.startsWith("\n")) text = text.slice(1);
      skipLeadingLf = false;
      buffer += text;
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const c = buffer[i];
        if (c !== "\n" && c !== "\r") continue;
        line(buffer.slice(start, i), out);
        if (c === "\r") {
          if (i + 1 < buffer.length) {
            if (buffer[i + 1] === "\n") i++;
          } else {
            skipLeadingLf = true;
          }
        }
        start = i + 1;
      }
      buffer = buffer.slice(start);
      return out;
    },
    end() {
      const out: SseEvent[] = [];
      if (buffer !== "") line(buffer, out);
      buffer = "";
      dispatch(out);
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Responses events
// ---------------------------------------------------------------------------

/** Token usage, exactly as reported. A field the server did not send stays absent. */
export interface ResponsesUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
}

export type ResponsesTerminal =
  | { readonly kind: "completed" }
  | { readonly kind: "failed"; readonly code: string | null }
  | { readonly kind: "incomplete"; readonly reason: string | null }
  /** A stream-level `error` event (no response object). */
  | { readonly kind: "error"; readonly code: string | null };

export interface ResponsesStreamState {
  readonly text: string;
  readonly responseId: string | null;
  readonly responseModel: string | null;
  readonly usage: ResponsesUsage | null;
  readonly terminal: ResponsesTerminal | null;
  readonly deltas: number;
  readonly malformed: number;
  readonly ignored: number;
  readonly afterTerminal: number;
}

export interface ResponsesReducer {
  /** Apply one SSE event. Returns the visible text it added ("" for none). */
  apply(e: SseEvent): string;
  state(): ResponsesStreamState;
}

const finiteCount = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const sane = (v: unknown, max = 200): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : null;

const codeOf = (v: unknown): string | null =>
  typeof v === "string" && /^[A-Za-z0-9_.-]{1,96}$/.test(v) ? v : null;

/** `response.usage` → the fields actually reported. Null when there is no usage object. */
export function parseResponsesUsage(raw: unknown): ResponsesUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const inDetails = u.input_tokens_details as Record<string, unknown> | undefined;
  const outDetails = u.output_tokens_details as Record<string, unknown> | undefined;
  const usage: ResponsesUsage = {};
  const set = (k: keyof ResponsesUsage, v: number | undefined) => {
    if (v !== undefined) usage[k] = v;
  };
  set("inputTokens", finiteCount(u.input_tokens));
  set("cachedInputTokens", finiteCount(inDetails && typeof inDetails === "object" ? inDetails.cached_tokens : undefined));
  set("outputTokens", finiteCount(u.output_tokens));
  set("reasoningTokens", finiteCount(outDetails && typeof outDetails === "object" ? outDetails.reasoning_tokens : undefined));
  set("totalTokens", finiteCount(u.total_tokens));
  return Object.keys(usage).length > 0 ? usage : null;
}

export function createResponsesReducer(): ResponsesReducer {
  let text = "";
  let responseId: string | null = null;
  let responseModel: string | null = null;
  let usage: ResponsesUsage | null = null;
  let terminal: ResponsesTerminal | null = null;
  let deltas = 0;
  let malformed = 0;
  let ignored = 0;
  let afterTerminal = 0;

  const noteResponse = (r: unknown) => {
    if (!r || typeof r !== "object") return;
    const o = r as Record<string, unknown>;
    responseId = sane(o.id) ?? responseId;
    responseModel = sane(o.model) ?? responseModel;
    const u = parseResponsesUsage(o.usage);
    if (u) usage = u;
  };

  return {
    apply(e) {
      if (e.data === "[DONE]") return "";
      let parsed: unknown;
      try {
        parsed = JSON.parse(e.data);
      } catch {
        malformed++;
        return "";
      }
      if (!parsed || typeof parsed !== "object") {
        malformed++;
        return "";
      }
      const o = parsed as Record<string, unknown>;
      const type = typeof o.type === "string" ? o.type : e.event;
      if (terminal) {
        afterTerminal++;
        return "";
      }
      switch (type) {
        case "response.output_text.delta":
        case "response.refusal.delta": {
          if (typeof o.delta !== "string") {
            malformed++;
            return "";
          }
          deltas++;
          text += o.delta;
          return o.delta;
        }
        case "response.created":
        case "response.in_progress":
          noteResponse(o.response);
          return "";
        case "response.completed":
          noteResponse(o.response);
          terminal = { kind: "completed" };
          return "";
        case "response.failed": {
          noteResponse(o.response);
          const err = (o.response as Record<string, unknown> | undefined)?.error as Record<string, unknown> | undefined;
          terminal = { kind: "failed", code: codeOf(err && typeof err === "object" ? err.code : undefined) };
          return "";
        }
        case "response.incomplete": {
          noteResponse(o.response);
          const d = (o.response as Record<string, unknown> | undefined)?.incomplete_details as Record<string, unknown> | undefined;
          terminal = { kind: "incomplete", reason: codeOf(d && typeof d === "object" ? d.reason : undefined) };
          return "";
        }
        case "error": {
          const err = (o.error && typeof o.error === "object" ? o.error : o) as Record<string, unknown>;
          terminal = { kind: "error", code: codeOf(err.code) };
          return "";
        }
        default:
          ignored++;
          return "";
      }
    },
    state: () => ({ text, responseId, responseModel, usage, terminal, deltas, malformed, ignored, afterTerminal }),
  };
}
