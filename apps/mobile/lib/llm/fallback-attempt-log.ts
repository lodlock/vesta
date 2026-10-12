/**
 * What the last fallback execution did, as provenance — and nowhere else.
 *
 * One mutable slot for the whole process, read by Diagnostics and by the
 * per-message metadata summary. Deliberately NOT durable:
 *
 *   - it is keyed, in part, by session SERIALS, and a serial is meaningful
 *     only inside the process that issued it (see `cleanup-receipt.ts`).
 *     Persisting one would invite a later reader to match it against a serial
 *     from a different process, which is exactly the stale-receipt mistake the
 *     serial exists to prevent;
 *   - the contract says so: "The types are a diagnostic contract, not a
 *     persistent database migration or an implemented ledger writer."
 *
 * The per-message half IS persisted, but only as the small
 * `GenerationMetadata.fallback` summary written beside the message that the
 * fallback produced — a historical statement about that answer, with no
 * serials in it.
 *
 * Pure leaf: a type, a slot, and the two functions that write and read it.
 * Nothing here loads, releases, probes, generates or touches the database, so
 * Diagnostics can import it without pulling in the engine.
 */

import type {
  FallbackFailureClass,
  FallbackTerminalReason,
  FreshCheck,
  OutputState,
} from "../models/fallback-execution-contract";
import type { AttemptFailureEvidence } from "./attempt-failure";
import type { FallbackLane } from "../models/fallback-profile";
import type { CleanupOutcome } from "./cleanup-receipt";
import type { ModelBackendId } from "../models/types";
import type { PlanComputeUnit } from "../models/execution-planner";
import type { EngineSurface } from "./engine-owner";

/** One attempt, identified by the exact installed representation it ran. */
export interface FallbackAttemptProvenance {
  number: number;
  modelId: string;
  modelName: string;
  backend: ModelBackendId;
  computeUnit: PlanComputeUnit;
  /**
   * The profile lane this attempt belongs to, or null when it was never
   * resolved.
   *
   * Nullable because a lane cannot be derived from a loaded session alone — it
   * needs the row's `backend` — and a run that stops before the fresh planner
   * read (an ineligible failure, a partial stream, an early cancellation) never
   * acquires one. Null is "not resolved"; defaulting it to a lane would print
   * an invented claim about which hardware a failed attempt was running on.
   */
  lane: FallbackLane | null;
  startedAt: number;
  /** Null only while an attempt is still running. */
  endedAt: number | null;
  /** What the observer saw, not what was persisted or painted. */
  output: OutputState;
  result: "success" | "failed";
  failure?: {
    kind: FallbackFailureClass;
    reason: string;
    nativeCode?: string;
    /**
     * Where the class came from, when the lane said.
     *
     * Optional because it is a statement by the OBSERVING lane and a value
     * that nobody classified has none. No decision reads it: eligibility is
     * decided from `kind` and `output` exactly as before. It is here because
     * `kind: "unknown"` has two completely different meanings — a code that
     * was recognised and deliberately left terminal, and a failure nothing
     * recognised at all — and a report that could not tell them apart sent
     * the reader looking for a bug in the wrong place.
     */
    evidence?: AttemptFailureEvidence;
  };
  /**
   * The contract's own verdict over (`failure`, `output`), recorded rather
   * than re-derived.
   *
   * `fallbackFailureDecision` is asked once, by the executor, before any I/O.
   * Printing its answer means a diagnostics reader sees the sentence that
   * actually governed the run instead of a second evaluation that could drift
   * from it. Null when no failure was classified for this attempt.
   */
  eligibility?: { allowed: boolean; reason: string };
  /**
   * The first-output watchdog's finding, when it had one.
   *
   * Present on the FALLBACK attempt only, and only when that attempt produced
   * no token at all within {@link FALLBACK_FIRST_OUTPUT_TIMEOUT_MS}. It is the
   * answer the device could not get on build 1085: the run sat at stage
   * `fallback-generate` with the owner `generating`, and nothing said whether
   * the generation was queued on the engine lock, dispatched to a lane and
   * waiting on a native call, or decoding so slowly that no token had arrived.
   *
   * Everything in it is observed, never inferred. `tokensObserved` is 0 by
   * construction — a single token cancels the deadline — so it is recorded for
   * the reader who needs that stated rather than assumed.
   */
  stall?: {
    /** How long the executor waited for the first token before giving up. */
    waitedMs: number;
    tokensObserved: number;
    /**
     * Where the engine's own cursor was when the deadline expired, in words.
     *
     * The one line that separates a JS-side wait from a native one:
     * `lock-wait` means another engine operation still holds the mutex and no
     * lane has been asked for anything; `lane-dispatch` means the lane was
     * entered and the runtime has not answered. See
     * `lib/llm/generation-progress.ts`.
     */
    progress: string;
    /** Whether the lane was asked to cancel, and what came back. */
    cancelRequested: boolean;
    cancelError: string | null;
    /**
     * Whether the abandoned native call ever came back, and how long after.
     *
     * Written at most once, by the same run that recorded the stall, and read
     * by nothing. It is the difference between "the runtime was slow and the
     * cancel reached it" and "the promise is gone for the life of the
     * process" — and in the second case the engine's mutex is still held by it,
     * which is a different bug report from the first.
     */
    lateSettlement: { afterMs: number; outcome: "resolved" | "rejected"; detail: string } | null;
  };
}

