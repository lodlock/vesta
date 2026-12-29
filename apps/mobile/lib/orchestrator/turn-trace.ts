/**
 * What this turn's answer was actually made of: raw → parsed → rendered.
 *
 * ## The question it exists to answer
 *
 * A turn can produce wrong user-facing text in four different ways, and from
 * the outside they look identical:
 *
 *   1. the backend returned that text on this turn (the model misbehaved);
 *   2. the backend returned something else and the parser rendered this;
 *   3. no generation ran at all and something earlier was shown again;
 *   4. a generation ran but against a session holding another pass's tokens,
 *      so the model continued a conversation the prompt does not contain.
 *
 * Nothing in LODNARB could previously tell those apart after the fact.
 * `lib/llm/run-record.ts` says what ran most recently per purpose,
 * `generation-metadata.ts` says what produced a stored message — neither keeps
 * the RAW text, neither keeps the parse outcome, and neither says which turn a
 * value belongs to. So a conversation that kept reproducing one structured
 * object could not be shown to be re-generating it rather than replaying it.
 *
 * This module keeps all three artifacts, per generation pass, each stamped with
 * the turn that produced it. Case 3 then shows up as a turn with no passes;
 * case 1 as distinct turn ids with identical `rawFingerprint`; case 2 as a raw
 * and a rendered value that disagree; case 4 as a pass whose `sessionScope`
 * says the native session was continued when it should have been reset.
 *
 * ## Rules it follows, which are the house rules
 *
 * - **Nothing is invented.** A metric a pass did not report stays `undefined`
 *   and renders as not reported. There is no `0` standing in for "unknown".
 * - **It never reaches the model.** A trace is a sibling of the conversation,
 *   never a message in it; held by `__tests__/turn-trace-isolation.test.ts`.
 * - **Process-local and never persisted.** It describes runtime events in this
 *   process, like `lastFallbackExecution`. A stored copy would outlive the
 *   session it describes and start explaining turns it never saw.
 * - **Bounded.** The last {@link TURN_TRACE_CAPACITY} turns, each pass's text
 *   truncated to {@link TRACE_TEXT_LIMIT} characters, with the fingerprint
 *   taken over the FULL text so truncation cannot make two different outputs
 *   look like a repeat.
 * - **Content follows the one diagnostic privacy rule** (`lib/diagnostics/
 *   privacy-policy.ts`, BUGS #126). The user's words, the raw output, the
 *   rendered reply and any free-text tool detail are KEPT only when the content
 *   opt-in is live as the turn begins, and only until it expires; otherwise the
 *   trace holds lengths, fingerprints, channels and outcomes, never the words.
 *   An opt-out purges kept text at once; with diagnostic recording off, no new
 *   turn is recorded at all.
 */

import { sha256Utf8 } from "../crypto/sha256";
import {
  admitContent,
  contentStillValid,
  diagnosticContentUntil,
  diagnosticRecordingEnabled,
  registerDiagnosticStore,
} from "../diagnostics/privacy-policy";
import type { EngineSurface } from "../llm/engine-owner";

/** Turns kept. Enough to see a repeat establish itself, small enough to read. */
export const TURN_TRACE_CAPACITY = 8;
/** Per-field character cap. A trace is evidence, not a transcript. */
export const TRACE_TEXT_LIMIT = 600;

/** Which generation inside a turn produced a record. */
export type TurnPassKind =
  /** The first-pass answer — the only one a fallback may replace. */
  | "primary"
  /**
   * The one fallback attempt, which generated after the primary failed.
   *
   * A separate kind rather than a flag on `primary`, because the two ran on
   * DIFFERENT lanes against different session state: a fallback is the only
   * thing in a turn that moves the live session from one backend to another,
   * and recording both under one kind is what let the primary's session
   * decision be printed above the fallback's output.
   */
  | "fallback"
  /** The second pass that answers from a read/query tool's data. */
  | "query-followup"
  /** The retry after unparseable tool-call JSON. */
  | "malformed-retry"
  /** The user has sampling values of their own and the first pass was an action. */
  | "action-recheck";

