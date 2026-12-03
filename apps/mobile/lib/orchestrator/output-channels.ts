// The three channels a generation's raw output carries, separated ONCE.
//
// This module is PURE: a function of the accumulated raw text and nothing
// else. No clock, no I/O, no engine, no backend id. That is deliberate — the
// three lanes hand up raw text that differs in what it contains and not in how
// it has to be read, so one classifier serves all three and there is nowhere
// to add a per-backend special case.
//
// ## The three channels
//
//   1. REASONING          what the model thought, delimited by a marker pair
//                         the model's own format publishes
//                         (`THINKING_MARKER_PAIRS`). May appear in the
//                         Thinking UI according to LODNARB's policy. It is NOT
//                         final prose and it is NOT protocol.
//   2. PROTOCOL           the structured tool-call payload. Accumulated across
//                         streaming chunks, tied to the pass that produced it,
//                         and NEVER rendered as ordinary assistant prose.
//   3. PROSE              what is left: ordinary assistant text. Only this
//                         channel becomes a visible chat answer.
//
// ## Classify up front, never erase afterwards
//
// The previous arrangement had no protocol channel at all. `StreamingBubble`
// rendered the accumulated raw text with a display-only think-tag split, so a
// tool-call turn flashed `{"tool":"set_alarm","parameters":{"time":"07:` into
// the chat bubble character by character and a reasoning turn showed a literal
// `<think>` for as long as the block stayed open (which is almost certainly
// `docs/BUGS.md` #6's "intermittent raw `<think>` markup" — it reproduces
// whenever the close tag has not arrived yet). `onStreamReset` existed to wipe
// the bubble, but it is called only on the read/query path and the
// malformed-JSON retry, so an ordinary `set_alarm` left the JSON on screen
// until the final message replaced it.
//
// So the rule here is: a span that COULD still be protocol is withheld from
// prose until it is decided. Nothing is shown and then reclassified.
//
// ## What decides a protocol candidate
//
// A candidate opens at a `{` that begins the visible text or begins a line
// (optionally behind a ``` / ```json fence) — the three shapes a model
// actually emits a tool call in. From there the object is balanced
// string-aware, and then:
//
//   complete + parses + is a tool call  → PROTOCOL, with the call.
//   complete + parses + NOT a tool call → ordinary JSON PROSE, preserved as
//                                         prose, and the scan continues past
//                                         it. Arbitrary JSON never becomes a
//                                         tool call.
//   complete + does not parse + carries a `"tool"` key → PROTOCOL, defect
//                                         `unparseable`. Protocol intent is
//                                         not silently repaired and not
//                                         silently shown as prose.
//   complete + does not parse + no `"tool"` key → prose; the scan continues.
//   INCOMPLETE (never closed)           → PROTOCOL, defect `incomplete`,
//                                         withheld. `toolKeySeen` says whether
//                                         a tool key had arrived yet, which is
//                                         the only thing separating "a
//                                         truncated tool call" from "a
//                                         truncated JSON blob", and the
//                                         orchestrator branches on it.
//
// An incomplete candidate is withheld even when no tool key has arrived,
// because the alternative is exactly the EOS-during-partial-JSON prose leak
// this module exists to remove. The cost is narrow and stated: a turn whose
// ordinary JSON answer was truncated by the token limit now reports that it
// was cut off instead of showing the fragment.
//
// ## Consistency with `parseResponse`
//
// `response-parser.parseResponse` remains the authority on what a COMPLETE
// tool call is, and it is unchanged. `__tests__/output-channels.test.ts`
// asserts the two agree on every fixture: anything `parseResponse` calls a
// tool call, this module puts in the protocol channel, and vice versa. They
// are kept as separate functions because they answer different questions —
// "what is the call" and "which bytes may the user see".

import { THINKING_MARKER_PAIRS } from "../models/thinking-capability";
import type { ParsedToolCall } from "./types";

