// Native teardown reports as the native layer actually shapes them, for the
// tests that mock `npuUnload`.
//
// Shared rather than re-literalled per suite so a mock cannot accidentally
// describe a teardown the native module could never produce — a report with
// `ownershipEmpty: true` beside an `errorCode`, say, which would let a suite
// assert a release that the real `deriveCleanup` refuses.

import type { NativeTeardownReport } from "../cleanup-receipt";

/** The GenieX module's own answer after a clean destroy/close. */
export function releasedTeardown(
  details: Record<string, string | number | boolean> = {},
): NativeTeardownReport {
  return {
    attempted: true,
    proof: "native-ownership",
    ownershipEmpty: true,
    steps: [
      { step: "cancel-and-join-generation", ok: true, detail: null },
      { step: "destroy-and-close-llm", ok: true, detail: null },
    ],
    errorCode: null,
    errorMessage: null,
    details: { hadSession: true, ...details },
  };
}

/**
 * A destroy that failed. The wrapper is retained natively, so the slot is NOT
 * empty — which is the whole shape of the bug: the old module logged this and
 * reported an empty slot anyway.
 */
export function failedTeardown(
  message = "QairtLlm::destroy returned 14",
): NativeTeardownReport {
  return {
    attempted: true,
    proof: "native-ownership",
    ownershipEmpty: false,
    steps: [
      { step: "cancel-and-join-generation", ok: true, detail: null },
      { step: "destroy-and-close-llm", ok: false, detail: message },
    ],
    errorCode: "NPU_DESTROY_FAILED",
    errorMessage: message,
    details: { hadSession: true },
  };
}

/**
 * A teardown that reported no error and could not answer for its slot.
 *
 * The honest reading of a bridge whose map could not be parsed, or a module
 * that was never asked. Neither a failure nor a release.
 */
export function unprovenTeardown(): NativeTeardownReport {
  return {
    attempted: true,
    proof: "none",
    ownershipEmpty: null,
    steps: [],
    errorCode: null,
    errorMessage: null,
    details: {},
  };
}
