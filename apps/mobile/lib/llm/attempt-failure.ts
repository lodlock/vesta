/**
 * How a generation attempt's failure gets a CLASS, without guessing.
 *
 * Pure. No I/O, no runtime, no state.
 *
 * `docs/model-execution-planner.md` → *Eligible failures and stop conditions*
 * is explicit about the one thing this module exists to prevent: "Failure
 * classes must come from typed backend results with original reason/native
 * code, not error-message regexes." A loose regex over `err.message` is a
 * classifier whose answer changes when a runtime rewords a string — and the
 * answer it produces decides whether LODNARB tears down a session and loads
 * another multi-gigabyte model.
 *
 * So a failure is classified if and only if the thrower SAID what it was. The
 * carrier is {@link AttemptFailureError}, which holds the class, the original
 * reason verbatim, the native code where there is one, and the evidence the
 * class was read from. Anything else — a plain `Error` nobody wrapped, a
 * string, a rejected promise with no value — classifies as `unknown`, which
 * the contract makes terminal.
 *
 * ## Who declares a class now
 *
 * All three lanes do, as of the real-failure classification work:
 *
 *   `qnn-backend`                  QAIRT load and generate
 *   `geniex-llamacpp-backend`      GenieX llama.cpp load, generate and reset
 *   `llm-engine`                   llama.rn load and completion, inline
 *
 * Each wraps what the runtime threw with {@link backendAttemptFailure}, which
 * reads the structured evidence (a React Native rejection code, or an exact
 * literal from a pinned runtime's own source) through
 * `./backend-failure-classification`. The rule lives there; this module is the
 * carrier and the reader.
 *
 * That is a change of REACHABILITY and nothing else. A real failure can now be
 * classified `eligible` — and eligibility is still only the first of three
 * gates: the executor also requires positively observed zero output and an
 * authoritative cleanup receipt for the exact failed session, in that order.
 *
 * The failure-injection seam (`fallback-failure-injection.ts`) throws a real
 * `AttemptFailureError` too, and marks it as injected, so an injected failure
 * can never be read as a real one.
 */

import {
  adapterRefusal,
  classifyBackendFailure,
  readNativeFailure,
  type BackendFailureClassification,
  type FailureEvidenceSource,
  type FailureOperation,
} from "./backend-failure-classification";
import type { AttemptFailure, FallbackFailureClass } from "../models/fallback-execution-contract";
import type { ModelBackendId } from "../models/types";

/**
 * The brand, checked instead of `instanceof`.
 *
 * `instanceof` is correct within one bundle and quietly false across two copies
 * of a module — a shape this project can actually reach, because the native
 * bridges and the Jest module registry each have their own instance graph. A
 * literal property is the same answer in both.
 */
const BRAND = "lodnarb.attempt-failure.v1";

/**
 * Why a failure has the class it has. Diagnostics only.
 *
 * Nothing in the contract or the executor's sequencing reads a field of this:
 * eligibility is decided from `kind` and the observed output state, exactly as
 * before. This exists so a reader of *Last fallback execution* can tell a code
 * that was recognised and deliberately left terminal from one nothing
 * recognised at all — two findings that produce the same `unknown` and need
 * completely different follow-up.
 */
export interface AttemptFailureEvidence {
  /** The lane that OBSERVED the failure. */
  backend: ModelBackendId;
  /** What it was doing. */
  operation: FailureOperation;
  source: FailureEvidenceSource;
  /** Whether a table row matched. False means nothing recognised it. */
  recognised: boolean;
  /** One sentence justifying the class, from the table or the refusal. */
  rationale: string;
}

/**
 * A failure that declares its own class.
 *
 * Thrown by whatever OBSERVED the failure, which is the only layer that knows:
 * a backend adapter holding a native rejection code, or the injection seam. It
 * is never constructed by a reader of someone else's error.
 */
export class AttemptFailureError extends Error {
  readonly brand = BRAND;
  readonly kind: FallbackFailureClass;
  /** The thrower's own words. Never paraphrased, never rewritten. */
  readonly reason: string;
  readonly nativeCode?: string;
  readonly evidence?: AttemptFailureEvidence;
  /**
   * The value the runtime actually threw, kept whole.
   *
   * llama.rn rejects with a bare string and the GenieX bridge rejects with an
   * `Error` carrying a `code`; a wrapper that kept only the message would
   * destroy the shape, which is itself evidence. Nothing renders it — the
   * provenance log copies `kind`, `reason`, `nativeCode` and `evidence` and
   * nothing else — so it is here for a debugger, not for a report.
   */
  readonly thrown?: unknown;
  /**
   * The native rejection code, mirrored where every other bridge reader looks.
   *
   * Several readers in this app take a native code off `err.code`, which is
   * where React Native puts it — `model-store` does it for a gated download,
   * and so does every wrapper in `lib/native`. A wrapper that moved the code to
   * a differently named field would silently break any such reader that ends up
   * behind a lane; the code is therefore carried under BOTH names, and
   * `nativeCode` stays the one the contract and the provenance log read.
   */
  readonly code?: string;

