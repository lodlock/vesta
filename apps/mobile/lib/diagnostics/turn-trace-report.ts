/**
 * "Recent turns: raw → parsed → rendered", read-only.
 *
 * Pure: it takes the process-local {@link TurnTrace} list and renders it.
 *
 * The question it answers is the one no other section could: when a turn shows
 * the wrong thing, WHERE did that thing come from. Four causes look identical
 * from the outside and this separates them:
 *
 *   no generation ran     the turn has no passes. The answer came from the
 *                         deterministic layer, the router lane, or — the bad
 *                         case — from nothing at all.
 *   the model said it     distinct turn ids, identical `rawFingerprint`. The
 *                         backend really did produce those bytes again, which
 *                         is a prompt or session problem, not a replay.
 *   the parser made it    raw and rendered disagree.
 *   a stale session       the pass CONTINUED retained conversation state. On a
 *                         GenieX lane, a continued session renders only the
 *                         tail of the message array, so the model answers from
 *                         history the prompt does not contain.
 *
 * Two house rules it follows. Nothing is invented: a token count a lane did not
 * report prints as "not reported", never as 0, which on this screen would read
 * as "generated nothing". And it never reaches the model — see
 * `lib/orchestrator/__tests__/turn-trace-isolation.test.ts`.
 */

import {
  FINGERPRINT_NO_OUTPUT,
  FINGERPRINT_UNAVAILABLE,
  openTurnId,
  turnTraces,
  type TurnPassTrace,
  type TurnTrace,
} from "../orchestrator/turn-trace";

/** Everything this section reads, so a test can supply it. */
export interface TurnTraceSnapshot {
  turns: TurnTrace[];
  /** A turn still in flight when the report was taken, if any. */
  openTurnId: string | null;
}

export function gatherTurnTraceReport(): TurnTraceSnapshot {
  return { turns: turnTraces(), openTurnId: openTurnId() };
}

/**
 * Turn ids that produced raw output byte-identical to an EARLIER turn's.
 *
 * The signal the structured-output investigation needed: a repeat across turn
 * ids proves the text was re-generated rather than replayed, which points at
 * the prompt or the session instead of at a cache. Compared on the fingerprint,
 * which is taken over the untruncated text.
 */
export function repeatedRawTurns(turns: TurnTrace[]): string[] {
  const seen = new Map<string, string>();
  const repeats: string[] = [];
  for (const turn of turns) {
    for (const pass of turn.passes) {
      // A fingerprint that could not be computed is a constant, so comparing it
      // would report every pair of unhashed passes as a repeat — inventing the
      // signal this function exists to find. Skipped, not treated as unequal.
      // The no-output sentinel is skipped for exactly the same reason: two
      // attempts that each failed before emitting a byte are not one answer
      // produced twice.
      if (
        pass.rawFingerprint === FINGERPRINT_UNAVAILABLE ||
        pass.rawFingerprint === FINGERPRINT_NO_OUTPUT
      ) {
        continue;
      }
      const first = seen.get(pass.rawFingerprint);
      if (first === undefined) {
        seen.set(pass.rawFingerprint, turn.turnId);
      } else if (first !== turn.turnId && !repeats.includes(turn.turnId)) {
        repeats.push(turn.turnId);
      }
    }
  }
  return repeats;
}

/**
 * The one line a collapsed section shows, and whether it is a failure.
 *
 * `attention` is set for a repeat and for a turn that rendered text without
 * generating anything, because a collapsed section is exactly where either
 * would go unnoticed.
 */
export function turnTraceHeadline(snapshot: TurnTraceSnapshot): {
  summary: string;
  attention: boolean;
} {
  const { turns } = snapshot;
  if (turns.length === 0) {
    return { summary: "no turn has been traced in this process", attention: false };
  }
  const repeats = repeatedRawTurns(turns);
  if (repeats.length > 0) {
    return {
      summary:
        `${repeats.length} of ${turns.length} traced turns re-generated raw output ` +
        `identical to an earlier turn's`,
      attention: true,
    };
  }
  const generated = turns.filter((t) => t.passes.length > 0).length;
  const continued = turns.filter((t) =>
    t.passes.some((p) => p.sessionScope && !p.sessionScope.reset),
  ).length;
  // Counted separately rather than folded into `generated`: an attempt that
  // failed before output DID run, and on a fallback turn it is the pass that
  // explains why the answer came from another lane.
  const failed = turns.filter((t) => t.passes.some((p) => p.failure)).length;
  return {
    summary:
      `${turns.length} turn(s) traced · ${generated} ran a generation · ` +
      `${continued} continued a retained session` +
      (failed > 0 ? ` · ${failed} had an attempt fail before output` : ""),
    attention: false,
  };
}

function tokens(value: number | undefined): string {
  return value === undefined ? "not reported" : String(value);
}

