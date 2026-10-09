/**
 * The test seam that makes the fallback path physically testable without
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
 * the executor contains no injection logic, no build flag and no test hook at
 * all — the thing being tested on device is the same code path a real backend
 * failure takes. A reader of `fallback-executor.ts` cannot find an
 * `if (injected)` in it, because there is none.
 *
 * ## Availability: every build, including a release APK
 *
 * This used to refuse unless `__DEV__`, which made the seam unusable in the
 * only environment the fallback path is actually validated in — a release APK
 * is where QAIRT, GenieX, native teardown and model switching behave as they
 * ship. Requiring Metro in order to arm an injected failure meant the release
 * build's fallback path was never exercised end to end.
 *
 * What replaces the build gate is a gate on WHERE the arm came from, which is
 * the property that was actually wanted:
 *
 *   - the slot starts `null` in every build and nothing arms it implicitly;
 *   - it is process-local and never persisted, so a restart is always disarmed;
 *   - the only accepted origin is {@link FallbackInjectionOrigin}
 *     `"user-typed-input"` — text a person typed into the chat composer. Model
 *     output, tool output, restored history and imported conversation content
 *     are `"replayed-content"` and are refused HERE, at the mutation, rather
 *     than trusted not to reach it;
 *   - it is one-shot, and what it injects is only the failure shapes above. No
 *     fallback RULE is relaxed: eligibility, cleanup authorization, consent and
 *     the fresh checks all run exactly as they do for a real failure.
 *
 * There is no Settings control and no "break model" button; the chat command in
 * `lib/llm/fallback-inject-command.ts` is the one way in. An armed slot, and
 * the last injection a run actually consumed, are both reported by
 * Diagnostics → *Last fallback execution*, so an injected failure can never be
 * read as a real one.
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

/**
 * Where an arm request came from. Declared by the caller, checked here.
 *
 * `"user-typed-input"` means a person typed the text into the chat composer in
 * this process, in this session. Everything else — a model's own output, a tool
 * result, a message replayed out of SQLite, an imported conversation — is
 * `"replayed-content"`, which cannot arm anything. The union has two members on
 * purpose: a future caller that wants to pass content it did not watch a person
 * type has to write down the word that refuses.
 */
export type FallbackInjectionOrigin = "user-typed-input" | "replayed-content";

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

/** What a run actually consumed, kept after the one-shot has disarmed itself. */
export interface ConsumedFallbackInjection {
  case: FallbackInjectionCase;
  /** Epoch ms at which the decorator picked the case up. */
  at: number;
  /**
   * The executor run that consumed it, by the id that run filed under.
   *
   * Without it, "this run's failure was injected" was a claim about the
   * PROCESS, printed beside a record describing whichever run finished last.
   * After an injected fallback followed by two ordinary turns, Diagnostics said
   * both "the primary failure was injected: fail-before-output" and "no
   * fallback attempted — the primary answered", which cannot both describe one
   * run. The id is what lets the report say which of the two it is looking at.
   *
   * Null when the decorator was applied but the run never minted an id — it
   * cannot be guessed, and a wrong id would be worse than none.
   */
  runId: string | null;
}

let armed: FallbackInjection | null = null;
// Process-local, like `lastFallbackExecution`: it describes something that
// happened in THIS process, and a persisted copy would outlive the run it
// describes and start labelling honest failures as injected.
let consumed: ConsumedFallbackInjection | null = null;

export function fallbackFailureInjection(): FallbackInjection | null {
  return armed;
}

/**
 * The last injection a generation actually consumed in this process, or null.
 *
 * Separate from {@link fallbackFailureInjection} because the slot disarms the
 * instant the decorator picks it up: by the time anyone reads diagnostics for
 * the run it caused, nothing is armed any more. Without this, the one report
 * that matters most would describe a synthetic failure in exactly the words it
 * uses for a real one.
 */
export function lastConsumedFallbackInjection(): ConsumedFallbackInjection | null {
  return consumed;
}

/**
 * Arm one case, or disarm with null.
 *
 * Returns what it did, because the caller is a chat command that has to print
 * something — and because a refusal must be visible rather than looking like a
 * successful arm that then did nothing.
 */
export function armFallbackFailureInjection(
  injected: FallbackInjectionCase | null,
  origin: FallbackInjectionOrigin,
): { armed: FallbackInjectionCase | null; refused: string | null } {
  if (origin !== "user-typed-input") {
    return {
      armed: null,
      refused:
        "Failure injection can only be armed from text typed into the chat composer, " +
        "never from model output, tool output or stored conversation content.",
    };
  }
  armed = injected ? { case: injected, oneShot: true } : null;
  return { armed: injected, refused: null };
}

/** Tests only. Clears both the armed slot and the consumed record. */
export function __resetFallbackInjectionForTests(): void {
  armed = null;
  consumed = null;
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
  // the first never reached the generate call. Recorded in the same breath, so
  // the disarm cannot lose the fact that this run was synthetic.
  armed = null;
  const record: ConsumedFallbackInjection = {
    case: injected.case,
    at: Date.now(),
    runId: null,
  };
  consumed = record;

  let primaryAttempted = false;
  let cancelAfterPrimary = false;

  return {
    ...ports,
    // Not decoration for its own sake: this is the ONE point at which the
    // decorator and the run it is about share a value. The executor mints its
    // id once, at the top of the run, before any attempt — so stamping the
    // consumed record here ties the injection to that exact run and to no
    // other. The id itself is the executor's; nothing here invents one.
    newRunId: () => {
      const id = ports.newRunId();
      record.runId = id;
      return id;
    },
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
        `Injected ${injected.case} (test failure injection; no real backend error occurred).`,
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