/** The session state a pass generated against, as the backend decided it. */
export interface TurnPassSessionScope {
  /** The lane that generated, from the engine's loaded-session reader. */
  backend: string;
  /** Which scope rule fired: `reuse`, `conversation-changed`, … */
  rule: string;
  /** True when the native conversation state was dropped before this pass. */
  reset: boolean;
  reason: string;
  /**
   * The shared session held tokens no message array accounted for when this
   * pass was decided. Recorded beside `rule` rather than left to be read out of
   * the sentence: `rule: "dirty"` says a reset happened, and this says the
   * state that made it necessary — which is still worth printing on a pass that
   * reset for some other reason.
   */
  dirty?: boolean;
  /** Why it was dirty, verbatim from the shared list. Absent when it was not. */
  dirtyReason?: string;
  /**
   * The session's KV had been built from a history LODNARB trimmed. Carried from
   * the scope, so a turn after the trim says so instead of reporting the
   * per-turn `historyTrimmed: false` that `docs/BUGS.md` #46 is about.
   */
  historyTrimmed?: boolean;
  /** Turns the session had already accumulated before this pass. */
  turnsHeld?: number;
}

/**
 * How a pass's raw output divided into the three channels.
 *
 * Booleans, lengths and a marker name — never the reasoning TEXT. A reasoning
 * block is the most private thing a model produces, and recording it for
 * diagnostics would be storing chain-of-thought for no reason: the questions
 * this screen answers are "did it reason", "how much" and "was the payload
 * kept out of the prose", and a count answers all three. (`rawPreview` is a
 * different, pre-existing field: it is the raw bytes, bounded and
 * process-local, and it is what "raw -> parsed -> rendered" means.)
 */
export interface TurnPassChannels {
  /** A reasoning block was detected in this pass's output. */
  reasoning: boolean;
  /** Characters inside it. Absent when there was none. */
  reasoningChars?: number;
  /** The opening marker, verbatim. */
  reasoningMarker?: string;
  /** The block never closed: truncated, or the runtime dropped the tag. */
  reasoningOpen: boolean;
  /**
   * What the structured channel held.
   *
   *   none         no payload at all; the output was prose.
   *   complete     the object closed and parsed as a tool call.
   *   incomplete   it never closed — truncated by the token limit or a stop.
   *   unparseable  it closed, named a tool, and is not JSON.
   */
  protocol: "none" | "complete" | "incomplete" | "unparseable";
  /** Characters in the payload. Absent when there was none. */
  protocolChars?: number;
  /** Characters of ordinary prose left after both channels were removed. */
  proseChars: number;
  /**
   * The payload was withheld from everything the user can read.
   *
   * True whenever a payload was detected, because the classifier withholds it
   * up front rather than showing it and erasing it. Recorded explicitly so a
   * regression here is visible rather than inferred from an absence.
   */
  protocolHidden: boolean;
}

/** What happened to a tool call this pass produced. */
export interface TurnPassTool {
  name: string;
  /** Tool plus normalized arguments, so a repeat is detectable. */
  fingerprint: string;
  /** Which dispatch of this turn it was, 1-based. */
  hop: number;
  /** The loop ledger's verdict: `admitted`, or the rule that refused. */
  loop: string;
  /**
   * What the dispatch did. Absent when nothing was dispatched — a confirm gate
   * and a refusal are both recorded here in words, never as a silent absence.
   * Operational: a state and a rule/code, never the user's words.
   */
  outcome?: string;
  /**
   * The free-text reason behind the outcome (a guard's reason, a tool error).
   * It can quote the user, so it is content: kept only under the opt-in.
   */
  detail?: string;
}

