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
 * ## The one-hop bound, and why it is structural
 *
 * There is no loop over attempts in this file. The flow is straight-line:
 * primary, then at most one fallback, then return or rethrow. A multi-hop
 * chain (QAIRT → HTP → GPU → CPU) is deliberately NOT implemented, and the
 * bound is {@link FALLBACK_ATTEMPT_LIMIT}, asserted before the fallback
 * attempt and recorded in the provenance. A future chain has to replace the
 * control flow rather than loosen a counter, which is the point: a counter can
 * drift to 3 in a one-line change, a straight line cannot become a loop by
 * accident.
 *
 * The one loop in this module is in {@link oneHopFallbackTarget}, and it walks
 * PROFILE SLOTS, not attempts: it skips lanes the user left as None, and it
 * stops at the first lane that has a saved choice. It never tries a second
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
} from "./fallback-attempt-log";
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
 * Primary + at most one fallback. The whole of this implementation's budget.
 *
 * The contract permits the original request plus four lanes; this executor
 * deliberately does not use that headroom yet.
 */
export const FALLBACK_ATTEMPT_LIMIT = 2;

/**
 * How long a fallback attempt may produce NOTHING AT ALL before the run gives
 * up on it.
 *
 * ## Why this one wait is bounded, when no other is
 *
 * The decision not to add a timeout stands everywhere else, and for the stated
 * reason: a watchdog makes a deterministic internal strand and a slow native
 * decode end in the same recovered state with the same sentence. This bound is
 * the one place that argument does not apply, because it is not a bound on how
 * long a generation may take. It is a bound on how long a generation may take
 * to produce its FIRST token, and the first token cancels it — so a decode of
 * 4096 tokens at one token a second is never touched, while a prefill that
 * never answers is. The two cases the general argument conflates are exactly
 * the two cases this separates.
 *
 * It applies to the FALLBACK attempt only. The primary is the lane the user
 * selected and its own failure is what starts a run; a fallback attempt is
 * already the abnormal path, it runs on a session this run built mid-turn, and
 * when it does not come back the engine stays occupied by it for the life of
 * the process — which is what build 1085 reproduced.
 *
 * ## The number
 *
 * 180 s of zero output. The slowest full re-prefill ever measured on device is
 * 64–79 s (a date above the tool schemas, Qwen3 4B Q4_K_M — see
 * `docs/GAMEPLAN.md`), and a cold start before the prefix cache was 37 s. This
 * is a little over twice the worst measured figure, against a lane that has
 * emitted nothing. It is deliberately not tight: a false trip would abandon a
 * working answer, and the failure it is there to catch has no upper bound at
 * all.
 */
