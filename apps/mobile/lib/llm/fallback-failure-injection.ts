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
 * Plus four EVIDENCE cases (real classifier input) and two STALL cases (the
 * fallback attempt goes silent, so the real 180 s stall-recovery prompt opens),
 * each described where it is declared below.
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

import { AttemptFailureError, backendAttemptFailure } from "./attempt-failure";
import type { FailureOperation } from "./backend-failure-classification";
import type { ModelBackendId } from "../models/types";
import type { FallbackExecutorPorts } from "./fallback-executor";
import {
  clearPrimedSyntheticLaneStall,
  primeSyntheticLaneStall,
  syntheticStallProvenance,
  type SyntheticStallMode,
  type SyntheticStallProvenance,
} from "./synthetic-lane-stall";

/**
 * The four SHAPE cases, which exercise the executor's own sequencing.
 *
 * Each one exists because it reaches a decision the others cannot, and none of
 * them says anything about classification: they all arrive pre-classified as
 * an eligible generation failure, which is the input the sequencing needs.
 */
const SHAPE_CASES = [
  "fail-before-output",
  "fail-after-output",
  "cleanup-unconfirmed",
  "cancel-before-fallback",
] as const;

/**
 * The four EVIDENCE cases, which exercise the real classifier.
 *
 * These were added with real-failure classification, and they are a different
 * kind of fixture from the four above. Each one synthesizes the exact VALUE a
 * real backend throws — a React Native rejection carrying its `code`, or the
 * bare string llama.rn's JSI layer rejects with — and then hands it to
 * {@link backendAttemptFailure}, which is the SAME function the three backend
 * adapters call in their own `catch`. Nothing here decides a class, declares
 * one, or carries a table of its own: delete
 * `backend-failure-classification.ts` and these fixtures stop working, which
 * is the property that makes them worth having.
 *
 * What they therefore prove on a device, with no model touched: that a real
 * native code reaches the executor as the class the table says, that the class
 * reaches the contract, and that the contract's answer reaches the screen.
 * What they do NOT prove is the one hop above them — that the backend's own
 * `catch` is wired to the classifier — because this decorator sits above the
 * backends. That hop is covered by the deterministic tests, which drive the
 * real adapters.
 *
 * Their failure REASON is the runtime's own sentence, verbatim and unmarked,
 * because a fixture whose message was decorated would be a fixture the
 * classifier reads differently from the real thing. "This was injected" is
 * carried where it already was: {@link ConsumedFallbackInjection}, which is
 * run-attributed and printed in full by Diagnostics → *Last fallback
 * execution*.
 */
const EVIDENCE_CASES = [
  "native-qairt-generate-failed",
  "native-qairt-prompt-too-long",
  "native-llama-context-full",
  "native-unrecognised-code",
] as const;

/**
 * The two STALL cases, which exercise the zero-output stall recovery.
 *
 * Each fails the primary exactly as `fail-before-output` does, so the run goes
 * through cleanup, planning, consent, the fresh checks and the fallback load
 * unchanged — and then the FALLBACK attempt's generation is dispatched to the
 * synthetic zero-output lane (`./synthetic-lane-stall`) instead of the loaded
 * lane: it is a real, outstanding engine generation that emits nothing, so the
 * executor's own 180 s detector opens the real A/B/C/D prompt. Only the
 * fallback attempt is stalled: the primary never reaches a lane, and a hop the
 * user authorizes with C generates on a real lane.
 *
 *   stall-fallback-before-output   a Stop the engine accepts settles the call,
 *                                  as a real lane settles a cancelled one. The
 *                                  case for A, B, C and D.
 *   stall-fallback-never-settles   a Stop is recorded and ignored, so the 30 s
 *                                  settle grace runs out and the runtime is
 *                                  BLOCKED. Restarting the app is the only way
 *                                  out — exactly the state it reproduces.
 *
 * A hidden release test seam: armed exactly like every other case (typed
 * input only, in every build), but offered by the slash picker only in a
 * `__DEV__` bundle — see `lib/chat/slash-commands.ts`. Nothing here reads the
 * build type.
 */
const STALL_CASES = [
  "stall-fallback-before-output",
  "stall-fallback-never-settles",
] as const;

export const FALLBACK_INJECTION_CASES = [
  ...SHAPE_CASES,
  ...EVIDENCE_CASES,
  ...STALL_CASES,
] as const;
export type FallbackInjectionCase = typeof FALLBACK_INJECTION_CASES[number];
export type FallbackInjectionShapeCase = typeof SHAPE_CASES[number];
export type FallbackInjectionEvidenceCase = typeof EVIDENCE_CASES[number];
export type FallbackInjectionStallCase = typeof STALL_CASES[number];