/** One generation inside a turn: what came back, and what was made of it. */
export interface TurnPassTrace {
  kind: TurnPassKind;
  startedAt: number;
  /**
   * RAW backend text, truncated. The bytes before any parsing. Empty when the
   * turn's content was withheld or has expired (see {@link TurnTrace.contentUntil}).
   */
  rawPreview: string;
  /** Characters in the untruncated raw text. */
  rawLength: number;
  /**
   * SHA-256 of the FULL raw text, first 12 hex characters.
   *
   * Over the full text, not the preview, so two long answers that differ only
   * past the truncation point are not reported as a repeat. Its only job is
   * equality: identical fingerprints on two different turn ids means the model
   * really did generate the same bytes twice, which is a session/prompt
   * problem — not a replayed object.
   */
  rawFingerprint: string;
  /** What the structured parser made of it, or null for prose. */
  parsed: { tool: string; parameterKeys: string[] } | null;
  /**
   * Set when this pass produced NO text because the attempt FAILED.
   *
   * A failed attempt is still a generation that ran, and it is the half of a
   * fallback turn that explains the other half — so it is a pass of its own
   * rather than a note on the pass that succeeded. Its `rawFingerprint` is
   * {@link FINGERPRINT_NO_OUTPUT}, because there are no bytes to hash.
   */
  failure?: { class: string; reason: string };
  /** The lane and session scope this pass ran against, when reported. */
  sessionScope?: TurnPassSessionScope;
  /** The three channels this pass's output divided into. */
  channels?: TurnPassChannels;
  /** The tool this pass produced, and what happened to it. */
  tool?: TurnPassTool;
  promptTokens?: number;
  generatedTokens?: number;
}

/** One user turn, with every pass it ran and the text it finally showed. */
export interface TurnTrace {
  /** Unique to this turn in this process. The identity every record carries. */
  turnId: string;
  /**
   * Which surface ran this turn.
   *
   * Recorded because "neither of them is chat" was the only thing a reader
   * could tell about an assist turn and a background pass, and because a trace
   * whose passes came from two surfaces is unreadable rather than merely
   * incomplete — see `docs/BUGS.md` #43 and `lib/llm/engine-owner.ts`.
   */
  surface: EngineSurface;
  conversationId: string | null;
  /** The user message this turn answers, when the caller knows its id. */
  userMessageId: string | null;
  /** The user's words, truncated; empty when content was withheld or expired. */
  userTextPreview: string;
  /** Characters the user's message had. Always recorded. */
  userTextLength: number;
  /**
   * Until when this turn's content (user text, raw output, rendered reply, tool
   * detail) may be read; `0` = withheld (the opt-in was not live when the turn
   * began) or purged. Decided once per turn, at `beginTurn`.
   */
  contentUntil: number;
  startedAt: number;
  finishedAt: number | null;
  /**
   * Every generation this turn ran, in order. EMPTY means no generation ran —
   * a deterministic answer, a routed tool call, or a turn that showed something
   * without producing it.
   */
  passes: TurnPassTrace[];
  /**
   * What LODNARB asked the runtime to do about reasoning on this turn.
   *
   * Three values, and the third is not a missing one: `true`/`false` is a
   * switch LODNARB sent, and `null` means it sent NOTHING and the model's own
   * chat-template default stood. Undefined means the turn never got as far as
   * resolving it — a deterministic answer, or a routed call.
   */
  thinkingRequested?: boolean | null;
  /**
   * What the user was finally shown, truncated, and how it was classified.
   *
   * `source` says which CHANNEL the text came from, which `kind` cannot: an
   * `OrchestratorResponse` of `type: "text"` is model prose on one path, a
   * guard's own refusal sentence on another and a loop-protection message on a
   * third, and telling them apart afterwards was impossible.
   */
  rendered:
    | { kind: string; contentPreview: string; contentLength: number; source?: string }
    | null;
}

/** The turn's content as it may be kept: the bounded text, or "" when withheld. */
function keep(turn: TurnTrace, text: string): string {
  return admitContent(text, turn.contentUntil, TRACE_TEXT_LIMIT) ?? "";
}

function blankContent(turn: TurnTrace): void {
  turn.contentUntil = 0;
  turn.userTextPreview = "";
  for (const p of turn.passes) {
    p.rawPreview = "";
    if (p.tool) delete p.tool.detail;
    if (p.tool?.fingerprint.startsWith("raw:")) p.tool.fingerprint = FINGERPRINT_UNAVAILABLE;
  }
  if (turn.rendered) turn.rendered.contentPreview = "";
}