/**
 * A parsed JSON value as a `ParsedToolCall`, or null when it is not one.
 *
 * Lives here, with the channel rules, because "is this a tool call" is the
 * question that decides whether bytes are protocol or prose.
 *
 * The cast this replaces was `parsed as ParsedToolCall` guarded only by
 * `typeof parsed.tool === "string"`. So `{"tool":"general_chat"}` — which a
 * model can and does emit, since the prompt's example shows `parameters` but
 * nothing refuses a reply without one — became a `ParsedToolCall` whose
 * `parameters` was `undefined` while the type declares it required. Readers
 * then took fields off it: `turn-trace.noteTurnParse` called
 * `Object.keys(parameters)` and threw, and the orchestrator's catch turned
 * that into a terminal `{ type: "error" }` turn (`docs/BUGS.md` #40).
 *
 * Normalization is deliberately narrow — this is the whole of it:
 *
 *   - `tool` must be a non-empty string. Anything else is not a tool call.
 *   - `parameters` absent, null, or not an object becomes `{}`. The honest
 *     reading: the model named a tool and supplied no arguments.
 *     `validateParams` then names the missing required field.
 *   - an ARRAY `parameters` is not an object of arguments, so it becomes `{}`
 *     too rather than being indexed by number.
 *   - `message` is kept only when it is a string.
 *
 * Nothing else is repaired: an unknown tool name, a wrongly-typed argument and
 * a schema-invalid value all survive intact and are refused downstream by
 * `validateParams`, by name. Repairing them here would hide what the model
 * actually emitted from the only layer that reports it.
 */
export function asToolCall(parsed: unknown): ParsedToolCall | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = parsed as {
    tool?: unknown;
    parameters?: unknown;
    message?: unknown;
  };
  if (typeof value.tool !== "string" || value.tool.length === 0) return null;
  const parameters =
    value.parameters && typeof value.parameters === "object" && !Array.isArray(value.parameters)
      ? (value.parameters as Record<string, unknown>)
      : {};
  return {
    tool: value.tool,
    parameters,
    ...(typeof value.message === "string" ? { message: value.message } : {}),
  };
}

/** What is wrong with a protocol payload, when something is. */
export type ProtocolDefect =
  /** The object never closed: truncated by the token limit, EOS or a stop. */
  | "incomplete"
  /** It closed and is not JSON, while carrying a `"tool"` key. */
  | "unparseable";

/** The structured channel of one pass's output. */
export interface ProtocolChannel {
  /** The candidate's own bytes, verbatim, fence included when it had one. */
  raw: string;
  /** Span in the ORIGINAL raw text, so a caller can remove exactly it. */
  start: number;
  end: number;
  /** True when the object closed. */
  complete: boolean;
  /** The normalized call, when the payload is a valid one. */
  call: ParsedToolCall | null;
  /** Null when `call` is set. */
  defect: ProtocolDefect | null;
  /**
   * Whether a `"tool"` key had appeared in the candidate.
   *
   * The only honest separator between a truncated TOOL CALL and a truncated
   * JSON blob. A caller that wants to retry a malformed tool call should
   * require this; a caller that only wants to avoid leaking a fragment should
   * not.
   */
  toolKeySeen: boolean;
  /** True when the payload arrived inside a markdown code fence. */
  fenced: boolean;
}

/** Reasoning, protocol and prose, with the bytes each one owns. */
export interface OutputChannels {
  /** Reasoning text, trimmed, concatenated across blocks. Null when none. */
  reasoning: string | null;
  /** The opening marker that delimited it, verbatim. Null when none. */
  reasoningMarker: string | null;
  /** True when a reasoning block opened and never closed in this text. */
  reasoningOpen: boolean;
  /** The structured channel, or null when the output carries none. */
  protocol: ProtocolChannel | null;
  /**
   * Ordinary assistant text: reasoning removed, protocol removed, trimmed.
   *
   * The ONLY channel that may become a visible chat answer.
   */
  prose: string;
  /**
   * Reasoning removed and NOTHING else: the protocol payload is still here.
   *
   * What a parser wants. `stripThinkTags` returns this, because "remove the
   * reasoning" is its contract and a tool-call parser that was handed `prose`
   * would be handed the one thing it is looking for already deleted.
   */
  visible: string;
  /**
   * The raw text with the protocol span removed and nothing else touched.
   *
   * What a persisted assistant message should carry: reasoning markup survives
   * byte-for-byte (the Thinking UI and `observedThinkingBlock` both read it
   * back out of stored content), and the protocol payload is gone rather than
   * stripped-and-reinstated. Trimmed at the ends only.
   */
  display: string;
}

/** Where a reasoning block sat in the raw text. */
interface Span {
  start: number;
  end: number;
}

/**
 * Reasoning spans, the marker that carried them, and whether one is still open.
 *
 * Three cases, and the third is the one that leaked:
 *
 *   matched pair   `<think>…</think>` — the block is the inside.
 *   open, no close the model is still thinking (streaming), or the runtime
 *                  never emitted the close tag. EVERYTHING after the opener is
 *                  reasoning and there is no answer yet. Returning
 *                  `{ thinking: null, content: raw }` here — the previous
 *                  display behaviour — is what put a literal `<think>` in the
 *                  bubble.
 *   close, no open the open was never captured. Everything up to and including
 *                  the LAST close tag is reasoning, matching
 *                  `stripThinkTags`'s long-standing behaviour.
 */
