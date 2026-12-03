/**
 * Authoritative teardown receipts: what a backend ACTUALLY released, and what
 * nobody can prove it released.
 *
 * Pure. No runtime, no I/O, no execution, no ranking. Every value here is
 * supplied by the layer that observed it; nothing is inferred from a name, a
 * timestamp or the absence of an error.
 *
 * ## Why a receipt exists at all
 *
 * The fallback execution contract (docs/model-execution-planner.md →
 * *Cleanup and conversation/session isolation*) requires positively confirmed
 * cleanup between attempts: "Unknown/failed cleanup is terminal; do not open
 * another session." What it had to work with was a JavaScript marker. Three
 * layers each dropped the native answer on the floor:
 *
 *   - `LodnarbNpuModule.releaseLlm()` caught a failed `destroy()`/`close()`,
 *     logged it at WARN, then nulled `llm` anyway — so `unload()` resolved
 *     successfully over a wrapper that had not let go.
 *   - both GenieX backends cleared `loadedRef` in a `finally`, so after a
 *     native failure `getDiagnostics().loaded` and `isLoaded()` both went
 *     false and the store saw a clean slot.
 *   - `llm-engine.releaseAll()` wrapped each backend unload in
 *     `.catch(() => {})`.
 *
 * Any one of those turns "the weights are still resident" into "released". A
 * receipt is the opposite construction: `released` is DERIVED from the native
 * report by {@link deriveCleanup} and cannot be set by a caller, so a layer
 * that has nothing to show cannot claim success by staying quiet.
 *
 * ## The one rule everything else follows from
 *
 * Clearing a JavaScript reference is not a release. It is necessary — a
 * session the engine still points at is not gone — but it is evidence about
 * this process's bookkeeping, never about the multi-gigabyte allocation the
 * runtime holds. So `jsStateCleared` is recorded and is never sufficient.
 */

import type { ModelBackendId } from "../models/types";
// Type-only, so this module stays importable without the native bridge. The
// four units are the same vocabulary the GenieX lane and the durable compute
// evidence already use; QAIRT is always "npu" and llama.rn is always "cpu".
import type { GenieXComputeUnit } from "../native/npu";

export const CLEANUP_RECEIPT_VERSION = 1;

/**
 * How a teardown was attested — named, because the three lanes genuinely
 * cannot offer the same proof and flattening them would overstate two of them.
 *
 *   native-ownership  The native module answered a question about its OWN
 *                     session slot after tearing down ("llm == null"). The
 *                     strongest thing available here: it is the holder of the
 *                     allocation reporting that it is no longer holding it.
 *   runtime-release   The runtime's own release call resolved, and the runtime
 *                     exposes no ownership query to ask afterwards. This is
 *                     llama.rn: `LlamaContext.release()` either resolves or
 *                     rejects, and there is no second place to look. Weaker
 *                     than an ownership answer and labelled as such, but it is
 *                     still the RUNTIME's answer and not ours.
 *   none              Nothing was attested. A receipt with this proof is never
 *                     released, whatever else it carries.
 */
export type CleanupProof = "native-ownership" | "runtime-release" | "none";

/**
 * Four outcomes, because "nothing was loaded" is not one of the other three.
 *
 *   released        The native/runtime teardown reported success AND this
 *                   process's state for that session was cleared.
 *   failed          The teardown reported an error, or a step reported failure.
 *                   Resources are presumed still held.
 *   unconfirmed     Nothing disagrees and nothing proves release either: no
 *                   report, no attempt, no proof, or an ownership answer the
 *                   native layer could not give.
 *   nothing-loaded  There was no session for this backend to release.
 *
 * `nothing-loaded` is deliberately NOT a success. An empty slot is the state
 * left behind by a successful release and by a FAILED one that nulled its
 * marker anyway, and the whole reason this module exists is that those two
 * were indistinguishable. Idempotency means a repeated cleanup is safe to
 * call, not that the second call re-proves the first.
 */
export type CleanupOutcome = "released" | "failed" | "unconfirmed" | "nothing-loaded";

/**
 * Whether a cancellation was in force when cleanup ran.
 *
 * Carried on the receipt and never cleared by it: cleaning up after a
 * cancelled run is correct, and it is not permission to continue inference.
 * Orthogonal to `released` on purpose — a cancelled attempt can release its
 * resources perfectly — so the latch is enforced in
 * {@link cleanupAuthorization} rather than by degrading an honest release.
 */
export type CleanupCancellation = "none" | "cancelled";

