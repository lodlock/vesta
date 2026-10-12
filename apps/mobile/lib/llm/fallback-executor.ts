/**
 * The first real fallback executor: one primary attempt, and at most ONE
 * fallback — per run AND per session.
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
 * ## The one-hop bound, and why it is still structural
 *
 * AUTOMATIC fallback is primary plus one lane, and nothing else. The bound is
 * {@link FALLBACK_ATTEMPT_LIMIT}, asserted before the fallback attempt and
 * recorded in the provenance, and it is a bound on what Vesta does BY ITSELF.
 *
 * There IS now a loop over attempts, and the thing that keeps the bound honest
 * is that there is exactly one way back to the top of it: the user choosing
 * `next-fallback` at a stall-recovery prompt (`lib/llm/stall-recovery.ts`).
 * Every other path out of the loop body returns or terminalizes. So a second
 * hop cannot happen because a counter drifted, because a retry was added, or
 * because a failure was reclassified — it happens because somebody tapped a
 * button that named the model it was about to try. The record keeps the two
 * apart by construction: {@link FallbackExecutionRecord.fallback} is the
 * automatic attempt, {@link FallbackExecutionRecord.recoveryHops} is every
 * attempt that needed a human, and {@link
 * FallbackExecutionRecord.explicitRecoveryHops} counts the authorizations.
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
 * The other loop in this module is in {@link oneHopFallbackTarget}, and it
 * walks PROFILE SLOTS, not attempts: it skips lanes the user left as None, and
 * it stops at the first lane that has a saved choice. It never tries a second
 * lane because the first one was refused — a refused target is terminal, not a
 * reason to go shopping.
 *
 * The bound is per run, and a run reads the LOADED session as its primary — so
 * on the turn after a successful fallback the primary is the fallback, and
 * descending one lane again would walk the session two lanes down with each
 * run honestly reporting one hop. {@link FallbackExecutorPorts.stickySession}
 * closes that: a session a fallback opened gets no fallback of its own. The
 * rule and its sentence live in `lib/llm/fallback-stickiness.ts`, with the
 * rest of the stickiness policy.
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
  stallRecoveryChoiceLabel,
  stallRecoveryResponseMatches,
  type StallRecoveryChoice,
  type StallRecoveryPrompt,
  type StallRecoveryResponse,
} from "./stall-recovery";
import {
  attemptCleanupFromReceipt,
  fallbackConsent,
  fallbackFailureDecision,
  fallbackTransitionDecision,
  freshAttemptDecision,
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
} from "../models/fallback-execution-contract";
import {
  FALLBACK_CAPABILITY_LABELS,
  FALLBACK_LANES,
  FALLBACK_LANE_LABELS,
  buildFallbackChoices,
  fallbackLane,
  fallbackSelection,
  fallbackThinkingSummary,
  resolveFallbackSelection,
  type FallbackChoices,
  type FallbackLane,
  type FallbackOption,
  type FallbackProfile,
} from "../models/fallback-profile";
import type { PlanComputeUnit, PlannerInput } from "../models/execution-planner";
import type { InstalledModel } from "../models/types";

/**
 * Primary + at most one fallback. The whole of the AUTOMATIC budget.
 *
 * The contract permits the original request plus four lanes; this executor
 * deliberately does not use that headroom on its own.
 *
 * It is not a bound on attempts in general, and that distinction is the whole
 * of the stall-recovery design: a user who chooses `next-fallback` at a stall
 * prompt authorizes one further hop each time they choose it, and those
 * attempts are counted in `recoveryHops` / `explicitRecoveryHops` rather than
 * against this number. Raising this constant would change what Vesta does
 * unasked, which is a different decision entirely and is not what an explicit
 * recovery continuation needs.
 */