function reasoningSpans(raw: string): {
  spans: Span[];
  text: string | null;
  marker: string | null;
  open: boolean;
} {
  for (const { open, close } of THINKING_MARKER_PAIRS) {
    const first = raw.indexOf(open);
    if (first !== -1) {
      const spans: Span[] = [];
      const parts: string[] = [];
      let cursor = first;
      let unclosed = false;
      while (cursor !== -1) {
        const closeAt = raw.indexOf(close, cursor + open.length);
        if (closeAt === -1) {
          spans.push({ start: cursor, end: raw.length });
          parts.push(raw.slice(cursor + open.length));
          unclosed = true;
          break;
        }
        spans.push({ start: cursor, end: closeAt + close.length });
        parts.push(raw.slice(cursor + open.length, closeAt));
        cursor = raw.indexOf(open, closeAt + close.length);
      }
      const text = parts.join("\n").trim();
      return { spans, text: text.length > 0 ? text : null, marker: open, open: unclosed };
    }
    // No opener. An orphan CLOSE still means everything before it was
    // reasoning the capture started in the middle of.
    const orphan = raw.lastIndexOf(close);
    if (orphan !== -1) {
      const text = raw.slice(0, orphan).trim();
      return {
        spans: [{ start: 0, end: orphan + close.length }],
        text: text.length > 0 ? text : null,
        marker: open,
        open: false,
      };
    }
  }
  return { spans: [], text: null, marker: null, open: false };
}

/** The visible text with reasoning removed, plus a map back to raw offsets. */
function removeSpans(raw: string, spans: readonly Span[]): { text: string; map: number[] } {
  const text: string[] = [];
  const map: number[] = [];
  let i = 0;
  for (const span of spans) {
    while (i < span.start) {
      text.push(raw[i]);
      map.push(i);
      i++;
    }
    i = Math.max(i, span.end);
  }
  while (i < raw.length) {
    text.push(raw[i]);
    map.push(i);
    i++;
  }
  return { text: text.join(""), map };
}

/** Index after the `}` that closes the object at `start`, or null if it never does. */
function balancedEnd(text: string, start: number): number | null {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    } else if (ch === '"') {
      // Skip string contents so braces inside a string are not counted.
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
    }
  }
  return null;
}

const FENCE = /^```(?:[a-zA-Z0-9_-]*)?[ \t]*\r?\n?/;

/**
 * Every position a protocol candidate may open at, in order.
 *
 * Start of the visible text or start of a line, optionally behind a fence.
 * Deliberately NOT "anywhere a `{` appears": a brace inside a sentence is
 * prose, and withholding the rest of a sentence because it mentioned one would
 * be a new way to lose the user's answer.
 */
function candidateStarts(visible: string): { brace: number; from: number; fenced: boolean }[] {
  const out: { brace: number; from: number; fenced: boolean }[] = [];
  for (let i = 0; i <= visible.length; i++) {
    if (i !== 0 && visible[i - 1] !== "\n") continue;
    let j = i;
    while (j < visible.length && (visible[j] === " " || visible[j] === "\t" || visible[j] === "\r")) j++;
    let fenced = false;
    const fence = visible.slice(j).match(FENCE);
    if (fence) {
      fenced = true;
      j += fence[0].length;
      while (j < visible.length && (visible[j] === " " || visible[j] === "\t" || visible[j] === "\r" || visible[j] === "\n")) j++;
    }
    if (visible[j] === "{") out.push({ brace: j, from: i, fenced });
  }
  return out;
}

const TOOL_KEY = /"tool"\s*:/;

/** The closing fence's end, when the candidate opened with one. */
function fenceEnd(visible: string, after: number): number {
  const rest = visible.slice(after);
  const match = rest.match(/^[ \t\r\n]*```[ \t]*\r?\n?/);
  return match ? after + match[0].length : after;
}

interface Found {
  /** Span in VISIBLE coordinates. */
  start: number;
  end: number;
  complete: boolean;
  call: ParsedToolCall | null;
  defect: ProtocolDefect | null;
  toolKeySeen: boolean;
  fenced: boolean;
}