/**
 * The value {@link TurnPassTrace.rawFingerprint} carries when it could not be
 * computed.
 *
 * Exported because every consumer has to EXCLUDE it from equality: it is a
 * constant, so two passes that both failed to hash would otherwise compare
 * equal and manufacture exactly the repeat the field exists to detect. See
 * `repeatedRawTurns` in `lib/diagnostics/turn-trace-report.ts`.
 */
export const FINGERPRINT_UNAVAILABLE = "unavailable";

/**
 * The value a pass that emitted NOTHING carries instead of a digest.
 *
 * `sha256("")` is a perfectly good constant, and that is exactly the problem:
 * two passes that each produced no text would compare equal and be reported as
 * the backend re-generating one turn's answer on another. A failed attempt
 * emits no bytes, so it gets a sentinel every consumer excludes from equality
 * for the same reason as {@link FINGERPRINT_UNAVAILABLE} — and the two are kept
 * apart, because "there was nothing to hash" and "there were bytes and hashing
 * failed" are different facts.
 */
export const FINGERPRINT_NO_OUTPUT = "no-output";

/**
 * The fingerprint this module records for a pass's raw output.
 *
 * Exported because the per-turn loop ledger has to compare the SAME value: a
 * second, independently-computed digest of the same bytes would be a second
 * definition of "identical output", and the two would eventually disagree.
 */
export function rawOutputFingerprint(text: string): string {
  return fingerprint(text);
}

function fingerprint(text: string): string {
  if (text.length === 0) return FINGERPRINT_NO_OUTPUT;
  // The only call in this module that runs anything but object construction,
  // so it is the only one that could throw — and a trace must never be able to
  // fail the turn it is describing.
  try {
    return sha256Utf8(text).slice(0, 12);
  } catch {
    return FINGERPRINT_UNAVAILABLE;
  }
}

const traces: TurnTrace[] = [];
/**
 * The turn open on each surface, at most one apiece.
 *
 * One slot for the whole process is what made `docs/BUGS.md` #43 a trace
 * corruption and not merely an interleaving: `beginTurn` CLOSED whatever was
 * open, so an assist invocation closed the chat turn's trace and the chat's
 * later passes — a read-tool follow-up, a malformed-JSON retry — were recorded
 * against the assist turn. The engine claim now stops the two surfaces
 * GENERATING at once, but it deliberately does not stop an assist turn
 * existing while a chat turn generates: a spoken "set a 30 second timer" is
 * answered by the deterministic parser, needs no engine, and must not be
 * refused. So a surface is the key, and the surfaces cannot overwrite each
 * other's record whether or not they ever touch the model.
 */
const openTurns = new Map<EngineSurface, TurnTrace>();
let counter = 0;

/** A copy that holds no words, whatever the opt-in says. For a report that is kept. */
export function turnWithoutContent(turn: TurnTrace): TurnTrace {
  const copy = JSON.parse(JSON.stringify(turn)) as TurnTrace;
  blankContent(copy);
  return copy;
}

// One of the diagnostic stores an opt-out purges and a Clear empties.
registerDiagnosticStore({
  name: "turn-trace",
  purgeContent() {
    for (const t of traces) blankContent(t);
  },
  clear() {
    // A turn still in flight keeps its slot so its remaining passes are not
    // attributed elsewhere; everything finished is forgotten.
    const open = new Set(openTurns.values());
    for (let i = traces.length - 1; i >= 0; i--) if (!open.has(traces[i])) traces.splice(i, 1);
  },
});

/**
 * Open a turn on one surface. Returns its id.
 *
 * An already-open turn ON THAT SURFACE is CLOSED first rather than nested: a
 * turn that never reached {@link finishTurn} failed or was cancelled, and
 * leaving it open would attribute the next turn's passes to it — exactly the
 * confusion this module exists to remove. Another surface's open turn is left
 * alone, which is the half that was missing.
 */
