// Pure future-executor contract. No I/O, ranking, model activation or execution.
import { FALLBACK_LANES, buildFallbackChoices, fallbackSteps, resolveFallbackSelection, sameFallbackSelection,
  fallbackLane, type FallbackLane, type FallbackProfile, type FallbackSelection } from "./fallback-profile";
import type { PlannerInput } from "./execution-planner";
import { cleanupAuthorization, type BackendCleanupReceipt,
  type LoadedSessionIdentity } from "../llm/cleanup-receipt";

export type FallbackFailureClass =
  | "backend-unavailable" | "native-load-failed" | "compatibility-refused"
  | "resource-exhausted" | "compute-unavailable" | "generation-failed-before-output"
  | "generation-failed-after-output" | "user-cancelled" | "malformed-output"
  // A deterministic request error: an invalid context, a prompt that does not
  // fit, a chat template that failed over these exact messages, an unsupported
  // option. TERMINAL, and the reason is that the request is what another lane
  // would be handed unchanged — so a fallback re-sends the same input and
  // fails the same way, after a teardown and a confirmation dialog nobody
  // gained anything from. Kept distinct from `unknown` because the two have
  // different answers: this one says what is wrong, and says it is not
  // infrastructure.
  | "request-invalid"
  | "policy-guard-refused" | "unknown";
export interface AttemptFailure {
  kind: FallbackFailureClass;
  /** Backend's original reason/code must be retained; never classify by message regex. */
  reason: string;
  nativeCode?: string;
}
/** The original request and a list of two rounds. No target is tried twice, so a run always ends. */
export const MAX_ATTEMPTS = 1 + 2 * FALLBACK_LANES.length;
/** Unknown output state fails closed. Includes tokens emitted even if not persisted. */
export type OutputState = "none" | "partial" | "complete" | "unknown";
export type ContractDecision = { allowed: true } | { allowed: false; reason: string };

export function fallbackFailureDecision(failure: AttemptFailure, output: OutputState): ContractDecision {
  if (output !== "none") return { allowed: false, reason: "Output already emitted or unconfirmed; no automatic retry UX." };
  switch (failure.kind) {
    case "backend-unavailable": case "native-load-failed": case "compatibility-refused":
    case "resource-exhausted": case "compute-unavailable": case "generation-failed-before-output":
      return { allowed: true };
    default:
      return { allowed: false, reason: `Terminal failure class: ${failure.kind}.` };
  }
}

export interface ExecutionTarget {
  lane: FallbackLane;
  /** Exact installed provenance + owning backend + pinned compute, not a logical alias. */
  selection: FallbackSelection;
}
export interface FallbackRequest {
  runId: string;
  conversationId: string;
  /** One existing user message; retry never appends another copy. */
  userMessageId: string;
  requested: ExecutionTarget;
  /** Freeze the preference for this run; later settings edits affect the next run. */
  profile: FallbackProfile;
}
export type AttemptConsent =
  | { required: false; status: "not-required"; reason: "requested-plan" | "automatic-policy" }
  | { required: true; status: "pending" | "declined" }
  | { required: true; status: "approved"; runId: string; target: ExecutionTarget };
export type UserApproval = { runId: string; target: ExecutionTarget };
export type GrantedAttemptConsent = Extract<AttemptConsent, { status: "not-required" | "approved" }>;

export function sameExecutionTarget(a: ExecutionTarget, b: ExecutionTarget): boolean {
  return a.lane === b.lane && sameFallbackSelection(a.selection, b.selection);
}
/** Approval is for this run and exact proposed target, never blanket approval of a chain. */
export function fallbackConsent(request: FallbackRequest, target: ExecutionTarget,
  approval: UserApproval | null = null): AttemptConsent {
  if (sameExecutionTarget(request.requested, target)) {
    return { required: false, status: "not-required", reason: "requested-plan" };
  }
  if (!request.profile.askBeforeFallback) {
    return { required: false, status: "not-required", reason: "automatic-policy" };
  }
  return approval?.runId === request.runId && sameExecutionTarget(approval.target, target)
    ? { required: true, status: "approved", runId: request.runId, target }
    : { required: true, status: "pending" };
}