function findProtocol(visible: string): Found | null {
  for (const candidate of candidateStarts(visible)) {
    const close = balancedEnd(visible, candidate.brace);
    const body = visible.slice(candidate.brace, close ?? visible.length);
    const toolKeySeen = TOOL_KEY.test(body);
    if (close === null) {
      // Still open. Withheld whatever it turns out to be — see the header.
      return {
        start: candidate.from,
        end: visible.length,
        complete: false,
        call: null,
        defect: "incomplete",
        toolKeySeen,
        fenced: candidate.fenced,
      };
    }
    let call: ParsedToolCall | null = null;
    let parsed = false;
    try {
      call = asToolCall(JSON.parse(body));
      parsed = true;
    } catch {
      parsed = false;
    }
    if (call) {
      return {
        start: candidate.from,
        end: fenceEnd(visible, close),
        complete: true,
        call,
        defect: null,
        toolKeySeen: true,
        fenced: candidate.fenced,
      };
    }
    if (!parsed && toolKeySeen) {
      return {
        start: candidate.from,
        end: fenceEnd(visible, close),
        complete: true,
        call: null,
        defect: "unparseable",
        toolKeySeen: true,
        fenced: candidate.fenced,
      };
    }
    // Ordinary JSON — valid and not a tool call, or not JSON and claiming to be
    // nothing. It stays prose, and the scan keeps looking for a real payload
    // after it.
  }
  // Nothing opened at a line start. A model that put a complete call at the end
  // of a sentence is still emitting protocol, and `parseResponse` finds it, so
  // this channel has to find it too or the two would disagree about the same
  // bytes.
  let depth = 0;
  let start = -1;
  for (let i = 0; i < visible.length; i++) {
    const ch = visible[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        const body = visible.slice(start, i + 1);
        if (TOOL_KEY.test(body)) {
          let call: ParsedToolCall | null = null;
          try {
            call = asToolCall(JSON.parse(body));
          } catch {
            call = null;
          }
          if (call) {
            return {
              start,
              end: i + 1,
              complete: true,
              call,
              defect: null,
              toolKeySeen: true,
              fenced: false,
            };
          }
        }
        start = -1;
      }
    } else if (ch === '"') {
      i++;
      while (i < visible.length && visible[i] !== '"') {
        if (visible[i] === "\\") i++;
        i++;
      }
    }
  }
  return null;
}

/**
 * Separate one pass's raw output into its three channels.
 *
 * Safe on partial text: call it on every accumulated prefix of a stream and it
 * will never put protocol bytes in `prose`.
 */
export function classifyOutput(raw: string): OutputChannels {
  const reasoning = reasoningSpans(raw);
  const { text: visible, map } = removeSpans(raw, reasoning.spans);
  const found = findProtocol(visible);

  if (!found) {
    return {
      reasoning: reasoning.text,
      reasoningMarker: reasoning.marker,
      reasoningOpen: reasoning.open,
      protocol: null,
      prose: visible.trim(),
      visible: visible.trim(),
      display: raw.trim(),
    };
  }

  // Back to raw coordinates. `map[i]` is the raw index of visible character i.
  // The END is mapped through the LAST character the span covers, not through
  // the one after it: a span that reaches the end of the visible text would
  // otherwise be read as reaching the end of RAW, and a reasoning block sitting
  // after the payload would be deleted from `display` along with it.
  const rawStart = found.start < map.length ? map[found.start] : raw.length;
  const rawEnd =
    found.end === 0
      ? 0
      : found.end - 1 < map.length
        ? map[found.end - 1] + 1
        : raw.length;

  const prose = (visible.slice(0, found.start) + visible.slice(found.end)).trim();
  const display = (raw.slice(0, rawStart) + raw.slice(rawEnd)).trim();

  return {
    reasoning: reasoning.text,
    reasoningMarker: reasoning.marker,
    reasoningOpen: reasoning.open,
    protocol: {
      raw: visible.slice(found.start, found.end),
      start: rawStart,
      end: rawEnd,
      complete: found.complete,
      call: found.call,
      defect: found.defect,
      toolKeySeen: found.toolKeySeen,
      fenced: found.fenced,
    },
    prose,
    visible: visible.trim(),
    display,
  };
}

/**
 * The display split: reasoning for the Thinking block, and what is left.
 *
 * One function for both the live stream and a persisted message, so the two
 * cannot disagree about where a block ends. The protocol channel is NOT
 * returned: a caller showing text to a user has no business rendering it, and
 * a caller that needs it calls {@link classifyOutput}.
 */
export function splitReasoning(text: string): {
  thinking: string | null;
  /** Prose only. Never protocol, never reasoning markup. */
  content: string;
  /** True while the reasoning block is still open. */
  open: boolean;
  /** True when a protocol payload was withheld from `content`. */
  protocolWithheld: boolean;
} {
  const channels = classifyOutput(text);
  return {
    thinking: channels.reasoning,
    content: channels.prose,
    open: channels.reasoningOpen,
    protocolWithheld: channels.protocol !== null,
  };
}