export function beginTurn(entry: {
  surface: EngineSurface;
  conversationId: string | null;
  userMessageId: string | null;
  userText: string;
  now?: number;
}): string {
  if (openTurns.has(entry.surface)) finishTurn(entry.surface, null);
  counter += 1;
  const startedAt = entry.now ?? Date.now();
  const turnId = `${entry.surface}-turn-${counter}-${startedAt.toString(36)}`;
  // Diagnostic recording off: no trace at all. The id is still returned so a
  // caller never has to branch; every later note is a no-op with no open turn.
  if (!diagnosticRecordingEnabled()) return turnId;
  const turn: TurnTrace = {
    turnId,
    surface: entry.surface,
    conversationId: entry.conversationId,
    userMessageId: entry.userMessageId,
    userTextPreview: "",
    userTextLength: entry.userText.length,
    contentUntil: diagnosticContentUntil(startedAt),
    startedAt,
    finishedAt: null,
    passes: [],
    rendered: null,
  };
  turn.userTextPreview = keep(turn, entry.userText);
  openTurns.set(entry.surface, turn);
  traces.push(turn);
  while (traces.length > TURN_TRACE_CAPACITY) traces.shift();
  return turn.turnId;
}
/**
 * Record one generation's raw output against the open turn.
 *
 * A no-op when no turn is open, because a trace with no turn to belong to is
 * precisely the unattributable record this module replaces. Instrumentation
 * must never be able to fail a turn, so nothing here throws.
 */
export function noteTurnPass(
  surface: EngineSurface,
  pass: {
    kind: TurnPassKind;
    raw: string;
    /** Present when the attempt failed instead of answering. `raw` is then "". */
    failure?: { class: string; reason: string };
    sessionScope?: TurnPassSessionScope;
    channels?: TurnPassChannels;
    promptTokens?: number;
    generatedTokens?: number;
    now?: number;
  },
): void {
  const openTurn = openTurns.get(surface);
  if (!openTurn) return;
  openTurn.passes.push({
    kind: pass.kind,
    startedAt: pass.now ?? Date.now(),
    rawPreview: keep(openTurn, pass.raw),
    rawLength: pass.raw.length,
    rawFingerprint: fingerprint(pass.raw),
    parsed: null,
    ...(pass.failure ? { failure: pass.failure } : {}),
    ...(pass.sessionScope ? { sessionScope: pass.sessionScope } : {}),
    ...(pass.channels ? { channels: pass.channels } : {}),
    ...(pass.promptTokens === undefined ? {} : { promptTokens: pass.promptTokens }),
    ...(pass.generatedTokens === undefined
      ? {}
      : { generatedTokens: pass.generatedTokens }),
  });
}

/**
 * Attach the structured parse of the most recent pass.
 *
 * Separate from {@link noteTurnPass} because the parse happens after the raw
 * text is in hand, and because a pass with raw text and NO parse is a real and
 * interesting state (prose, or JSON the parser rejected) that must be
 * distinguishable from a pass nobody parsed.
 *
 * `parameters` is read defensively, and that is not habit. The module's rule is
 * that instrumentation must never be able to fail the turn it describes, and
 * this line could: `Object.keys(undefined)` throws, the orchestrator calls this
 * inside the try whose catch produces `{ type: "error" }`, and a model reply of
 * `{"tool":"general_chat"}` with no `parameters` key was therefore reported as a
 * failed turn. `response-parser.asToolCall` now normalizes that at the parse
 * boundary; this is the second, independent reason it cannot happen — a trace
 * must hold even for a caller that builds a call some other way.
 */
export function noteTurnParse(
  surface: EngineSurface,
  parsed: { tool: string; parameters?: Record<string, unknown> } | null,
): void {
  const openTurn = openTurns.get(surface);
  const pass = openTurn?.passes[openTurn.passes.length - 1];
  if (!pass) return;
  pass.parsed = parsed
    ? {
        tool: parsed.tool,
        parameterKeys:
          parsed.parameters && typeof parsed.parameters === "object"
            ? Object.keys(parsed.parameters).sort()
            : [],
      }
    : null;
}