/**
 * The exact live session a receipt is about.
 *
 * `serial` is a process-wide monotonic counter issued at load
 * ({@link issueSessionSerial}) and never reused. It is what makes a stale
 * receipt detectable: every other field can repeat exactly — the same model,
 * the same path, the same compute unit, reloaded after a failed teardown —
 * and a receipt for the first of those must not authorize anything about the
 * second.
 */
export interface LoadedSessionIdentity {
  serial: number;
  backend: ModelBackendId;
  /** The registry row, when the loader had one. Null for a bare-path caller. */
  modelId: string | null;
  /** Recorded installation provenance at load, as the loader was given it. */
  installationKey: string | null;
  filePath: string;
  computeUnit: GenieXComputeUnit;
  /** `ModelBackend.loadFingerprint` at load, or null where the lane has none. */
  loadFingerprint: string | null;
  loadedAt: number;
}

/** One step the native layer took, as the native layer reported it. */
export interface NativeTeardownStep {
  step: string;
  ok: boolean;
  detail: string | null;
}

/**
 * What the native/runtime layer reported, unmodified.
 *
 * `ownershipEmpty` is three-valued for the same reason the compute scope
 * comparison is: "the holder says it holds nothing" and "the holder was not
 * able to say" are different answers, and reading the second as the first is
 * the whole defect. Null means unasked or unanswerable, and never passes.
 */
export interface NativeTeardownReport {
  /** False when no teardown call was made at all (no bridge, no module). */
  attempted: boolean;
  proof: CleanupProof;
  ownershipEmpty: boolean | null;
  steps: readonly NativeTeardownStep[];
  errorCode: string | null;
  errorMessage: string | null;
  /** Backend-specific teardown facts for diagnostics. Never read for a decision. */
  details: Readonly<Record<string, string | number | boolean>>;
}

export interface BackendCleanupReceipt {
  version: typeof CLEANUP_RECEIPT_VERSION;
  backend: ModelBackendId;
  /** Null only when there was no session — see `nothing-loaded`. */
  session: LoadedSessionIdentity | null;
  computeUnit: GenieXComputeUnit | null;
  outcome: CleanupOutcome;
  /**
   * Authoritatively known released. Derived, never assigned: the only writer
   * is {@link deriveCleanup}, so no layer can promote its own silence.
   */
  released: boolean;
  requestedAt: number;
  completedAt: number;
  /** This process's state for that session was dropped. Never proof on its own. */
  jsStateCleared: boolean;
  native: NativeTeardownReport | null;
  cancellation: CleanupCancellation;
  /** Why this is not a release. Empty if and only if `released`. */
  reasons: readonly string[];
  details: Readonly<Record<string, string | number | boolean>>;
}

// ── Session serials ──────────────────────────────────────────────────────

/**
 * Process-wide and shared by every lane, which is correct rather than
 * convenient: the three lanes share one native `LlmWrapper` and one
 * `LlamaContext` between them, so at most one session exists at a time and one
 * counter orders all of them.
 */
let sessionSerialCounter = 0;

/** Issued at load. Monotonic, never reused, never recycled after an unload. */
export function issueSessionSerial(): number {
  return ++sessionSerialCounter;
}

/** Tests only: a fresh process's counter. Never called by app code. */
export function __resetSessionSerialsForTests(): void {
  sessionSerialCounter = 0;
}

// ── Derivation ───────────────────────────────────────────────────────────

export interface CleanupReceiptInput {
  backend: ModelBackendId;
  /** The session being torn down, or null when nothing was loaded. */
  session: LoadedSessionIdentity | null;
  requestedAt: number;
  completedAt: number;
  jsStateCleared: boolean;
  native: NativeTeardownReport | null;
  cancellation?: CleanupCancellation;
  details?: Record<string, string | number | boolean>;
}

/**
 * The single definition of authoritative release.
 *
 * Order matters. A reported ERROR outranks everything, including an
 * `ownershipEmpty: true` that arrived beside it — a layer that both failed and
 * claims an empty slot is describing a state nobody can vouch for, and
 * "failed" is the answer that stops a load. A missing proof outranks a
 * cleared JavaScript reference, which is the inversion this module exists to
 * prevent.
 */