export const FALLBACK_ATTEMPT_LIMIT = 2;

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
  /** Why Vesta wants to switch: the primary's failure, in the lane's own words. */
  reason: string;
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
  resourceCheck(option: FallbackOption): FreshCheck;
  /** Ask the user. Must resolve false on a surface that cannot ask. */
  consent(proposal: FallbackConsentProposal): Promise<boolean>;
  /** Load the exact target with its pinned compute. Throws the lane's words. */
  load(target: ExecutionTarget, row: InstalledModel): Promise<void>;
  /** The LOADED model's own thinking preference, read after the load. */
  thinkingMode(args: { suppressed: boolean }): Promise<boolean | undefined>;
  /**
   * The sticky-fallback claim on the session this run would fall back FROM.
   *
   * Null in the ordinary case: the loaded session was built by the activation
   * path, from the user's own selection, and has a hop to spend. Non-null when
   * an earlier run in this process opened it — which is a refusal, not a
   * ranking input. See `lib/llm/fallback-stickiness.ts` rule 3.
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
  /** Vesta's own reasoning suppression for this surface. Wins over a preference. */
  suppressThinking: boolean;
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
 * The ONE fallback target, from the profile's own lane order.
 *
 * Fallback descends: the chain this project documents is QAIRT → HTP → GPU →
 * CPU, so the candidate is the first lane BELOW the primary's. A primary
 * already on CPU has nothing below it and gets no fallback — which is correct
 * and not an oversight: promoting a CPU turn to the NPU after a failure would
 * be an escalation rather than a fallback, and nothing has established that
 * the faster lane would do better with the thing that just failed.
 *
 * A lane the user left as None is skipped, with its reason recorded. A lane
 * that HAS a saved choice which no longer resolves STOPS the search: that is
 * target identity drift, and the answer to it is a refusal, not the next lane.
 */
export function oneHopFallbackTarget(
  primaryLane: FallbackLane,
  profile: FallbackProfile,
  choices: FallbackChoices,
):
  | { target: ExecutionTarget; option: FallbackOption; skipped: string[] }
  | { target: null; reason: string; skipped: string[] } {
  const skipped: string[] = [];
  const below = FALLBACK_LANES.slice(FALLBACK_LANES.indexOf(primaryLane) + 1);
  for (const lane of below) {
    const selection =
      profile.mode === "custom" ? profile.custom[lane] : choices.recommended[lane];
    if (!selection) {
      skipped.push(
        `${FALLBACK_LANE_LABELS[lane]}: no ` +
          `${profile.mode === "custom" ? "saved choice" : "recommendation"} for this lane.`,
      );
      continue;
    }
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
    reason: below.length
      ? `No lane below ${FALLBACK_LANE_LABELS[primaryLane]} has a selected fallback choice.`
      : `${FALLBACK_LANE_LABELS[primaryLane]} is the last lane in the profile order; ` +
        "there is nothing below it to fall back to.",
  };
}