export type FreshCheck = { status: "pass" | "refused" | "unknown"; reason: string };
export interface FreshAttemptEvidence {
  /** Acquired after prior cleanup and consent, immediately before THIS attempt. */
  runId: string;
  attemptNumber: number;
  target: ExecutionTarget;
  checkedAt: string;
  input: PlannerInput;
  /** Actual payload/manager registration check; planner row readiness alone is insufficient. */
  payload: FreshCheck;
  /** Shared execution ownership acquired; no dirty/incompatible live session. */
  session: FreshCheck;
  /** Observe the run's permanent cancellation latch immediately before execution. */
  cancelled: boolean;
  /** Current backend pressure/budget when available; unknown is explicit, not a pass. */
  resources: FreshCheck;
}
/** Reuses profile/planner admission only; does not select, rank or substitute a target. */
export function freshAttemptDecision(request: FallbackRequest, target: ExecutionTarget,
  attemptNumber: number, fresh: FreshAttemptEvidence): ContractDecision {
  if (fresh.cancelled) return { allowed: false, reason: "Run cancelled before this attempt." };
  if (fresh.session.status !== "pass") return { allowed: false, reason: `Session ownership/cleanliness ${fresh.session.status}: ${fresh.session.reason}` };
  if (!Number.isInteger(attemptNumber) || attemptNumber < 1 ||
      fresh.runId !== request.runId || fresh.attemptNumber !== attemptNumber ||
      fresh.input.requestedModelId !== request.requested.selection.model.id ||
      !sameExecutionTarget(target, fresh.target) || !fresh.checkedAt) {
    return { allowed: false, reason: "Fresh checks are not bound to this run/attempt/target." };
  }
  if (fallbackLane({ backend: target.selection.model.backend,
    computeUnit: target.selection.computeUnit }) !== target.lane) {
    return { allowed: false, reason: "Target lane does not match its owning backend/compute pair." };
  }
  const option = resolveFallbackSelection(target.lane, target.selection, buildFallbackChoices(fresh.input));
  // Advisory Custom attemptability is weaker than this future execution gate.
  if (!option || option.capability === "EXPERIMENTAL" ||
      (option.selection.model.backend === "llama_cpp" && fresh.input.llamaCpp?.available !== true)) {
    return { allowed: false, reason: "Installed identity/readiness, compatibility or positive compute evidence no longer matches." };
  }
  if (option.candidate.practicality === "impractical" || fresh.resources.status === "refused") {
    return { allowed: false, reason: `Current resources refuse this attempt: ${fresh.resources.reason}` };
  }
  if (fresh.payload.status !== "pass") return { allowed: false, reason: `Payload check ${fresh.payload.status}: ${fresh.payload.reason}` };
  // Unknown resource pressure is permitted only with fresh admission and no known
  // impracticality. Diagnostics must retain the uncertainty, not claim a fit.
  return { allowed: true };
}

export interface AttemptCleanup {
  status: "confirmed-clean" | "failed" | "unknown";
  /** confirmed-clean means work settled and no dirty/live failed session remains.
   * No-session failures can satisfy it by proving no session was created. */
  reason: string;
  /**
   * The receipt `confirmed-clean` was read from, where a session existed.
   *
   * Optional only for the no-session case, which has no teardown to attest —
   * and `attemptCleanupFromReceipt` is the only way to reach `confirmed-clean`
   * with a session, so a hand-written `{ status: "confirmed-clean" }` cannot
   * smuggle one past the gate by asserting it.
   */
  receipt?: BackendCleanupReceipt;
}

/**
 * Turn a teardown receipt into the contract's cleanup status.
 *
 * The ONLY way a future executor may reach `confirmed-clean` for an attempt
 * that created a session. It delegates the decision to `cleanupAuthorization`
 * rather than re-deriving one, so there is exactly one definition of
 * authoritative release and exactly one place an explicit unsafe override
 * would ever go. No such override exists, and none is added here.
 *
 * The mapping keeps the three answers distinct, because the gate above treats
 * them identically only by accident of both being "not confirmed-clean":
 * `failed` is a reported native error, `unknown` is everything that merely
 * could not be proved — a missing receipt, a stale one, an unanswerable
 * ownership question, or an empty slot being offered as evidence of an earlier
 * teardown.
 *
 * @param receipt  The receipt for the session the failed attempt created.
 * @param required The session that had to be released, or null when the
 *                 caller believes none was created.
 * @param live     What the engine reports loaded now.
 */
export function attemptCleanupFromReceipt(
  receipt: BackendCleanupReceipt | null,
  required: LoadedSessionIdentity | null,
  live: LoadedSessionIdentity | null,
): AttemptCleanup {
  const auth = cleanupAuthorization(receipt, required, live);
  if (auth.authorized && receipt) {
    return { status: "confirmed-clean", reason: auth.reason, receipt };
  }
  // A reported native error is a different situation from an unprovable one,
  // and the diagnostics above this distinguish them. `failed` is claimed only
  // where the runtime actually said so.
  return {
    status: receipt?.outcome === "failed" ? "failed" : "unknown",
    reason: auth.reason,
    ...(receipt ? { receipt } : {}),
  };
}
interface AttemptBase {
  number: number;
  target: ExecutionTarget;
  consent: GrantedAttemptConsent;
  fresh: FreshAttemptEvidence;
  output: OutputState;
}
export type ExecutionAttempt =
  | (AttemptBase & { result: "failed"; failure: AttemptFailure; cleanup: AttemptCleanup })
  | (AttemptBase & { result: "success" });
export type FailedExecutionAttempt = Extract<ExecutionAttempt, { result: "failed" }>;
export type FallbackTerminalReason =
  | "ineligible-failure" | "partial-output" | "cancelled" | "consent-declined"
  | "cleanup-unconfirmed" | "fresh-check-refused" | "exhausted";