export function deriveCleanup(input: CleanupReceiptInput): {
  outcome: CleanupOutcome;
  released: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (!input.session) {
    return {
      outcome: "nothing-loaded",
      released: false,
      reasons: [
        "No session was loaded for this backend. An empty slot is the state " +
          "left by a successful release AND by a failed one, so it proves neither.",
      ],
    };
  }
  const native = input.native;
  if (!native) {
    return {
      outcome: "unconfirmed",
      released: false,
      reasons: ["No native teardown result was reported for this session."],
    };
  }
  // Asked BEFORE the error branch, because an unattempted report's message is
  // an explanation of why nothing was tried ("no Qualcomm runtime in this
  // build"), not a runtime complaining about a teardown. Reading it as an
  // error would answer "failed" — which claims the resources are presumed
  // still held — about a lane nobody asked and possibly nothing ever loaded.
  // Unconfirmed is the honest answer, and it refuses just the same.
  if (!native.attempted) {
    return {
      outcome: "unconfirmed",
      released: false,
      reasons: [
        "No teardown was attempted, so nothing was released or proved.",
        ...(native.errorMessage ? [native.errorMessage] : []),
      ],
    };
  }
  const failedSteps = native.steps.filter((s) => !s.ok);
  if (native.errorCode || native.errorMessage || failedSteps.length > 0) {
    if (native.errorCode) reasons.push(`Native teardown error ${native.errorCode}.`);
    if (native.errorMessage) reasons.push(native.errorMessage);
    for (const step of failedSteps) {
      reasons.push(`Step "${step.step}" failed${step.detail ? `: ${step.detail}` : "."}`);
    }
    return { outcome: "failed", released: false, reasons };
  }
  if (native.proof === "none") {
    reasons.push("The runtime offered no attestation of release.");
  }
  if (native.ownershipEmpty !== true) {
    reasons.push(
      native.ownershipEmpty === false
        ? "The runtime still reports ownership of a session."
        : "The runtime could not say whether it still owns a session.",
    );
  }
  if (!input.jsStateCleared) {
    reasons.push(
      "This process still holds state for that session, so the engine would " +
        "keep describing it as loaded.",
    );
  }
  if (reasons.length > 0) return { outcome: "unconfirmed", released: false, reasons };
  return { outcome: "released", released: true, reasons: [] };
}

/** Builds a receipt with its outcome derived. The only constructor. */
export function cleanupReceipt(input: CleanupReceiptInput): BackendCleanupReceipt {
  const { outcome, released, reasons } = deriveCleanup(input);
  return Object.freeze({
    version: CLEANUP_RECEIPT_VERSION,
    backend: input.backend,
    session: input.session,
    computeUnit: input.session?.computeUnit ?? null,
    outcome,
    released,
    requestedAt: input.requestedAt,
    completedAt: input.completedAt,
    jsStateCleared: input.jsStateCleared,
    native: input.native,
    cancellation: input.cancellation ?? "none",
    reasons: Object.freeze(reasons),
    details: Object.freeze({ ...(input.details ?? {}) }),
  });
}

/**
 * A teardown nobody could even attempt, as a report rather than an exception.
 *
 * Used where the bridge is absent: a default build has no Qualcomm module, so
 * there is no one to ask. The honest answer is "unconfirmed", which is what
 * this produces — not "released", which a `return` from a no-op wrapper would
 * have meant.
 */
export function unattemptedTeardown(reason: string): NativeTeardownReport {
  return {
    attempted: false,
    proof: "none",
    ownershipEmpty: null,
    steps: [],
    errorCode: null,
    errorMessage: reason,
    details: {},
  };
}

// ── Staleness and authorization ──────────────────────────────────────────

/**
 * Whether this receipt is about that exact session.
 *
 * The serial settles it; the rest is checked anyway because a receipt that
 * matched a serial while disagreeing about the model or the compute unit would
 * mean the issuer and the engine disagree about what was loaded, and that is
 * not a state to resolve in favour of either.
 */
export function receiptAppliesToSession(
  receipt: BackendCleanupReceipt,
  session: LoadedSessionIdentity,
): boolean {
  const s = receipt.session;
  return (
    s !== null &&
    s.serial === session.serial &&
    s.backend === session.backend &&
    s.modelId === session.modelId &&
    s.installationKey === session.installationKey &&
    s.filePath === session.filePath &&
    s.computeUnit === session.computeUnit &&
    s.loadFingerprint === session.loadFingerprint
  );
}

export interface CleanupAuthorization {
  authorized: boolean;
  reason: string;
  /** The receipt this answer was read from, for diagnostics. */
  receipt: BackendCleanupReceipt | null;
}

