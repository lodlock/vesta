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
import type {
  StallRecoveryChoice,
  StallRecoveryInvalidation,
  StallRecoveryNextTarget,
} from "./stall-recovery";
import type { FallbackLane } from "../models/fallback-profile";
import type { CleanupOutcome } from "./cleanup-receipt";
import type { ModelBackendId } from "../models/types";
import type { PlanComputeUnit } from "../models/execution-planner";
import type { EngineSurface } from "./engine-owner";
import type { SkipStage, SkippedCandidate } from "./candidate-chain";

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
   * Present only on a PRIMARY that was skipped before any load — its runtime
   * is absent or its artifact is not ready. Nothing was loaded and nothing
   * generated on it (`attempted: false`): it holds the contract's attempt-1
   * slot as the original request without having executed anything, and spends
   * no real attempt. A primary that actually ran and failed has no
   * `preparation`; one whose load was issued and rejected never reaches this
   * record. See `lib/llm/candidate-chain.ts`.
   */
  preparation?: { attempted: false; stage: SkipStage; code: string };
  /**
   * The stall that ENDED this attempt, when one did.
   *
   * Present on a FALLBACK attempt only — attempt 2 or a user-authorized
   * recovery hop — and only when that attempt produced no token at all for
   * `STALL_RECOVERY_INTERVAL_MS` and the user's answer was something other
   * than `wait`. An attempt whose intervals all ended in `wait` and which then
   * ANSWERED has no entry here, because it was not ended by a stall; its
   * intervals are in {@link FallbackExecutionRecord.stallRecovery}, which is
   * the complete record either way.
   *
   * It is the answer the device could not get on build 1085: the run sat at
   * stage `fallback-generate` with the owner `generating`, and nothing said
   * whether the generation was queued on the engine lock, dispatched to a lane
   * and waiting on a native call, or decoding so slowly that no token had
   * arrived.
   *
   * Everything in it is observed, never inferred. `tokensObserved` is 0 by
   * construction — a single token cancels the deadline, and the executor
   * refuses a raced one besides — so it is recorded for the reader who needs
   * that stated rather than assumed.
   */
  stall?: {
    /** How long the executor waited for the first token before giving up. */
    waitedMs: number;
    tokensObserved: number;
    /**
     * How many 180 s zero-output intervals this attempt's generation spent.
     *
     * One unless the user chose `wait`: each `wait` re-arms the bound and adds
     * an interval, and the per-interval detail — when each one began, when it
     * expired, what was chosen and when — is in
     * {@link FallbackExecutionRecord.stallRecovery}.
     */
    intervals: number;
    /**
     * What the user chose at the LAST interval, which is the one that ended
     * this attempt. Null when nobody answered and the run stopped itself.
     */
    choice: StallRecoveryChoice | null;
    /**
     * Whether the abandoned call came back WITHIN the settle grace.
     *
     * The only evidence this process has that the native call released the
     * engine's mutex, and the gate every unsafe step is behind: a teardown is
     * not attempted and another model is not loaded while this is false. It is
     * a narrower fact than {@link lateSettlement}, which also records a call
     * that came back long after the run had moved on.
     */
    cancelSettled: boolean;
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
  /**
   * A generation crossed the zero-output threshold and the user is deciding.
   *
   * The cursor sits here for as long as the prompt is on screen, which can be
   * minutes and can repeat. It is the stage a run terminalizes at when the
   * user chose `stop` or when nobody answered.
   */
  | "stall-recovery-prompt"
  /** `stop-and-unload` or `next-fallback` is tearing the stalled session down. */
  | "stall-recovery-cleanup"
  /** Loading a candidate the user explicitly authorized from the prompt. */
  | "recovery-load"
  /** Generating on one. Attempt 3 or later; never reached automatically. */
  | "recovery-generate"
  | "fallback-succeeded";

/**
 * One expiry of the zero-output bound, and what the user did about it.
 *
 * Every field is observed. The run writes one of these per threshold crossing
 * — so a generation the user waited on four times leaves four entries — and
 * they are the only record from which the whole stall can be reconstructed:
 * when the generation began, when each interval began and expired, how long
 * the total wait had reached, where the engine's cursor was each time, what
 * was chosen and when, and what the chosen action then managed to do.
 *
 * The three action fields are null when the choice did not reach them, which
 * is a fact rather than a gap: `wait` cancels nothing and tears nothing down,
 * and `stop-and-unload` records a null {@link cleanup} precisely when the
 * cancellation did not settle and the teardown was therefore REFUSED.
 */
export interface StallRecoveryIntervalProvenance {
  /** 2 = the automatic fallback; 3+ = a user-authorized recovery hop. */
  attemptNumber: number;
  /** 1-based and monotonic for the whole RUN, across attempts. */
  intervalNumber: number;
  /** Which interval this is for THIS attempt's generation. 1-based. */
  attemptIntervalNumber: number;
  /** When the attempt's generation was dispatched. */
  generationStartedAt: number;
  /** When this interval began: the dispatch, or the moment `wait` was chosen. */
  intervalStartedAt: number;
  /** When the bound expired and the prompt opened. */
  thresholdCrossedAt: number;
  waitedThisIntervalMs: number;
  /** The whole wall-clock wait since the generation was dispatched. */
  totalWaitedMs: number;
  /** 0 by construction; recorded so a reader sees it stated. */
  tokensObserved: number;
  /** The engine's generation cursor, in words, at the threshold. */
  progress: string;
  promptOpenedAt: number;
  /**
   * What happened to the prompt, filled in when something does.
   *
   * **`null` means the prompt is STILL OPEN** and this row is the one a reader
   * sees while the user is deciding. The row is published the moment the
   * threshold is crossed — not when the answer arrives — for the same reason
   * `FallbackExecutionRecord.stage` is a cursor: a run parked on a question
   * nobody can see is precisely the run whose provenance matters, and
   * appending the row afterwards meant the record said nothing at all about a
   * prompt that was on screen for minutes. It is one logical row, mutated and
   * republished, never a second entry for the same interval.
   *
   * `unanswered` is a response that did not match this prompt instance.
   * `invalidated` is a question that stopped applying — see
   * {@link StallRecoveryIntervalProvenance.invalidation}.
   */
  choice: StallRecoveryChoice | "unanswered" | "invalidated" | null;
  choiceAt: number | null;
  /**
   * Why the prompt was withdrawn, when it was.
   *
   * Set only with `choice: "invalidated"`, and the two always agree. A reader
   * needs the distinction because an invalidated interval did NOT end its
   * attempt: the generation it was asking about went on to emit, answer or
   * fail on its own, and the attempt's own `result` says which.
   */
  invalidation: { reason: StallRecoveryInvalidation; at: number } | null;
  /**
   * Whether this interval's cancellation left the runtime unusable.
   *
   * True when the cancel did not settle within the grace, which is the one
   * state in which this process cannot touch the engine again: the abandoned
   * native call still owns the mutex, so every later generate, load and unload
   * is REFUSED outright rather than queued behind it. See
   * `lib/llm/runtime-block.ts`.
   */
  runtimeBlocked: boolean;
  /** How many `wait`s this attempt had taken BEFORE this interval. */
  waitCountBefore: number;
  /** For `wait`: when the re-armed interval began. Null otherwise. */
  nextIntervalStartedAt: number | null;
  /** What the cancellation did. Null for `wait`, which cancels nothing. */
  cancel: { requestedAt: number; settled: boolean; settledAfterMs: number | null;
    error: string | null } | null;
  /**
   * What the teardown did, for `stop-and-unload` and `next-fallback`.
   *
   * `attempted: false` with a reason is the refusal case, and is the one the
   * safety rule produces: a cancellation that did not settle means the native
   * call may still own the runtime, so nothing is torn down and nothing claims
   * it was.
   */
  cleanup: { attempted: boolean; status: string; reason: string;
    authorized: boolean } | null;
  /** For `next-fallback`: the candidate the fresh selection actually chose. */
  nextCandidate: StallRecoveryNextTarget | null;
  /** For `next-fallback`: the fresh admission gate's own verdict. */
  freshCheck: { allowed: boolean; reason: string } | null;
  /** One sentence: what this interval did, in the run's own words. */
  outcome: string;
}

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
  /**
   * Which acquisition this was.
   *
   * `pre-consent` before the user is asked, `final` after a confirmation
   * returned, and `recovery` for a hop the user authorized at a stall prompt —
   * which is a third occasion rather than a second `final`, because its target
   * is a different lane and the wait it follows is a different question.
   */
  round: "pre-consent" | "final" | "recovery";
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
  /**
   * What the user chose at the confirmation, when one was asked and granted.
   *
   * Kept beside `proposed`, never folded into it: `proposed` is what the
   * fallback PROFILE suggested and stays that, so a report can never read as
   * though the profile proposed the user's alternate. `choice` is `suggested`
   * when the user accepted the proposal. Every granted choice also became the
   * conversation's thread routing override. Absent when nothing was asked.
   */
  userChoice?: {
    choice: "suggested" | "alternate" | "other-model";
    modelId: string;
    modelName: string;
    lane: FallbackLane;
    backend: ModelBackendId;
    computeUnit: PlanComputeUnit;
    capability: string;
    /** How many other targets the confirmation offered, in each list. */
    offered: { alternates: number; otherModels: number };
  };
  /**
   * Whose choice the failed primary was. `thread-override` when the turn ran
   * on its conversation's own model choice; absent for the global selection.
   */
  requestedBy?: "selected" | "thread-override";
  /**
   * Configured fallback candidates set aside WITHOUT an attempt, in walk
   * order: runtime absent, artifact not ready, or admission refused before
   * anything was loaded. They hold no attempt number and spend none of the
   * attempt limit. Absent on every run that walked nothing.
   */
  skipped?: SkippedCandidate[];
  fallback: FallbackAttemptProvenance | null;
  /**
   * Every zero-output threshold crossing in this run, in order.
   *
   * Empty on an ordinary run — the overwhelming majority — because nothing
   * crossed the bound. It spans attempts: a user who chose `next-fallback` and
   * then stalled again has entries for both attempts, told apart by
   * {@link StallRecoveryIntervalProvenance.attemptNumber}.
   */
  stallRecovery: StallRecoveryIntervalProvenance[];
  /**
   * Attempts 3 and later: the hops that happened ONLY because the user chose
   * `next-fallback` at a stall prompt.
   *
   * Kept apart from {@link fallback} deliberately, and the separation is the
   * point rather than a convenience. {@link attemptLimit} is the AUTOMATIC
   * budget and is still two — primary plus one fallback — and nothing in this
   * executor can reach a third attempt without a user's explicit choice. A
   * reader who needs "did LODNARB descend two lanes by itself" must be able to
   * answer it without reading prose, and a single growing array of attempts
   * would have made that unanswerable.
   */
  recoveryHops: FallbackAttemptProvenance[];
  /**
   * How many times the user chose `next-fallback` in this run.
   *
   * AUTHORIZATIONS, not loads, so it is `>= recoveryHops.length`: a hop the
   * user asked for and that was then refused before any model was loaded — an
   * unconfirmed cleanup, a cancellation that never settled, a fresh check that
   * said no, no candidate left — counts here and has no attempt. The gap
   * between the two numbers is exactly the set of refusals, which is what a
   * reader of a stalled device needs and could not get from either number
   * alone.
   */
  explicitRecoveryHops: number;
  stage: FallbackStage;
  /** Why there is no answer, when there is none. Null on success. */
  terminal: { reason: FallbackTerminalReason | "not-attempted"; detail: string } | null;
  /** Which attempt's model produced the text the user read, if any did. */
  finalModel: { modelId: string; modelName: string; backend: ModelBackendId;
    computeUnit: PlanComputeUnit; attemptNumber: number } | null;
  /**
   * The AUTOMATIC budget: the primary attempt and the one fallback.
   *
   * Named as a CONSTANT in the record so a reader of a report can see the
   * bound that was in force, rather than inferring it from the fact that only
   * two attempts happen to be listed. It bounds what LODNARB does on its own and
   * nothing else: {@link recoveryHops} can carry further attempts, and every
   * one of them required a separate explicit choice by the user at a stall
   * prompt. The two must never be added together into one "attempts" number —
   * that would make a user's four deliberate hops read as a policy that
   * descends four lanes.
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
  /**
   * What the fallback profile proposed, present only when the user chose at
   * the confirmation — and kept even when they chose something else, so the
   * message never reads as though the profile proposed the user's choice.
   */
  profileProposed?: { modelName: string; lane: FallbackLane };
  /** Which confirmation button the user pressed. Absent when nothing was asked. */
  userChoice?: "suggested" | "alternate" | "other-model";
  /** Present when the failed primary was the conversation's own model choice. */
  requestedBy?: "thread-override";
  /**
   * Present when the answer came from a user-authorized RECOVERY hop (stall
   * option C), not the automatic fallback. Such a hop is one run's recovery
   * and never changes the conversation's thread model, which the message line
   * says when the turn ran under one.
   */
  recoveryHop?: true;
}