/**
 * Where a run stopped, as a stage rather than only as a reason.
 *
 * The stage is what a one-line summary needs ("blocked: cleanup unconfirmed"),
 * and it is not derivable from the terminal reason alone — `fresh-check-refused`
 * can come from the pre-consent screen or the post-consent one, and those are
 * different findings about the same device.
 */
export type FallbackStage =
  /**
   * The primary attempt is running, or the run has not got past it yet.
   *
   * The CURSOR's initial value, and the reason the stage is now a cursor at
   * all. The record used to be published once, by `finish`, so a run that was
   * still in flight — or that never reached a terminal path — was not in the
   * slot at all and Diagnostics showed whichever earlier run had finished
   * last. A fallback that loaded a model and then produced neither tokens nor
   * a record was therefore unreadable: the stage it stopped at was exactly the
   * fact nobody had. See {@link FallbackExecutionRecord.finishedAt}.
   */
  | "primary-generating"
  | "primary-succeeded"
  | "ineligible"
  | "no-primary-identity"
  | "cleanup"
  | "no-target"
  | "consent"
  | "fresh-checks"
  | "transition-gate"
  | "fallback-load"
  | "fallback-generate"
  | "fallback-succeeded";

export interface FallbackCleanupProvenance {
  status: "confirmed-clean" | "failed" | "unknown";
  reason: string;
  /** The receipt's own session serial, or null when there was no receipt. */
  receiptSessionSerial: number | null;
  receiptOutcome: CleanupOutcome | null;
  /** Whether `cleanupAuthorization` authorized continuing for that session. */
  authorized: boolean;
}

export interface FallbackFreshProvenance {
  checkedAt: string;
  /** Which acquisition this was: before asking, or after consent returned. */
  round: "pre-consent" | "final";
  payload: FreshCheck;
  session: FreshCheck;
  resources: FreshCheck;
  cancelled: boolean;
  /** The gate's own verdict over these observations. */
  decision: { allowed: boolean; reason: string };
}

