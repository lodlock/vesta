/**
 * WHERE the generation that has not come back is, inside one `generate()` call.
 *
 * The fourth diagnostics question, and the one none of the other three can
 * answer. `run-record.ts` says what ran most RECENTLY — it is written when a
 * lane finishes, so a generation that never finishes writes nothing at all.
 * `generation-metadata.ts` describes a stored message, which a stranded turn
 * never produces. `turn-trace.ts` records a pass once that pass has text.
 * `engine-owner.ts` says whose turn it is, which stays `generating` for as long
 * as the strand lasts. So a turn that entered `generate()` and never left was
 * indistinguishable from a turn decoding normally, and that is the exact
 * boundary a device re-test of `docs/BUGS.md` → *the stranded fallback
 * generation* needed named.
 *
 * It names four points, and the gaps between them are the findings:
 *
 *   `lock-wait`     the call exists and is QUEUED on the engine's mutex. No
 *                   lane has been asked for anything. A generation that sits
 *                   here is waiting on another engine operation, which is a
 *                   JS-side answer and rules the native layer out entirely.
 *   `lane-dispatch` the engine holds the lock and the loaded lane's own
 *                   `generate` has been entered. From here the wait is the
 *                   lane's: a chat template, a bridge call, a prefill.
 *   `streaming`     at least one token has crossed back. Whatever else is
 *                   true, the runtime is producing output.
 *   `settled`       the lane's promise resolved or rejected.
 *
 * ## One writer, one slot, no second definition
 *
 * `llm-engine.generate()` is the only writer, because it is the only place
 * that can see all four points for every lane — the lock it takes itself, the
 * dispatch it performs itself, and the tokens it already forwards through
 * `onToken`. No backend writes here: a per-lane writer would be a second
 * answer to a question about one shared engine, which is the defect class
 * `geniex-session-scope.ts` exists to end.
 *
 * Process-local and never persisted, for the same reason the engine owner is
 * not: after a restart nothing is generating, however the registry reads.
 *
 * ## Nothing here decides anything
 *
 * It is read by Diagnostics and by the fallback watchdog's own REPORT — the
 * sentence that says which boundary a stalled run stopped at. No control flow
 * branches on a phase, and the watchdog's deadline is armed and cancelled by
 * observed tokens rather than by a phase read from here.
 */

import type { ModelBackendId } from "../models/types";
import type { RunPurpose } from "./run-record";

export type GenerationPhase = "lock-wait" | "lane-dispatch" | "streaming" | "settled";

export interface GenerationProgress {
  /**
   * Monotonic within the process, minted when the call is created.
   *
   * It is what makes a stale writer harmless: generations are serialized by the
   * engine lock, but a call that is still unwinding can try to write after the
   * next one has begun, and the older sequence is simply refused. It also lets
   * a reader tell "the same generation is still where it was" from "a different
   * generation is now in that phase".
   */
  sequence: number;
  phase: GenerationPhase;
  /** When this phase was entered. */
  since: number;
  /** When the call was created — before the lock, so it includes the queue. */
  startedAt: number;
  purpose: RunPurpose;
  /**
   * The lane the engine dispatched to, once it has dispatched.
   *
   * Null in `lock-wait`, because nothing has been chosen yet: the lane is read
   * from the engine at dispatch, and naming one earlier would be a claim about
   * a session that may be replaced before the lock is granted.
   */
  backend: ModelBackendId | null;
  /** Tokens forwarded to the caller's observer so far. */
  tokens: number;
  /** Between the marks of thinking. False as well for a model whose thinking begins without one. */
  thinking: boolean;
  /**
   * The test-seam case, when this call is the synthetic zero-output lane
   * (`./synthetic-lane-stall`) rather than a native one. Null for every real
   * generation. Reported, never branched on.
   */
  synthetic: string | null;
}

let current: GenerationProgress | null = null;
let nextSequence = 1;

/**
 * Open a cursor for a generation that is about to queue on the engine lock.
 *
 * Returns the sequence the caller stamps its later writes with. Called BEFORE
 * the lock is requested, which is the whole point: the queue is one of the
 * waits this module exists to make visible.
 */
export function beginGenerationProgress(purpose: RunPurpose): number {
  const sequence = nextSequence++;
  const now = Date.now();
  current = {
    sequence,
    phase: "lock-wait",
    since: now,
    startedAt: now,
    purpose,
    backend: null,
    tokens: 0,
    thinking: false,
    synthetic: null,
  };
  return sequence;
}

/**
 * Advance a cursor, or do nothing if a newer generation owns the slot.
 *
 * `backend` is written only when supplied, so a later phase cannot blank the
 * lane the dispatch recorded.
 */
export function noteGenerationPhase(
  sequence: number,
  phase: GenerationPhase,
  backend?: ModelBackendId | null,
): void {
  if (!current || current.sequence !== sequence) return;
  current.phase = phase;
  current.since = Date.now();
  if (backend !== undefined) current.backend = backend;
}

/**
 * One token reached the caller's observer.
 *
 * The first one moves the phase to `streaming`; the rest only count. Cheap on
 * purpose — it runs per token.
 */
export function noteGenerationToken(sequence: number, token = ""): void {
  if (!current || current.sequence !== sequence) return;
  current.tokens++;
  if (token.includes("</think>")) current.thinking = false;
  else if (token.includes("<think>")) current.thinking = true;
  if (current.phase !== "streaming") {
    current.phase = "streaming";
    current.since = Date.now();
  }
}

/**
 * This call was dispatched to the synthetic zero-output lane, not a native one.
 *
 * Written by `llm-engine.generate` alone, at the dispatch, so every sentence
 * that quotes the cursor says so instead of reading like a native hang.
 */
export function noteGenerationSynthetic(sequence: number, injectedCase: string): void {
  if (!current || current.sequence !== sequence) return;
  current.synthetic = injectedCase;
}

/**
 * What the engine is in the middle of, or null when nothing has generated yet.
 *
 * A `settled` cursor is deliberately KEPT rather than cleared: "the last
 * generation finished 40s ago" and "nothing in this process has ever
 * generated" are different facts, and only the second one is null.
 */
export function currentGenerationProgress(): GenerationProgress | null {
  return current;
}

/** One line, for a diagnostics row and for a stalled run's own terminal detail. */
export function describeGenerationProgress(
  progress: GenerationProgress | null,
  now: number = Date.now(),
): string {
  if (!progress) return "no generation has run in this process";
  const held = `${((now - progress.since) / 1000).toFixed(1)}s`;
  const total = `${((now - progress.startedAt) / 1000).toFixed(1)}s`;
  const lane = progress.backend ?? "no lane dispatched yet";
  const tokens =
    progress.tokens === 0 ? "no tokens observed" : `${progress.tokens} token(s) observed`;
  const synthetic = progress.synthetic
    ? `; SYNTHETIC zero-output call from the test seam (${progress.synthetic}), ` +
      "no native generation was made"
    : "";
  return (
    `${progress.phase} for ${held} (${progress.purpose} #${progress.sequence}, ` +
    `${total} since the call was made, ${lane}, ${tokens}${synthetic})`
  );
}

/** Tests only. */
export function __resetGenerationProgressForTests(): void {
  current = null;
  nextSequence = 1;
}