export const FALLBACK_FIRST_OUTPUT_TIMEOUT_MS = 180_000;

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
   * A port rather than `setTimeout` so the one bounded wait in this module is
   * testable without real time, and so the executor still contains no I/O. The
   * device implementation is a `setTimeout`/`clearTimeout` pair.
   */
  timer(ms: number): { expired: Promise<void>; cancel(): void };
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
   * Used by the first-output watchdog before it records its terminal, so the
   * native call has been told to end rather than merely abandoned — and so the
   * lane marks its own shared session dirty, which is what stops the next turn
   * continuing a KV that may still be written to. Must never throw; a failure
   * is reported in the stall record.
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

      const acquireFresh = async (
        round: FallbackFreshProvenance["round"],
        freshInput: PlannerInput,
      ): Promise<FreshAttemptEvidence> => {
        const payload = await ports.payloadCheck(fallbackRow).catch((e: unknown) => ({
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
          attemptNumber: 2,
          target,
          checkedAt: new Date(ports.now()).toISOString(),
          input: freshInput,
          payload,
          session,
          cancelled: latch(),
          resources: ports.resourceCheck(option),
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
      const preFresh = await acquireFresh("pre-consent", input!);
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
        finalFresh = await acquireFresh("final", freshInput!);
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
        // rather than left implicit in the straight-line flow: this is the line
        // that would have to change for a second hop to exist.
        terminal(
          "exhausted",
          `This executor allows ${FALLBACK_ATTEMPT_LIMIT} attempts (primary + one fallback).`,
          "transition-gate",
        );
      }

      // ── Attempt 2: the one fallback ─────────────────────────────────────
      const fallbackStartedAt = ports.now();
      record.fallback = {
        number: 2,
        modelId: target.selection.model.id,
        modelName: target.selection.model.displayName,
        backend: target.selection.model.backend,
        computeUnit: target.selection.computeUnit,
        lane: target.lane,
        startedAt: fallbackStartedAt,
        endedAt: null,
        output: "none",
        result: "failed",
      };
      setStage("fallback-load");
      // Not `generating`: nothing decodes for the length of a multi-gigabyte
      // load, and this is the longest wait in the run.
      ports.noteOwnerState("loading");
      try {
        await ports.load(target, fallbackRow);
      } catch (loadErr) {
        const loadFailure = classifyAttemptFailure(loadErr);
        record.fallback.endedAt = ports.now();
        record.fallback.failure = loadFailure;
        // A fallback attempt's own failure is terminal in this executor, so this
        // is provenance rather than a gate — but it is the contract's sentence
        // either way, and a reader deciding whether a second hop would have been
        // admissible needs to see it rather than infer it.
        record.fallback.eligibility = eligibilityOf(loadFailure, record.fallback.output);
        terminal(
          "exhausted",
          `The fallback target failed to load: ${loadFailure.reason}. No further lane is ` +
            "attempted.",
          "fallback-load",
        );
      }
      // The last checkpoint, and the one that was missing (`docs/BUGS.md` #49).
      //
      // The load is the longest wait in the run — a multi-gigabyte session — and
      // it was the only wait with no latch after it. The engine's stop flag is
      // CLEARED at the top of every generation, so a Stop pressed during the
      // load set a flag that the generation it was meant to prevent then
      // destroyed, and the fallback answered a turn the user had cancelled.
      //
      // The target stays loaded. It is a legitimately loaded session that the
      // next message will use, and tearing it down here would turn a Stop into
      // a second multi-gigabyte load.
      //
      // And because it stays loaded, it is CLAIMED here — before the latch
      // below, before the thinking read and before the generation. A session a
      // fallback opened is a fallback session from the moment it exists, and
      // every path from here on can end without a generation: a Stop during
      // the load, a generation that fails, a generation that never returns. On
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
        answered: { modelName: string | null } | null,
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
              fallbackModelName: answered?.modelName ?? null,
              fallbackBackend: openedSession.backend,
              fallbackComputeUnit: openedSession.computeUnit,
              generated: answered !== null,
              originConversationId: request.conversationId,
            };
      const openedClaim = sessionClaim(null);
      if (openedClaim) ports.noteFallbackSession(openedClaim);
      if (latch()) {
        record.fallback.endedAt = ports.now();
        record.fallback.output = "none";
        terminal(
          "cancelled",
          "The run was cancelled while the fallback target was loading; the target is " +
            "loaded but nothing was generated.",
          "fallback-load",
        );
      }
      // Read AFTER the load, so `thinking-mode` asks the row of the model that is
      // now loaded. The primary's value in `request.options.enableThinking` is
      // deliberately dropped rather than reused.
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
      let emittedFallback = 0;
      // The one bounded wait in this module. Armed before the generation and
      // cancelled by its FIRST token, so it can only ever fire on a lane that
      // has produced nothing — see FALLBACK_FIRST_OUTPUT_TIMEOUT_MS.
      //
      // A surface that streams nothing (`request.onToken` absent) cannot reach
      // this line: zero observed output is what makes a failure eligible at
      // all, and an unobservable attempt is `unknown`, which the contract
      // refuses. The deadline is armed regardless rather than conditionally,
      // because the alternative is a path with no bound reachable only if that
      // invariant ever changes.
      const firstOutput = ports.timer(FALLBACK_FIRST_OUTPUT_TIMEOUT_MS);
      const observeFallback = request.onToken
        ? (token: string) => {
            emittedFallback++;
            // Idempotent, and the first token is the only one that matters:
            // from here the attempt is producing output and is not bounded by
            // anything this executor owns.
            if (emittedFallback === 1) firstOutput.cancel();
            request.onToken!(token);
          }
        : undefined;
      setStage("fallback-generate");
      ports.noteOwnerState("generating");
      const generateStartedAt = ports.now();
      // Reified so the race below can read the outcome without a second await,
      // and so a generation the watchdog abandons still has exactly one
      // handler — attached here, never left floating.
      const attempted = ports
        .generate(
          request.messages,
          { ...baseOptions, ...(enableThinking === undefined ? {} : { enableThinking }) },
          observeFallback,
        )
        .then(
          (result) => ({ kind: "resolved" as const, result }),
          (err: unknown) => ({ kind: "rejected" as const, err }),
        );
      const raced = await Promise.race([
        attempted,
        firstOutput.expired.then(() => ({ kind: "stalled" as const })),
      ]);
      // Always, on every branch: a resolved or rejected generation has no use
      // for the deadline, and a stalled one has already consumed it.
      firstOutput.cancel();
      // The rule is ZERO output, and it is enforced HERE rather than left to
      // the timer's cancellation. `cancel()` and the first token are two
      // events in the same microtask queue, and a deadline that had already
      // fired when the token arrived would otherwise abandon a generation that
      // is demonstrably producing text. With this, the bound cannot apply to
      // an attempt that emitted anything, whatever order the two landed in.
      const outcome =
        raced.kind === "stalled" && emittedFallback > 0 ? await attempted : raced;
      if (outcome.kind === "stalled") {
        // The generation is still out there. It is told to stop — which is
        // also what marks the lane's shared session dirty, so the next turn
        // cannot continue a KV this abandoned call may still be writing to —
        // and then the run terminalizes rather than waiting on it forever.
        let cancelError: string | null = null;
        try {
          await ports.cancelGeneration();
        } catch (err) {
          cancelError = err instanceof Error ? err.message : String(err);
        }
        const stalledAt = ports.now();
        const progress = ports.generationProgress();
        // `endedAt` is when the executor stopped waiting, not when the native
        // call ended — it may not have. `stall.lateSettlement` is the field
        // that answers whether it ever did.
        record.fallback.endedAt = stalledAt;
        record.fallback.output = "none";
        record.fallback.result = "failed";
        const stallReason =
          `The fallback attempt produced no output within ` +
          `${Math.round(FALLBACK_FIRST_OUTPUT_TIMEOUT_MS / 1000)}s and did not fail. ` +
          `The engine's generation cursor was: ${progress}.`;
        // `unknown` is the honest class: nothing was classified, because
        // nothing failed. Recorded as a failure because the ATTEMPT did not
        // answer, which is what the record is about.
        record.fallback.failure = { kind: "unknown", reason: stallReason };
        record.fallback.eligibility = eligibilityOf(record.fallback.failure, "none");
        const stall: NonNullable<FallbackAttemptProvenance["stall"]> = {
          waitedMs: stalledAt - generateStartedAt,
          tokensObserved: emittedFallback,
          progress,
          cancelRequested: true,
          cancelError,
          lateSettlement: null,
        };
        record.fallback.stall = stall;
        // One handler for the abandoned call, written once. It is the same run
        // recording about its own attempt, so the record still has one writer;
        // what it adds is the only fact a reader cannot get any other way.
        void attempted.then((late) => {
          if (stall.lateSettlement) return;
          stall.lateSettlement = {
            afterMs: ports.now() - stalledAt,
            outcome: late.kind === "resolved" ? "resolved" : "rejected",
            detail:
              late.kind === "resolved"
                ? `The abandoned generation returned ${late.result.text.length} char(s) ` +
                  "after the run had already terminalized; it was not shown."
                : `The abandoned generation rejected: ${
                    late.err instanceof Error ? late.err.message : String(late.err)
                  }.`,
          };
          ports.record(record);
        });
        terminal(
          "exhausted",
          `${stallReason} The lane was asked to cancel` +
            `${cancelError ? ` and the cancel itself failed (${cancelError})` : ""}. ` +
            "This executor attempts no further lane.",
          "fallback-generate",
        );
      }
      if (outcome.kind === "rejected") {
        // STOP. One fallback attempt is the whole budget: no second target, no
        // next lane, no recursion. The PRIMARY failure is what the caller hears,
        // because it is what started this; the fallback's own failure is recorded
        // beside it rather than substituted for it.
        const fallbackFailure = classifyAttemptFailure(outcome.err);
        record.fallback.endedAt = ports.now();
        record.fallback.output = !request.onToken
          ? "unknown"
          : emittedFallback > 0
            ? "partial"
            : "none";
        record.fallback.failure = fallbackFailure;
        record.fallback.eligibility = eligibilityOf(fallbackFailure, record.fallback.output);
        terminal(
          "exhausted",
          `The fallback attempt failed (${fallbackFailure.kind}: ${fallbackFailure.reason}). ` +
            "This executor attempts no further lane.",
          "fallback-generate",
        );
      }
      {
        const result = outcome.result;
        record.fallback.endedAt = ports.now();
        record.fallback.output =
          emittedFallback > 0 ? "complete" : request.onToken ? "none" : "unknown";
        record.fallback.result = "success";
        record.finalModel = {
          modelId: target.selection.model.id,
          modelName: target.selection.model.displayName,
          backend: target.selection.model.backend,
          computeUnit: target.selection.computeUnit,
          attemptNumber: 2,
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
