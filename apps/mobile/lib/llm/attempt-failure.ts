/**
 * How a generation attempt's failure gets a CLASS, without reading its message.
 *
 * Pure. No I/O, no runtime, no state.
 *
 * `docs/model-execution-planner.md` → *Eligible failures and stop conditions*
 * is explicit about the one thing this module exists to prevent: "Failure
 * classes must come from typed backend results with original reason/native
 * code, not error-message regexes." A regex over `err.message` is a classifier
 * whose answer changes when a runtime rewords a string — and the answer it
 * produces decides whether Vesta tears down a session and loads another
 * multi-gigabyte model.
 *
 * So a failure is classified if and only if the thrower SAID what it was. The
 * carrier is {@link AttemptFailureError}, which holds the class, the original
 * reason verbatim and the native code where there is one. Anything else — a
 * plain `Error`, a string, a rejected promise with no value — classifies as
 * `unknown`, which the contract makes terminal.
 *
 * ## What that means for a release build today
 *
 * Nothing in the three lanes throws one yet. `qnn-backend`, the GenieX
 * llama.cpp backend and llama.rn all reject with plain `Error`s, so in a
 * release build every real generation failure currently reaches `unknown` and
 * is terminal — no cleanup, no consent, no fallback. That is deliberate and it
 * is the safe direction: the alternative was to guess from the text. Teaching
 * each lane to reject with an `AttemptFailureError` carrying its own native
 * code is the next piece of work, and it is a change inside that lane rather
 * than a change to this decision.
 *
 * The dev failure-injection seam (`fallback-failure-injection.ts`) throws a
 * real `AttemptFailureError`, which is what makes the path physically testable
 * before any lane is taught to classify itself.
 */

import type { AttemptFailure, FallbackFailureClass } from "../models/fallback-execution-contract";

/**
 * The brand, checked instead of `instanceof`.
 *
 * `instanceof` is correct within one bundle and quietly false across two copies
 * of a module — a shape this project can actually reach, because the native
 * bridges and the Jest module registry each have their own instance graph. A
 * literal property is the same answer in both.
 */
const BRAND = "vesta.attempt-failure.v1";

/**
 * A failure that declares its own class.
 *
 * Thrown by whatever OBSERVED the failure, which is the only layer that knows:
 * a backend that got `LOAD_ERROR` from Kotlin, or the dev injection seam. It
 * is never constructed by a reader of someone else's error.
 */
export class AttemptFailureError extends Error {
  readonly brand = BRAND;
  readonly kind: FallbackFailureClass;
  /** The thrower's own words. Never paraphrased, never parsed. */
  readonly reason: string;
  readonly nativeCode?: string;

  constructor(kind: FallbackFailureClass, reason: string, nativeCode?: string) {
    super(reason);
    this.name = "AttemptFailureError";
    this.kind = kind;
    this.reason = reason;
    if (nativeCode !== undefined) this.nativeCode = nativeCode;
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
 * The class of a thrown value, with its original reason kept.
 *
 * `unknown` is not a failure to classify that someone should work around; it
 * is the honest answer about a value that said nothing, and the contract makes
 * it terminal. The message is still carried, because diagnostics has to be
 * able to print what actually happened even when nothing may be done about it.
 */
export function classifyAttemptFailure(err: unknown): AttemptFailure {
  if (isAttemptFailureError(err)) {
    return {
      kind: err.kind,
      reason: err.reason,
      ...(err.nativeCode !== undefined ? { nativeCode: err.nativeCode } : {}),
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
