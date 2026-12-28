/**
 * The fallback executor: one primary attempt, then the steps of the user's list, one after another,
 * until one answers.
 *
 * ## What this is
 *
 * `lib/models/fallback-execution-contract.ts` is the pure decision layer and
 * had, by design, zero production consumers. This module is its FIRST and ONLY
 * consumer. It owns the sequencing and the I/O (through ports) and takes no
 * decision the contract already defines:
 *
 *   eligibility          `fallbackFailureDecision`
 *   cleanup proof        `attemptCleanupFromReceipt` → `cleanupAuthorization`
 *   consent              `fallbackConsent`
 *   fresh admission      `freshAttemptDecision`
 *   the whole transition `fallbackTransitionDecision`
 *
 * Nothing here re-derives a refusal, relaxes one, or defines a second notion
 * of "clean", "eligible" or "admitted". Candidate ranking is the planner's and
 * the profile's; this module picks ONE lane from the profile's own order and
 * then asks the contract whether that exact target may run.
 *
 * ## Why a run always ends
 *
 * The list is finite and no target is tried twice ({@link FALLBACK_ATTEMPT_LIMIT}). A step is only
 * taken after a failure without any output, of a kind that another way may not have, and after the
 * engine before it has let go of its memory for certain. A stall is no such failure: there the user
 * decides (`lib/llm/stall-recovery.ts`), and the record keeps those hops apart
 * ({@link FallbackExecutionRecord.recoveryHops}).
 *
 * A user-authorized hop reuses the contract's cleanup proof
 * (`attemptCleanupFromReceipt` → `cleanupAuthorization`) and its fresh
 * admission (`freshAttemptDecision`) UNCHANGED. It deliberately does NOT run
 * `fallbackTransitionDecision`, and the reason is stated rather than worked
 * around: a stalled attempt's failure class is `unknown`, which
 * `fallbackFailureDecision` makes terminal — correctly, because nothing
 * classified it and an automatic retry would be a guess. The whole point of
 * the choice is that the decision is the user's and not the policy's, so
 * pretending the contract allowed it would be exactly the "re-derive a
 * refusal" mistake this module avoids everywhere else. What is NOT relaxed is
 * the physical part: the cancellation must have settled, the stalled session
 * must have been authoritatively released, and the next target must pass the
 * same fresh gate an automatic hop passes.
 *
 * A session that a fallback opened gets no AUTOMATIC fallback of its own in later turns
 * ({@link FallbackExecutorPorts.stickySession}, `lib/llm/fallback-stickiness.ts`).
 *
 * What that bound is not is a ceiling on what the USER may authorize. A later
 * turn on such a session that stalls again is a new stall event, and
 * `next-fallback` at its prompt advances exactly one further candidate — after
 * the cancellation has settled, the exact session has been released with a
 * receipt that authorizes continuing, and the claim keyed by that session's
 * serial has been dropped on that confirmation
 * ({@link FallbackExecutorPorts.releaseStickyClaim}). `stickyFallbackRefusal`
 * is still asked afterwards and still refuses anything those steps have not
 * earned; what changed is that provenance alone no longer refuses a decision
 * the user made, which is `docs/BUGS.md` #73.
 *
 * ## What it refuses to do
 *
 * - It never falls back when any output was observed, or when output could not
 *   be observed at all. An un-observable output state is `unknown`, which the
 *   contract treats exactly like partial output.
 * - It never classifies a failure from its message. See `attempt-failure.ts`:
 *   an unclassified throw is `unknown`, which is terminal.
 * - It never writes the fallback into the registry as the preferred model, and
 *   never persists a compute preference. The fallback target's compute unit is
 *   PINNED for that one load and nothing else.
 * - It never carries the primary model's thinking preference across. The
 *   fallback's own preference is read AFTER its session exists, so
 *   `thinking-mode.ts` reads the loaded model's row and not the registry's
 *   active one.
 * - On any terminal outcome it rethrows the PRIMARY failure unchanged, so a
 *   caller sees exactly the error it would have seen with no executor present.
 */

import type { ThinkingChoice } from "./thinking-budget";
import type { CompletionMessage, CompletionResult } from "./llm-engine";
import type { GenerateOptions } from "./types";
import type { BackendCleanupReceipt, LoadedSessionIdentity } from "./cleanup-receipt";
import { cleanupAuthorization } from "./cleanup-receipt";
import { classifyAttemptFailure } from "./attempt-failure";
import type { EngineClaim, EngineOwnerState } from "./engine-owner";
import type { FallbackSessionClaim } from "./fallback-session";
import { stickyFallbackRefusal } from "./fallback-stickiness";
import {
  recordFallbackExecution,
  type FallbackAttemptProvenance,
  type FallbackExecutionRecord,
  type FallbackFreshProvenance,
  type FallbackStage,
  type FallbackTurnSummary,
  type StallRecoveryIntervalProvenance,
} from "./fallback-attempt-log";
import {
  STALL_CANCEL_SETTLE_GRACE_MS,
  STALL_RECOVERY_INTERVAL_MS,
  describeStallInvalidation,
  stallRecoveryChoiceLabel,
  stallRecoveryResponseMatches,
  type StallRecoveryChoice,
  type StallRecoveryInvalidation,
  type StallRecoveryPrompt,
  type StallRecoveryResponse,
} from "./stall-recovery";
import {
  attemptCleanupFromReceipt,
  fallbackConsent,
  fallbackFailureDecision,
  fallbackTransitionDecision,
  freshAttemptDecision,
  MAX_ATTEMPTS,
  type AttemptCleanup,
  type AttemptFailure,
  type ContractDecision,
  type ExecutionAttempt,
  type ExecutionTarget,
  type FallbackRequest,
  type FallbackTerminalReason,
  type FreshAttemptEvidence,
  type FreshCheck,
  type OutputState,
  type UserApproval,
  userSelectedTransitionDecision,
} from "../models/fallback-execution-contract";
import {
  FALLBACK_CAPABILITY_LABELS,
  FALLBACK_LANE_LABELS,
  buildFallbackChoices,
  fallbackLane,
  fallbackSelection,
  fallbackThinkingSummary,
  plannerRelatedKeys,
  profileConfiguredKeys,
  fallbackSteps,
  resolveFallbackSelection,
  selectionKey,
  stepsAfter,
  type FallbackChoices,
  type FallbackLane,
  type FallbackOption,
  type FallbackProfile,
  type FallbackSelection,
} from "../models/fallback-profile";
import type { PlanComputeUnit, PlannerInput } from "../models/execution-planner";
import type { InstalledModel } from "../models/types";
import {
  configuredFallbackWalk,
  describeSkippedCandidate,
  emptyLaneNotes,
  type PrimaryPreparationFailure,
  type SkippedCandidate,
} from "./candidate-chain";
import {
  optionTarget,
  threadTargetKey,
  threadTargetOptions,
  type ThreadFallbackChoice,
  type ThreadRoutingOrigin,
} from "../models/thread-routing";

/**
 * The primary and every step of the list, once each. The whole of the AUTOMATIC budget.
 *
 * A user who chooses `next-fallback` at a stall prompt authorizes one further hop each time, and
 * those attempts are counted in `recoveryHops` / `explicitRecoveryHops` and not against this number.
 */
export const FALLBACK_ATTEMPT_LIMIT = MAX_ATTEMPTS;

/**
 * The zero-output bound, which no longer lives here.
 *
 * It moved to `lib/llm/stall-recovery.ts` with the rest of the recovery
 * vocabulary, and it moved because what it does changed: crossing it used to
 * terminalize the run and now it asks the user. The threshold itself is
 * unchanged (180 s, fallback attempts only, cancelled by the first token) and
 * the argument for having exactly one bounded wait in the engine is unchanged
 * with it — a watchdog over a whole generation cannot tell a deterministic
 * strand from a slow decode, and a bound on the FIRST token can.
 *
 * Re-exported here so a reader following the threshold from `docs/BUGS.md` #66
 * — where it was `FALLBACK_FIRST_OUTPUT_TIMEOUT_MS` — lands on the right value,
 * and so there is one number rather than two. `STALL_CANCEL_SETTLE_GRACE_MS`
 * rides along because it is the module's OTHER bounded wait and the two are
 * only comprehensible together.
 */
export { STALL_RECOVERY_INTERVAL_MS, STALL_CANCEL_SETTLE_GRACE_MS } from "./stall-recovery";

/**
 * The unwind token a recorded terminal path throws.
 *
 * A module-private identity, so "this run stopped for a reason it has already
 * written down" is distinguishable from "something in this sequence threw and
 * nobody wrote anything down". Never seen outside this module: the single
 * `throw err` at the end of the run is what a caller hears, exactly as before.
 */
const TERMINAL: unique symbol = Symbol("fallback-terminal");

// ── What the user is asked ────────────────────────────────────────────────

/**
 * Everything the consent dialog must say, assembled where the facts are.
 *
 * Built from the resolved `FallbackOption`, so the capability wording, the
 * reason and the thinking summary are the SAME strings the profile screen
 * shows — not a second description of the same lane. `warnings` carries the
 * two things the capability label does not imply: a recorded chipset override,
 * and a compute lane nothing has confirmed on this device.
 */
export interface FallbackConsentProposal {
  runId: string;
  /**
   * The conversation whose turn asked — and whose thread model a granted
   * choice becomes. The dialog is drawn ONLY in this conversation
   * (`fallbackConsentVisibleIn`), and only a Stop from it may decline the
   * question, the same authority rule the stall-recovery prompt follows. Null
   * for a surface with no conversation, which is never drawn.
   */
  conversationId: string | null;
  primary: { modelName: string; lane: FallbackLane; laneLabel: string };
  fallback: {
    modelName: string;
    lane: FallbackLane;
    laneLabel: string;
    capability: FallbackOption["capability"];
    capabilityLabel: string;
    capabilityReason: string;
    /** Null when the resolved option has nothing readable to say about it. */
    thinking: string | null;
    warnings: string[];
  };
  /** Why LODNARB wants to switch: the primary's failure, in the lane's own words. */
  reason: string;
  /**
   * Other targets the user may choose INSTEAD of the profile's proposal, each
   * already screened by the contract's own fresh admission
   * (`freshAttemptDecision`) against the device as it is now — so nothing is
   * offered that the gate would refuse.
   *
   * `alternates` are eligible FALLBACKS for this recovery context: every
   * target the user's fallback profile names (listed first, in lane order),
   * plus the same logical model in another representation or lane, or a known
   * smaller member of its family — what the planner itself relates to the
   * failed primary. Exact lanes: one row on HTP, GPU and CPU is three entries.
   * `otherModels` are every other runnable installed model, including ones no
   * fallback profile would propose. Neither contains the failed pair or the
   * proposal itself. Absent (rather than empty) only on a proposal built by
   * code that predates them.
   */
  alternates?: FallbackConsentCandidate[];
  otherModels?: FallbackConsentCandidate[];
}

/** One target the confirmation can offer instead of the proposal. */
export interface FallbackConsentCandidate {
  /** `threadTargetKey` — the planner's (row, backend, compute) tuple. */
  key: string;
  modelName: string;
  lane: FallbackLane;
  laneLabel: string;
  capabilityLabel: string;
  capabilityReason: string;
  thinking: string | null;
  /** The user's fallback profile names this exact target (row + lane). */
  inProfile?: boolean;
}

/**
 * The confirmation's answer.
 *
 * `suggested` is the profile's proposal; `alternate` and `other-model` name a
 * candidate from the proposal's own lists by key. Every granted answer is the
 * user's choice for the CONVERSATION going forward, persisted as its thread
 * routing override (see `FallbackExecutorPorts.noteThreadChoice`). A bare
 * boolean is still accepted from older callers: `true` is `suggested`.
 */
export type FallbackConsentAnswer =
  | { granted: false }
  | { granted: true; choice: "suggested" }
  | { granted: true; choice: "alternate" | "other-model"; key: string };

function normalizeConsentAnswer(raw: boolean | FallbackConsentAnswer): FallbackConsentAnswer {
  if (raw === true) return { granted: true, choice: "suggested" };
  if (raw === false || !raw || typeof raw !== "object" || !raw.granted) return { granted: false };
  return raw;
}

// ── Ports ────────────────────────────────────────────────────────────────

export interface FallbackExecutorPorts {
  generate(
    messages: CompletionMessage[],
    options: GenerateOptions,
    onToken?: (token: string) => void,
  ): Promise<CompletionResult>;
  /** The engine's live session, read synchronously. Never the registry's row. */
  loadedSession(): LoadedSessionIdentity | null;
  /**
   * Release the session the failed attempt created, and answer about it.
   *
   * Returns the receipt for THAT session (matched by serial, not "the newest
   * one") and what the engine reports loaded afterwards. Both go straight to
   * `attemptCleanupFromReceipt`; this port takes no decision.
   */
  cleanup(required: LoadedSessionIdentity): Promise<{
    receipt: BackendCleanupReceipt | null;
    live: LoadedSessionIdentity | null;
  }>;
  /** The profile, frozen for this run before the primary attempt. */
  profile(): Promise<FallbackProfile>;
  /** A FRESH planner input for this requested model. Never a cached snapshot. */
  plannerInput(requestedModelId: string): Promise<PlannerInput | null>;
  /** Does this exact row's payload/manager registration still resolve? */
  payloadCheck(model: InstalledModel): Promise<FreshCheck>;
  /** Current backend pressure/budget. `unknown` where nothing reads one. */
  resourceCheck(option: FallbackOption): FreshCheck | Promise<FreshCheck>;
  /** Whether a load that failed left nothing behind. Without it the run ends there. */
  holdsNothing?(backend: InstalledModel["backend"]): Promise<boolean>;
  /** Ask the user. Must resolve false on a surface that cannot ask. */
  consent(proposal: FallbackConsentProposal): Promise<boolean | FallbackConsentAnswer>;
  /**
   * Persist the user's confirmation choice as the conversation's thread
   * routing override.
   *
   * Called once, the moment a choice is granted — before the final checks, and
   * whatever this run's attempt then does, because the choice is about the
   * conversation going forward rather than about this one attempt. It never
   * touches the global selection or the fallback profile. Optional: a port set
   * without it (the spoken surface never asks, so never chooses) persists
   * nothing.
   */
  noteThreadChoice?(choice: {
    conversationId: string;
    target: ExecutionTarget;
    origin: ThreadRoutingOrigin;
  }): void;
  /** Load the exact target with its pinned compute. Throws the lane's words. */
  load(target: ExecutionTarget, row: InstalledModel): Promise<void>;
  /** The LOADED model's own thinking preference, read after the load. */
  thinkingMode(args: { suppressed: boolean; choice?: ThinkingChoice }): Promise<boolean | undefined>;
  /**
   * The sticky-fallback claim on the session this run would fall back FROM.
   *
   * Null in the ordinary case: the loaded session was built by the activation
   * path, from the user's own selection, and has a hop to spend. Non-null when
   * an earlier run in this process opened it — which refuses an AUTOMATIC hop
   * and is never a ranking input. See `lib/llm/fallback-stickiness.ts` rule 3.
   *
   * It is read again after any release, deliberately, rather than cached: a
   * user-authorized recovery continuation drops the claim on the confirmed
   * release of the session it names, and this read is what then finds nothing
   * to refuse. See {@link releaseStickyClaim}.
   *
   * A port rather than an import for the same reason every other reader here
   * is one: the executor holds no global state, so a test states this fact
   * instead of having to install one.
   */
  stickySession(): FallbackSessionClaim | null;
  /**
   * Record that the live session was opened by this fallback run.
   *
   * Called at TWO moments, with the same serial, and both are deliberate:
   * immediately after a successful {@link load}, so a resident fallback
   * session is accounted for before anything can go wrong with it, and again
   * after a generation that produced text, to add the name the lane filed and
   * flip `generated`.
   *
   * The first call is the fix for a resident session nothing explained. Every
   * terminal path AFTER a successful load — a Stop during the load, a
   * generation that failed, a generation that never returned — used to leave a
   * fallback model loaded with no claim on it, which Diagnostics reports as
   * `unexplained-session` (a defect) and which leaves the one-hop bound of
   * `fallback-stickiness.ts` rule 3 not applying to a session a fallback
   * plainly opened.
   *
   * A port rather than an import because the executor holds no global state:
   * the claim's slot lives in `./fallback-session`, and a test states what it
   * holds instead of having to install one.
   */
  noteFallbackSession(claim: FallbackSessionClaim): void;
  /**
   * Told, once, that this run's logical primary was skipped before execution
   * (`request.primaryUnavailable`): no generation is dispatched for it, so
   * the run's first `generate` — if there is one — belongs to a fallback.
   *
   * A lifecycle notice, not a decision: it is called after the run's id is
   * minted and before the walk, its answer is ignored and a throw from it is
   * swallowed. Optional, and absent from the device ports; the test-injection
   * decorator (`./fallback-failure-injection`) is what listens, so it never
   * reinterprets a fallback's generation as the primary's.
   */
  notePrimarySkipped?(skip: PrimaryPreparationFailure): void;
  /** The run's cancellation latch, scoped to the turn that asked for it. */
  cancelled(): boolean;
  /**
   * Whether the turn that asked for this run still owns the engine.
   *
   * Distinct from { cancelled}, and both are needed. A cancel is the user
   * saying stop; this is the turn having ENDED for some other reason — a
   * teardown, a superseding assist invocation, the app being backgrounded — in
   * which case there is nobody to show an answer to and nothing that could
   * have approved the fallback about to run.
   */
  ownerStillLive(): boolean;
  /**
   * Who that turn is. Identity only, and constant for the run.
   *
   * A value rather than a function because, unlike {@link ownerStillLive}, it
   * does not change: a claim names one logical turn for its whole life. It is
   * what puts a surface and a turn id on the execution record.
   */
  readonly owner: EngineClaim;
  /**
   * Record what the owning turn is doing. Diagnostics only, never a decision.
   *
   * The executor is the only thing that knows a turn is parked on a question
   * rather than generating, and `awaiting-consent` is the state that makes the
   * difference legible: nothing is decoding, the primary session has been
   * released, and the turn is still unmistakably live. Reported as idle, it
   * looks like an engine anyone may take.
   */
  noteOwnerState(state: EngineOwnerState): void;
  /**
   * A deadline. `expired` resolves after `ms`; `cancel()` makes it never
   * resolve and releases the timer.
   *
   * A port rather than `setTimeout` so the bounded waits in this module are
   * testable without real time, and so the executor still contains no I/O. The
   * device implementation is a `setTimeout`/`clearTimeout` pair.
   *
   * `purpose` names WHICH of the module's two bounded waits this is, because
   * they are different questions with different consequences and a reader —
   * or a test — must be able to tell them apart without matching on a number.
   * `stall-interval` is the zero-output threshold that opens the recovery
   * prompt; `cancel-settle` is the grace a cancellation gets to be PROVED,
   * which is what every teardown and every further load is gated on. The
   * device implementation ignores it.
   */
  timer(
    ms: number,
    purpose: "stall-interval" | "cancel-settle",
  ): { expired: Promise<void>; cancel(): void };
  /**
   * Ask the user what to do about a generation that has produced nothing.
   *
   * Called at every crossing of the zero-output threshold, for the attempt
   * that crossed it, with everything observable about the stall. It must
   * resolve — a parked promise here parks the turn — and a surface that cannot
   * draw the prompt must resolve `stop`, which is exactly the behaviour the
   * threshold had before it became a question.
   *
   * The response carries the prompt's own identity back, and the executor
   * re-checks it with `stallRecoveryResponseMatches` rather than trusting the
   * value: a prompt can be on screen for minutes, during which the turn can
   * end, the session can be replaced and another interval can open and close.
   * A response that does not match is recorded as `unanswered` and read as
   * `stop`.
   */
  stallRecovery(prompt: StallRecoveryPrompt): Promise<StallRecoveryResponse | null>;
  /**
   * Withdraw a prompt whose question has stopped applying.
   *
   * Called the instant the attempt underneath an OPEN prompt stops being
   * silently in flight — its first token, its result or its rejection. The
   * store drops the prompt and resolves its parked promise with `null`; the
   * executor then refuses any answer for that instance, so the two halves of
   * the invalidation cannot disagree. Must not throw and must be safe to call
   * when nothing is open, which is the ordinary case: the user may already
   * have answered.
   */
  closeStallPrompt(promptId: string, reason: StallRecoveryInvalidation): void;
  /**
   * Record that THIS session was left loaded after being stopped at the
   * threshold, so the next turn on it is bounded rather than silent.
   *
   * Only `stop` reaches it — `stop-and-unload` releases the session and
   * `next-fallback` replaces it — and it answers whether the mark was applied,
   * because a mark written against a session that is no longer the claimed one
   * would bound a turn on a session that never stalled.
   */
  noteSessionStalled(
    sessionSerial: number,
    stalled: { at: number; waitedMs: number; intervals: number; progress: string },
  ): boolean;
  /**
   * Drop the sticky-fallback claim on a session that has just been released
   * authoritatively, and answer whether the claim dropped was that one.
   *
   * The explicit state transition that makes a user-authorized hop off a
   * STICKY session legal. {@link stickySession} is what refuses a second hop,
   * and it must go on refusing one LODNARB would take BY ITSELF — but once the
   * user has chosen "Try next fallback" AND the claimed session's release has
   * been confirmed by a receipt, that claim describes a session which no
   * longer exists. Leaving it in place would refuse every further candidate
   * for the life of the process on the strength of provenance alone, which is
   * not what one hop per session is for.
   *
   * Called at exactly one point in each recovery path: after
   * `cleanupAuthorization` has authorized continuing. Never for a cancel that
   * did not settle, never for a teardown that was merely attempted, and never
   * for `stop` — which leaves the session loaded, so its claim is still true.
   */
  releaseStickyClaim(sessionSerial: number): boolean;
  /**
   * Record that an abandoned native call never came back, so this process must
   * stop touching the runtime.
   *
   * The engine then REFUSES every later generate, load and unload with the
   * reason rather than queueing it behind a call nobody can account for. It is
   * lifted by {@link noteRuntimeUnblocked} if that call ever does return, and
   * by restarting the app if it does not.
   */
  noteRuntimeBlocked(block: {
    runId: string;
    turnId: string;
    sessionSerial: number | null;
    graceMs: number;
    progress: string;
    reason: string;
  }): void;
  /** The abandoned call came back after all: the mutex is free. */
  noteRuntimeUnblocked(): void;
  /**
   * Where the engine's in-flight generation is, in words.
   *
   * Read ONLY to describe a stall — never to decide one. It is what separates
   * "queued on the engine's mutex behind another operation" from "dispatched to
   * a lane that has not answered", which no other reader can say. See
   * `lib/llm/generation-progress.ts`.
   */
  generationProgress(): string;
  /**
   * Ask the lane to stop the generation this run's turn owns.
   *
   * Used by every stall-recovery action except `wait`, so the native call has
   * been told to end rather than merely abandoned — and so the lane marks its
   * own shared session dirty, which is what stops the next turn continuing a
   * KV that may still be written to.
   *
   * Resolving says only that the REQUEST was delivered. Whether the native
   * call actually let go is a separate observation the executor makes for
   * itself, by waiting a bounded grace for the abandoned generation's own
   * promise to come back, and it is that observation — never this one — that
   * authorizes a teardown or another load. May reject; a failure is reported
   * in the stall record and in the interval's own `cancel` entry.
   */
  cancelGeneration(): Promise<void>;
  now(): number;
  newRunId(): string;
  record(record: FallbackExecutionRecord): void;
}

