/**
 * The DEV-only seam that makes the fallback path physically testable without
 * breaking a real model installation.
 *
 * Four cases, chosen because each exercises a decision the others cannot reach:
 *
 *   fail-before-output    an ELIGIBLE zero-output generation failure. The
 *                         success path: cleanup, consent, fresh checks, one
 *                         fallback attempt.
 *   fail-after-output     one token, then the same failure class. Output is
 *                         `partial`, so the contract forbids a fallback — the
 *                         rule that cannot be checked any other way, because a
 *                         real backend that fails mid-stream is not something
 *                         a tester can arrange.
 *   cleanup-unconfirmed   the eligible failure, and then NO teardown is
 *                         attempted and no receipt is produced. Deliberately
 *                         "skip the unload" rather than "fake a failed
 *                         receipt": the primary session stays loaded, which is
 *                         both the honest shape of an unconfirmed cleanup and
 *                         the shape that leaves the device usable when the test
 *                         ends.
 *   cancel-before-fallback  the eligible failure, then the run's cancellation
 *                         latch reads true at the next checkpoint.
 *
 * ## Why it is a decorator and not a branch in the executor
 *
 * The executor takes its I/O as ports. This module WRAPS a set of ports, so
 * the executor contains no injection logic, no dev flag and no test hook at
 * all — the thing being tested on device is the same code path a real backend
 * failure takes. A reader of `fallback-executor.ts` cannot find an `if
 * (injected)` in it, because there is none.
 *
 * ## Release behaviour
 *
 * `armFallbackFailureInjection` REFUSES unless `__DEV__`, so a release build
 * cannot be armed even by code that calls it. There is no user-facing control:
 * the only caller is the `__DEV__`-gated `/fallback-inject` chat command, which
 * sits beside the existing `/benchmark-prefill` and `/session-clear` commands
 * in chat-store. `applyFailureInjection` returns the ports UNCHANGED when
 * nothing is armed, so an unarmed build has no wrapper in the call path.
 */

import { AttemptFailureError } from "./attempt-failure";
import type { FallbackExecutorPorts } from "./fallback-executor";

export const FALLBACK_INJECTION_CASES = [
  "fail-before-output",
  "fail-after-output",
  "cleanup-unconfirmed",
  "cancel-before-fallback",
] as const;
export type FallbackInjectionCase = typeof FALLBACK_INJECTION_CASES[number];

export interface FallbackInjection {
  case: FallbackInjectionCase;
  /**
   * Consumed by the FIRST attempt only, then disarmed.
   *
   * One-shot on purpose: an injection that survived its own test would make
   * the fallback attempt fail too, and "the fallback also failed" is a
   * different test (the attempt limit) that must be asked for explicitly.
   */
  oneShot: true;
}

let armed: FallbackInjection | null = null;

export function fallbackFailureInjection(): FallbackInjection | null {
  return armed;
}

/**
 * Arm one case, or disarm with null. Refuses outside a dev build.
 *
 * Returns what it did, because the caller is a chat command that has to print
 * something — and because "refused in a release build" must be visible rather
 * than looking like a successful arm that then did nothing.
 */
export function armFallbackFailureInjection(
  injected: FallbackInjectionCase | null,
): { armed: FallbackInjectionCase | null; refused: string | null } {
  if (!__DEV__) {
    return { armed: null, refused: "Failure injection is available only in a development build." };
  }
  armed = injected ? { case: injected, oneShot: true } : null;
  return { armed: injected, refused: null };
}

/** Tests only. */
export function __resetFallbackInjectionForTests(): void {
  armed = null;
}

/**
 * The ports, decorated by whatever is armed — or exactly the ports given.
 *
 * Takes the slot reader as an argument so a test can drive the decorator
 * without arming a module global.
 */
export function applyFailureInjection(
  ports: FallbackExecutorPorts,
  read: () => FallbackInjection | null = fallbackFailureInjection,
): FallbackExecutorPorts {
  const injected = read();
  if (!injected) return ports;
  // Disarmed as soon as it is picked up, so a second turn is ordinary even if
  // the first never reached the generate call.
  armed = null;

  let primaryAttempted = false;
  let cancelAfterPrimary = false;

  return {
    ...ports,
    generate: async (messages, options, onToken) => {
      if (primaryAttempted) return ports.generate(messages, options, onToken);
      primaryAttempted = true;
      if (injected.case === "fail-after-output") {
        // A real token, through the real observer, so the output state is
        // established the same way a real partial stream establishes it.
        onToken?.("…");
      }
      if (injected.case === "cancel-before-fallback") cancelAfterPrimary = true;
      throw new AttemptFailureError(
        "generation-failed-before-output",
        `Injected ${injected.case} (development failure injection; no real backend error occurred).`,
        "VESTA_INJECTED_FAILURE",
      );
    },
    cleanup: async (required) => {
      if (injected.case !== "cleanup-unconfirmed") return ports.cleanup(required);
      // No teardown is attempted and no receipt exists. The live session is
      // read honestly — it is still loaded, because nothing released it.
      return { receipt: null, live: ports.loadedSession() };
    },
    cancelled: () => cancelAfterPrimary || ports.cancelled(),
  };
}
