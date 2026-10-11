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
 * What a generation produced, and — when a fallback produced it — the two
 * provenance shapes that go with it.
 *
 * A union rather than one shape with two optional fields, because the two
 * fields are not independently optional: a run either answered from its
 * primary (neither) or from a fallback (both). With them optional, the one
 * caller that writes the sticky claim had to invent a value for a run id it
 * could not be missing, and `runId: ""` is a claim that names no run.
 *
 * `FallbackTurnSummary` is written beside the message and has to stay
 * meaningful in a later process, so it holds no run id and no row id. The
 * sticky claim is process-local and needs both — the run id to link it to
 * `lastFallbackExecution()`, and the primary's row id to decide whether it
 * excuses leaving the SELECTED model unloaded. Kept as siblings so neither
 * requirement contaminates the other.
 */
export type FallbackGenerationResult =
  | {
      result: CompletionResult;
      fallback?: undefined;
      stickiness?: undefined;
    }
  | {
      result: CompletionResult;
      fallback: FallbackTurnSummary;
      stickiness: { runId: string; primaryModelId: string | null };
    };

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
    stage: "primary-succeeded",
    terminal: null,
    finalModel: null,
    attemptLimit: FALLBACK_ATTEMPT_LIMIT,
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
     * Record why there is no answer, then rethrow the PRIMARY failure.
     *
     * The type annotation is on the VARIABLE, not just the arrow's return
     * type: TypeScript only treats a call as terminating control flow when the
     * `never` is declared on the declaration, and without it every narrowing
     * below this point collapses.
     */
    const terminal: (
      reason: FallbackTerminalReason | "not-attempted",
      detail: string,
      stage: FallbackStage,
    ) => never = (reason, detail, stage) => {
      finish(null, stage, { reason, detail });
      throw err;
    };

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
      ports.noteOwnerState("awaiting-consent");
      const granted = await ports.consent(proposal).catch(() => false);
      // Back to the state the rest of the run is in, whatever the answer was:
      // a decline is terminal below, and an approval generates.
      ports.noteOwnerState("generating");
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
    const observeFallback = request.onToken
      ? (token: string) => {
          emittedFallback++;
          request.onToken!(token);
        }
      : undefined;
    try {
      const result = await ports.generate(
        request.messages,
        { ...baseOptions, ...(enableThinking === undefined ? {} : { enableThinking }) },
        observeFallback,
      );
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
      return finish(
        {
          result,
          fallback: {
            primaryModelName: primaryRow.displayName,
            primaryLane: requested.lane,
            failureClass: failure.kind,
            reason: failure.reason,
          },
          // The session the fallback just opened is now sticky, and these are
          // the two facts the claim needs that the persisted summary must not
          // carry. The primary's row id is `primarySession.modelId`, which is
          // non-null here: `primaryExecutionTarget` refused the whole run
          // otherwise.
          stickiness: { runId, primaryModelId: primarySession!.modelId },
        },
        "fallback-succeeded",
      );
    } catch (fallbackErr) {
      // STOP. One fallback attempt is the whole budget: no second target, no
      // next lane, no recursion. The PRIMARY failure is what the caller hears,
      // because it is what started this; the fallback's own failure is recorded
      // beside it rather than substituted for it.
      const fallbackFailure = classifyAttemptFailure(fallbackErr);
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