/**
 * The primary attempt's exact target, from the session the engine was holding.
 *
 * Read from the SESSION, never from the registry's `is_active` row: those come
 * apart, and a fallback decided from the registry would be a decision about a
 * model that did not fail.
 *
 * Null — no fallback — when the session has no registry row (a bare-path
 * caller), when its row is gone from the fresh input, or when its compute unit
 * is `hybrid`, which is not a profile lane: hybrid is HTP *and* CPU with no
 * single processor to name, so there is no position in the lane order to fall
 * back from.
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
  if (session.computeUnit === "hybrid") {
    return {
      target: null,
      reason:
        "The primary session runs hybrid HTP+CPU, which is not one of the profile's lanes.",
    };
  }
  const computeUnit = session.computeUnit as PlanComputeUnit;
  const lane = fallbackLane({ backend: row.backend, computeUnit });
  if (!lane) {
    return {
      target: null,
      reason:
        `The primary session's ${row.backend}/${computeUnit} pairing is not one of ` +
        "the profile's lanes.",
    };
  }
  return { target: { lane, selection: fallbackSelection(row, { computeUnit }) }, row };
}

// ── The executor ─────────────────────────────────────────────────────────

/**
 * Run one generation, with at most one fallback attempt.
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
  // Read BEFORE the attempt, synchronously: this is the session that is about
  // to generate, and it is the only session a receipt may later attest to.
  const primarySession = ports.loadedSession();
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
    requestedModelId: primarySession?.modelId ?? null,
    requestedModelName: null,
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
  let emitted = 0;
  const observe = request.onToken
    ? (token: string) => {
        emitted++;
        request.onToken!(token);
      }
    : undefined;
  const primaryStartedAt = ports.now();
  try {
    const result = await ports.generate(request.messages, request.options, observe);
    if (result.stoppedByUser) cancelled = true;
    return finish({ result }, "primary-succeeded");
  } catch (err) {
    const failure = classifyAttemptFailure(err);
    // Output state, from the ONLY evidence there is: tokens the observer saw.
    // A caller that supplied no token callback cannot be observed, so the state
    // is `unknown` — which the contract treats exactly like partial output and
    // refuses. That is the honest answer rather than a convenient one: it means
    // the assist surface, which streams nothing, never falls back. See
    // docs/model-execution-planner.md.
    const output: OutputState = !request.onToken
      ? "unknown"
      : emitted > 0
        ? "partial"
        : "none";
    const primary: FallbackAttemptProvenance | null = primarySession
      ? {
          number: 1,
          modelId: primarySession.modelId ?? "",
          modelName: "",
          backend: primarySession.backend,
          computeUnit: (primarySession.computeUnit === "hybrid"
            ? "cpu"
            : primarySession.computeUnit) as PlanComputeUnit,
          // Filled in below once the fresh planner read has produced the row.
          // A lane cannot be derived from a session alone — it needs the row's
          // `backend` — so a run that stops before that read records null
          // rather than a lane nobody established.
          lane: null,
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

    /**
     * Record why there is no answer, then unwind to the one rethrow below.
     *
     * The type annotation is on the VARIABLE, not just the arrow's return
     * type: TypeScript only treats a call as terminating control flow when the
     * `never` is declared on the declaration, and without it every narrowing
     * below this point collapses.
     *
     * It throws a private SENTINEL rather than `err` itself, which is what
     * lets the guard below tell a recorded terminal path from an unexpected
     * throw out of this block — a port that rejected in a way nothing
     * anticipated, a reader that threw on a shape it did not expect. Those
     * used to leave the run with no record at all and no stage, which is the
     * one thing a stranded fallback most needs to have said about it. The
     * caller still hears the PRIMARY failure either way; see the single
     * `throw err` at the end.
     */
    const terminal: (
      reason: FallbackTerminalReason | "not-attempted",
      detail: string,
      stage: FallbackStage,
    ) => never = (reason, detail, stage) => {
      finish(null, stage, { reason, detail });
      throw TERMINAL;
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
      if (!eligible.allowed) {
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
      if (!primarySession || !primary) {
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
      const sticky = stickyFallbackRefusal(ports.stickySession(), primarySession!);
      if (sticky) {
        terminal("exhausted", sticky.reason, "no-target");
      }

      // ── Cleanup of the EXACT failed session ─────────────────────────────
      setStage("cleanup");
      ports.noteOwnerState("cleaning-up");
      let cleanup: AttemptCleanup;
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
        terminal("cleanup-unconfirmed", `Cleanup ${cleanup.status}: ${cleanup.reason}`, "cleanup");
      }
      if (latch()) {
        terminal(
          "cancelled",
          "The run was cancelled during cleanup; cleanup is not permission to continue.",
          "cleanup",
        );
      }

      // ── A fresh planner input, and the one candidate ────────────────────
      const input = await ports.plannerInput(primarySession!.modelId!).catch(() => null);
      if (!input) {
        terminal(
          "fresh-check-refused",
          "A fresh planner input could not be acquired, and a previous snapshot is not " +
            "authority for a new attempt.",
          "fresh-checks",
        );
      }
      const primaryResolved = primaryExecutionTarget(primarySession!, input!);
      if (primaryResolved.target === null) {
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
      const choices = buildFallbackChoices(input!);
      const chosen = oneHopFallbackTarget(requested.lane, profile!, choices);
      if (chosen.target === null) {
        terminal("exhausted", [chosen.reason, ...chosen.skipped].join(" "), "no-target");
      }
      const { target, option } = chosen;
      const fallbackRow = input!.installed.find((m) => m.id === target.selection.model.id)!;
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
        cleanup,
      });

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
          resources: ports.resourceCheck(forOption),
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

      // ── Pre-consent screen ──────────────────────────────────────────────
      // Asked before the user is, so a confirmation is never shown for a target
      // Vesta already knows it will refuse — the same reasoning as the
      // pre-confirmation contact screen in the orchestrator.
      setStage("fresh-checks");
      const preFresh = await acquireFresh("pre-consent", input!, target, fallbackRow, option, 2);
      const preDecision = freshAttemptDecision(fallbackRequest, target, 2, preFresh);
      noteDecision(preDecision);
      if (!preDecision.allowed) {
        terminal("fresh-check-refused", preDecision.reason, "fresh-checks");
      }

      // ── Consent ─────────────────────────────────────────────────────────
      const needed = fallbackConsent(fallbackRequest, target, null);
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
            `${primaryRow.displayName} on ${FALLBACK_LANE_LABELS[requested.lane]} failed ` +
            `before producing any output: ${failure.reason}`,
        };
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
        const granted = await ports.consent(proposal).catch(() => false);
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
        const freshInput = await ports.plannerInput(primarySession!.modelId!).catch(() => null);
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
      const gate = fallbackTransitionDecision(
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
        // Vesta to descend a second lane unasked. A user-authorized recovery
        // continuation does not pass through here and is not counted against
        // this number — see `recoveryHops`.
        terminal(
          "exhausted",
          `This executor allows ${FALLBACK_ATTEMPT_LIMIT} attempts (primary + one fallback).`,
          "transition-gate",
        );
      }

      // ── Attempt 2, and every hop the user authorizes after it ───────────
      //
      // One loop with exactly ONE way back to its top: the user choosing
      // `next-fallback` at a stall-recovery prompt. Attempt 2 is the automatic
      // fallback the transition gate above admitted, and the only one Vesta
      // ever reaches by itself; attempts 3 and later are explicit recovery
      // continuations, each authorized separately, each recorded in
      // `recoveryHops` rather than against `FALLBACK_ATTEMPT_LIMIT`.
      //
      // Every other path out of the body returns, or terminalizes and throws.
      type AttemptOutcome =
        | { kind: "resolved"; result: CompletionResult }
        | { kind: "rejected"; err: unknown };

      /**
       * Ask the lane to stop, then find out — bounded — whether it actually did.
       *
       * Two observations, and only the second one authorizes anything. The
       * first is that the cancel REQUEST was delivered, which is all
       * `cancelGeneration` can report. The second is that the abandoned
       * generation's own promise came back, which is the only evidence this
       * process has that the native call released the engine's mutex — and it
       * is what `stop-and-unload` and `next-fallback` are gated on, because a
       * teardown or a load issued while that call is still out there queues
       * behind it forever.
       *
       * It never throws: a cancel that failed is a recorded fact, not a reason
       * to lose the rest of the recovery decision.
       */
      const settleCancel = async (
        attempted: Promise<AttemptOutcome>,
      ): Promise<NonNullable<StallRecoveryIntervalProvenance["cancel"]>> => {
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
        return {
          requestedAt,
          settled,
          settledAfterMs: settled ? ports.now() - requestedAt : null,
          error,
        };
      };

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
       * It does not clear the sticky fallback claim, and does not need to:
       * `currentFallbackSession` compares the claim's serial against the
       * engine's live one, so a released session's claim has already expired
       * by the time anybody reads it.
       */
      const releaseStalledSession = async (
        session: LoadedSessionIdentity,
      ): Promise<{ status: AttemptCleanup["status"]; reason: string; authorized: boolean }> => {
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
      };

      let attemptNumber = 2;
      let currentTarget: ExecutionTarget = target;
      let currentRow: InstalledModel = fallbackRow;
      let currentChoices: FallbackChoices = choices;
      // Monotonic for the whole run, across attempts: it is part of what a
      // prompt instance is keyed by, and two intervals on different attempts
      // must never share a number.
      let intervalNumber = 0;

      for (;;) {
        const isRecoveryHop = attemptNumber > 2;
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
        // Two slots, deliberately, so "did Vesta descend a second lane on its
        // own" is answerable without reading prose. See `recoveryHops`.
        if (isRecoveryHop) record.recoveryHops.push(attempt);
        else record.fallback = attempt;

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
          // A fallback attempt's own failure is terminal in this executor, so
          // this is provenance rather than a gate — but it is the contract's
          // sentence either way, and a reader deciding whether a further hop
          // would have been admissible needs to see it rather than infer it.
          attempt.eligibility = eligibilityOf(loadFailure, attempt.output);
          terminal(
            "exhausted",
            `The ${isRecoveryHop ? "user-authorized recovery" : "fallback"} target failed ` +
              `to load: ${loadFailure.reason}. No further lane is attempted automatically.`,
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
        // `unexplained-session` — a defect badge on a session Vesta had just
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
                primaryModelId: primarySession!.modelId,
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
                originConversationId: request.conversationId,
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
          enableThinking = await ports.thinkingMode({ suppressed: request.suppressThinking });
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
        const observeAttempt = request.onToken
          ? (token: string) => {
              emittedAttempt++;
              // Idempotent, and the first token is the only one that matters:
              // from here the attempt is producing output and is bounded by
              // nothing this executor owns.
              if (emittedAttempt === 1) deadline?.cancel();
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
          const advisory = oneHopFallbackTarget(currentTarget.lane, profile!, currentChoices);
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
          const response = await ports.stallRecovery(prompt).catch(() => null);
          const answeredAt = ports.now();
          // Checked rather than trusted. A prompt can be on screen for minutes,
          // and in that time the turn can end, the session can be replaced and
          // another interval can open and close.
          const matched = stallRecoveryResponseMatches(prompt, response);
          const answered: StallRecoveryChoice | null = matched ? response!.choice : null;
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
            choice: answered ?? "unanswered",
            choiceAt: matched ? answeredAt : null,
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
          const cancel = await settleCancel(attempted);
          interval.cancel = cancel;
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
          const cancelSentence = cancel.settled
            ? "The lane was asked to cancel and the abandoned call came back " +
              `${Math.round((cancel.settledAfterMs ?? 0) / 1000)}s later, so the runtime let ` +
              "go." +
              (cancel.error ? ` The cancel call itself reported an error (${cancel.error}).` : "")
            : "The lane was asked to cancel and the abandoned call did NOT come back within " +
              `${Math.round(STALL_CANCEL_SETTLE_GRACE_MS / 1000)}s, so nothing in this ` +
              "process can say the runtime is free." +
              (cancel.error ? ` The cancel itself also failed (${cancel.error}).` : "");

          // ── A. Stop run ────────────────────────────────────────────────
          //
          // End the turn and leave the model resident. Resident is the right
          // answer for a cancellation that settled: the session is a
          // legitimately loaded one the next message will use, and tearing it
          // down would turn a Stop into another multi-gigabyte load. Nothing
          // here claims the runtime is free — `cancelSentence` says what was
          // actually observed, including when it was not.
          if (action === "stop") {
            interval.outcome = `${chosenSentence} ${cancelSentence} The model was left loaded.`;
            terminal(
              "cancelled",
              `${stallReason} ${chosenSentence} ${cancelSentence} The turn was ended and ` +
                "the model was left loaded. No further lane was attempted.",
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
                  : "The session was NOT torn down, and Vesta does not claim it was: a " +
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
                    `${teardown.reason}). Vesta does not claim the model was unloaded.`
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
          // Fresh validation for the next eligible target, acquired AFTER the
          // release — a candidate chosen against a planner input from before
          // the stall is a candidate chosen against a device that has since
          // unloaded several gigabytes.
          const hopInput = await ports.plannerInput(primarySession!.modelId!).catch(() => null);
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
          const hopChosen = oneHopFallbackTarget(currentTarget.lane, profile!, hopChoices);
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
            `(${teardown.reason}), and ${hopTarget.selection.model.displayName} on ` +
            `${FALLBACK_LANE_LABELS[hopTarget.lane]} was started as attempt ` +
            `${attemptNumber + 1} — hop ${record.explicitRecoveryHops} authorized by the ` +
            "user, outside the automatic budget.";
          ports.record(record);
          currentTarget = hopTarget;
          currentRow = hopRow;
          currentChoices = hopChoices;
          attemptNumber++;
          continue;
        }

        // ── The attempt answered, one way or the other ────────────────────
        const outcome = settled!;
        if (outcome.kind === "rejected") {
          // STOP. No second target, no next lane, no recursion: a further hop
          // exists only as a user's explicit choice at a stall prompt, and this
          // attempt did not stall — it failed. The PRIMARY failure is what the
          // caller hears, because it is what started this; this attempt's own
          // failure is recorded beside it rather than substituted for it.
          const attemptFailure = classifyAttemptFailure(outcome.err);
          attempt.endedAt = ports.now();
          attempt.output = !request.onToken
            ? "unknown"
            : emittedAttempt > 0
              ? "partial"
              : "none";
          attempt.failure = attemptFailure;
          attempt.eligibility = eligibilityOf(attemptFailure, attempt.output);
          terminal(
            "exhausted",
            `The ${isRecoveryHop ? "user-authorized recovery" : "fallback"} attempt failed ` +
              `(${attemptFailure.kind}: ${attemptFailure.reason}). This executor attempts no ` +
              "further lane on its own.",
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