/**
 * Whether cleanup authorizes opening the NEXT session.
 *
 * Pure, and deliberately the only gate: a future fallback executor calls this
 * and nothing else, so there is one place to read and one place to change if an
 * explicit unsafe override is ever defined. No such override exists, and none
 * is added here.
 *
 * @param receipt  The receipt for the session that had to be torn down.
 * @param required The session that had to be released. Null means the caller
 *                 believes none was created — which this cannot confirm, so it
 *                 refuses rather than assuming an empty start.
 * @param live     What the engine reports loaded RIGHT NOW. Anything non-null
 *                 refuses, whatever the receipt says: a live session is a fact
 *                 about the present and a receipt is a claim about the past.
 */
export function cleanupAuthorization(
  receipt: BackendCleanupReceipt | null,
  required: LoadedSessionIdentity | null,
  live: LoadedSessionIdentity | null,
): CleanupAuthorization {
  if (live) {
    return {
      authorized: false,
      reason: `A session is still loaded (serial ${live.serial}, ${live.backend}/${live.computeUnit}).`,
      receipt,
    };
  }
  if (!required) {
    return {
      authorized: false,
      reason:
        "No session was named as requiring release, so there is nothing a " +
        "receipt could attest. A pre-load refusal must prove no session was created.",
      receipt,
    };
  }
  if (!receipt) {
    return { authorized: false, reason: "No cleanup receipt was produced for that session.", receipt };
  }
  if (!receiptAppliesToSession(receipt, required)) {
    return {
      authorized: false,
      reason:
        `Receipt is for a different session (receipt serial ` +
        `${receipt.session?.serial ?? "none"}, required ${required.serial}).`,
      receipt,
    };
  }
  if (receipt.cancellation === "cancelled") {
    return {
      authorized: false,
      reason: "The run was cancelled; cleanup is not permission to continue.",
      receipt,
    };
  }
  if (!receipt.released) {
    return {
      authorized: false,
      reason: `Cleanup ${receipt.outcome}: ${receipt.reasons.join(" ")}`.trim(),
      receipt,
    };
  }
  return { authorized: true, reason: "Native teardown reported release of that exact session.", receipt };
}

// ── Native parsing ───────────────────────────────────────────────────────

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * The native map as a report, declining anything it cannot read.
 *
 * A malformed or partial map becomes an UNCONFIRMED report rather than a
 * thrown error or a generous default: a bridge whose shape we cannot parse has
 * told us nothing about the allocation, and that is exactly `ownershipEmpty:
 * null`. The one field read strictly is `ownershipEmpty` — only a real boolean
 * `true` is `true`.
 */
export function parseNativeTeardown(value: unknown): NativeTeardownReport {
  if (!value || typeof value !== "object") {
    return unattemptedTeardown("The native teardown returned no readable result.");
  }
  const raw = value as Record<string, unknown>;
  const steps: NativeTeardownStep[] = Array.isArray(raw.steps)
    ? raw.steps.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const s = entry as Record<string, unknown>;
        const step = str(s.step);
        return step ? [{ step, ok: s.ok === true, detail: str(s.detail) }] : [];
      })
    : [];
  const details: Record<string, string | number | boolean> = {};
  if (raw.details && typeof raw.details === "object") {
    for (const [key, v] of Object.entries(raw.details as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") details[key] = v;
    }
  }
  const proof: CleanupProof =
    raw.proof === "native-ownership" || raw.proof === "runtime-release" ? raw.proof : "none";
  return {
    attempted: raw.attempted === true,
    proof,
    ownershipEmpty:
      raw.ownershipEmpty === true ? true : raw.ownershipEmpty === false ? false : null,
    steps,
    errorCode: str(raw.errorCode),
    errorMessage: str(raw.errorMessage),
    details,
  };
}

// ── Diagnostics helpers ──────────────────────────────────────────────────

export const CLEANUP_OUTCOME_LABELS: Record<CleanupOutcome, string> = {
  released: "Released — native teardown confirmed",
  failed: "Failed — native teardown reported an error",
  unconfirmed: "Unconfirmed — release could not be proved",
  "nothing-loaded": "Nothing was loaded (not proof of an earlier release)",
};

export const CLEANUP_PROOF_LABELS: Record<CleanupProof, string> = {
  "native-ownership": "native module reported its session slot empty",
  "runtime-release": "runtime's own release call resolved (no ownership query exists)",
  none: "no attestation",
};

/** A session in one line, for a report. Identity only; no judgement. */
export function describeSession(session: LoadedSessionIdentity | null): string {
  if (!session) return "none";
  return [
    `serial ${session.serial}`,
    session.backend,
    session.computeUnit,
    session.modelId ?? "no registry row",
    session.filePath,
  ].join(" · ");
}