const STALL_MODES: Record<FallbackInjectionStallCase, SyntheticStallMode> = {
  "stall-fallback-before-output": "settle-on-cancel",
  "stall-fallback-never-settles": "never-settle",
};

/** Whether a case stalls the fallback attempt rather than only failing the primary. */
export function isStallInjectionCase(
  injected: FallbackInjectionCase,
): injected is FallbackInjectionStallCase {
  return injected in STALL_MODES;
}

/** A synthesized native throw, in the shape its own runtime produces. */
interface EvidenceFixture {
  backend: ModelBackendId;
  operation: FailureOperation;
  /** Exactly what the runtime would have thrown. Built fresh per use. */
  thrown: () => unknown;
  /** What this fixture is for, in one line. Shown by the slash-command picker. */
  description: string;
}

/**
 * A React Native promise rejection, as JavaScript receives one.
 *
 * `promise.reject(code, message, throwable)` reaches JS as an `Error` whose
 * `message` is the second argument and whose `code` is the first. Reproduced
 * here rather than described, so a fixture is wrong in exactly the way a real
 * rejection would be if the bridge ever changed shape.
 */
function bridgeRejection(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

const EVIDENCE_FIXTURES: Record<FallbackInjectionEvidenceCase, EvidenceFixture> = {
  // The one that should RECOVER. `NPU_GENERATE_FAILED` with a message that is
  // neither of the SDK's two context sentences is a real generation failure,
  // classified `generation-failed-before-output` — eligible, subject to the
  // zero-output and cleanup gates exactly as before.
  "native-qairt-generate-failed": {
    backend: "qualcomm_npu",
    operation: "generate",
    thrown: () =>
      bridgeRejection("NPU_GENERATE_FAILED", "LLM generate failed: Text generation failed"),
    description: "real QAIRT generate code → eligible, should reach a fallback",
  },
  // The same code, refined by the SDK's own prefill-refusal sentence into a
  // deterministic request error. Proves the refinement is what decides, not
  // the code alone, and that a recognised failure can still be terminal.
  "native-qairt-prompt-too-long": {
    backend: "qualcomm_npu",
    operation: "generate",
    thrown: () =>
      bridgeRejection("NPU_GENERATE_FAILED", "LLM generate failed: Input prompt too long"),
    description: "same code, prefill refusal → request-invalid, terminal",
  },
  // The llama.rn SHAPE: a bare string, no code, no Error. Proves the lane
  // whose runtime carries no code is classified by exact literal, and that a
  // thrown string survives the whole path.
  "native-llama-context-full": {
    backend: "llama_cpp",
    operation: "generate",
    thrown: () => "Context is full",
    description: "llama.rn bare-string reject → request-invalid, terminal",
  },
  // A code with no table row. The honest answer is `unknown`, and the report
  // must say `unrecognised` rather than leaving it indistinguishable from a
  // code that was recognised and deliberately refused.
  "native-unrecognised-code": {
    backend: "qualcomm_npu",
    operation: "generate",
    thrown: () =>
      bridgeRejection("NPU_SOMETHING_THIS_BUILD_HAS_NEVER_SEEN", "a code with no table row"),
    description: "unknown native code → unrecognised, terminal",
  },
};

/** What each evidence fixture is for. Read by the slash-command picker. */
export function fallbackInjectionDescription(
  injected: FallbackInjectionCase,
): string | null {
  return injected in EVIDENCE_FIXTURES
    ? EVIDENCE_FIXTURES[injected as FallbackInjectionEvidenceCase].description
    : null;
}

/** Whether a case synthesizes native evidence rather than a sequencing shape. */
export function isEvidenceInjectionCase(
  injected: FallbackInjectionCase,
): injected is FallbackInjectionEvidenceCase {
  return injected in EVIDENCE_FIXTURES;
}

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
  /**
   * For a stall case: what became of the synthetic fallback-attempt call —
   * whether it was dispatched, which Stops reached it, and whether it settled.
   * Null for every other case, and null for a stall case consumed as
   * {@link notApplicable}: no call was primed, so there is nothing to describe.
   */
  syntheticStall: SyntheticStallProvenance | null;
  /**
   * Set when the run consumed the one-shot WITHOUT applying it, and why.
   *
   * The injection fails the PRIMARY's generation. A primary the execution
   * pipeline skipped before execution (`primaryUnavailable`) never generates,
   * and the executor says so through `notePrimarySkipped` — so the case is
   * spent as not applicable rather than left armed for a later turn or fired
   * at the fallback's generation. Nothing was synthesized for that run: no
   * failure, no stall, no attempt number. Null when the injection applied, or
   * has not yet reached the primary.
   */
  notApplicable: { reason: FallbackInjectionNotApplicableReason; at: number } | null;
}

/** Why a consumed injection did not apply. One reason today, named for what happened. */
export type FallbackInjectionNotApplicableReason = "primary-skipped-before-execution";