  constructor(
    kind: FallbackFailureClass,
    reason: string,
    nativeCode?: string,
    evidence?: AttemptFailureEvidence,
    thrown?: unknown,
  ) {
    super(reason);
    this.name = "AttemptFailureError";
    this.kind = kind;
    this.reason = reason;
    if (nativeCode !== undefined) {
      this.nativeCode = nativeCode;
      this.code = nativeCode;
    }
    if (evidence !== undefined) this.evidence = evidence;
    if (thrown !== undefined) this.thrown = thrown;
  }
}

/** Whether a thrown value classified itself. */
export function isAttemptFailureError(value: unknown): value is AttemptFailureError {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { brand?: unknown }).brand === BRAND &&
    typeof (value as { kind?: unknown }).kind === "string" &&
    typeof (value as { reason?: unknown }).reason === "string"
  );
}

/**
 * Whether a thrown value is a failure of a SESSION RESET rather than of a
 * generation.
 *
 * The two GenieX lanes reset the shared session from inside `generate`, so a
 * reset failure travels out through the generation's own `catch`. That catch
 * marks the shared scope dirty, and it must not overwrite the reset's more
 * precise reason with "the previous generation failed part-way through" — the
 * generation never ran. Asked of the evidence the thrower attached, never
 * guessed from the message.
 */
export function isSessionResetFailure(value: unknown): boolean {
  return (
    isAttemptFailureError(value) && value.evidence?.operation === "session-reset"
  );
}

/** An {@link AttemptFailure} with the provenance of its class beside it. */
export interface ClassifiedAttemptFailure extends AttemptFailure {
  evidence?: AttemptFailureEvidence;
}

/**
 * The class of a thrown value, with its original reason kept.
 *
 * `unknown` is not a failure to classify that someone should work around; it
 * is the honest answer about a value that said nothing, and the contract makes
 * it terminal. The message is still carried, because diagnostics has to be
 * able to print what actually happened even when nothing may be done about it.
 */
export function classifyAttemptFailure(err: unknown): ClassifiedAttemptFailure {
  if (isAttemptFailureError(err)) {
    return {
      kind: err.kind,
      reason: err.reason,
      ...(err.nativeCode !== undefined ? { nativeCode: err.nativeCode } : {}),
      ...(err.evidence !== undefined ? { evidence: err.evidence } : {}),
    };
  }
  const reason = err instanceof Error ? err.message : String(err);
  return {
    kind: "unknown",
    reason:
      `${reason} [unclassified: the lane did not declare a failure class, so ` +
      `this is terminal — no fallback is considered]`,
  };
}

/**
 * Wrap what a runtime threw into a failure that declares its own class.
 *
 * Called by a backend adapter in its own `catch`, which is the only place that
 * knows both the lane and the operation. Three properties it is built to have:
 *
 * - **Idempotent.** A value that already declares a class is returned
 *   unchanged, so a backend throwing through `llm-engine`'s own wrapper is
 *   classified once, by the layer that saw the native error, and never
 *   re-decided by a layer above it.
 * - **Message-preserving.** `message` and `reason` are the runtime's own
 *   sentence, verbatim. `model-store` renders an activation failure through
 *   `describeGenieXFailure`, which reads `rc=` out of that message, and
 *   `npu-errors`' context predicates read it too — wrapping must not move a
 *   single character of it.
 * - **Non-throwing.** It is called from a `catch`; a classifier that threw
 *   would replace a reportable failure with an unreportable one.
 */
export function backendAttemptFailure(
  err: unknown,
  context: { backend: ModelBackendId; operation: FailureOperation },
): AttemptFailureError {
  if (isAttemptFailureError(err)) return err;
  const evidence = readNativeFailure(err, context);
  const classification = classifyBackendFailure(evidence);
  return attemptFailureFrom(err, evidence.message, evidence, classification);
}

/**
 * The same wrapping for a refusal the adapter itself threw.
 *
 * A pre-flight refusal — "this bundle is not supported on this device", "no
 * model is loaded" — never reached the runtime, so there is no native code to
 * read and the evidence is that we wrote the throw. The caller states the
 * class, because the caller is the rule.
 */
export function adapterAttemptFailure(
  err: unknown,
  context: { backend: ModelBackendId; operation: FailureOperation },
  kind: FallbackFailureClass,
  rationale: string,
): AttemptFailureError {
  if (isAttemptFailureError(err)) return err;
  const evidence = readNativeFailure(err, context);
  return attemptFailureFrom(
    err,
    evidence.message,
    evidence,
    adapterRefusal(kind, rationale),
  );
}

function attemptFailureFrom(
  err: unknown,
  message: string,
  evidence: { backend: ModelBackendId; operation: FailureOperation },
  classification: BackendFailureClassification,
): AttemptFailureError {
  return new AttemptFailureError(
    classification.kind,
    message,
    classification.nativeCode ?? undefined,
    {
      backend: evidence.backend,
      operation: evidence.operation,
      source: classification.source,
      recognised: classification.recognised,
      rationale: classification.rationale,
    },
    err,
  );
}