/**
 * Attach what happened to the most recent pass's tool call.
 *
 * Separate from the parse for the same reason the parse is separate from the
 * raw text: a call can be parsed and then refused by a guard, gated for
 * confirmation, bounded by loop protection, or dispatched — four different
 * outcomes that all look like "a tool was parsed" from the parse alone.
 */
export function noteTurnTool(surface: EngineSurface, tool: TurnPassTool): void {
  const openTurn = openTurns.get(surface);
  const pass = openTurn?.passes[openTurn.passes.length - 1];
  if (!pass || !openTurn) return;
  // The fingerprint is a digest, except in the one fallback where hashing
  // failed and it is the raw arguments: content, withheld like any other.
  const fingerprint =
    tool.fingerprint.startsWith("raw:") && !contentStillValid(openTurn.contentUntil)
      ? FINGERPRINT_UNAVAILABLE
      : tool.fingerprint;
  const { detail, ...rest } = tool;
  pass.tool = { ...rest, fingerprint };
  const kept = detail === undefined ? "" : keep(openTurn, detail);
  if (kept) pass.tool.detail = kept;
}

/**
 * Record the outcome on a tool already noted for the most recent pass.
 *
 * `outcome` is operational (a state and a rule or code). `detail` is the
 * free-text reason, which can quote the user: kept only under the opt-in.
 */
export function noteTurnToolOutcome(surface: EngineSurface, outcome: string, detail?: string): void {
  const openTurn = openTurns.get(surface);
  const pass = openTurn?.passes[openTurn.passes.length - 1];
  if (!openTurn || !pass?.tool) return;
  pass.tool.outcome = outcome;
  const kept = detail === undefined ? "" : keep(openTurn, detail);
  if (kept) pass.tool.detail = kept;
  else delete pass.tool.detail;
}

/**
 * Record what LODNARB asked the runtime about reasoning for this turn.
 *
 * `null` is "nothing was sent", which is a different fact from `false`.
 */
export function noteTurnThinking(
  surface: EngineSurface,
  requested: boolean | null,
): void {
  const openTurn = openTurns.get(surface);
  if (!openTurn) return;
  openTurn.thinkingRequested = requested;
}

/** Close this surface's open turn with what the user was shown. */
export function finishTurn(
  surface: EngineSurface,
  rendered: { kind: string; content: string; source?: string } | null,
  now?: number,
): void {
  const openTurn = openTurns.get(surface);
  if (!openTurn) return;
  openTurn.finishedAt = now ?? Date.now();
  openTurn.rendered = rendered
    ? {
        kind: rendered.kind,
        contentPreview: keep(openTurn, rendered.content),
        contentLength: rendered.content.length,
        ...(rendered.source ? { source: rendered.source } : {}),
      }
    : null;
  openTurns.delete(surface);
}

/**
 * Newest last. A copy, so a reader cannot mutate the log. Content whose opt-in
 * has expired is blanked here, in the store as well as in the copy, so an
 * expired window is never read back.
 */
export function turnTraces(now = Date.now()): TurnTrace[] {
  for (const turn of traces) {
    if (turn.contentUntil !== 0 && !contentStillValid(turn.contentUntil, now)) blankContent(turn);
  }
  return traces.map((turn) => ({
    ...turn,
    passes: turn.passes.map((p) => ({
      ...p,
      ...(p.tool ? { tool: { ...p.tool } } : {}),
      ...(p.channels ? { channels: { ...p.channels } } : {}),
    })),
    ...(turn.rendered ? { rendered: { ...turn.rendered } } : {}),
  }));
}

/**
 * The turns open as this was read, by surface — for a report drawn mid-turn.
 *
 * A list rather than one id because there can legitimately be two: a chat turn
 * generating while a spoken "set a timer" is answered deterministically. A
 * reader that only ever saw one of them would describe the other's passes as
 * belonging to a turn that had finished.
 */
export function openTurnIds(): { surface: EngineSurface; turnId: string }[] {
  return [...openTurns.values()].map((t) => ({ surface: t.surface, turnId: t.turnId }));
}

/** Tests only. */
export function __resetTurnTracesForTests(): void {
  traces.length = 0;
  openTurns.clear();
  counter = 0;
}