export interface FallbackExecutionRecord {
  version: 1;
  runId: string;
  startedAt: number;
  /**
   * When the run ended, or null while it is still running.
   *
   * Null is now a live state rather than an impossible one: the executor
   * publishes this record when the run begins and advances {@link stage} as it
   * goes, so a reader can always see where a run IS and not only where it
   * stopped. A null `finishedAt` means the run has not reached a terminal path
   * — it is either in flight or stranded — and the stage says at which step.
   */
  finishedAt: number | null;
  /**
   * Which surface and which logical turn ran it.
   *
   * One mutable slot for the whole process was written by whichever run
   * finished last, and a chat turn and an assist invocation could run at once,
   * so a reader could not tell whose run this was — `conversationId: null` is
   * what BOTH an assist turn and a background pass declare (`docs/BUGS.md`
   * #43). The engine claim now stops the two generating concurrently; this is
   * what makes the record say so rather than leaving it to be inferred.
   */
  surface: EngineSurface;
  turnId: string;
  conversationId: string | null;
  userMessageId: string | null;
  /** The model the turn ASKED for — the registry row the session was built from. */
  requestedModelId: string | null;
  requestedModelName: string | null;
  primary: FallbackAttemptProvenance | null;
  cleanup: FallbackCleanupProvenance | null;
  consent: { required: boolean; granted: boolean | null; reason: string } | null;
  /** Every acquisition, in order. Two when consent was asked, one when not. */
  fresh: FallbackFreshProvenance[];
  proposed: { modelId: string; modelName: string; lane: FallbackLane;
    backend: ModelBackendId; computeUnit: PlanComputeUnit; capability: string } | null;
  fallback: FallbackAttemptProvenance | null;
  stage: FallbackStage;
  /** Why there is no answer, when there is none. Null on success. */
  terminal: { reason: FallbackTerminalReason | "not-attempted"; detail: string } | null;
  /** Which attempt's model produced the text the user read, if any did. */
  finalModel: { modelId: string; modelName: string; backend: ModelBackendId;
    computeUnit: PlanComputeUnit; attemptNumber: number } | null;
  /**
   * The primary attempt and the one fallback. Named as a CONSTANT in the record
   * so a reader of a report can see the bound that was in force, rather than
   * inferring it from the fact that only two attempts happen to be listed.
   */
  attemptLimit: number;
}

let last: FallbackExecutionRecord | null = null;

/**
 * Replace the slot. The only writer is the executor.
 *
 * Called when a run BEGINS and again whenever its stage advances, not once at
 * the end. The slot holds the executor's own record object by reference, so a
 * run that is still in flight is visible with its current stage — which is the
 * whole point: a run that stopped without reaching a terminal path used to
 * leave the slot describing an older, unrelated run, and the stage it stopped
 * at was the one fact nobody could read. The record is still written by ONE
 * owner (the executor) for ONE run; what changed is when it becomes readable.
 */
export function recordFallbackExecution(record: FallbackExecutionRecord): void {
  last = record;
}

/**
 * The last run, or null when nothing in this process has generated yet.
 *
 * Null is "no fallback execution recorded in this process", which is NOT the
 * same as "no fallback was attempted" — a turn that succeeded on its primary
 * records a run with `stage: "primary-succeeded"` and no fallback. The
 * distinction matters because a report that said "no fallback attempted" for
 * both would be unable to say whether anything had been tried at all.
 */
export function lastFallbackExecution(): FallbackExecutionRecord | null {
  return last;
}

/** Tests only. */
export function __resetFallbackExecutionLogForTests(): void {
  last = null;
}

/**
 * The summary the per-message metadata carries when a fallback produced the
 * answer, or null when none did.
 *
 * Small and serial-free on purpose: it is persisted beside the message and has
 * to stay meaningful in a different process. It names the PRIMARY, because the
 * metadata around it already names the model that answered.
 */
export interface FallbackTurnSummary {
  primaryModelName: string;
  /**
   * The primary's PROFILE LANE, not a backend label.
   *
   * A failed attempt produced no `RunRecord`, so there is no `backendLabel` or
   * `computeLabel` to copy — those are written by a lane that generated. The
   * lane id is a fact the executor holds, and `FALLBACK_LANE_LABELS` renders
   * it, so nothing here invents a hardware claim about a run that never
   * produced a token.
   */
  primaryLane: FallbackLane;
  failureClass: FallbackFailureClass;
  reason: string;
}