/** Whether a consumed injection actually reached the primary — false when it was spent as not applicable. */
export function injectionApplied(consumed: { notApplicable?: unknown } | null): boolean {
  return consumed !== null && !consumed.notApplicable;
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
 *
 * Execution-stage aware: the case is applied to the primary's generation, and
 * a run whose primary was skipped before execution has none. The executor's
 * `notePrimarySkipped` notice — not the ordinal of a `generate` call — is what
 * tells the two apart; on it the one-shot is recorded as not applicable and
 * every port passes through, so the fallback runs as it would unarmed.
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
  const stallCase = isStallInjectionCase(injected.case) ? injected.case : null;
  const record: ConsumedFallbackInjection = {
    case: injected.case,
    at: Date.now(),
    runId: null,
    syntheticStall: stallCase
      ? syntheticStallProvenance(stallCase, STALL_MODES[stallCase])
      : null,
    notApplicable: null,
  };
  consumed = record;

  let primaryAttempted = false;
  // Set only by the executor's own notice that the primary was skipped before
  // execution. From then on every port passes straight through: there is no
  // primary generation for the case to fail, and the generation that does run
  // is a fallback's, which must not be mistaken for the primary's merely
  // because it is the run's first `generate`.
  let primarySkipped = false;
  let fallbackStallPrimed = false;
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
    notePrimarySkipped: (skip) => {
      // A notice after a real primary generation would contradict the
      // executor's sequencing; the record keeps what actually happened.
      if (!primaryAttempted && !primarySkipped) {
        primarySkipped = true;
        record.notApplicable = { reason: "primary-skipped-before-execution", at: Date.now() };
        // Nothing will be primed, so nothing may claim a synthetic attempt.
        record.syntheticStall = null;
      }
      ports.notePrimarySkipped?.(skip);
    },
    generate: async (messages, options, onToken) => {
      if (primarySkipped) return ports.generate(messages, options, onToken);
      if (primaryAttempted) {
        // The run's NEXT generation after the failed primary is its fallback
        // attempt, and only that one is stalled: the prime is taken by the
        // engine inside this same synchronous call and dropped right after it,
        // so a recovery hop's generation — or anything else — runs for real.
        if (record.syntheticStall && !fallbackStallPrimed) {
          fallbackStallPrimed = true;
          primeSyntheticLaneStall(record.syntheticStall);
          try {
            return ports.generate(messages, options, onToken);
          } finally {
            clearPrimedSyntheticLaneStall();
          }
        }
        return ports.generate(messages, options, onToken);
      }
      primaryAttempted = true;
      if (injected.case === "fail-after-output") {
        // A real token, through the real observer, so the output state is
        // established the same way a real partial stream establishes it.
        onToken?.("…");
      }
      if (injected.case === "cancel-before-fallback") cancelAfterPrimary = true;
      if (isEvidenceInjectionCase(injected.case)) {
        // The PRODUCTION classification entry point, over a synthesized native
        // value. Nothing is asserted about the class here — whatever the table
        // says is what the executor gets, so a table edit changes this fixture
        // and a fixture can never disagree with the table.
        const fixture = EVIDENCE_FIXTURES[injected.case];
        throw backendAttemptFailure(fixture.thrown(), {
          backend: fixture.backend,
          operation: fixture.operation,
        });
      }
      throw new AttemptFailureError(
        "generation-failed-before-output",
        stallCase
          ? `Injected ${injected.case}: the primary failed before output (test failure ` +
            "injection; no real backend error occurred), and the fallback attempt's " +
            "generation will be held with zero output by the synthetic stall seam."
          : `Injected ${injected.case} (test failure injection; no real backend error occurred).`,
        "LODNARB_INJECTED_FAILURE",
        {
          // The lane the session is actually on, read rather than assumed: the
          // four shape cases say nothing about which backend they stand in for,
          // and naming one that is not loaded would put a false lane in the
          // provenance. Null-safe — a run with no session stops before this
          // matters, and the executor records no primary identity for it.
          backend: ports.loadedSession()?.backend ?? "llama_cpp",
          operation: "generate",
          source: "injected",
          recognised: true,
          rationale:
            "Synthesized by the test seam as an eligible zero-output generation " +
            "failure. No native error occurred and no classification table was " +
            "consulted; every fallback rule downstream ran unchanged.",
        },
      );
    },
    cleanup: async (required) => {
      if (injected.case !== "cleanup-unconfirmed" || primarySkipped) return ports.cleanup(required);
      // No teardown is attempted and no receipt exists. The live session is
      // read honestly — it is still loaded, because nothing released it.
      return { receipt: null, live: ports.loadedSession() };
    },
    cancelled: () => cancelAfterPrimary || ports.cancelled(),
  };
}