// ── Request / result ─────────────────────────────────────────────────────

export interface FallbackGenerationRequest {
  messages: CompletionMessage[];
  /** The options the caller built for the PRIMARY attempt. */
  options: GenerateOptions;
  onToken?: (token: string) => void;
  /** Null for a surface with no conversation; a null disables fallback. */
  conversationId: string | null;
  /** The ONE user message this turn belongs to. Never appended twice. */
  userMessageId: string | null;
  /** LODNARB's own reasoning suppression for this surface. Wins over a preference. */
  suppressThinking: boolean;
  /** The user's choice for this chat or all chats. It holds for a fallback model too. */
  thinkingChoice?: ThinkingChoice;
  /**
   * Whose choice the loaded primary is: the global selection, or the
   * conversation's thread routing override. Provenance, recorded on the run
   * and on any sticky claim this run writes; it changes no decision here.
   * Absent = `selected`, which is what every run before thread routing was.
   */
  routing?: { requestedBy: "selected" | "thread-override" };
  /**
   * The logical primary was skipped before any load — its runtime is absent
   * or its artifact is not ready — and nothing is loaded for it. Never set
   * for a primary whose load was issued and rejected: that turn ends in
   * preparation (`lib/llm/thread-target.ts`). The run then generates nothing on the primary: the failure
   * enters the contract as attempt 1 with output `none`, and the configured
   * fallbacks are walked with `configuredFallbackWalk`, skipping the ones that
   * cannot run either. Absent on every ordinary run.
   */
  primaryUnavailable?: PrimaryPreparationFailure;
}

/**
 * What a generation produced, and — when a fallback produced it — the summary
 * that is persisted beside the message.
 *
 * `FallbackTurnSummary` is written beside the message and has to stay
 * meaningful in a later process, so it holds no run id and no row id.
 *
 * The process-local sticky claim, which DOES need both, is no longer returned
 * here for the caller to write: it is written through
 * {@link FallbackExecutorPorts.noteFallbackSession} at the moment the fallback
 * session is opened, because by the time this result exists the session has
 * already been resident — and unaccounted for — for the whole of the
 * generation.
 */
export type FallbackGenerationResult =
  | { result: CompletionResult; fallback?: undefined }
  | { result: CompletionResult; fallback: FallbackTurnSummary };

// ── Target selection ─────────────────────────────────────────────────────

/**
 * The next target of the user's list after one that failed (`stepsAfter`).
 *
 * A lane the user left as None is skipped, with its reason recorded. A lane
 * that HAS a saved choice which no longer resolves STOPS the search: that is
 * target identity drift, and the answer to it is a refusal, not the next lane.
 */
export function oneHopFallbackTarget(
  failed: { lane: FallbackLane; selection?: FallbackSelection },
  profile: FallbackProfile,
  choices: FallbackChoices,
  tried?: ReadonlySet<string>,
):
  | { target: ExecutionTarget; option: FallbackOption; skipped: string[] }
  | { target: null; reason: string; skipped: string[] } {
  const skipped = emptyLaneNotes(failed.lane, profile, choices);
  const steps = stepsAfter(failed, fallbackSteps(profile, choices), tried);
  for (const { lane, selection } of steps) {
    const option = resolveFallbackSelection(lane, selection, choices);
    if (!option) {
      return {
        target: null,
        skipped,
        reason:
          `${FALLBACK_LANE_LABELS[lane]}: the saved choice ` +
          `(${selection.model.displayName}) no longer resolves to an eligible installed ` +
          "option — its identity, readiness, compatibility or compute evidence has " +
          "changed. Stopping rather than choosing a different lane.",
      };
    }
    return { target: { lane, selection: option.selection }, option, skipped };
  }
  return {
    target: null,
    skipped,
    reason: failed.lane !== "cpu"
      ? `No lane below ${FALLBACK_LANE_LABELS[failed.lane]} has a selected fallback choice.`
      : `${FALLBACK_LANE_LABELS[failed.lane]} is the last lane in the profile order; ` +
        "there is nothing below it to fall back to.",
  };
}

/**
 * Release one exact session and say what the receipt PROVED, never more.
 *
 * Module-level and shared by every caller that tears a stalled session down —
 * the bounded primary and the fallback interval loop — so a recovery teardown
 * cannot come to mean something weaker by "released" than the automatic
 * cleanup path does. The contract's own readers, unchanged:
 * `attemptCleanupFromReceipt` for the status and `cleanupAuthorization` for
 * whether continuing is authorized.
 *
 * It never throws: a teardown that threw is a recorded, unauthorized outcome.
 */
async function releaseSessionAuthoritatively(
  ports: FallbackExecutorPorts,
  session: LoadedSessionIdentity,
): Promise<{ status: AttemptCleanup["status"]; reason: string; authorized: boolean }> {
  try {
    const released = await ports.cleanup(session);
    const cleaned = attemptCleanupFromReceipt(released.receipt, session, released.live);
    const auth = cleanupAuthorization(released.receipt, session, released.live);
    return { status: cleaned.status, reason: cleaned.reason, authorized: auth.authorized };
  } catch (err) {
    return {
      status: "unknown",
      reason: `The teardown threw: ${err instanceof Error ? err.message : String(err)}`,
      authorized: false,
    };
  }
}

/**
 * A bounded primary's "Try next fallback", once every gate has been passed.
 *
 * The bounded primary (a session a previous turn stopped at the zero-output
 * threshold — `docs/BUGS.md` #70) runs in the attempt-1 branch, and the
 * machinery that LOADS and GENERATES another lane lives in the post-primary
 * sequence below. So an authorized hop is recorded as this value and the stall
 * is thrown, exactly as every other decisive choice on that path throws: the
 * post-primary sequence then reads it and takes a different route through
 * itself — a recovery continuation rather than an automatic fallback.
 *
 * Its existence is the proof, and every field in it is something that was
 * OBSERVED rather than assumed: the user's own choice, a cancellation that
 * settled, a teardown the receipt authorized, and whether the sticky claim on
 * the released session was the one dropped. Nothing else may construct it.
 */
interface PrimaryRecoveryAuthorization {
  /** The interval row the choice was made in, so its sentence can be finished. */
  interval: StallRecoveryIntervalProvenance;
  /** The release the receipt authorized, in the contract's own words. */
  cleanup: { status: AttemptCleanup["status"]; reason: string };
  /** The exact session that was released. Its serial keyed the claim. */
  releasedSession: LoadedSessionIdentity;
  /** Whether the sticky claim dropped was this session's. */
  claimReleased: boolean;
  /** Everything said so far, for the interval sentence the hop finishes. */
  prefix: string;
}

/** Why an open prompt was withdrawn, and when. Latched as it happens. */
interface PromptVoid {
  reason: StallRecoveryInvalidation;
  at: number;
}

/** What a recovery cancellation managed to prove, and in what words. */
export interface AbandonedCancelProof {
  requestedAt: number;
  /** The abandoned generation's own promise came back within the grace. */
  settled: boolean;
  settledAfterMs: number | null;
  /** The cancel CALL's own failure, which is a different fact from settling. */
  error: string | null;
  /** True when this process may no longer touch the runtime at all. */
  blocked: boolean;
  /** One sentence, used by the record, the terminal detail and the UI. */
  sentence: string;
}

/**
 * Ask the lane to stop, then find out — bounded — whether it actually did.
 *
 * Module-level and shared by every caller that abandons a generation, so there
 * is ONE definition of "the cancellation settled" and one place that decides
 * what follows when it does not.
 *
 * Two observations, and only the second authorizes anything. The first is that
 * the cancel REQUEST was delivered, which is all `cancelGeneration` can
 * report. The second is that the abandoned generation's own promise came back,
 * which is the only evidence this process has that the native call released
 * the engine's mutex — and it is what `stop-and-unload` and `next-fallback`
 * are gated on, because a teardown or a load issued while that call is still
 * out there queues behind it forever.
 *
 * When it does NOT settle, the runtime is marked BLOCKED: every later
 * generate, load and unload is refused outright with this sentence instead of
 * queueing behind a call nobody can account for, which is what used to leave
 * the next message parked at `lock-wait` for the life of the process. One
 * handler stays on the abandoned promise to lift the block if that call ever
 * does come back.
 *
 * It never throws: a cancel that failed is a recorded fact, not a reason to
 * lose the rest of the recovery decision.
 */