export interface FallbackRunRecord {
  request: FallbackRequest;
  /** Attempt 1 is the original request; later attempts are labelled Fallback N. */
  attempts: readonly ExecutionAttempt[];
  outcome:
    | { status: "pending"; waitingFor: "consent" | "checks" | "attempt"; proposed: ExecutionTarget }
    | { status: "success"; attemptNumber: number; final: ExecutionTarget }
    | { status: "terminal"; reason: FallbackTerminalReason; detail: string;
        proposed?: { target: ExecutionTarget; consent: AttemptConsent } };
}

/** Guard a proposed transition only. Caller owns sequence/single-flight and I/O.
 * Candidates must come from the existing planner/profile, never this helper. */
export function fallbackTransitionDecision(request: FallbackRequest, target: ExecutionTarget,
  attempts: readonly ExecutionAttempt[], fresh: FreshAttemptEvidence,
  approval: UserApproval | null, cancelled: boolean): ContractDecision {
  const core = transitionPreconditions(request, target, attempts, fresh, cancelled);
  if (core) return core;
  const choices = buildFallbackChoices(fresh.input);
  if (!fallbackSteps(request.profile, choices).some((s) => s.lane === target.lane &&
      sameFallbackSelection(s.selection, target.selection))) {
    return { allowed: false, reason: "Target is not the selected profile choice for this lane." };
  }
  const consent = fallbackConsent(request, target, approval);
  if (consent.required && consent.status !== "approved") return { allowed: false, reason: "User confirmation required for this exact fallback target." };
  return freshAttemptDecision(request, target, attempts.length + 1, fresh);
}

/**
 * The same transition when the USER named the target at the confirmation —
 * another eligible fallback, or another model for this thread — instead of
 * accepting the profile's proposal.
 *
 * Every precondition of {@link fallbackTransitionDecision} still applies:
 * cancellation, a preceding eligible failure with no output, confirmed
 * cleanup, positive resource evidence after a resource failure, no repeated
 * model/backend/compute pair, the finite budget — and the full fresh
 * admission (`freshAttemptDecision`) for the exact chosen target.
 *
 * ONE rule is replaced, not dropped: "the target is the profile's selected
 * choice for its lane" becomes "the user approved THIS exact target for THIS
 * run". The profile rule exists so that LODNARB never runs, unasked, a target the
 * user did not configure; here the user picked the target on a screen that
 * named it. Consent is therefore REQUIRED, whatever `askBeforeFallback` says.
 */
export function userSelectedTransitionDecision(request: FallbackRequest, target: ExecutionTarget,
  attempts: readonly ExecutionAttempt[], fresh: FreshAttemptEvidence,
  approval: UserApproval | null, cancelled: boolean): ContractDecision {
  const core = transitionPreconditions(request, target, attempts, fresh, cancelled);
  if (core) return core;
  if (!approval || approval.runId !== request.runId || !sameExecutionTarget(approval.target, target)) {
    return { allowed: false, reason: "A user-selected target requires the user's approval of this exact target for this run." };
  }
  return freshAttemptDecision(request, target, attempts.length + 1, fresh);
}

/** Shared preconditions of both transitions; null when none refuses. */
function transitionPreconditions(request: FallbackRequest, target: ExecutionTarget,
  attempts: readonly ExecutionAttempt[], fresh: FreshAttemptEvidence,
  cancelled: boolean): ContractDecision | null {
  if (cancelled) return { allowed: false, reason: "Run cancelled; consent/cleanup cannot restart it." };
  const last = attempts[attempts.length - 1];
  if (!last || last.result !== "failed") return { allowed: false, reason: "Fallback requires a preceding failed attempt." };
  if (attempts.length >= MAX_ATTEMPTS) {
    return { allowed: false, reason: "Finite attempt budget exhausted." };
  }
  if (attempts.some((a, i) => a.number !== i + 1 || a.result === "success") ||
      !sameExecutionTarget(attempts[0].target, request.requested)) {
    return { allowed: false, reason: "Invalid attempt sequence or original request provenance." };
  }
  const failure = fallbackFailureDecision(last.failure, last.output);
  if (!failure.allowed) return failure;
  if (last.cleanup.status !== "confirmed-clean") return { allowed: false, reason: `Cleanup unconfirmed: ${last.cleanup.reason}` };
  if (attempts.some((a) => a.result === "failed" &&
      (!fallbackFailureDecision(a.failure, a.output).allowed || a.cleanup.status !== "confirmed-clean"))) {
    return { allowed: false, reason: "Earlier attempt has terminal output/failure or unconfirmed cleanup." };
  }
  if (last.failure.kind === "resource-exhausted" && fresh.resources.status !== "pass") {
    return { allowed: false, reason: "Resource failure requires positive fresh resource evidence before fallback." };
  }
  // Do not repeat a failed model/backend/compute pair, even after provenance drift.
  if (attempts.some((a) => a.target.selection.model.id === target.selection.model.id &&
      a.target.selection.model.backend === target.selection.model.backend &&
      a.target.selection.computeUnit === target.selection.computeUnit)) {
    return { allowed: false, reason: "Model/backend/compute pair already attempted." };
  }
  return null;
}