function passLines(pass: TurnPassTrace, index: number): string[] {
  // A failed attempt is printed as what it is. The "Parsed:" line's fallback
  // wording ("prose, or JSON the parser rejected") would be a claim about text
  // that never existed, and a raw preview of "" reads as an empty answer
  // rather than as an attempt that never got to answer.
  const body = pass.failure
    ? [
        `    Produced NO OUTPUT — this attempt failed: ${pass.failure.class}`,
        `      ${pass.failure.reason}`,
      ]
    : [
        `    Raw fingerprint: ${pass.rawFingerprint} · ${pass.rawLength} chars`,
        `    Raw output: ${JSON.stringify(pass.rawPreview)}`,
        `    Parsed: ${
          pass.parsed
            ? `${pass.parsed.tool}(${pass.parsed.parameterKeys.join(", ") || "no arguments"})`
            : "no tool call — prose, or JSON the parser rejected"
        }`,
        `    Prompt tokens: ${tokens(pass.promptTokens)} · generated: ${tokens(pass.generatedTokens)}`,
      ];
  return [
    `  Pass ${index + 1} (${pass.kind}) at ${new Date(pass.startedAt).toISOString()}`,
    ...body,
    // Read immediately before THIS pass's own generation, on the lane that was
    // about to run it. On a fallback turn the two passes therefore name two
    // different backends, which is the point: the session decision printed
    // here belongs to the output printed above it.
    ...(pass.sessionScope
      ? [
          `    Session: ${pass.sessionScope.backend} · ${pass.sessionScope.rule} · ` +
            `${pass.sessionScope.reset ? "RESET before this pass" : "continued"}`,
          `      ${pass.sessionScope.reason}`,
        ]
      : ["    Session: the loaded lane retains no conversation state"]),
  ];
}

function turnBlock(turn: TurnTrace, repeats: string[]): string[] {
  return [
    `${turn.turnId}${repeats.includes(turn.turnId) ? "  ← RE-GENERATED AN EARLIER TURN'S OUTPUT" : ""}`,
    `  Conversation: ${turn.conversationId ?? "none"} · user message: ${turn.userMessageId ?? "none"}`,
    `  Started: ${new Date(turn.startedAt).toISOString()}`,
    `  Finished: ${turn.finishedAt === null ? "not recorded (still open, or the turn threw)" : new Date(turn.finishedAt).toISOString()}`,
    `  User said: ${JSON.stringify(turn.userTextPreview)}`,
    ...(turn.passes.length === 0
      ? [
          "  Generations: NONE. Nothing was generated on this turn — a",
          "    deterministic answer, a routed tool call, or an answer that came",
          "    from somewhere other than a model.",
        ]
      : turn.passes.flatMap((pass, i) => passLines(pass, i))),
    `  Rendered: ${
      turn.rendered
        ? `${turn.rendered.kind} · ${turn.rendered.contentLength} chars · ${JSON.stringify(turn.rendered.contentPreview)}`
        : "nothing — the turn produced no response"
    }`,
  ];
}

/** The section body. */
export function turnTraceReportBlock(snapshot: TurnTraceSnapshot): string {
  const { turns, openTurnId } = snapshot;
  const repeats = repeatedRawTurns(turns);
  const header = [
    "RECENT TURNS: RAW → PARSED → RENDERED",
    "Read-only and process-local: this describes turns taken in THIS process",
    "and is never persisted. It never reaches the model.",
    "Every record carries the turn that produced it, so an answer that was not",
    "generated on its own turn is visible as such.",
    ...(openTurnId ? [`A turn is in flight as this was read: ${openTurnId}.`] : []),
    ...(repeats.length > 0
      ? [
          "",
          `RAW OUTPUT REPEATED ACROSS TURNS: ${repeats.join(", ")}. The backend`,
          "produced byte-identical text on more than one turn. Nothing is cached",
          "between turns, so this is a prompt or retained-session problem — check",
          "each pass's Session line below for one that CONTINUED a session.",
        ]
      : []),
  ];
  if (turns.length === 0) {
    return [
      ...header,
      "",
      "No turn has been traced in this process.",
      "That is not the same as 'no turn has run' — tracing starts with the first",
      "message this process handles.",
    ].join("\n");
  }
  return [...header, "", ...turns.flatMap((turn) => [...turnBlock(turn, repeats), ""])]
    .join("\n")
    .trimEnd();
}

/**
 * The compact form, for the clipboard summary.
 *
 * Bounded by what happened and not by how much: one line per turn, whatever a
 * turn had to say. See `SECTION_SUMMARY_MAX_BYTES` in report.ts.
 */
export function turnTraceReportSummary(snapshot: TurnTraceSnapshot): string {
  const { turns } = snapshot;
  const repeats = repeatedRawTurns(turns);
  const lines = [
    "RECENT TURNS: RAW → PARSED → RENDERED",
    `Outcome: ${turnTraceHeadline(snapshot).summary}`,
  ];
  if (repeats.length > 0) {
    lines.push(`Turns that re-generated an earlier turn's raw output: ${repeats.join(", ")}.`);
  }
  // Newest first and capped: a summary must not grow with the trace capacity.
  for (const turn of turns.slice(-4).reverse()) {
    const pass = turn.passes[turn.passes.length - 1];
    lines.push(
      `${turn.turnId}: ${turn.passes.length} pass(es)` +
        `${turn.passes.some((p) => p.failure) ? " · an attempt failed before output" : ""}` +
        `${pass ? ` · raw ${pass.rawFingerprint}` : " · no generation"}` +
        `${pass?.sessionScope ? ` · ${pass.sessionScope.reset ? "reset" : "continued"}` : ""}` +
        ` · rendered ${turn.rendered?.kind ?? "nothing"}`,
    );
  }
  return lines.join("\n");
}