async function settleAbandonedCancel(
  ports: FallbackExecutorPorts,
  attempted: Promise<unknown>,
  about: {
    runId: string;
    turnId: string;
    sessionSerial: number | null;
    /** What was abandoned, for the blocked reason's own sentence. */
    what: string;
  },
): Promise<AbandonedCancelProof> {
  const requestedAt = ports.now();
  let error: string | null = null;
  try {
    await ports.cancelGeneration();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const grace = ports.timer(STALL_CANCEL_SETTLE_GRACE_MS, "cancel-settle");
  const settled = await Promise.race([
    attempted.then(() => true),
    grace.expired.then(() => false),
  ]);
  grace.cancel();
  const graceSeconds = Math.round(STALL_CANCEL_SETTLE_GRACE_MS / 1000);
  if (settled) {
    return {
      requestedAt,
      settled: true,
      settledAfterMs: ports.now() - requestedAt,
      error,
      blocked: false,
      sentence:
        "The lane was asked to cancel and the abandoned call came back " +
        `${Math.round((ports.now() - requestedAt) / 1000)}s later, so the runtime let go.` +
        (error ? ` The cancel call itself reported an error (${error}).` : ""),
    };
  }
  const reason =
    `A generation on ${about.what} was cancelled and did not come back within ` +
    `${graceSeconds}s, so a native call may still own the runtime. LODNARB will not ` +
    "generate, load or unload until it returns; restarting the app clears it.";
  const sentence =
    "The lane was asked to cancel and the abandoned call did NOT come back within " +
    `${graceSeconds}s, so nothing in this process can say the runtime is free. Every ` +
    "later generation, load and unload is refused until it returns — restarting the app " +
    "is what clears a runtime in this state." +
    (error ? ` The cancel itself also failed (${error}).` : "");
  ports.noteRuntimeBlocked({
    runId: about.runId,
    turnId: about.turnId,
    sessionSerial: about.sessionSerial,
    graceMs: STALL_CANCEL_SETTLE_GRACE_MS,
    progress: ports.generationProgress(),
    reason,
  });
  // The block lifts on EVIDENCE and never on a timer: if the call ever does
  // return, the mutex is free and the refusal must stop. Attached once, here,
  // on the promise the executor already owns.
  void attempted.then(
    () => ports.noteRuntimeUnblocked(),
    () => ports.noteRuntimeUnblocked(),
  );
  return { requestedAt, settled: false, settledAfterMs: null, error, blocked: true, sentence };
}

/**
 * The primary attempt's exact target, from the session the engine was holding.
 *
 * Read from the SESSION, never from the registry's `is_active` row: those come
 * apart, and a fallback decided from the registry would be a decision about a
 * model that did not fail.
 *
 * Null — no fallback — when the session has no registry row (a bare-path
 * caller), when its row is gone from the fresh input, or when it ran in GenieX's
 * own hybrid mode, which has no place in the list.
 */
export function primaryExecutionTarget(
  session: LoadedSessionIdentity,
  input: PlannerInput,
): { target: ExecutionTarget; row: InstalledModel } | { target: null; reason: string } {
  if (!session.modelId) {
    return {
      target: null,
      reason:
        "The loaded session has no registry row, so it has no exact installed " +
        "identity to fall back from.",
    };
  }
  const row = input.installed.find((m) => m.id === session.modelId);
  if (!row) {
    return {
      target: null,
      reason: `The loaded session's model row (${session.modelId}) is no longer installed.`,
    };
  }
  // The session's engine, which for a GGUF need not be the one its entry is on now.
  const { backend, computeUnit } = session;
  const lane = fallbackLane({ backend, computeUnit });
  if (!lane) {
    return {
      target: null,
      reason:
        `The primary session's ${backend}/${computeUnit} pairing is not one of ` +
        "the profile's lanes.",
    };
  }
  return { target: { lane, selection: fallbackSelection(row, { backend, computeUnit }) }, row };
}

// ── The executor ─────────────────────────────────────────────────────────

/**
 * Run one generation, and the steps of the list when it fails.
 *
 * Resolves with the primary's result when the primary succeeds, with the
 * fallback's result (and a `fallback` summary) when a fallback succeeds, and
 * otherwise rethrows the PRIMARY failure exactly as it arrived.
 */
export async function runGenerationWithFallback(
  request: FallbackGenerationRequest,
  ports: FallbackExecutorPorts,
): Promise<FallbackGenerationResult> {
  const runId = ports.newRunId();
  const startedAt = ports.now();
  /** A primary that could not run before generation; see the request field. */
  const prep = request.primaryUnavailable ?? null;
  // Read BEFORE the attempt, synchronously: this is the session that is about
  // to generate, and it is the only session a receipt may later attest to.
  // None when the primary could not run: whatever the engine holds then is
  // not the primary's, and nothing here may release or attest it.
  const primarySession = prep ? null : ports.loadedSession();
  /** The logical primary's row id, from its session or its preparation. */
  const primaryModelId = prep ? prep.modelId : (primarySession?.modelId ?? null);
  // Frozen here, so a settings edit during the run belongs to the next run.
  // The contract is explicit about this and it is the cheap half of the request
  // (one config row); the expensive half — the planner snapshot — is acquired
  // only after a failure, because a successful turn must not pay for
  // observations nobody reads.
  let profile: FallbackProfile | null = null;
  try {
    profile = await ports.profile();
  } catch {
    // An unreadable profile is not a reason to refuse the turn. It is a reason
    // to have no fallback, which is what a null profile produces below.
    profile = null;
  }

  // The run record, filled in as the run proceeds and written exactly once.
  const record: FallbackExecutionRecord = {
    version: 1,
    runId,
    startedAt,
    finishedAt: null,
    surface: ports.owner.surface,
    turnId: ports.owner.turnId,
    conversationId: request.conversationId,
    userMessageId: request.userMessageId,
    requestedModelId: primaryModelId,
    requestedModelName: prep ? prep.modelName : null,
    primary: null,
    cleanup: null,
    consent: null,
    fresh: [],
    proposed: null,
    fallback: null,
    // Empty on an ordinary run: nothing crossed the zero-output threshold, so
    // there was no decision to take and no hop to authorize.
    stallRecovery: [],
    recoveryHops: [],
    explicitRecoveryHops: 0,
    // A CURSOR, not an outcome. It names the step the run is on, and `finish`
    // overwrites it with the step the run stopped at. Published immediately
    // below so that a run which never reaches a terminal path is still the
    // record a reader sees — see `recordFallbackExecution`.
    stage: "primary-generating",
    terminal: null,
    finalModel: null,
    attemptLimit: FALLBACK_ATTEMPT_LIMIT,
    // Only when the turn ran on its conversation's own model choice, so every
    // ordinary run's record keeps exactly the shape it always had.
    ...(request.routing?.requestedBy === "thread-override"
      ? { requestedBy: "thread-override" as const }
      : {}),
  };
  // The slot holds this object by reference, so every mutation below is
  // visible to Diagnostics as it happens. Published before the first attempt
  // because the alternative is what the device showed: a stranded run, and a
  // "Last fallback execution" section describing an unrelated earlier one.
  ports.record(record);
  /** Advance the cursor and republish. Diagnostics only; decides nothing. */
  const setStage = (stage: FallbackStage): void => {
    record.stage = stage;
    ports.record(record);
  };
  // Once true, never cleared for the rest of the run — the contract's
  // "permanent cancellation latch". The engine's own stop flag is cleared at
  // the start of every generation, so it cannot serve as a run-scoped latch.
  let cancelled = false;
  const latch = (): boolean => {
    if (ports.cancelled()) cancelled = true;
    return cancelled;
  };

  const finish = <T>(
    value: T,
    stage: FallbackStage,
    terminal: FallbackExecutionRecord["terminal"] = null,
  ): T => {
    record.stage = stage;
    record.terminal = terminal;
    record.finishedAt = ports.now();
    ports.record(record);
    return value;
  };

  // ── Attempt 1: the primary, exactly as the caller asked for it ─────────
  //
  // With ONE bound: the same first-output deadline a fallback attempt gets. It
  // began as a rule for a session the user had already stopped at the
  // zero-output threshold (`docs/BUGS.md` #70). An ordinary primary can be just
  // as silent (a dense 12B on the NPU lane said nothing for 292 s, with no
  // prompt), so every primary attempt whose output can be observed has it.
  //
  // It is a bound and not an automatic cancellation. Crossing it opens a NEW
  // stall-recovery prompt instance with the full A/B/C/D choices for this run
  // and turn; the previous A choice ended the previous turn, not the user's
  // authority over future turns on the resident session.
  type AttemptOutcome =
    | { kind: "resolved"; result: CompletionResult }
    | { kind: "rejected"; err: unknown };
  // Monotonic for the whole run, across attempts: it is part of what a prompt
  // instance is keyed by, and two intervals on different attempts must never
  // share a number.
  let intervalNumber = 0;
  const stickyClaim = (() => {
    // A primary that never ran has no session for a claim to bound.
    if (prep) return null;
    try {
      const held = ports.stickySession();
      // `stickySession` compares the claim's serial against the engine's live
      // one itself, and repeating the check against `primarySession` ensures a
      // stubbed claim with a different serial cannot bound this session.
      if (!held) return null;
      if (primarySession && held.sessionSerial !== primarySession.serial) return null;
      return held;
    } catch {
      return null;
    }
  })();
  const stalledSessionMark = stickyClaim?.stoppedAtStall ?? null;
  // "No output" can only be claimed about an attempt whose tokens are seen. A
  // caller without `onToken` (the silent JSON correction pass) would look silent
  // while it was decoding, so it stays unbounded unless its session is marked.
  const primaryBounded = stalledSessionMark !== null || request.onToken !== undefined;
  let emitted = 0;
  let primaryDeadline: { expired: Promise<void>; cancel(): void } | null = null;
  let openPrimaryPromptId: string | null = null;
  let voidedPrimaryPrompt: PromptVoid | null = null;
  const voidedPrimarySoFar = (): PromptVoid | null => voidedPrimaryPrompt;
  const voidOpenPrimaryPrompt = (reason: StallRecoveryInvalidation): void => {
    const id = openPrimaryPromptId;
    if (id === null) return;
    openPrimaryPromptId = null;
    voidedPrimaryPrompt = { reason, at: ports.now() };
    try {
      ports.closeStallPrompt(id, reason);
    } catch {
      // A store that cannot be told is not a reason to keep acting on a
      // question that has stopped applying.
    }
  };
  let primarySettledOutcome: AttemptOutcome | null = null;
  const primarySettledSoFar = (): AttemptOutcome | null => primarySettledOutcome;
  const observe = request.onToken
    ? (token: string) => {
        emitted++;
        // The deadline is cancelled by the FIRST token and by nothing else:
        // from there the attempt is producing output and is bounded by nothing
        // this executor owns — including by a prompt already on screen.
        if (emitted === 1) {
          primaryDeadline?.cancel();
          voidOpenPrimaryPrompt("first-output");
        }
        request.onToken!(token);
      }
    : undefined;
  let primaryStallTarget: ExecutionTarget | null = null;
  let primaryStallRow: InstalledModel | null = null;
  let primaryStallTargetRefusal: string | null = null;
  // The resolved options for THIS device, read once at the first crossing with
  // the planner input beside them. What `next-fallback` would try is derived
  // from these, which is the same source the authoritative selection after the
  // release uses — so the button the user taps and the lane that then starts
  // are two readings of one profile rather than two different rules.
  let primaryStallChoices: FallbackChoices | null = null;
  // Set only by a `next-fallback` that passed every gate. Read by the
  // post-primary sequence, which is where another lane can actually be loaded.
  let primaryRecoveryAuthorization: PrimaryRecoveryAuthorization | null = null;
  const primaryStartedAt = ports.now();
  try {
    // Nothing generates on a primary that could not run. Its own sentence is
    // what the caller hears on any terminal path, exactly as before this
    // executor saw such failures at all.
    if (prep) {
      try {
        ports.notePrimarySkipped?.(prep);
      } catch {
        // A listener that cannot be told changes nothing about the run.
      }
      throw new Error(prep.error);
    }
    let result: CompletionResult;
    if (!primaryBounded) {
      result = await ports.generate(request.messages, request.options, observe);
    } else {
      const attempted: Promise<AttemptOutcome> = ports
        .generate(request.messages, request.options, observe)
        .then(
          (res) => ({ kind: "resolved" as const, result: res }),
          (err: unknown) => ({ kind: "rejected" as const, err }),
        );
      void attempted.then((outcome) => {
        primarySettledOutcome = outcome;
        voidOpenPrimaryPrompt(
          outcome.kind === "resolved" ? "settled-resolved" : "settled-rejected",
        );
      });

      let primaryIntervalStartedAt = primaryStartedAt;
      let primaryAttemptIntervals = 0;
      let primaryWaitCount = 0;
      let primaryStallContextLoaded = false;
      let primarySettled: AttemptOutcome | null = null;

      for (;;) {
        primaryDeadline = ports.timer(STALL_RECOVERY_INTERVAL_MS, "stall-interval");
        const raced = await Promise.race([
          attempted,
          primaryDeadline.expired.then(() => ({ kind: "stalled" as const })),
        ]);
        primaryDeadline.cancel();
        primaryDeadline = null;
        if (raced.kind !== "stalled") {
          primarySettled = raced;
          break;
        }
        // The zero-output rule, enforced here rather than left to the timer's
        // cancellation, exactly as in the fallback interval loop below.
        if (emitted > 0) {
          primarySettled = await attempted;
          break;
        }

        primaryAttemptIntervals++;
        intervalNumber++;
        const thresholdCrossedAt = ports.now();
        const progress = ports.generationProgress();
        if (!primaryStallContextLoaded) {
          primaryStallContextLoaded = true;
          if (!primarySession?.modelId) {
            primaryStallTargetRefusal =
              "The resident session has no registry row, so it has no exact installed " +
              "identity to name a lane below.";
          } else {
            const snap = await ports.plannerInput(primarySession.modelId).catch(() => null);
            if (!snap) {
              primaryStallTargetRefusal =
                "A planner input could not be read while the prompt was being built, so " +
                "no candidate can be named for this device as it is now.";
            } else {
              primaryStallChoices = buildFallbackChoices(snap);
              const resolved = primaryExecutionTarget(primarySession, snap);
              if (resolved.target !== null) {
                primaryStallTarget = resolved.target;
                primaryStallRow = resolved.row;
                record.requestedModelName = resolved.row.displayName;
              } else {
                primaryStallTargetRefusal = resolved.reason;
              }
            }
          }
          if (emitted > 0 || primarySettledSoFar() !== null) {
            primarySettled = await attempted;
            break;
          }
        }
        const laneLabel = primaryStallTarget
          ? FALLBACK_LANE_LABELS[primaryStallTarget.lane]
          : primarySession
            ? `${primarySession.backend}/${primarySession.computeUnit}`
            : "unknown lane";
        // -- What `next-fallback` would try, and why it is OFFERED here ---
        //
        // The first lane below the RESIDENT session's own lane. Advisory in
        // exactly the sense the fallback loop's is: resolved from a planner
        // input read at the first crossing, with the authoritative selection
        // happening only after that session has been proved released. The two
        // agree in the ordinary case; when they do not, the fresh one wins and
        // both are recorded.
        //
        // That this session was itself opened by a fallback is deliberately NOT
        // a reason to withhold the candidate. A later turn that stalls again is
        // a NEW stall event, and one hop per session bounds what LODNARB does
        // UNASKED — the automatic budget, `FALLBACK_ATTEMPT_LIMIT`, which an
        // explicit recovery continuation does not spend. What makes the hop
        // legal is not provenance but evidence, in this order: the user chose
        // it, the cancellation settled, the receipt authorized the release, the
        // claim on the released session was dropped, and the contract's own
        // fresh admission passed for the candidate chosen afterwards. Until all
        // of that holds, C refuses and says which part failed.
        const advisory =
          profile && primaryStallChoices && primaryStallTarget
            ? oneHopFallbackTarget(primaryStallTarget, profile, primaryStallChoices)
            : null;
        const advisoryTarget = advisory && advisory.target !== null ? advisory.target : null;
        const advisoryRefusal =
          advisoryTarget !== null
            ? null
            : advisory !== null
              ? // `advisory.target` is null on this branch: the profile named
                // no lane below this one, or the one it named no longer
                // resolves.
                [(advisory as { reason: string }).reason, ...advisory.skipped].join(" ")
              : !profile
                ? "The fallback profile could not be read for this run, so no lane below " +
                  "this one can be named."
                : (primaryStallTargetRefusal ??
                  "This session's own lane could not be resolved, so there is nothing to " +
                    "name a lane below.");
        const prompt: StallRecoveryPrompt = {
          promptId: `${runId}-stall-${intervalNumber}`,
          runId,
          turnId: ports.owner.turnId,
          surface: ports.owner.surface,
          conversationId: request.conversationId,
          sessionSerial: primarySession?.serial ?? null,
          attemptNumber: 1,
          intervalNumber,
          modelName:
            primaryStallTarget?.selection.model.displayName ??
            stickyClaim?.fallbackModelName ??
            primarySession?.modelId ??
            "loaded model",
          laneLabel,
          primaryModelName:
            stickyClaim?.primaryModelName ??
            primaryStallRow?.displayName ??
            primarySession?.modelId ??
            "selected model",
          primaryLaneLabel: stickyClaim
            ? FALLBACK_LANE_LABELS[stickyClaim.primaryLane]
            : laneLabel,
          generationStartedAt: primaryStartedAt,
          intervalStartedAt: primaryIntervalStartedAt,
          openedAt: thresholdCrossedAt,
          waitedThisIntervalMs: thresholdCrossedAt - primaryIntervalStartedAt,
          totalWaitedMs: thresholdCrossedAt - primaryStartedAt,
          tokensObserved: emitted,
          progress,
          waitCount: primaryWaitCount,
          explicitRecoveryHops: record.explicitRecoveryHops,
          // Named when there is a real one, so the dialog draws an enabled
          // button only for a hop this path can actually perform — and null
          // with an honest reason when there is not, which is the one thing
          // this dialog must never get wrong in either direction.
          nextCandidate:
            advisoryTarget === null
              ? null
              : {
                  modelName: advisoryTarget.selection.model.displayName,
                  laneLabel: FALLBACK_LANE_LABELS[advisoryTarget.lane],
                },
          nextCandidateRefusal: advisoryRefusal,
        };
        setStage("stall-recovery-prompt");
        ports.noteOwnerState("awaiting-stall-decision");
        const promptOpenedAt = ports.now();
        const interval: StallRecoveryIntervalProvenance = {
          attemptNumber: 1,
          intervalNumber,
          attemptIntervalNumber: primaryAttemptIntervals,
          generationStartedAt: primaryStartedAt,
          intervalStartedAt: primaryIntervalStartedAt,
          thresholdCrossedAt,
          waitedThisIntervalMs: thresholdCrossedAt - primaryIntervalStartedAt,
          totalWaitedMs: thresholdCrossedAt - primaryStartedAt,
          tokensObserved: emitted,
          progress,
          promptOpenedAt,
          choice: null,
          choiceAt: null,
          invalidation: null,
          runtimeBlocked: false,
          waitCountBefore: primaryWaitCount,
          nextIntervalStartedAt: null,
          cancel: null,
          cleanup: null,
          nextCandidate: null,
          freshCheck: null,
          outcome: "",
        };
        record.stallRecovery.push(interval);
        ports.record(record);
        openPrimaryPromptId = prompt.promptId;
        const response = await ports.stallRecovery(prompt).catch(() => null);
        openPrimaryPromptId = null;
        const answeredAt = ports.now();
        const matched = stallRecoveryResponseMatches(prompt, response);
        const answered: StallRecoveryChoice | null = matched ? response!.choice : null;

        const wasVoided = voidedPrimarySoFar();
        const voided: StallRecoveryInvalidation | null =
          wasVoided?.reason ??
          (emitted > 0
            ? "first-output"
            : (() => {
                const done = primarySettledSoFar();
                if (!done) return null;
                return done.kind === "resolved" ? "settled-resolved" : "settled-rejected";
              })());
        if (voided) {
          interval.choice = "invalidated";
          interval.choiceAt = answeredAt;
          interval.invalidation = { reason: voided, at: wasVoided?.at ?? answeredAt };
          interval.outcome =
            describeStallInvalidation(voided) +
            (matched
              ? ` A "${stallRecoveryChoiceLabel(answered!)}" tap arrived for this prompt ` +
                "and was REFUSED: the state it was about had already ended."
              : "");
          setStage("primary-generating");
          ports.noteOwnerState("generating");
          ports.record(record);
          voidedPrimaryPrompt = null;
          primarySettled = await attempted;
          break;
        }

        interval.choice = answered ?? "unanswered";
        interval.choiceAt = matched ? answeredAt : null;

        const override = !matched
          ? "No answer matched this prompt instance, so the run stopped itself."
          : !ports.ownerStillLive()
            ? "The turn that opened this prompt no longer owns the engine, so the choice " +
              "could not be executed on its behalf."
            : latch()
              ? "The run was cancelled while the prompt was open, so a late choice could " +
                "not revive it."
              : null;
        const action: StallRecoveryChoice = override !== null ? "stop" : answered!;

        if (action === "wait") {
          primaryWaitCount++;
          primaryIntervalStartedAt = answeredAt;
          interval.nextIntervalStartedAt = answeredAt;
          interval.outcome =
            `The user chose "${stallRecoveryChoiceLabel("wait")}" after ` +
            `${Math.round(interval.totalWaitedMs / 1000)}s of silence. The generation, ` +
            "session, owner and native call were left exactly as they were, and the " +
            `${Math.round(STALL_RECOVERY_INTERVAL_MS / 1000)}s bound was re-armed from ` +
            `that moment. Wait number ${primaryWaitCount} for this attempt.`;
          setStage("primary-generating");
          ports.noteOwnerState("generating");
          ports.record(record);
          continue;
        }

        // -- A decisive choice on the bounded primary --------------------
        //
        // All three mean something here. `wait` is handled above; `stop` ends
        // the turn and leaves the session resident (it is already marked);
        // `stop-and-unload` releases it through the contract's own readers; and
        // `next-fallback` is a user-authorized recovery continuation off a
        // session that was itself opened by a fallback.
        //
        // That last one is the whole of the final C semantics. Provenance alone
        // does not refuse it: the automatic one-hop-per-session bound is about
        // what LODNARB does unasked, and a later turn that stalls again is a NEW
        // stall event the user is entitled to answer. What it IS gated on, in
        // this order and with no step skipped: the cancellation settling, the
        // exact session being released with a receipt that authorizes
        // continuing, and the sticky claim on that released session being
        // dropped — after which the post-primary sequence chooses a candidate
        // against a planner input read for a device that has just given several
        // gigabytes back, and admits it through the contract's own fresh gate.
        // Every refusal below says which of those failed.
        const cancel = await settleAbandonedCancel(ports, attempted, {
          runId,
          turnId: ports.owner.turnId,
          sessionSerial: primarySession?.serial ?? null,
          what: stalledSessionMark
            ? "the resident session that was already stopped at the zero-output threshold"
            : "the primary attempt that produced no output",
        });
        interval.cancel = {
          requestedAt: cancel.requestedAt,
          settled: cancel.settled,
          settledAfterMs: cancel.settledAfterMs,
          error: cancel.error,
        };
        interval.runtimeBlocked = cancel.blocked;
        // Both remaining answers tear something down, and neither is decoding
        // while they do it. `stop` is left alone: it releases nothing.
        if (action !== "stop") {
          setStage("stall-recovery-cleanup");
          ports.noteOwnerState("cleaning-up");
        }
        const stalledAt = ports.now();
        const chosenSentence =
          override ?? `The user chose "${stallRecoveryChoiceLabel(action)}".`;
        // What the teardown did, for the one choice that asks for one. Gated on
        // the SAME proof the fallback path is gated on: until the abandoned
        // call has come back, a teardown is an operation queued behind a call
        // nobody can account for, and LODNARB does not claim it released
        // anything it cannot attest.
        let unloadSentence = "";
        if (action === "stop-and-unload") {
          if (!cancel.settled) {
            interval.cleanup = {
              attempted: false,
              status: "unknown",
              reason:
                "The cancellation did not settle within the grace window, so the native " +
                "call may still own the runtime. Nothing was torn down.",
              authorized: false,
            };
            unloadSentence =
              "The unload was REFUSED: a teardown issued now would queue behind the call " +
              "that is still out there, and LODNARB does not claim it released anything.";
          } else if (!primarySession) {
            interval.cleanup = {
              attempted: false,
              status: "unknown",
              reason:
                "The lane names no session, so there is no exact session identity to " +
                "release or to attest a release of.",
              authorized: false,
            };
            unloadSentence =
              "The unload was REFUSED: the lane named no session, so nothing could be " +
              "released authoritatively and nothing claims it was.";
          } else {
            const teardown = await releaseSessionAuthoritatively(ports, primarySession);
            interval.cleanup = { attempted: true, ...teardown };
            unloadSentence =
              teardown.status === "confirmed-clean" && teardown.authorized
                ? `The session was released and the receipt confirms it: ${teardown.reason}`
                : `The teardown was attempted and is NOT confirmed (${teardown.status}): ` +
                  `${teardown.reason} LODNARB does not claim the model was unloaded.`;
          }
        } else if (action === "next-fallback") {
          // -- C, on a session a fallback opened -------------------------
          //
          // Counted as an authorization at the same point the fallback loop's
          // own C counts it — once the physical gates are passed and the
          // teardown has been attempted — so a hop the evidence refuses still
          // shows that the user asked for one, and a hop refused BEFORE
          // anything was touched does not.
          if (!cancel.settled) {
            interval.cleanup = {
              attempted: false,
              status: "unknown",
              reason:
                "The cancellation did not settle within the grace window, so the native " +
                "call may still own the runtime. Nothing was torn down and no model was " +
                "loaded.",
              authorized: false,
            };
            unloadSentence =
              "A further lane was asked for and REFUSED: another model cannot be loaded " +
              "over an unresolved native generation, and nothing claims the runtime is " +
              "free.";
          } else if (!primarySession) {
            interval.cleanup = {
              attempted: false,
              status: "unknown",
              reason:
                "The lane names no session, so there is no exact session identity to " +
                "release or to attest a release of.",
              authorized: false,
            };
            unloadSentence =
              "A further lane was asked for and REFUSED: the lane named no session, so " +
              "nothing could be released authoritatively before loading another.";
          } else {
            const teardown = await releaseSessionAuthoritatively(ports, primarySession);
            interval.cleanup = { attempted: true, ...teardown };
            record.explicitRecoveryHops++;
            const confirmed =
              teardown.status === "confirmed-clean" && teardown.authorized;
            if (!confirmed) {
              unloadSentence =
                "A further lane was asked for and REFUSED: the stalled session's release " +
                `could not be confirmed (${teardown.status}: ${teardown.reason}), so no ` +
                "further model was started.";
            } else if (latch()) {
              unloadSentence =
                "The session was released, and the run was then cancelled before another " +
                "lane could start.";
            } else {
              // -- The transition, made rather than found ----------------
              //
              // The claim is what `stickyFallbackRefusal` reads, and the
              // session it describes has just been released with a receipt
              // that authorizes continuing. Dropping it HERE, by serial, is
              // what makes the post-primary sequence evaluate a fresh recovery
              // continuation instead of refusing every candidate for the life
              // of the process on the strength of a session that no longer
              // exists. It is not a bypass: `stickyFallbackRefusal` is still
              // asked, and still refuses anything this step has not earned.
              //
              // A false answer is honest and harmless — it means the claim had
              // already stopped matching this serial, which is the same state
              // by another route — and it is recorded either way.
              const claimReleased = ports.releaseStickyClaim(primarySession.serial);
              const releaseSentence =
                `The session was released and the receipt confirms it: ${teardown.reason}` +
                (claimReleased
                  ? " Its sticky fallback claim was dropped on that confirmation, so the " +
                    "next candidate is chosen as a fresh recovery continuation rather " +
                    "than refused as a second hop on a session that is gone."
                  : " Its sticky fallback claim had already stopped matching that serial, " +
                    "which is the same state by another route.");
              unloadSentence =
                `${releaseSentence} Another lane was authorized by the user, outside ` +
                "the automatic budget.";
              primaryRecoveryAuthorization = {
                interval,
                cleanup: { status: teardown.status, reason: teardown.reason },
                releasedSession: primarySession,
                claimReleased,
                prefix: `${chosenSentence} ${cancel.sentence} ${unloadSentence}`.trim(),
              };
            }
          }
        }
        const escapes = stickyClaim
          ? "Use /fallback-retry-primary to go back to your selected model, or pick " +
            "another model in Manage Models."
          : "You can pick another model for this conversation or in Manage Models.";
        interval.outcome = `${chosenSentence} ${cancel.sentence} ${unloadSentence}`.trim();
        ports.record(record);
        // Thrown rather than terminalized here, so this path keeps the ONE
        // rethrow every other terminal uses: the sentence below is what the
        // caller hears, it is unclassified (`unknown`), and the contract makes
        // that terminal -- which is correct, because nothing failed and nothing
        // may retry on LODNARB's own initiative.
        throw new Error(
          `This model produced no output for ${Math.round(
            (stalledAt - primaryStartedAt) / 1000,
          )}s across ${primaryAttemptIntervals} × ${Math.round(
            STALL_RECOVERY_INTERVAL_MS / 1000,
          )}s` +
            (stalledSessionMark
              ? ", and its session had already been stopped at that threshold " +
                `(${Math.round(stalledSessionMark.waitedMs / 1000)}s of silence across ` +
                `${stalledSessionMark.intervals} interval(s))`
              : "") +
            `. ${chosenSentence} ` +
            `${cancel.sentence} ${unloadSentence}` +
            // An authorized hop has not ended the turn: the post-primary
            // sequence is about to load another lane, and this sentence is
            // only what the caller hears if THAT then fails for its own
            // reason. Naming the manual escapes there would be advice about a
            // recovery that is still in progress.
            (primaryRecoveryAuthorization ? "" : ` ${escapes}`),
        );
      }

      if (primarySettled!.kind === "rejected") throw primarySettled!.err;
      result = primarySettled!.result;
    }
    if (result.stoppedByUser) cancelled = true;
    return finish({ result }, "primary-succeeded");
  } catch (err) {
    // A primary that could not run carries its own typed failure, assigned
    // from the stage it stopped at; its sentence is never classified here.
    const failure: ReturnType<typeof classifyAttemptFailure> = prep
      ? prep.failure
      : classifyAttemptFailure(err);
    // Output state, from the ONLY evidence there is: tokens the observer saw.
    // A caller that supplied no token callback cannot be observed, so the state
    // is `unknown` — which the contract treats exactly like partial output and
    // refuses. That is the honest answer rather than a convenient one: it means
    // the assist surface, which streams nothing, never falls back. See
    // docs/model-execution-planner.md.
    //
    // A primary that could not run is `none` by construction: no generation
    // was dispatched, so there is nothing that could have been emitted.
    const output: OutputState = prep
      ? "none"
      : !request.onToken
        ? "unknown"
        : emitted > 0
          ? "partial"
          : "none";
    const primary: FallbackAttemptProvenance | null = prep
      ? {
          number: 1,
          modelId: prep.modelId,
          modelName: prep.modelName,
          backend: prep.target.selection.model.backend,
          computeUnit: prep.target.selection.computeUnit,
          lane: prep.target.lane,
          startedAt: primaryStartedAt,
          endedAt: ports.now(),
          output,
          result: "failed",
          failure: { kind: failure.kind, reason: failure.reason,
            ...(failure.nativeCode !== undefined ? { nativeCode: failure.nativeCode } : {}) },
          preparation: { attempted: prep.attempted, stage: prep.stage, code: prep.code },
        }
      : primarySession
      ? {
          number: 1,
          modelId: primarySession.modelId ?? "",
          modelName: primaryStallRow?.displayName ?? "",
          backend: primarySession.backend,
          computeUnit: primarySession.computeUnit,
          // Filled in below once the fresh planner read has produced the row.
          // A lane cannot be derived from a session alone — it needs the row's
          // `backend` — so a run that stops before that read records null
          // rather than a lane nobody established.
          lane: primaryStallTarget?.lane ?? null,
          startedAt: primaryStartedAt,
          endedAt: ports.now(),
          output,
          result: "failed",
          failure: {
            kind: failure.kind,
            reason: failure.reason,
            ...(failure.nativeCode !== undefined ? { nativeCode: failure.nativeCode } : {}),
            // The lane's own statement about how it reached that class, when
            // it made one. Copied, never derived here.
            ...(failure.evidence !== undefined ? { evidence: failure.evidence } : {}),
          },
        }
      : null;
    record.primary = primary;

    const terminal: (
      reason: FallbackTerminalReason | "not-attempted",
      detail: string,
      stage: FallbackStage,
    ) => never = (reason, detail, stage) => {
      finish(null, stage, { reason, detail });
      throw TERMINAL;
    };
    /**
     * Whether the bounded primary's "Try next fallback" was AUTHORIZED.
     *
     * A const alias so the sequence below narrows on it once: non-null means
     * the user chose another lane at a zero-output prompt, the cancellation
     * settled, the session's release was confirmed by a receipt and its sticky
     * claim was dropped on that confirmation. The run is then a RECOVERY
     * CONTINUATION rather than an automatic fallback, and three of the gates
     * below do not apply to it — each says so where it is skipped, and
     * nothing physical is skipped anywhere.
     */
    const authorizedRecovery = primaryRecoveryAuthorization;
    /**
     * Finish the authorized hop's interval sentence, where it ends.
     *
     * The interval row was published when the threshold was crossed and its
     * sentence stops at the release; what happens next — a candidate, a fresh
     * refusal, a lane that started — happens in the sequence below, and the
     * row is the one place a reader looks for it. A no-op on every ordinary
     * run.
     */
    const noteRecovery = (sentence: string): void => {
      if (!authorizedRecovery) return;
      authorizedRecovery.interval.outcome = `${authorizedRecovery.prefix} ${sentence}`.trim();
      ports.record(record);
    };
    try {

      // The cancellation latch first: a cancelled run may not be continued by
      // cleanup, consent or a fresh check, whatever else is true.
      if (latch()) {
        terminal(
          "cancelled",
          "The run was cancelled; nothing downstream may continue it.",
          "ineligible",
        );
      }
      // Is this failure, with this output state, one the contract permits
      // considering another target for at all? Asked before any I/O.
      const eligible = fallbackFailureDecision(failure, output);
      // Recorded for EVERY classified failure, not only a refused one. The
      // allowed case used to leave diagnostics inferring eligibility from the
      // fact that the run went on to cleanup — which is true but is not the
      // contract's sentence, and said nothing at all when a later stage refused.
      if (primary) primary.eligibility = eligibilityOf(failure, output);
      // Recorded above for every classified failure; TERMINAL only for an
      // automatic fallback. A stall is classified `unknown` — nothing failed,
      // so nothing classified it — and the contract makes that terminal for a
      // retry LODNARB would take by itself, correctly. A hop the user authorized
      // at a stall prompt is the opposite case: the decision is theirs, said
      // plainly, and refusing it here on the class the prompt exists to report
      // would refuse the recovery outright. Stated rather than worked around,
      // exactly as the hop's own skip of `fallbackTransitionDecision` is.
      if (!eligible.allowed && !authorizedRecovery) {
        terminal(
          output === "none" ? "ineligible-failure" : "partial-output",
          `${eligible.reason} (class ${failure.kind}, output ${output})`,
          "ineligible",
        );
      }
      if (!profile) {
        terminal(
          "not-attempted",
          "The fallback profile could not be read, so no target is selected.",
          "no-target",
        );
      }
      if ((!primarySession && !prep) || !primary) {
        terminal(
          "not-attempted",
          "No loaded session was recorded for the failed attempt, so nothing can be " +
            "released or attested.",
          "no-primary-identity",
        );
      }
      if (!request.conversationId || !request.userMessageId) {
        terminal(
          "not-attempted",
          "This turn has no conversation/message identity, so a fallback attempt could " +
            "not be bound to one user turn.",
          "no-primary-identity",
        );
      }
      // ── One hop per SESSION ─────────────────────────────────────────────
      //
      // Before the cleanup, deliberately. There is no point releasing a session
      // for a transition that is already refused — and leaving it loaded is what
      // keeps the recovery coherent: the claim stays live (the serial has not
      // changed), so `/fallback-retry-primary` can still name what it is
      // replacing, and the next ordinary turn runs on the same session rather
      // than on a cold load of a primary nobody retried.
      //
      // ASKED on an authorized recovery too, and deliberately not bypassed.
      // What makes it pass there is a state transition rather than an
      // exception: the claimed session was released with a receipt that
      // authorizes continuing, and the claim keyed by its serial was dropped on
      // that confirmation (`releaseStickyClaim`). So this read finds no claim —
      // and if it somehow finds one, the hop is refused, which is the correct
      // direction for a session that is still claimed by something.
      // Not asked for a primary that never ran: there is no session it could
      // have been opened on, and anything that IS loaded refuses below.
      const sticky = prep ? null : stickyFallbackRefusal(ports.stickySession(), primarySession!);
      if (sticky) {
        noteRecovery(`A further lane was then REFUSED: ${sticky.reason}`);
        terminal("exhausted", sticky.reason, "no-target");
      }

      // ── Cleanup of the EXACT failed session ─────────────────────────────
      //
      // Null until a release has been proved, which is the only state the rest
      // of this sequence reads it in. An authorized recovery has ALREADY
      // released its session — that release is what authorized it, and
      // releasing twice would be a teardown of whatever is loaded now — so it
      // carries that proof forward rather than performing a second one.
      let cleanup: AttemptCleanup | null = null;
      if (prep) {
        // No session was created for the primary, and that is proved the only
        // way it can be: the engine holds nothing. A session that IS loaded is
        // not this run's to release, so the run stops rather than loading a
        // fallback over it.
        const live = ports.loadedSession();
        if (live) {
          record.cleanup = {
            status: "unknown",
            reason:
              `The primary did not run, but a session is loaded (serial ${live.serial}, ` +
              `${live.backend}/${live.computeUnit}) that this run did not create.`,
            receiptSessionSerial: null,
            receiptOutcome: null,
            authorized: false,
          };
          terminal("cleanup-unconfirmed", record.cleanup.reason, "cleanup");
        }
        cleanup = {
          status: "confirmed-clean",
          reason: prep.attempted
            ? "The primary's load failed, and it is certain that nothing is left of it."
            : "The primary was not loaded, and the engine reports no loaded session.",
        };
        record.cleanup = {
          status: cleanup.status,
          reason: cleanup.reason,
          receiptSessionSerial: null,
          receiptOutcome: null,
          authorized: true,
        };
      } else if (authorizedRecovery) {
        cleanup = authorizedRecovery.cleanup;
        record.cleanup = {
          status: authorizedRecovery.cleanup.status,
          reason:
            `${authorizedRecovery.cleanup.reason} (released by the user's recovery ` +
            `choice at the zero-output prompt, session ` +
            `${authorizedRecovery.releasedSession.serial}` +
            (authorizedRecovery.claimReleased
              ? ", whose sticky fallback claim was dropped on that confirmation)"
              : ")"),
          receiptSessionSerial: authorizedRecovery.releasedSession.serial,
          receiptOutcome: null,
          authorized: true,
        };
      } else {
        setStage("cleanup");
        ports.noteOwnerState("cleaning-up");
        try {
          const released = await ports.cleanup(primarySession!);
          cleanup = attemptCleanupFromReceipt(released.receipt, primarySession!, released.live);
          const auth = cleanupAuthorization(released.receipt, primarySession!, released.live);
          record.cleanup = {
            status: cleanup.status,
            reason: cleanup.reason,
            receiptSessionSerial: released.receipt?.session?.serial ?? null,
            receiptOutcome: released.receipt?.outcome ?? null,
            authorized: auth.authorized,
          };
        } catch (cleanupErr) {
          const reason = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          record.cleanup = {
            status: "unknown",
            reason,
            receiptSessionSerial: null,
            receiptOutcome: null,
            authorized: false,
          };
          terminal("cleanup-unconfirmed", `The teardown threw: ${reason}`, "cleanup");
        }
        if (cleanup.status !== "confirmed-clean") {
          terminal(
            "cleanup-unconfirmed",
            `Cleanup ${cleanup.status}: ${cleanup.reason}`,
            "cleanup",
          );
        }
      }
      if (latch()) {
        noteRecovery(
          "The run was then cancelled, so no further lane was started for it.",
        );
        terminal(
          "cancelled",
          "The run was cancelled during cleanup; cleanup is not permission to continue.",
          "cleanup",
        );
      }

      // ── A fresh planner input, and the one candidate ────────────────────
      //
      // Read AFTER the release on both routes, which is the point: a candidate
      // chosen against a snapshot from before the teardown is a candidate
      // chosen against a device that has since given several gigabytes back.
      const input = await ports.plannerInput(primaryModelId!).catch(() => null);
      if (!input) {
        const noInput =
          "A fresh planner input could not be acquired, and a previous snapshot is not " +
          "authority for a new attempt.";
        if (authorizedRecovery) {
          authorizedRecovery.interval.freshCheck = { allowed: false, reason: noInput };
          noteRecovery(`No further lane was started: ${noInput}`);
        }
        terminal("fresh-check-refused", noInput, "fresh-checks");
      }
      const primaryResolved = prep
        ? (() => {
            const row = input!.installed.find((m) => m.id === prep.modelId);
            return row
              ? { target: prep.target, row }
              : { target: null, reason: `The primary's model row (${prep.modelId}) is no longer installed.` };
          })()
        : primaryExecutionTarget(primarySession!, input!);
      if (primaryResolved.target === null) {
        noteRecovery(`No further lane was started: ${primaryResolved.reason}`);
        terminal("not-attempted", primaryResolved.reason, "no-primary-identity");
      }
      const { target: requested, row: primaryRow } = primaryResolved;
      record.requestedModelName = primaryRow.displayName;
      primary!.modelName = primaryRow.displayName;
      primary!.lane = requested.lane;

      const fallbackRequest: FallbackRequest = {
        runId,
        conversationId: request.conversationId!,
        userMessageId: request.userMessageId!,
        requested,
        profile: profile!,
      };
      /**
       * The fresh observations for ONE attempt against ONE target.
       *
       * Parameterized by target, row and attempt number rather than closing
       * over the automatic fallback's, because a user-authorized hop acquires
       * its own round against a different lane and `freshAttemptDecision`
       * checks that the evidence is bound to the exact attempt and target it
       * is being asked about. Sharing the closure would have made a hop's
       * evidence claim to be attempt 2's.
       */
      const acquireFresh = async (
        round: FallbackFreshProvenance["round"],
        freshInput: PlannerInput,
        forTarget: ExecutionTarget,
        forRow: InstalledModel,
        forOption: FallbackOption,
        forAttemptNumber: number,
      ): Promise<FreshAttemptEvidence> => {
        const payload = await ports.payloadCheck(forRow).catch((e: unknown) => ({
          status: "unknown" as const,
          reason: `The payload check threw: ${e instanceof Error ? e.message : String(e)}`,
        }));
        const live = ports.loadedSession();
        const session: FreshCheck = live
          ? {
              status: "refused",
              reason:
                `A session is loaded (serial ${live.serial}, ${live.backend}/` +
                `${live.computeUnit}); execution ownership is not clean.`,
            }
          : {
              status: "pass",
              reason:
                "The engine reports no loaded session, so this attempt owns the single " +
                "runtime slot.",
            };
        const evidence: FreshAttemptEvidence = {
          runId,
          attemptNumber: forAttemptNumber,
          target: forTarget,
          checkedAt: new Date(ports.now()).toISOString(),
          input: freshInput,
          payload,
          session,
          cancelled: latch(),
          resources: await ports.resourceCheck(forOption),
        };
        record.fresh.push({
          checkedAt: evidence.checkedAt,
          round,
          payload: evidence.payload,
          session: evidence.session,
          resources: evidence.resources,
          cancelled: evidence.cancelled,
          // Filled in by `noteDecision` once the gate has answered.
          decision: { allowed: false, reason: "not evaluated" },
        });
        return evidence;
      };
      // A `ContractDecision` carries a reason only when it refuses; an allowed
      // one is `{ allowed: true }` and nothing else. Recorded as a pair so the
      // report has a sentence either way, without inventing a refusal reason.
      const noteDecision = (decision: ContractDecision) => {
        record.fresh[record.fresh.length - 1].decision = {
          allowed: decision.allowed,
          reason: decision.allowed
            ? "Every fresh check this build can make passed."
            : decision.reason,
        };
      };

      const choices = buildFallbackChoices(input!);
      // The first lane BELOW the session that just stopped — the released one
      // on a recovery continuation, so the hop advances one candidate and
      // never skips past several. `oneHopFallbackTarget` stops at the first
      // lane the profile still names and refuses outright at a saved choice
      // that no longer resolves, rather than shopping onwards.
      //
      // A primary that could not run walks the profile's configured choices
      // instead (`configuredFallbackWalk`): a choice that is still the saved
      // target but cannot run now is SKIPPED — no attempt number, no budget —
      // and the first one the contract's fresh gate admits is proposed. A
      // saved choice that no longer resolves still stops the walk, exactly as
      // here. The pre-consent screen is the walk's own check for its pick.
      let walkedFresh: FreshAttemptEvidence | null = null;
      /** Every target of this run so far, so that none is loaded twice. */
      const tried = new Set([selectionKey(requested.selection)]);
      const walkConfigured = async (
        failed: ExecutionTarget, walkInput: PlannerInput, walkChoices: FallbackChoices, attemptNumber: number,
        allowed: (target: ExecutionTarget, fresh: FreshAttemptEvidence) => ContractDecision = () => ({ allowed: true }),
      ): Promise<
        | { target: ExecutionTarget; option: FallbackOption; skipped: string[] }
        | { target: null; reason: string; skipped: string[] }
      > => {
        const walk = configuredFallbackWalk(failed, profile!, walkChoices, tried);
        const skipped: SkippedCandidate[] = [];
        const already = record.skipped ?? [];
        const noteSkip = (skip: SkippedCandidate) => {
          skipped.push(skip);
          record.skipped = [...already, ...skipped];
          ports.record(record);
        };
        walkedFresh = null;
        const lines = () => [...walk.notes, ...skipped.map(describeSkippedCandidate)];
        setStage("fresh-checks");
        for (const entry of walk.candidates) {
          if (entry.kind === "skip") {
            noteSkip(entry.skipped);
            continue;
          }
          const row = walkInput.installed.find((m) => m.id === entry.target.selection.model.id)!;
          const fresh = await acquireFresh("pre-consent", walkInput, entry.target, row, entry.option, attemptNumber);
          const admission = freshAttemptDecision(fallbackRequest, entry.target, attemptNumber, fresh);
          const decision = admission.allowed ? allowed(entry.target, fresh) : admission;
          noteDecision(decision);
          if (decision.allowed) {
            walkedFresh = fresh;
            return { target: entry.target, option: entry.option, skipped: lines() };
          }
          // Refusals about the RUN, not about this candidate, end the walk:
          // every later candidate would be refused for the same reason.
          if (fresh.cancelled) {
            terminal("cancelled", decision.reason, "fresh-checks");
          }
          if (fresh.session.status !== "pass") {
            terminal("fresh-check-refused", decision.reason, "fresh-checks");
          }
          const payloadFailed = fresh.payload.status !== "pass";
          noteSkip({
            role: "fallback",
            modelId: row.id,
            modelName: row.displayName,
            lane: entry.target.lane,
            stage: payloadFailed ? "artifact" : "admission",
            code: payloadFailed ? `payload-${fresh.payload.status}` : "fresh-check-refused",
            reason: decision.reason,
          });
        }
        return {
          target: null,
          skipped: lines(),
          reason:
            walk.stop ??
            `No configured fallback below ${FALLBACK_LANE_LABELS[failed.lane]} can run now.`,
        };
      };
      const chosen = authorizedRecovery
        ? oneHopFallbackTarget(requested, profile!, choices)
        : await walkConfigured(requested, input!, choices, 2);
      if (chosen.target === null) {
        const exhausted = [chosen.reason, ...chosen.skipped].join(" ");
        noteRecovery(`No candidate remains, so no further lane was started: ${exhausted}`);
        terminal("exhausted", exhausted, "no-target");
      }
      // `let`, not `const`: the user may name a different target at the
      // confirmation, and from then on every check, the gate, the load and the
      // record describe THAT target. `record.proposed` below keeps the
      // profile's own proposal and is never rewritten.
      let { target, option } = chosen;
      let fallbackRow = input!.installed.find((m) => m.id === target.selection.model.id)!;
      /** What the user chose at the confirmation, when one was asked. */
      let userChose: ThreadFallbackChoice | null = null;
      if (authorizedRecovery) {
        authorizedRecovery.interval.nextCandidate = {
          modelId: target.selection.model.id,
          modelName: target.selection.model.displayName,
          lane: target.lane,
          reason:
            `The first lane below ${FALLBACK_LANE_LABELS[requested.lane]} that the ` +
            "profile still names, resolved against a planner input read after the " +
            "stalled session was released." +
            (chosen.skipped.length ? ` Skipped: ${chosen.skipped.join(" ")}` : ""),
        };
      }
      record.proposed = {
        modelId: target.selection.model.id,
        modelName: target.selection.model.displayName,
        lane: target.lane,
        backend: target.selection.model.backend,
        computeUnit: target.selection.computeUnit,
        capability: option.capability,
      };

      /**
       * The failed primary as the contract's attempt 1.
       *
       * Synthesised HERE, for the gate, and stored nowhere. The gate reads its
       * number, target, result, failure, output and cleanup — all of which were
       * observed. Its `fresh` and `consent` fields are structural requirements
       * of `ExecutionAttempt` that the gate does not read, and they carry what
       * was actually true: the requested plan needs no consent, and no fresh
       * evidence was acquired for a session the ordinary activation path had
       * already loaded.
       */
      const attemptOne = (fresh: FreshAttemptEvidence): ExecutionAttempt => ({
        number: 1,
        target: requested,
        consent: { required: false, status: "not-required", reason: "requested-plan" },
        fresh: { ...fresh, attemptNumber: 1, target: requested },
        output,
        result: "failed",
        failure,
        // Non-null on this route: the gate is only reached by the automatic
        // path, which proved the release immediately above. A recovery
        // continuation carries its own proof and does not run the gate.
        cleanup: cleanup!,
      });


      if (authorizedRecovery) {
        // ── The recovery continuation's own admission ────────────────
        //
        // The contract's fresh gate, unchanged and not relaxed: the payload
        // still has to resolve, the engine still has to hold nothing — which
        // the confirmed release is exactly what makes true — the lane still
        // has to match its backend/compute pair, and the option still has to
        // carry positive compute evidence. A candidate the device can no
        // longer run is refused here, with the contract's own sentence.
        //
        // Two things are deliberately NOT run. `fallbackTransitionDecision`,
        // for the reason the in-loop hop states: a stalled attempt is
        // classified `unknown`, which the contract makes terminal for an
        // AUTOMATIC retry — correctly — so claiming it allowed this would be a
        // relaxation dressed up as a check. And the consent dialog, because
        // the tap on a button that named this lane IS the consent; asking
        // again for one decision is not a second check.
        setStage("fresh-checks");
        const hopFresh = await acquireFresh("recovery", input!, target, fallbackRow, option, 2);
        const hopDecision = freshAttemptDecision(fallbackRequest, target, 2, hopFresh);
        noteDecision(hopDecision);
        authorizedRecovery.interval.freshCheck = {
          allowed: hopDecision.allowed,
          reason: hopDecision.allowed
            ? "Every fresh check this build can make passed."
            : hopDecision.reason,
        };
        record.consent = {
          required: false,
          granted: null,
          reason:
            "No confirmation was asked: the user chose this continuation at the " +
            "zero-output prompt, on a button that named the lane it was about to try.",
        };
        if (!hopDecision.allowed) {
          noteRecovery(`The fresh gate then refused the next lane: ${hopDecision.reason}`);
          terminal("fresh-check-refused", hopDecision.reason, "fresh-checks");
        }
        noteRecovery(
          `${target.selection.model.displayName} on ${FALLBACK_LANE_LABELS[target.lane]} ` +
            `was started as attempt 2 — hop ${record.explicitRecoveryHops} authorized by ` +
            "the user, outside the automatic budget.",
        );
      } else {
        // ── Pre-consent screen ──────────────────────────────────────────────
        // Asked before the user is, so a confirmation is never shown for a target
        // LODNARB already knows it will refuse — the same reasoning as the
        // pre-confirmation contact screen in the orchestrator.
        setStage("fresh-checks");
        // A walked candidate was screened by exactly this check already.
        const preFresh =
          walkedFresh ?? (await acquireFresh("pre-consent", input!, target, fallbackRow, option, 2));
        if (!walkedFresh) {
          const preDecision = freshAttemptDecision(fallbackRequest, target, 2, preFresh);
          noteDecision(preDecision);
          if (!preDecision.allowed) {
            terminal("fresh-check-refused", preDecision.reason, "fresh-checks");
          }
        }

        // ── Consent ─────────────────────────────────────────────────────────
        const needed = fallbackConsent(fallbackRequest, target, null);
        type Offer = {
          kind: "alternate" | "other-model";
          /** The user's fallback profile names this exact target. */
          inProfile: boolean;
          target: ExecutionTarget;
          option: FallbackOption;
          row: InstalledModel;
        };
        /**
         * Every target the confirmation may offer INSTEAD of the proposal,
         * each screened by the contract's own fresh admission for attempt 2 —
         * so the dialog offers nothing the gate would refuse. Not recorded in
         * `record.fresh`: these are screens of options, not acquisitions for
         * the attempt; the chosen one gets its own `final` acquisition below.
         */
        const screenOffers = async (): Promise<Map<string, Offer>> => {
          const offers = new Map<string, Offer>();
          // The planner's own relation to the FAILED primary decides which
          // offers are fallbacks: the same logical model in another
          // representation or lane, or a known smaller family member.
          // Everything else runnable is "another model for this thread".
          const related = plannerRelatedKeys(input!);
          // ...and so is every target the user's own profile names, whatever
          // the planner's relation: a configured fallback must never be
          // reachable only as "another model" (build 1094: the HiFi 4B GGUF
          // on GPU was in the profile, and `unclassified` against the QAIRT
          // 4B by name, so it was missing from "Choose another fallback").
          const configured = profileConfiguredKeys(fallbackRequest.profile, choices);
          const failedKey = threadTargetKey(requested);
          const proposedKey = threadTargetKey(target);
          for (const candidateOption of threadTargetOptions(choices)) {
            const candidateTarget = optionTarget(candidateOption);
            const key = threadTargetKey(candidateTarget);
            if (key === failedKey || key === proposedKey || offers.has(key)) continue;
            const row = input!.installed.find((m) => m.id === candidateTarget.selection.model.id);
            if (!row) continue;
            const payload: FreshCheck = await ports.payloadCheck(row).catch((e: unknown) => ({
              status: "unknown" as const,
              reason: `The payload check threw: ${e instanceof Error ? e.message : String(e)}`,
            }));
            const live = ports.loadedSession();
            const decision = freshAttemptDecision(fallbackRequest, candidateTarget, 2, {
              runId,
              attemptNumber: 2,
              target: candidateTarget,
              checkedAt: new Date(ports.now()).toISOString(),
              input: input!,
              payload,
              session: live
                ? { status: "refused", reason: `A session is loaded (serial ${live.serial}).` }
                : { status: "pass", reason: "The engine reports no loaded session." },
              cancelled: latch(),
              resources: await ports.resourceCheck(candidateOption),
            });
            if (!decision.allowed) continue;
            offers.set(key, {
              kind: related.has(key) || configured.includes(key) ? "alternate" : "other-model",
              inProfile: configured.includes(key),
              target: candidateTarget,
              option: candidateOption,
              row,
            });
          }
          // Profile-configured targets first, in the profile's lane order;
          // everything else keeps its option order. Nothing is dropped: every
          // screened offer stays in one of the two lists, uncapped.
          const rank = (key: string) => {
            const i = configured.indexOf(key);
            return i < 0 ? configured.length : i;
          };
          return new Map([...offers].sort(([a], [b]) => rank(a) - rank(b)));
        };
        const offerLine = (offer: Offer, key: string): FallbackConsentCandidate => ({
          key,
          modelName: offer.target.selection.model.displayName,
          lane: offer.target.lane,
          laneLabel: FALLBACK_LANE_LABELS[offer.target.lane],
          capabilityLabel: FALLBACK_CAPABILITY_LABELS[offer.option.capability],
          capabilityReason: offer.option.capabilityReason,
          thinking: fallbackThinkingSummary(offer.target.lane, offer.target.selection, choices),
          inProfile: offer.inProfile,
        });
        let approval: UserApproval | null = null;
        if (!needed.required) {
          record.consent = {
            required: false,
            granted: null,
            reason:
              needed.reason === "automatic-policy"
                ? "askBeforeFallback is off, so an eligible fallback proceeds automatically."
                : "The proposed target is the originally requested plan.",
          };
        } else {
          const proposal: FallbackConsentProposal = {
            runId,
            conversationId: request.conversationId,
            primary: {
              modelName: primaryRow.displayName,
              lane: requested.lane,
              laneLabel: FALLBACK_LANE_LABELS[requested.lane],
            },
            fallback: {
              modelName: target.selection.model.displayName,
              lane: target.lane,
              laneLabel: FALLBACK_LANE_LABELS[target.lane],
              capability: option.capability,
              capabilityLabel: FALLBACK_CAPABILITY_LABELS[option.capability],
              capabilityReason: option.capabilityReason,
              thinking: fallbackThinkingSummary(target.lane, target.selection, choices),
              warnings: [
                ...(target.selection.model.chipsetOverride
                  ? [
                      "This model was imported with a recorded chipset override: its " +
                        "declared target is not this device's chipset.",
                    ]
                  : []),
                ...(option.capability === "EXPERIMENTAL" || option.capability === "PENDING"
                  ? ["This compute lane has not been confirmed on this device."]
                  : []),
              ],
            },
            reason:
              prep
                ? `${primaryRow.displayName} on ${FALLBACK_LANE_LABELS[requested.lane]} could ` +
                  `not run: ${failure.reason}` +
                  (chosen.skipped.length ? ` Skipped: ${chosen.skipped.join(" ")}` : "")
                : `${primaryRow.displayName} on ${FALLBACK_LANE_LABELS[requested.lane]} failed ` +
                  `before producing any output: ${failure.reason}`,
          };
          const offers = await screenOffers();
          proposal.alternates = [...offers]
            .filter(([, o]) => o.kind === "alternate")
            .map(([key, o]) => offerLine(o, key));
          proposal.otherModels = [...offers]
            .filter(([, o]) => o.kind === "other-model")
            .map(([key, o]) => offerLine(o, key));
          // What the engine held when the question was asked. Nothing should be
          // loaded here: the primary attempt's session was released by the
          // cleanup above, and this run has not loaded its target yet. So a
          // non-null session after the wait is positive evidence that something
          // else built one while the dialog was open — a model activation from
          // Manage Models, which takes the engine lock and knows nothing about a
          // parked promise. Consent given against that state is stale.
          const sessionAtAsk = ports.loadedSession();
          setStage("consent");
          ports.noteOwnerState("awaiting-consent");
          const answer = normalizeConsentAnswer(
            await ports.consent(proposal).catch(() => false as const),
          );
          const granted = answer.granted;
          // Deliberately NOT back to `generating` here. Nothing generates for
          // the rest of this stretch — there are two more fresh checks, the
          // transition gate and a multi-gigabyte load to go — and declaring
          // `generating` across all of it is what made a turn stranded in the
          // load indistinguishable from a turn producing tokens. Each of the two
          // waits below now names itself: `loading` before the load,
          // `generating` immediately before the generation.
          record.consent = {
            required: true,
            granted,
            reason: granted
              ? "The user approved this exact run and target."
              : "The user declined, or there was no surface able to ask.",
          };
          if (!granted) {
            terminal("consent-declined", "The user declined this fallback target.", "consent");
          }
          // The user's choice. `suggested` keeps the profile's target; the
          // other two replace it with an offer this run screened — and only
          // with one it offered: a key the dialog was not given is refused
          // rather than resolved against anything else.
          if (answer.granted && answer.choice !== "suggested") {
            const picked = offers.get(answer.key);
            if (!picked || picked.kind !== answer.choice) {
              terminal(
                "fresh-check-refused",
                "The chosen target is not one this confirmation offered; nothing else is " +
                  "substituted for it.",
                "consent",
              );
            }
            target = picked!.target;
            option = picked!.option;
            fallbackRow = picked!.row;
          }
          userChose = answer.granted ? answer.choice : null;
          if (userChose) {
            record.userChoice = {
              choice: userChose,
              modelId: target.selection.model.id,
              modelName: target.selection.model.displayName,
              lane: target.lane,
              backend: target.selection.model.backend,
              computeUnit: target.selection.computeUnit,
              capability: option.capability,
              offered: {
                alternates: proposal.alternates!.length,
                otherModels: proposal.otherModels!.length,
              },
            };
            record.consent.reason =
              userChose === "suggested"
                ? "The user approved the profile's proposed target for this run and this conversation."
                : `The user chose ${target.selection.model.displayName} on ` +
                  `${FALLBACK_LANE_LABELS[target.lane]} (${userChose}) instead of the profile's ` +
                  "proposal, for this run and this conversation.";
            // The conversation's routing from here on. Persisted now, not on
            // success: it is a choice about the thread, not about this attempt,
            // and a target that later fails stays the thread's choice until the
            // user changes it.
            ports.noteThreadChoice?.({
              conversationId: request.conversationId!,
              target,
              origin: {
                kind: "fallback-consent",
                choice: userChose,
                runId,
                failed: {
                  modelName: primaryRow.displayName,
                  lane: requested.lane,
                  failureClass: failure.kind,
                },
                proposed: { modelName: record.proposed!.modelName, lane: record.proposed!.lane },
              },
            });
          }
          approval = { runId, target };

          // ── The consent is only good for the state it was given about ────
          //
          // Two ways it can go stale while the dialog is open, and neither is a
          // cancellation, so neither is caught by the latch below.
          //
          // The turn can END. The engine claim is held across the wait — that is
          // what stops another chat message, an assist invocation or a background
          // extraction starting — but a teardown, the app being backgrounded or a
          // superseding invocation can still end it. There is then nobody left to
          // show an answer to, and nobody whose approval this was.
          if (!ports.ownerStillLive()) {
            terminal(
              "fresh-check-refused",
              "The turn that asked for this fallback no longer owns the engine; the " +
                "confirmation cannot be executed on its behalf. Send the message again.",
              "consent",
            );
          }
          // Or the ENGINE can change under it. A model activation is not a turn
          // and does not take the claim: it waits on the engine lock, which is
          // free while a promise is parked, and builds a session. The target was
          // chosen, and the user was asked, about an engine holding nothing.
          const sessionNow = ports.loadedSession();
          if (sessionAtAsk === null && sessionNow !== null) {
            terminal(
              "fresh-check-refused",
              `A ${sessionNow.backend} session was created while the confirmation was ` +
                "open, so this fallback would be loaded over it. Send the message again.",
              "consent",
            );
          }
        }
        if (latch()) {
          terminal(
            "cancelled",
            "The run was cancelled while confirmation was pending; a late approval cannot " +
              "revive it.",
            "consent",
          );
        }

        // ── Final checks, acquired after the wait ───────────────────────────
        // A second acquisition when, and only when, something was waited on. The
        // contract: "After any intervening wait, repeat the checks."
        let finalFresh = preFresh;
        if (approval) {
          setStage("fresh-checks");
          const freshInput = await ports.plannerInput(primaryModelId!).catch(() => null);
          if (!freshInput) {
            terminal(
              "fresh-check-refused",
              "A fresh planner input could not be re-acquired after confirmation returned.",
              "fresh-checks",
            );
          }
          finalFresh = await acquireFresh("final", freshInput!, target, fallbackRow, option, 2);
        }
        setStage("transition-gate");
        const attempts: readonly ExecutionAttempt[] = [attemptOne(finalFresh)];
        // The ONE gate. Eligibility, output, cleanup, the finite non-repeating
        // target set, consent and the fresh admission, all in the contract's own
        // words. Nothing above replaces it; the pre-consent screen only avoids
        // asking the user about a target this would refuse.
        // A target the user NAMED is gated by the contract's sibling
        // transition: every precondition and the full fresh admission still
        // apply, and "the profile's selected choice for this lane" is replaced
        // by "the user approved this exact target for this run".
        const gate = (userChose && userChose !== "suggested"
          ? userSelectedTransitionDecision
          : fallbackTransitionDecision)(
          fallbackRequest,
          target,
          attempts,
          finalFresh,
          approval,
          latch(),
        );
        if (approval) noteDecision(gate);
        if (!gate.allowed) {
          terminal("fresh-check-refused", gate.reason, "transition-gate");
        }
        if (attempts.length + 1 > FALLBACK_ATTEMPT_LIMIT) {
          // Unreachable with one recorded attempt, and kept as the explicit bound
          // on the AUTOMATIC hop: this is the line that would have to change for
          // LODNARB to descend a second lane unasked. A user-authorized recovery
          // continuation does not pass through here and is not counted against
          // this number — see `recoveryHops`.
          terminal(
            "exhausted",
            `This executor allows ${FALLBACK_ATTEMPT_LIMIT} attempts.`,
            "transition-gate",
          );
        }
      }

      // ── Attempt 2, and every hop the user authorizes after it ───────────
      //
      // One loop with TWO ways back to its top. `goOn` takes the next step of the user's list after a
      // step that failed without output. The other is the user choosing `next-fallback` at a
      // stall-recovery prompt: such hops are recorded in `recoveryHops`, and nothing follows them by
      // itself. A bounded primary's own `next-fallback` enters here as such a hop, having released
      // its stalled session and dropped that session's sticky claim.
      //
      // Every other path out of the body returns, or terminalizes and throws.
      type AttemptOutcome =
        | { kind: "resolved"; result: CompletionResult }
        | { kind: "rejected"; err: unknown };

      /**
       * This run's recovery cancellation, through the shared helper.
       *
       * The helper owns the whole of "did it settle, and what follows when it
       * did not" — including marking the runtime blocked — so the interval
       * loop cannot come to mean something weaker by `settled` than the
       * primary bound above does.
       */
      const settleCancel = (
        attempted: Promise<AttemptOutcome>,
        stalledSession: LoadedSessionIdentity | null,
      ): Promise<AbandonedCancelProof> =>
        settleAbandonedCancel(ports, attempted, {
          runId,
          turnId: ports.owner.turnId,
          sessionSerial: stalledSession?.serial ?? null,
          what: `the ${FALLBACK_LANE_LABELS[currentTarget.lane]} fallback session`,
        });

      /**
       * Whether the abandoned native call ever came back, written at most once.
       *
       * Diagnostic ONLY. It mutates one field of a record the run has already
       * terminalized and republishes it; it never touches the terminal, the
       * stage, `finishedAt` or the result, and there is no path from here to a
       * value the caller sees. A turn that ended stays ended — what this adds
       * is the difference between "the runtime was slow and the cancel reached
       * it" and "the promise is gone for the life of the process", which is a
       * different bug report and cannot be got any other way.
       */
      const noteLateSettlement = (
        attempted: Promise<AttemptOutcome>,
        stall: NonNullable<FallbackAttemptProvenance["stall"]>,
        from: number,
      ): void => {
        void attempted.then((late) => {
          if (stall.lateSettlement) return;
          stall.lateSettlement = {
            afterMs: ports.now() - from,
            outcome: late.kind === "resolved" ? "resolved" : "rejected",
            detail:
              late.kind === "resolved"
                ? `The abandoned generation returned ${late.result.text.length} char(s) ` +
                  "after the run had already moved on; it was not shown."
                : `The abandoned generation rejected: ${
                    late.err instanceof Error ? late.err.message : String(late.err)
                  }.`,
          };
          ports.record(record);
        });
      };

      /**
       * Release the exact stalled session and say what the receipt proved.
       *
       * The contract's own readers, unchanged: `attemptCleanupFromReceipt` for
       * the status and `cleanupAuthorization` for whether continuing is
       * authorized. A recovery teardown must not be able to mean something
       * weaker by "released" than the automatic path's cleanup does.
       *
       * It does not clear the sticky fallback claim itself, because dropping a
       * claim is a decision about what may follow and this is a teardown. The
       * serial rule covers every READER — `currentFallbackSession` compares the
       * claim's serial against the engine's live one, so a released session's
       * claim has already expired by the time anybody looks. What it does not
       * cover is the one place the claim is an INPUT to a decision rather than
       * a report: `stickyFallbackRefusal`, asked for the hop that `C` is about
       * to take. So `C` drops it explicitly, by serial, on the confirmation —
       * see `releaseStickyClaim`.
       */
      const releaseStalledSession = (session: LoadedSessionIdentity) =>
        releaseSessionAuthoritatively(ports, session);

      let attemptNumber = 2;
      let currentTarget: ExecutionTarget = target;
      let currentRow: InstalledModel = fallbackRow;
      let currentChoices: FallbackChoices = choices;
      /** Whether the user asked for the running attempt at a stall prompt. */
      let isRecoveryHop = authorizedRecovery !== null;
      const failedAttempts: ExecutionAttempt[] = walkedFresh ? [attemptOne(walkedFresh)] : [];

      /**
       * After a step of the list that failed without any output: lets go of it and makes the next
       * step that can run the current one. False: the run ends here, and the caller says why.
       *
       * Every step passes the contract's own transition with all attempts so far, so the rules are
       * those of the first one: a failure of a kind another way may not have, nothing shown, the
       * memory given back for certain, no target twice, and the user's yes where the list asks.
       */
      const goOn = async (attempt: FallbackAttemptProvenance, session: LoadedSessionIdentity | null, why: AttemptFailure): Promise<boolean> => {
        if (isRecoveryHop || !failedAttempts.length || !fallbackFailureDecision(why, attempt.output).allowed || latch()) return false;
        // The model stays loaded when nothing is left to try after it.
        if (!stepsAfter(currentTarget, fallbackSteps(profile!, currentChoices), tried).length) return false;
        setStage("cleanup");
        ports.noteOwnerState("cleaning-up");
        if (session) {
          const released = await releaseSessionAuthoritatively(ports, session);
          if (released.status !== "confirmed-clean" || !released.authorized) return false;
          ports.releaseStickyClaim(session.serial);
        } else if (ports.loadedSession() || !(await ports.holdsNothing?.(currentTarget.selection.model.backend).catch(() => false))) {
          return false;
        }
        const failedTarget = currentTarget;
        const failedFresh = walkedFresh ?? failedAttempts[0].fresh;
        failedAttempts.push({
          number: attemptNumber, target: failedTarget,
          consent: { required: false, status: "not-required", reason: "automatic-policy" },
          fresh: failedFresh, output: attempt.output, result: "failed", failure: why,
          cleanup: { status: "confirmed-clean", reason: "Released, or its failed load left nothing." },
        });
        const nextNumber = attemptNumber + 1;
        const read = () => ports.plannerInput(primaryModelId!).catch(() => null);
        const nextInput = await read();
        if (!nextInput) return false;
        const nextChoices = buildFallbackChoices(nextInput);
        /** Everything but the consent, which is asked about one target only. */
        const mayRun = (next: ExecutionTarget, fresh: FreshAttemptEvidence) => fallbackTransitionDecision(
          fallbackRequest, next, failedAttempts, fresh, { runId, target: next }, latch());
        const next = await walkConfigured(failedTarget, nextInput, nextChoices, nextNumber, mayRun);
        if (next.target === null) return false;
        let approval: UserApproval | null = null;
        if (fallbackConsent(fallbackRequest, next.target).required) {
          const from = `${attempt.modelName} on ${FALLBACK_LANE_LABELS[failedTarget.lane]}`;
          setStage("consent");
          ports.noteOwnerState("awaiting-consent");
          const answer = normalizeConsentAnswer(await ports.consent({
            runId, conversationId: request.conversationId,
            primary: { modelName: attempt.modelName, lane: failedTarget.lane, laneLabel: FALLBACK_LANE_LABELS[failedTarget.lane] },
            fallback: {
              modelName: next.target.selection.model.displayName, lane: next.target.lane,
              laneLabel: FALLBACK_LANE_LABELS[next.target.lane], capability: next.option.capability,
              capabilityLabel: FALLBACK_CAPABILITY_LABELS[next.option.capability], capabilityReason: next.option.capabilityReason,
              thinking: fallbackThinkingSummary(next.target.lane, next.target.selection, nextChoices), warnings: [],
            },
            reason: `${from} failed before producing any output: ${why.reason}`,
          }).catch(() => false as const));
          if (!answer.granted) terminal("consent-declined", "The user declined this fallback target.", "consent");
          if (latch()) terminal("cancelled", "The run was cancelled while confirmation was pending.", "consent");
          if (!ports.ownerStillLive() || ports.loadedSession()) {
            terminal("fresh-check-refused", "The turn ended, or another model was loaded, while the confirmation was open.", "consent");
          }
          approval = { runId, target: next.target };
          ports.noteThreadChoice?.({
            conversationId: request.conversationId!, target: next.target,
            origin: {
              kind: "fallback-consent", choice: "suggested", runId,
              failed: { modelName: attempt.modelName, lane: failedTarget.lane, failureClass: why.kind },
              proposed: { modelName: next.target.selection.model.displayName, lane: next.target.lane },
            },
          });
          const again = await read();
          if (!again) return false;
          const row = again.installed.find((m) => m.id === next.target!.selection.model.id);
          if (!row) return false;
          walkedFresh = await acquireFresh("final", again, next.target, row, next.option, nextNumber);
        }
        setStage("transition-gate");
        const gate = fallbackTransitionDecision(fallbackRequest, next.target, failedAttempts, walkedFresh!, approval, latch());
        if (approval) noteDecision(gate);
        if (!gate.allowed) terminal("fresh-check-refused", gate.reason, "transition-gate");
        currentTarget = next.target;
        currentRow = nextInput.installed.find((m) => m.id === next.target!.selection.model.id)!;
        currentChoices = nextChoices;
        attemptNumber = nextNumber;
        // What the user picked at the first question was that one step.
        userChose = null;
        return true;
      };
      // `intervalNumber` is the RUN's, declared before the primary attempt and
      // deliberately not redeclared here: a local copy restarted the count at
      // 1, so a prompt opened by the bounded primary and the first prompt of
      // the fallback attempt shared an id — and a prompt id is what a tap is
      // matched by.

      for (;;) {
        tried.add(selectionKey(currentTarget.selection));
        const attempt: FallbackAttemptProvenance = {
          number: attemptNumber,
          modelId: currentTarget.selection.model.id,
          modelName: currentTarget.selection.model.displayName,
          backend: currentTarget.selection.model.backend,
          computeUnit: currentTarget.selection.computeUnit,
          lane: currentTarget.lane,
          startedAt: ports.now(),
          endedAt: null,
          output: "none",
          result: "failed",
        };
        // Apart, so "did LODNARB go on by itself, or because the user said so" is
        // answerable without reading prose. See `recoveryHops`.
        if (isRecoveryHop) record.recoveryHops.push(attempt);
        else if (record.fallback === null) record.fallback = attempt;
        else (record.further ??= []).push(attempt);

        setStage(isRecoveryHop ? "recovery-load" : "fallback-load");
        // Not `generating`: nothing decodes for the length of a multi-gigabyte
        // load, and this is the longest wait in the run.
        ports.noteOwnerState("loading");
        try {
          await ports.load(currentTarget, currentRow);
        } catch (loadErr) {
          const loadFailure = classifyAttemptFailure(loadErr);
          attempt.endedAt = ports.now();
          attempt.failure = loadFailure;
          attempt.eligibility = eligibilityOf(loadFailure, attempt.output);
          if (await goOn(attempt, null, loadFailure)) continue;
          terminal(
            "exhausted",
            `The ${isRecoveryHop ? "user-authorized recovery" : "fallback"} target failed ` +
              `to load: ${loadFailure.reason}. No further step of the list can run.`,
            isRecoveryHop ? "recovery-load" : "fallback-load",
          );
        }
        // The last checkpoint, and the one that was missing (`docs/BUGS.md` #49).
        //
        // The load is the longest wait in the run — a multi-gigabyte session —
        // and it was the only wait with no latch after it. The engine's stop
        // flag is CLEARED at the top of every generation, so a Stop pressed
        // during the load set a flag that the generation it was meant to
        // prevent then destroyed, and the fallback answered a turn the user had
        // cancelled.
        //
        // The target stays loaded. It is a legitimately loaded session that the
        // next message will use, and tearing it down here would turn a Stop into
        // a second multi-gigabyte load.
        //
        // And because it stays loaded, it is CLAIMED here — before the latch
        // below, before the thinking read and before the generation. A session a
        // fallback opened is a fallback session from the moment it exists, and
        // every path from here on can end without a generation: a Stop during
        // the load, a generation that fails, a generation nobody waits out. On
        // each of those the claim used to be absent, so Diagnostics reported a
        // resident GenieX session for a model nobody selected as
        // `unexplained-session` — a defect badge on a session LODNARB had just
        // built on purpose — and `stickyFallbackRefusal` found no claim either,
        // which left the next turn free to descend a SECOND profile lane from
        // it. `generated: false` keeps the claim from saying the session
        // answered; it is refined below when one actually does.
        //
        // Read from the ENGINE rather than assumed: the serial is the claim's
        // identity and a lane that names no session cannot be claimed at all,
        // which is honest — that state is `unidentified-session`, not a defect.
        const openedSession = ports.loadedSession();
        const openedAt = ports.now();
        /**
         * The claim for the session this load opened.
         *
         * One builder for both calls so the two cannot disagree about anything
         * except the two fields a generation is allowed to change, and so
         * `openedAt` keeps meaning when the SESSION was opened rather than when
         * the claim was last written.
         */
        const sessionClaim = (
          answeredBy: { modelName: string | null } | null,
        ): FallbackSessionClaim | null =>
          openedSession === null
            ? null
            : {
                sessionSerial: openedSession.serial,
                openedAt,
                runId,
                primaryModelName: primaryRow.displayName,
                // Non-null here: `primaryExecutionTarget` refused the whole run
                // otherwise.
                primaryModelId,
                primaryLane: requested.lane,
                failureClass: failure.kind,
                reason: failure.reason,
                fallbackModelId: openedSession.modelId,
                // Only a generation can supply this, and inventing the
                // registry's display name at the load would make the field stop
                // meaning "what the lane filed".
                fallbackModelName: answeredBy?.modelName ?? null,
                fallbackBackend: openedSession.backend,
                fallbackComputeUnit: openedSession.computeUnit,
                generated: answeredBy !== null,
                // Nothing has stalled on this session yet. Written separately
                // by `noteSessionStalled` if the user stops it at the
                // threshold and leaves it loaded, so a claim rewritten here
                // can never resurrect or forget that mark.
                stoppedAtStall: null,
                originConversationId: request.conversationId,
                // Written whenever the caller declared the turn's routing —
                // every chat turn does, through `prepareEngine`, so an
                // ordinary chat fallback carries `{ selected, profile }` — or
                // the user named the target. That pair routes exactly as an
                // absent field does (`claimFromThreadRouting` is false); only
                // `thread-override` or `user-thread-choice` changes anything.
                // A run that declares nothing (the assist surface) keeps the
                // old shape. A recovery hop descends the profile's own lane,
                // so its target is the profile's.
                ...(request.routing || (userChose && userChose !== "suggested" && !isRecoveryHop)
                  ? {
                      routing: {
                        requestedBy: request.routing?.requestedBy ?? "selected",
                        targetChosenBy:
                          userChose && userChose !== "suggested" && !isRecoveryHop
                            ? ("user-thread-choice" as const)
                            : ("profile" as const),
                      },
                    }
                  : {}),
              };
        const openedClaim = sessionClaim(null);
        if (openedClaim) ports.noteFallbackSession(openedClaim);
        if (latch()) {
          attempt.endedAt = ports.now();
          attempt.output = "none";
          terminal(
            "cancelled",
            `The run was cancelled while the ${
              isRecoveryHop ? "recovery" : "fallback"
            } target was loading; the target is loaded but nothing was generated.`,
            isRecoveryHop ? "recovery-load" : "fallback-load",
          );
        }
        // Read AFTER the load, so `thinking-mode` asks the row of the model that
        // is now loaded. The primary's value in `request.options.enableThinking`
        // is deliberately dropped rather than reused.
        let enableThinking: boolean | undefined;
        try {
          enableThinking = await ports.thinkingMode({
            suppressed: request.suppressThinking,
            ...(request.thinkingChoice === undefined ? {} : { choice: request.thinkingChoice }),
          });
        } catch {
          // Unreadable means "say nothing and let the model's template default
          // stand" — the same answer `turnThinkingMode` gives on failure.
          enableThinking = undefined;
        }
        const { enableThinking: primaryThinking, ...baseOptions } = request.options;
        void primaryThinking;

        let emittedAttempt = 0;
        // The deadline IN FORCE, so the first token cancels the one that is
        // currently armed rather than a stale object. Exactly one timer exists
        // at a time: each interval arms one and cancels it before the next is
        // armed, which is what keeps repeated `wait`s from stacking timers.
        let deadline: { expired: Promise<void>; cancel(): void } | null = null;
        // ── The open prompt, and the two events that void it ──────────────
        //
        // A prompt asks about ONE state: this attempt is still in flight and
        // has produced nothing. The state can end while the dialog is on
        // screen — that is the ordinary case for a lane that was merely slow —
        // and when it does the question is void rather than merely
        // stale-looking. Both halves are written here so the transition is
        // atomic from the executor's side: the prompt instance is withdrawn
        // from the store AND the reason is latched for the interval row, in the
        // same synchronous step as the event that caused it.
        let openPromptId: string | null = null;
        let voidedPrompt: PromptVoid | null = null;
        // Read through a function, not directly: `voidedPrompt` is assigned
        // only inside the closures below, so a direct read after its
        // initializer narrows to `null` and the fields become unreachable. A
        // call returns the DECLARED type, which is what the reconciliation
        // needs.
        const voidedSoFar = (): PromptVoid | null => voidedPrompt;
        const voidOpenPrompt = (reason: StallRecoveryInvalidation): void => {
          const id = openPromptId;
          if (id === null) return;
          openPromptId = null;
          voidedPrompt = { reason, at: ports.now() };
          try {
            ports.closeStallPrompt(id, reason);
          } catch {
            // A store that cannot be told is not a reason to keep acting on a
            // question that has stopped applying: the executor refuses the
            // answer on its own evidence below either way.
          }
        };
        /**
         * The attempt's outcome, readable SYNCHRONOUSLY once it has one.
         *
         * The reconciliation after the prompt's await needs to know whether the
         * generation had already settled at the moment the answer was
         * delivered, and `Promise.race` cannot say that: it reports whichever
         * promise won, not what became true while nobody was looking. A
         * settlement handler sets this before any continuation that was queued
         * after it can run, so "settled strictly before the tap" is exactly
         * what a read of it means.
         */
        let settledOutcome: AttemptOutcome | null = null;
        // Read through a function, for the reason `voidedSoFar` is.
        const settledSoFar = (): AttemptOutcome | null => settledOutcome;
        const observeAttempt = request.onToken
          ? (token: string) => {
              emittedAttempt++;
              // Idempotent, and the first token is the only one that matters:
              // from here the attempt is producing output and is bounded by
              // nothing this executor owns — including by a prompt that is
              // already on screen asking about its silence.
              if (emittedAttempt === 1) {
                deadline?.cancel();
                voidOpenPrompt("first-output");
              }
              request.onToken!(token);
            }
          : undefined;
        setStage(isRecoveryHop ? "recovery-generate" : "fallback-generate");
        ports.noteOwnerState("generating");
        const generateStartedAt = ports.now();
        // Reified so the interval loop can read the outcome without a second
        // await, and so a generation the user abandons still has exactly one
        // handler — attached here, never left floating.
        const attempted: Promise<AttemptOutcome> = ports
          .generate(
            request.messages,
            { ...baseOptions, ...(enableThinking === undefined ? {} : { enableThinking }) },
            observeAttempt,
          )
          .then(
            (result) => ({ kind: "resolved" as const, result }),
            (err: unknown) => ({ kind: "rejected" as const, err }),
          );
        // The settlement latch and the invalidation, in one handler on the
        // promise the loop already owns — so a generation that answers or
        // fails under an open prompt takes the question away itself rather
        // than waiting for somebody to notice.
        void attempted.then((outcome) => {
          settledOutcome = outcome;
          voidOpenPrompt(outcome.kind === "resolved" ? "settled-resolved" : "settled-rejected");
        });

        // ── The zero-output intervals ─────────────────────────────────────
        //
        // One iteration per 180 s of silence. A token, a result or a rejection
        // ends it; so does any choice other than `wait`. `wait` re-arms the
        // same bound from the moment the user chose and changes nothing else at
        // all — not the owner, not the session, not the native call.
        let intervalStartedAt = generateStartedAt;
        let attemptIntervals = 0;
        let waitCount = 0;
        let settled: AttemptOutcome | null = null;
        let decided: {
          /** What the run must now do. `wait` never reaches here. */
          action: Exclude<StallRecoveryChoice, "wait">;
          /** What the user chose, or null when nobody answered this prompt. */
          answered: StallRecoveryChoice | null;
          /** Set when the user's choice was overridden, with the reason. */
          override: string | null;
          interval: StallRecoveryIntervalProvenance;
        } | null = null;

        for (;;) {
          deadline = ports.timer(STALL_RECOVERY_INTERVAL_MS, "stall-interval");
          const raced = await Promise.race([
            attempted,
            deadline.expired.then(() => ({ kind: "stalled" as const })),
          ]);
          // Always, on every branch: a settled generation has no use for the
          // deadline, and a stalled interval has already consumed it.
          deadline.cancel();
          deadline = null;
          if (raced.kind !== "stalled") {
            settled = raced;
            break;
          }
          // The rule is ZERO output, and it is enforced HERE rather than left
          // to the timer's cancellation. `cancel()` and the first token are two
          // events in the same microtask queue, and a deadline that had already
          // fired when the token arrived would otherwise interrupt a generation
          // that is demonstrably producing text. With this, no prompt can ever
          // be opened for an attempt that emitted anything, whatever order the
          // two landed in.
          if (emittedAttempt > 0) {
            settled = await attempted;
            break;
          }

          attemptIntervals++;
          intervalNumber++;
          const thresholdCrossedAt = ports.now();
          const progress = ports.generationProgress();
          // What `next-fallback` WOULD try, for the prompt to name. Advisory:
          // it is resolved from the planner input this run froze, and the
          // authoritative selection happens only after the stalled session has
          // been proved released. The two agree in the ordinary case; when they
          // do not, the fresh one wins and both are recorded.
          const advisory = oneHopFallbackTarget(currentTarget, profile!, currentChoices, tried);
          const prompt: StallRecoveryPrompt = {
            promptId: `${runId}-stall-${intervalNumber}`,
            runId,
            turnId: ports.owner.turnId,
            surface: ports.owner.surface,
            conversationId: request.conversationId,
            sessionSerial: openedSession?.serial ?? null,
            attemptNumber,
            intervalNumber,
            modelName: currentTarget.selection.model.displayName,
            laneLabel: FALLBACK_LANE_LABELS[currentTarget.lane],
            primaryModelName: primaryRow.displayName,
            primaryLaneLabel: FALLBACK_LANE_LABELS[requested.lane],
            generationStartedAt: generateStartedAt,
            intervalStartedAt,
            openedAt: thresholdCrossedAt,
            waitedThisIntervalMs: thresholdCrossedAt - intervalStartedAt,
            totalWaitedMs: thresholdCrossedAt - generateStartedAt,
            tokensObserved: emittedAttempt,
            progress,
            waitCount,
            explicitRecoveryHops: record.explicitRecoveryHops,
            nextCandidate:
              advisory.target === null
                ? null
                : {
                    modelName: advisory.target.selection.model.displayName,
                    laneLabel: FALLBACK_LANE_LABELS[advisory.target.lane],
                  },
            nextCandidateRefusal:
              advisory.target === null ? [advisory.reason, ...advisory.skipped].join(" ") : null,
          };
          // The owner is NOT idle and is NOT generating-as-usual: the native
          // call is very probably still in flight and still holding the engine's
          // mutex while nobody waits on it. That is the state this value exists
          // to name — see `EngineOwnerState`.
          setStage("stall-recovery-prompt");
          ports.noteOwnerState("awaiting-stall-decision");
          const promptOpenedAt = ports.now();
          // Published NOW, with no answer in it, and mutated in place
          // afterwards. A run parked on a question is exactly the run whose
          // provenance a reader needs, and appending the row after the answer
          // meant the record said nothing at all about a prompt that was on
          // screen for minutes — the same reason `record.stage` is a cursor.
          // One logical row per interval, never a second entry for the same
          // one.
          const interval: StallRecoveryIntervalProvenance = {
            attemptNumber,
            intervalNumber,
            attemptIntervalNumber: attemptIntervals,
            generationStartedAt: generateStartedAt,
            intervalStartedAt,
            thresholdCrossedAt,
            waitedThisIntervalMs: thresholdCrossedAt - intervalStartedAt,
            totalWaitedMs: thresholdCrossedAt - generateStartedAt,
            tokensObserved: emittedAttempt,
            progress,
            promptOpenedAt,
            // Null is "still open". Every later field is filled by whatever
            // happens to it.
            choice: null,
            choiceAt: null,
            invalidation: null,
            runtimeBlocked: false,
            waitCountBefore: waitCount,
            nextIntervalStartedAt: null,
            cancel: null,
            cleanup: null,
            nextCandidate: null,
            freshCheck: null,
            outcome: "",
          };
          record.stallRecovery.push(interval);
          ports.record(record);
          openPromptId = prompt.promptId;
          const response = await ports.stallRecovery(prompt).catch(() => null);
          // Whatever happened, this instance is no longer on screen: either it
          // was answered, or it was withdrawn by one of the two events above.
          openPromptId = null;
          const answeredAt = ports.now();
          // Checked rather than trusted. A prompt can be on screen for minutes,
          // and in that time the turn can end, the session can be replaced and
          // another interval can open and close.
          const matched = stallRecoveryResponseMatches(prompt, response);
          const answered: StallRecoveryChoice | null = matched ? response!.choice : null;

          // ── Reconciliation, before anything is acted on ────────────────
          //
          // The prompt asked about a silent, in-flight attempt. An answer may
          // only be honoured if that is STILL what is true, and this is where
          // that is established — on the executor's own evidence, not on the
          // store's cooperation. `voidedPrompt` is the latch the two events set
          // as they happen; the two reads after it are the same question asked
          // directly, so a store that resolved an answer before the withdrawal
          // landed, or a `closeStallPrompt` that threw, changes nothing.
          //
          // A voided interval did NOT end this attempt: the generation goes on
          // to answer or fail on its own, and the loop simply waits for it.
          const wasVoided = voidedSoFar();
          const voided: StallRecoveryInvalidation | null =
            wasVoided?.reason ??
            (emittedAttempt > 0
              ? "first-output"
              : (() => {
                  const done = settledSoFar();
                  if (!done) return null;
                  return done.kind === "resolved" ? "settled-resolved" : "settled-rejected";
                })());
          if (voided) {
            interval.choice = "invalidated";
            interval.choiceAt = answeredAt;
            interval.invalidation = { reason: voided, at: wasVoided?.at ?? answeredAt };
            interval.outcome =
              describeStallInvalidation(voided) +
              (matched
                ? ` A "${stallRecoveryChoiceLabel(answered!)}" tap arrived for this prompt ` +
                  "and was REFUSED: the state it was about had already ended."
                : "");
            setStage(isRecoveryHop ? "recovery-generate" : "fallback-generate");
            ports.noteOwnerState("generating");
            ports.record(record);
            voidedPrompt = null;
            settled = await attempted;
            break;
          }

          // Still the question it was: record what came back for it.
          interval.choice = answered ?? "unanswered";
          interval.choiceAt = matched ? answeredAt : null;

          // Three ways a choice is overridden, and all three mean `stop`.
          //
          // A response that does not match this prompt instance answered a
          // different question. A turn that no longer owns the engine has
          // nobody left to show an answer to, exactly as at the consent wait. A
          // latched run was cancelled by its own user while the prompt was
          // open. In each case continuing on the user's nominal choice would be
          // acting on an authorization that does not exist — and for `wait`
          // specifically it would keep a turn alive that has already ended.
          const override = !matched
            ? "No answer matched this prompt instance, so the run stopped itself."
            : !ports.ownerStillLive()
              ? "The turn that opened this prompt no longer owns the engine, so the choice " +
                "could not be executed on its behalf."
              : latch()
                ? "The run was cancelled while the prompt was open, so a late choice could " +
                  "not revive it."
                : null;
          const action: StallRecoveryChoice = override !== null ? "stop" : answered!;

          if (action === "wait") {
            // Nothing is cancelled, nothing is released, nothing is reloaded.
            // The same generation keeps running on the same session for the
            // same owner, and the only thing that changes is when the next
            // interval began.
            waitCount++;
            intervalStartedAt = answeredAt;
            interval.nextIntervalStartedAt = answeredAt;
            interval.outcome =
              `The user chose "${stallRecoveryChoiceLabel("wait")}" after ` +
              `${Math.round(interval.totalWaitedMs / 1000)}s of silence. The generation, ` +
              "session, owner and native call were left exactly as they were, and the " +
              `${Math.round(STALL_RECOVERY_INTERVAL_MS / 1000)}s bound was re-armed from ` +
              `that moment. Wait number ${waitCount} for this attempt.`;
            setStage(isRecoveryHop ? "recovery-generate" : "fallback-generate");
            ports.noteOwnerState("generating");
            ports.record(record);
            continue;
          }

          decided = { action, answered, override, interval };
          break;
        }

        // ── A recovery action: cancel, then whatever it earned ────────────
        if (decided) {
          const { action, answered, override, interval } = decided;
          const chosenSentence =
            override ?? `The user chose "${stallRecoveryChoiceLabel(action)}".`;
          const cancel = await settleCancel(attempted, openedSession);
          interval.cancel = {
            requestedAt: cancel.requestedAt,
            settled: cancel.settled,
            settledAfterMs: cancel.settledAfterMs,
            error: cancel.error,
          };
          interval.runtimeBlocked = cancel.blocked;
          const stalledAt = ports.now();
          const stallReason =
            `The ${isRecoveryHop ? "recovery" : "fallback"} attempt produced no output in ` +
            `${Math.round((stalledAt - generateStartedAt) / 1000)}s across ` +
            `${attemptIntervals} × ${Math.round(STALL_RECOVERY_INTERVAL_MS / 1000)}s and did ` +
            `not fail. The engine's generation cursor was: ${interval.progress}.`;
          // `endedAt` is when the executor stopped waiting, not when the native
          // call ended — it may not have. `stall.cancelSettled` is the field
          // that answers whether it did within the grace, and
          // `stall.lateSettlement` whether it ever did at all.
          attempt.endedAt = stalledAt;
          attempt.output = "none";
          attempt.result = "failed";
          // `unknown` is the honest class: nothing was classified, because
          // nothing failed. Recorded as a failure because the ATTEMPT did not
          // answer, which is what the record is about.
          attempt.failure = { kind: "unknown", reason: stallReason };
          attempt.eligibility = eligibilityOf(attempt.failure, "none");
          const stall: NonNullable<FallbackAttemptProvenance["stall"]> = {
            waitedMs: stalledAt - generateStartedAt,
            tokensObserved: emittedAttempt,
            intervals: attemptIntervals,
            choice: answered,
            progress: interval.progress,
            cancelRequested: true,
            cancelError: cancel.error,
            cancelSettled: cancel.settled,
            lateSettlement: null,
          };
          attempt.stall = stall;
          noteLateSettlement(attempted, stall, stalledAt);
          // One sentence, from the one place that decided what settling means.
          const cancelSentence = cancel.sentence;

          // ── A. Stop run ────────────────────────────────────────────────
          //
          // End the turn and leave the model resident. Resident is the right
          // answer for a cancellation that settled: the session is a
          // legitimately loaded one the next message will use, and tearing it
          // down would turn a Stop into another multi-gigabyte load. Nothing
          // here claims the runtime is free — `cancelSentence` says what was
          // actually observed, including when it was not.
          //
          // What it must NOT do is hand the next message to this same silent
          // lane with no bound on it. The session is MARKED instead, so the
          // next generation on it gets the same first-output deadline this
          // attempt had and ends with a sentence rather than a spinner
          // (`docs/BUGS.md` #70). Marking is not unloading: the weights stay
          // resident, which is the whole of A's contract.
          if (action === "stop") {
            const marked =
              openedSession !== null &&
              ports.noteSessionStalled(openedSession.serial, {
                at: stalledAt,
                waitedMs: stalledAt - generateStartedAt,
                intervals: attemptIntervals,
                progress: interval.progress,
              });
            const residentSentence = marked
              ? "The model was left loaded, and its session is marked as stopped at this " +
                "threshold: the next message on it is bounded the same way rather than " +
                "left to wait in silence."
              : openedSession === null
                ? "The model was left loaded; the lane names no session, so nothing could " +
                  "be marked and the next message on it is not bounded by this run."
                : "The model was left loaded, but the session could not be marked (it is " +
                  "no longer the claimed one), so the next message on it is not bounded " +
                  "by this run.";
            interval.outcome = `${chosenSentence} ${cancelSentence} ${residentSentence}`;
            terminal(
              "cancelled",
              `${stallReason} ${chosenSentence} ${cancelSentence} The turn was ended. ` +
                `${residentSentence} No further lane was attempted.`,
              "stall-recovery-prompt",
            );
          }

          // ── B and C both require the runtime to be PROVED free ─────────
          //
          // Not inferred from JS bookkeeping, and not from `cancelGeneration`
          // having resolved: both of those are statements about this process,
          // and the question is whether a native call still owns the engine.
          // The one piece of evidence is the abandoned generation's own promise
          // coming back, and until it does, a teardown or a load is an
          // operation queued behind a call nobody can account for.
          setStage("stall-recovery-cleanup");
          ports.noteOwnerState("cleaning-up");
          if (!cancel.settled) {
            interval.cleanup = {
              attempted: false,
              status: "unknown",
              reason:
                "The cancellation did not settle within the grace window, so the native " +
                "call may still own the runtime. Nothing was torn down and no model was " +
                "loaded.",
              authorized: false,
            };
            interval.outcome = `${chosenSentence} It was REFUSED. ${cancelSentence}`;
            terminal(
              action === "next-fallback" ? "cleanup-unconfirmed" : "cancelled",
              `${stallReason} ${cancelSentence} ${
                action === "next-fallback"
                  ? "No further model was started, because another model cannot be loaded " +
                    "over an unresolved native generation."
                  : "The session was NOT torn down, and LODNARB does not claim it was: a " +
                    "teardown issued now would queue behind the call that is still out there."
              } Restarting the app is what clears a runtime in this state.`,
              "stall-recovery-cleanup",
            );
          }
          if (!openedSession) {
            interval.cleanup = {
              attempted: false,
              status: "unknown",
              reason:
                "The lane names no session, so there is no exact session identity to " +
                "release or to attest a release of.",
              authorized: false,
            };
            interval.outcome = `${chosenSentence} It was REFUSED: the lane named no session.`;
            terminal(
              action === "next-fallback" ? "cleanup-unconfirmed" : "cancelled",
              `${stallReason} ${cancelSentence} The lane named no session, so nothing could ` +
                "be released authoritatively and nothing claims it was.",
              "stall-recovery-cleanup",
            );
          }
          const teardown = await releaseStalledSession(openedSession);
          interval.cleanup = { attempted: true, ...teardown };
          const teardownConfirmed = teardown.status === "confirmed-clean" && teardown.authorized;

          // ── B. Stop run + unload model ─────────────────────────────────
          if (action === "stop-and-unload") {
            interval.outcome =
              `${chosenSentence} ${cancelSentence}` +
              (teardownConfirmed
                ? ` The session was released and the receipt confirms it: ${teardown.reason}`
                : ` The teardown was NOT confirmed (${teardown.status}): ${teardown.reason}`);
            terminal(
              "cancelled",
              `${stallReason} ${cancelSentence} ${
                teardownConfirmed
                  ? `The session was torn down and the receipt confirms it (${teardown.reason}).`
                  : `The teardown was attempted and is NOT confirmed (${teardown.status}: ` +
                    `${teardown.reason}). LODNARB does not claim the model was unloaded.`
              }`,
              "stall-recovery-cleanup",
            );
          }

          // ── C. Try next fallback ───────────────────────────────────────
          //
          // An explicit user-authorized continuation past the automatic budget,
          // and the ONLY way back to the top of the attempt loop. It is counted
          // as an authorization the moment it is honoured, so a hop that is
          // refused below still shows that the user asked for one.
          record.explicitRecoveryHops++;
          if (!teardownConfirmed) {
            interval.outcome =
              `${chosenSentence} It was REFUSED: the stalled session's release could not ` +
              `be confirmed (${teardown.status}: ${teardown.reason}).`;
            terminal(
              "cleanup-unconfirmed",
              `${stallReason} ${cancelSentence} The stalled session's release could not be ` +
                `confirmed (${teardown.status}: ${teardown.reason}), so no further model ` +
                "was started. The runtime could not safely be released.",
              "stall-recovery-cleanup",
            );
          }
          if (latch()) {
            interval.outcome =
              `${chosenSentence} The session was released, and the run was then cancelled ` +
              "before another lane could start.";
            terminal(
              "cancelled",
              "The run was cancelled after the stalled session was released; a further " +
                "lane is not started for a cancelled turn.",
              "stall-recovery-cleanup",
            );
          }
          // The same explicit transition the bounded primary makes, for the
          // same reason: the claim this run wrote at the load describes a
          // session that has just been released with a receipt authorizing
          // continuation, and the claim is a decision INPUT for the candidate
          // about to be chosen. Dropped by serial, on the confirmation, and
          // never before it. The next load writes its own.
          const claimDropped = ports.releaseStickyClaim(openedSession.serial);
          // Fresh validation for the next eligible target, acquired AFTER the
          // release — a candidate chosen against a planner input from before
          // the stall is a candidate chosen against a device that has since
          // unloaded several gigabytes.
          const hopInput = await ports.plannerInput(primaryModelId!).catch(() => null);
          if (!hopInput) {
            interval.freshCheck = {
              allowed: false,
              reason:
                "A fresh planner input could not be acquired after the stalled session was " +
                "released, and a previous snapshot is not authority for a new attempt.",
            };
            interval.outcome = `${chosenSentence} It was REFUSED: ${interval.freshCheck.reason}`;
            terminal("fresh-check-refused", interval.freshCheck.reason, "fresh-checks");
          }
          const hopChoices = buildFallbackChoices(hopInput!);
          const hopChosen = oneHopFallbackTarget(currentTarget, profile!, hopChoices, tried);
          if (hopChosen.target === null) {
            interval.outcome =
              `${chosenSentence} ${cancelSentence} The session was released, and no ` +
              `candidate remains: ${hopChosen.reason}`;
            terminal(
              "exhausted",
              `${[hopChosen.reason, ...hopChosen.skipped].join(" ")} The stalled session was ` +
                "released; there is no further lane to authorize.",
              "no-target",
            );
          }
          const { target: hopTarget, option: hopOption } = hopChosen;
          const hopRow = hopInput!.installed.find((m) => m.id === hopTarget.selection.model.id)!;
          interval.nextCandidate = {
            modelId: hopTarget.selection.model.id,
            modelName: hopTarget.selection.model.displayName,
            lane: hopTarget.lane,
            reason:
              `The first lane below ${FALLBACK_LANE_LABELS[currentTarget.lane]} that the ` +
              "profile still names, resolved against a planner input read after the stalled " +
              "session was released." +
              (hopChosen.skipped.length ? ` Skipped: ${hopChosen.skipped.join(" ")}` : ""),
          };
          setStage("fresh-checks");
          const hopFresh = await acquireFresh(
            "recovery",
            hopInput!,
            hopTarget,
            hopRow,
            hopOption,
            attemptNumber + 1,
          );
          // The contract's own fresh admission, unchanged and not relaxed: the
          // payload still has to resolve, the engine still has to hold nothing,
          // the lane still has to match its backend/compute pair and the option
          // still has to carry positive compute evidence. What this hop does
          // NOT run is `fallbackTransitionDecision`, because a stalled attempt
          // is classified `unknown` and the contract makes that terminal for an
          // AUTOMATIC retry — correctly. The authorization here is the user's,
          // and claiming the contract allowed it would be a relaxation dressed
          // up as a check. See this module's header.
          const hopDecision = freshAttemptDecision(
            fallbackRequest,
            hopTarget,
            attemptNumber + 1,
            hopFresh,
          );
          noteDecision(hopDecision);
          interval.freshCheck = {
            allowed: hopDecision.allowed,
            reason: hopDecision.allowed
              ? "Every fresh check this build can make passed."
              : hopDecision.reason,
          };
          if (!hopDecision.allowed) {
            interval.outcome =
              `${chosenSentence} ${cancelSentence} The session was released, and the fresh ` +
              `gate refused the next lane: ${hopDecision.reason}`;
            terminal("fresh-check-refused", hopDecision.reason, "fresh-checks");
          }
          interval.outcome =
            `${chosenSentence} ${cancelSentence} The session was released ` +
            `(${teardown.reason})` +
            (claimDropped ? ", its sticky claim was dropped with it" : "") +
            `, and ${hopTarget.selection.model.displayName} on ` +
            `${FALLBACK_LANE_LABELS[hopTarget.lane]} was started as attempt ` +
            `${attemptNumber + 1} — hop ${record.explicitRecoveryHops} authorized by the ` +
            "user, outside the automatic budget.";
          ports.record(record);
          currentTarget = hopTarget;
          currentRow = hopRow;
          currentChoices = hopChoices;
          isRecoveryHop = true;
          attemptNumber++;
          continue;
        }

        // ── The attempt answered, one way or the other ────────────────────
        const outcome = settled!;
        if (outcome.kind === "rejected") {
          // The next step of the list, when nothing was shown yet. If none can run, the PRIMARY
          // failure is what the caller hears, because it is what started this.
          const attemptFailure = classifyAttemptFailure(outcome.err);
          attempt.endedAt = ports.now();
          attempt.output = !request.onToken
            ? "unknown"
            : emittedAttempt > 0
              ? "partial"
              : "none";
          attempt.failure = attemptFailure;
          attempt.eligibility = eligibilityOf(attemptFailure, attempt.output);
          if (await goOn(attempt, openedSession, attemptFailure)) continue;
          terminal(
            "exhausted",
            `The ${isRecoveryHop ? "user-authorized recovery" : "fallback"} attempt failed ` +
              `(${attemptFailure.kind}: ${attemptFailure.reason}). No further step of ` +
              "the list can run.",
            isRecoveryHop ? "recovery-generate" : "fallback-generate",
          );
        }
        const result = outcome.result;
        attempt.endedAt = ports.now();
        attempt.output = emittedAttempt > 0 ? "complete" : request.onToken ? "none" : "unknown";
        attempt.result = "success";
        record.finalModel = {
          modelId: currentTarget.selection.model.id,
          modelName: currentTarget.selection.model.displayName,
          backend: currentTarget.selection.model.backend,
          computeUnit: currentTarget.selection.computeUnit,
          attemptNumber,
        };
        // The same claim, refined by the one thing only a generation can
        // supply: that this session HAS answered, and the name the lane filed
        // for it. Same serial, so this replaces rather than adds — and if the
        // lane names no session (nothing to key a claim by) there is nothing
        // to refine, exactly as at the load.
        const answeredClaim = sessionClaim({
          // From the run record of the generation that just answered, which is
          // the name the lane itself filed.
          modelName: result.run?.modelName || null,
        });
        if (answeredClaim) ports.noteFallbackSession(answeredClaim);
        return finish(
          {
            result,
            fallback: {
              primaryModelName: primaryRow.displayName,
              primaryLane: requested.lane,
              failureClass: failure.kind,
              reason: failure.reason,
              // What the profile proposed and what the user chose, kept
              // apart so this message can never read as though the profile
              // proposed the user's alternate. Only on the automatic attempt's
              // own answer — a recovery hop descends the profile's lane.
              ...(userChose && record.proposed && !isRecoveryHop
                ? {
                    profileProposed: {
                      modelName: record.proposed.modelName,
                      lane: record.proposed.lane,
                    },
                    userChoice: userChose,
                  }
                : {}),
              ...(request.routing?.requestedBy === "thread-override"
                ? { requestedBy: "thread-override" as const }
                : {}),
              ...(isRecoveryHop ? { recoveryHop: true as const } : {}),
            },
          },
          "fallback-succeeded",
        );
      }
    } catch (unexpected) {
      // A recorded terminal path, unwound. The caller hears the primary.
      if (unexpected !== TERMINAL) {
        // Anything else is a throw this sequence did not anticipate, and the
        // run would otherwise end with NO record: the slot would still hold
        // the partially-filled object this run published, with a stage cursor
        // and no terminal, and nothing would ever say why it stopped there.
        // Recorded with the cursor's own stage, which is the exact step that
        // threw, and never as a fallback RULE: no decision was taken here.
        const reason =
          unexpected instanceof Error ? unexpected.message : String(unexpected);
        finish(null, record.stage, {
          reason: "not-attempted",
          detail:
            `The fallback run threw at stage "${record.stage}" without reaching a ` +
            `decision: ${reason}. No fallback rule was relaxed or applied; the ` +
            "primary failure below is what the caller hears.",
        });
      }
    }
    // The ONE rethrow. Every terminal path, recorded or unexpected, arrives
    // here, so a caller sees exactly the error it would have seen with no
    // executor present.
    throw err;
  }
}

/**
 * The contract's eligibility sentence for one recorded failure.
 *
 * A thin wrapper so the two fallback-attempt sites read the same way as the
 * primary's, and so there is no second place that decides what "eligible"
 * means. It asks `fallbackFailureDecision`; it defines nothing.
 */
function eligibilityOf(
  failure: AttemptFailure,
  output: OutputState,
): { allowed: boolean; reason: string } {
  const decision = fallbackFailureDecision(failure, output);
  return { allowed: decision.allowed, reason: decision.allowed ? "" : decision.reason };
}

/** The process log's writer, as a port, so the executor holds no global. */
export const recordToProcessLog = recordFallbackExecution;
