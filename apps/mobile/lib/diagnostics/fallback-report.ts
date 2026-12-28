/**
 * "Last fallback execution", read-only.
 *
 * Pure: it takes the process-local {@link FallbackExecutionRecord} and renders
 * it. Nothing here releases, loads, probes, generates or decides — the
 * decisions were all taken by the contract during the run and are printed in
 * the words the contract used.
 *
 * The question this section answers is "what happened the last time a
 * generation failed, and why was there (or wasn't there) a fallback" — which
 * is not answerable from anywhere else on the screen: the run record names the
 * model that generated, the cleanup section names the last teardown, and
 * neither says whether a switch was proposed, confirmed, refused or attempted.
 *
 * Three distinctions it keeps, because collapsing any of them was the failure
 * mode in the sections this one is modelled on:
 *
 *   nothing recorded      no generation has gone through the executor in this
 *                         process. NOT the same as "no fallback was attempted".
 *   primary succeeded     a generation ran and did not need a fallback.
 *   blocked               a fallback was eligible and something refused it,
 *                         named by STAGE, so "cleanup unconfirmed" and "the
 *                         user declined" never read alike.
 */

import {
  lastFallbackExecution,
  type FallbackAttemptProvenance,
  type FallbackExecutionRecord,
  type FallbackFreshProvenance,
  type StallRecoveryIntervalProvenance,
} from "../llm/fallback-attempt-log";
import {
  STALL_CANCEL_SETTLE_GRACE_MS,
  describeStallInvalidation,
  stallRecoveryChoiceLabel,
} from "../llm/stall-recovery";
import { FALLBACK_LANE_LABELS } from "../models/fallback-profile";
import { describeSkippedCandidate } from "../llm/candidate-chain";
import type { FreshCheck } from "../models/fallback-execution-contract";
import {
  fallbackFailureInjection,
  lastConsumedFallbackInjection,
  type ConsumedFallbackInjection,
  type FallbackInjectionNotApplicableReason,
} from "../llm/fallback-failure-injection";
import type { SyntheticStallProvenance } from "../llm/synthetic-lane-stall";
import {
  consumedInjectionRelation,
  type ConsumedInjectionRelation,
} from "../llm/turn-failure";

/** Everything this section reads, so a test can supply it. */
export interface FallbackReportSnapshot {
  record: FallbackExecutionRecord | null;
  /** The armed injection case, when the test seam has been armed by hand. */
  injected: string | null;
  /**
   * The injection a run actually consumed in this process, if any.
   *
   * Reported separately from `injected` because the seam is one-shot: it
   * disarms the instant a run picks it up, so by the time anyone reads this
   * section for the run it caused, `injected` is already null. The seam works
   * in release builds, which is exactly where an un-marked synthetic failure
   * would be mistaken for a real backend fault — so the record outlives the
   * arm rather than vanishing with it.
   *
   * It carries the RUN it was consumed by, because the record above describes
   * the LAST run and the two are regularly not the same one: an injected
   * fallback followed by an ordinary turn left this section asserting both
   * "this run's primary failure was injected" and "no fallback attempted — the
   * primary answered". {@link consumedInjectionRelation} is the one place that
   * decides which of the three things is true, and both the headline and the
   * body ask it rather than each deciding for itself.
   */
  consumedInjection: ConsumedFallbackInjection | null;
}

export function gatherFallbackReport(): FallbackReportSnapshot {
  return {
    record: lastFallbackExecution(),
    injected: fallbackFailureInjection()?.case ?? null,
    consumedInjection: lastConsumedFallbackInjection(),
  };
}

/**
 * Whether the injection this process consumed is the one the RECORD describes.
 *
 * Re-exported rather than defined here: the chat's own deterministic failure
 * bubble asks the same question about the same two values, and two definitions
 * of this rule would let the thread and this screen disagree about whether a
 * failure was synthetic. The rule now lives beside the record it reads, in
 * lib/llm/turn-failure.ts, and this module keeps the name it has always
 * exported so its callers and tests are unaffected.
 */
export { consumedInjectionRelation, type ConsumedInjectionRelation };

const NOT_APPLICABLE_REASONS: Record<FallbackInjectionNotApplicableReason, string> = {
  "primary-skipped-before-execution": "primary was skipped before execution",
};

/**
 * Why a consumed injection did not apply, in words — or null when it applied.
 *
 * A case spent as not applicable synthesized NOTHING: no primary failure, no
 * fallback failure, no stall, no attempt. Every sentence below that would
 * otherwise say "injected" asks this first, so a real run that merely spent
 * the one-shot is never described as a synthetic one.
 */
function notApplicableReason(consumed: ConsumedFallbackInjection): string | null {
  return consumed.notApplicable ? NOT_APPLICABLE_REASONS[consumed.notApplicable.reason] : null;
}

/**
 * The one line a collapsed section shows, and whether it is a failure.
 *
 * `attention` is set from the STAGE, never from the rendered text: a closed
 * section is exactly where a blocked fallback would go unnoticed, and a
 * headline derived from prose can disagree with the body.
 */
export function fallbackHeadline(snapshot: FallbackReportSnapshot): {
  summary: string;
  attention: boolean;
} {
  const { record, injected, consumedInjection } = snapshot;
  // Both, when both apply: a tester who armed a second case after the first
  // fired needs to see that the run on screen was synthetic AND that the next
  // one will be too. What the second clause may CLAIM depends on whether the
  // consumed injection belongs to the run this headline is about.
  const relation = consumedInjectionRelation(snapshot);
  const notApplicable = consumedInjection ? notApplicableReason(consumedInjection) : null;
  const consumedClause =
    consumedInjection === null
      ? ""
      : notApplicable
        ? relation === "this-run"
          ? ` · injection NOT APPLICABLE: ${consumedInjection.case} (${notApplicable})`
          : ` · ${relation === "earlier-run" ? "an EARLIER" : "an unidentified"} run spent ` +
            `${consumedInjection.case} as not applicable`
        : relation === "this-run"
          ? ` · failure was injected: ${consumedInjection.case}`
          : relation === "earlier-run"
            ? ` · an EARLIER run consumed an injected ${consumedInjection.case}`
            : ` · an unidentified run consumed an injected ${consumedInjection.case}`;
  const armed = (injected ? ` · injection armed: ${injected}` : "") + consumedClause;
  if (!record) {
    return {
      summary: `no generation has run through the fallback executor in this process${armed}`,
      attention: false,
    };
  }
  const lane = (attempt: FallbackAttemptProvenance | null) =>
    attempt?.lane ? FALLBACK_LANE_LABELS[attempt.lane] : "lane not resolved";
  // A run with no `finishedAt` has not reached a terminal path. It is either
  // in flight or stranded, which this cannot tell apart and must not pretend
  // to — so it reports the STAGE, which is the fact that was missing when a
  // fallback loaded a model and then produced neither tokens nor a record.
  // `attention` stays false: an ordinary run is in this state for as long as
  // its generation takes, and the elapsed hold is Engine ownership's row.
  if (record.finishedAt === null) {
    return {
      summary: `fallback run in flight — stage: ${record.stage}${armed}`,
      attention: false,
    };
  }
  switch (record.stage) {
    case "primary-generating":
      // Terminal and still on the primary cursor: `finish` always overwrites
      // the cursor, so this is a record whose stage was never advanced.
      return {
        summary: `fallback run ended on the primary attempt${armed}`,
        attention: true,
      };
    case "primary-succeeded":
      return { summary: `no fallback attempted — the primary answered${armed}`, attention: false };
    case "fallback-succeeded":
      return {
        summary:
          `fallback succeeded${record.primary?.preparation ? (record.primary.preparation.attempted ? " (primary did not load)" : " (primary skipped, not attempted)") : ""}: ` +
          `${[record.primary, record.fallback, ...(record.further ?? [])].map(lane).join(" → ")}` +
          ` (${(record.further?.at(-1) ?? record.fallback)?.modelName ?? "unknown model"})${armed}`,
        attention: false,
      };
    case "consent":
      return {
        summary: record.consent?.granted === false
          ? `fallback declined by the user${armed}`
          : `fallback stopped at confirmation${armed}`,
        attention: true,
      };
    case "cleanup":
      return { summary: `fallback blocked: cleanup unconfirmed${armed}`, attention: true };
    case "ineligible":
      return {
        summary:
          `no fallback: ${record.primary?.failure?.kind ?? "unknown"} with output ` +
          `${record.primary?.output ?? "unknown"}${armed}`,
        attention: true,
      };
    case "no-target":
      return { summary: `no fallback: no eligible target${armed}`, attention: true };
    case "no-primary-identity":
      return { summary: `no fallback: the failed attempt had no exact identity${armed}`, attention: true };
    case "fresh-checks":
    case "transition-gate":
      return { summary: `fallback blocked: a fresh check refused it${armed}`, attention: true };
    case "fallback-load":
      return { summary: `fallback failed to load${armed}`, attention: true };
    case "fallback-generate":
      return {
        summary: record.primary?.preparation && !record.primary.preparation.attempted
          ? `fallback attempted and failed after the primary was skipped${armed}`
          : `fallback attempted and failed after primary failure${armed}`,
        attention: true,
      };
    // The three stall-recovery stages, and the distinction they keep: a run
    // that stopped here stopped because the USER decided, so the headline says
    // whose decision it was. `attention` is still true — a turn with no answer
    // is a finding whoever ended it — and the choice is named because "the
    // fallback stalled and the user stopped it" and "the fallback stalled and
    // LODNARB could not release the runtime" are different device reports.
    case "stall-recovery-prompt":
      return {
        summary:
          `fallback stalled with no output; ${stallChoiceClause(record)}${armed}`,
        attention: true,
      };
    case "stall-recovery-cleanup":
      return {
        summary: `fallback stalled; ${stallChoiceClause(record)} — teardown stage${armed}`,
        attention: true,
      };
    case "recovery-load":
      return {
        summary: `a user-authorized recovery hop failed to load${armed}`,
        attention: true,
      };
    case "recovery-generate":
      return {
        summary:
          `a user-authorized recovery hop was attempted and did not answer` +
          `${armed}`,
        attention: true,
      };
  }
}

/**
 * What the user chose at the LAST stall interval, for a one-line headline.
 *
 * Read from the record rather than from the terminal's prose, for the same
 * reason `attention` is read from the stage: a headline derived from a sentence
 * can disagree with the thing it summarizes.
 */
function stallChoiceClause(record: FallbackExecutionRecord): string {
  const last = record.stallRecovery[record.stallRecovery.length - 1];
  if (!last) return "no recovery decision was recorded";
  // A row with no choice yet is a prompt that is STILL OPEN — the row is
  // published when the threshold is crossed, so this is the live case rather
  // than a gap.
  if (last.choice === null) return "a recovery prompt is open and unanswered";
  if (last.choice === "invalidated") {
    return "the recovery prompt was withdrawn because the generation recovered";
  }
  if (last.choice === "unanswered") return "nobody answered the recovery prompt";
  return `the user chose "${stallRecoveryChoiceLabel(last.choice)}"`;
}

function check(label: string, value: FreshCheck): string {
  return `  ${label}: ${value.status} — ${value.reason}`;
}

/**
 * A primary skipped before any load. It is printed as NOT ATTEMPTED, never as
 * "attempt 1 failed": nothing was loaded and nothing generated on it, and it
 * spent none of the attempt budget. Its slot number is the contract's, kept
 * out of the heading so it cannot read as an execution.
 */
function skippedPrimaryLines(label: string, attempt: FallbackAttemptProvenance): string[] {
  const prep = attempt.preparation!;
  return [
    `${label}: ${attempt.modelName || attempt.modelId || "unknown"} — ` +
      (prep.attempted ? "ITS LOAD FAILED" : "NOT ATTEMPTED (skipped before load)"),
    `  Exact identity: ${attempt.modelId || "none"} · ${attempt.backend} · ` +
      `${attempt.computeUnit} · ${attempt.lane ? FALLBACK_LANE_LABELS[attempt.lane] : "lane not resolved"}`,
    `  Skipped at: ${prep.stage} (${prep.code})` +
      (attempt.failure ? ` — ${attempt.failure.reason}` : ""),
    prep.attempted
      ? "  It is certain that nothing stayed loaded; no generation was dispatched."
      : "  Nothing was loaded and no generation was dispatched; no real attempt was spent.",
    ...(attempt.eligibility
      ? [
          `  Fallback eligible: ${attempt.eligibility.allowed ? "yes" : "no"}` +
            (attempt.eligibility.reason
              ? ` — ${attempt.eligibility.reason}`
              : " — the contract permits considering another target"),
        ]
      : []),
  ];
}

function attemptLines(label: string, attempt: FallbackAttemptProvenance | null): string[] {
  if (!attempt) return [`${label}: not recorded`];
  if (attempt.preparation) return skippedPrimaryLines(label, attempt);
  return [
    `${label} (attempt ${attempt.number}): ${attempt.modelName || attempt.modelId || "unknown"}`,
    `  Exact identity: ${attempt.modelId || "none"} · ${attempt.backend} · ` +
      `${attempt.computeUnit} · ${attempt.lane ? FALLBACK_LANE_LABELS[attempt.lane] : "lane not resolved"}`,
    `  Started: ${new Date(attempt.startedAt).toISOString()}`,
    `  Ended: ${attempt.endedAt === null ? "not recorded" : new Date(attempt.endedAt).toISOString()}`,
    // The output state is the gate every eligibility rule passes through, so it
    // is printed as the contract's own word rather than as "yes/no".
    `  Emitted output: ${attempt.output}`,
    `  Result: ${attempt.result}`,
    ...(attempt.failure
      ? [
          `  Failure class: ${attempt.failure.kind}`,
          `  Failure reason: ${attempt.failure.reason}`,
          ...(attempt.failure.nativeCode ? [`  Native code: ${attempt.failure.nativeCode}`] : []),
          // Where the class came from. The three lines below are the whole
          // answer to "is this a real backend fault, a recognised state the
          // executor deliberately refuses to recover from, or something
          // nothing in this build understands" — which is one question that
          // `kind` alone cannot answer, because `unknown` is two of the three.
          ...(attempt.failure.evidence
            ? [
                `  Observed by: ${attempt.failure.evidence.backend} during ` +
                  `${attempt.failure.evidence.operation}`,
                `  Evidence: ${attempt.failure.evidence.source}` +
                  (attempt.failure.evidence.source === "injected"
                    ? " — SYNTHETIC, no real backend error occurred"
                    : attempt.failure.evidence.recognised
                      ? " (a table row matched)"
                      : " (NOTHING matched: unrecognised by this build)"),
                `  Why this class: ${attempt.failure.evidence.rationale}`,
              ]
            : [
                "  Evidence: none — the lane threw a value that declared no class, " +
                  "so this is terminal",
              ]),
          // The contract's own sentence over (class, output), recorded during
          // the run rather than re-evaluated here.
          ...(attempt.eligibility
            ? [
                `  Fallback eligible: ${attempt.eligibility.allowed ? "yes" : "no"}` +
                  (attempt.eligibility.reason
                    ? ` — ${attempt.eligibility.reason}`
                    : " — the contract permits considering another target"),
              ]
            : ["  Fallback eligible: not evaluated"]),
        ]
      : []),
    // The first-output watchdog's finding, when it had one. It is the only
    // thing in this report that distinguishes "the lane failed" from "the lane
    // never answered", and the progress line inside it is what separates a
    // wait on the engine's own mutex from a native call that has not returned.
    ...(attempt.stall
      ? [
          `  STALLED: no output in ${(attempt.stall.waitedMs / 1000).toFixed(1)}s ` +
            `(${attempt.stall.tokensObserved} token(s) observed, ` +
            `${attempt.stall.intervals} interval(s))`,
          `  Engine cursor at the deadline: ${attempt.stall.progress}`,
          // Whose decision ended this attempt, which the stage alone no longer
          // says: the threshold asks rather than terminalizing, so an attempt
          // with a stall record ended because somebody chose something.
          `  Recovery choice: ${
            attempt.stall.choice === null
              ? "none — nobody answered the prompt, so the run stopped itself"
              : stallRecoveryChoiceLabel(attempt.stall.choice)
          }`,
          `  Cancel requested: ${attempt.stall.cancelRequested ? "yes" : "no"}` +
            (attempt.stall.cancelError ? ` — IT FAILED: ${attempt.stall.cancelError}` : ""),
          // The gate every unsafe step is behind, printed as its own line
          // because it is a different claim from the one below: this is whether
          // the call came back inside the grace, and therefore whether a
          // teardown or another load was allowed to happen at all.
          `  Cancel settled within ${(STALL_CANCEL_SETTLE_GRACE_MS / 1000).toFixed(0)}s: ${
            attempt.stall.cancelSettled
              ? "yes — the runtime let go, so a teardown or a further load was permitted"
              : "NO — the native call may still own the runtime; nothing was torn down"
          }`,
          `  Abandoned call: ${
            attempt.stall.lateSettlement
              ? `${attempt.stall.lateSettlement.outcome} ` +
                `${(attempt.stall.lateSettlement.afterMs / 1000).toFixed(1)}s later — ` +
                attempt.stall.lateSettlement.detail
              : "never came back — the engine lock is still held by it"
          }`,
        ]
      : []),
  ];
}

/**
 * One zero-output interval, as the lines a reader needs to reconstruct it.
 *
 * Every interval is printed, not only the last one: a user who waited three
 * times and then authorized a hop made four decisions, and a report that kept
 * only the final one could not say how long the device had actually been
 * silent or how many times it was asked.
 */
function intervalLines(interval: StallRecoveryIntervalProvenance): string[] {
  return [
    `Stall interval ${interval.intervalNumber} (attempt ${interval.attemptNumber}, ` +
      `interval ${interval.attemptIntervalNumber} of that attempt):`,
    `  Generation dispatched: ${new Date(interval.generationStartedAt).toISOString()}`,
    `  This interval began: ${new Date(interval.intervalStartedAt).toISOString()}`,
    `  Threshold crossed: ${new Date(interval.thresholdCrossedAt).toISOString()}`,
    `  Waited this interval: ${(interval.waitedThisIntervalMs / 1000).toFixed(1)}s · ` +
      `total silence: ${(interval.totalWaitedMs / 1000).toFixed(1)}s`,
    `  Tokens ever observed: ${interval.tokensObserved}`,
    `  Engine cursor: ${interval.progress}`,
    `  Prompt opened: ${new Date(interval.promptOpenedAt).toISOString()}`,
    `  Choice: ${
      interval.choice === null
        ? "STILL OPEN — the prompt is on screen and nothing has answered it"
        : interval.choice === "invalidated"
          ? "INVALIDATED — the question stopped applying"
          : interval.choice === "unanswered"
            ? "UNANSWERED — no response matched this prompt instance"
            : stallRecoveryChoiceLabel(interval.choice)
    }${
      interval.choiceAt === null
        ? ""
        : ` at ${new Date(interval.choiceAt).toISOString()}`
    }`,
    ...(interval.invalidation
      ? [
          `  Withdrawn (${interval.invalidation.reason}) at ` +
            `${new Date(interval.invalidation.at).toISOString()}`,
          `    ${describeStallInvalidation(interval.invalidation.reason)}`,
        ]
      : []),
    ...(interval.runtimeBlocked
      ? [
          "  RUNTIME BLOCKED: the cancellation never settled, so every later " +
            "generation, load and unload is refused until the abandoned call returns. " +
            "Restarting the app clears it.",
        ]
      : []),
    `  Waits before this interval: ${interval.waitCountBefore}`,
    ...(interval.nextIntervalStartedAt === null
      ? []
      : [
          "  Re-armed from: " +
            `${new Date(interval.nextIntervalStartedAt).toISOString()} — the same ` +
            "generation, session, owner and native call were left in flight",
        ]),
    ...(interval.cancel
      ? [
          `  Cancel requested: ${new Date(interval.cancel.requestedAt).toISOString()}` +
            (interval.cancel.error ? ` — the call FAILED: ${interval.cancel.error}` : ""),
          `  Cancel settled: ${
            interval.cancel.settled
              ? `yes, ${((interval.cancel.settledAfterMs ?? 0) / 1000).toFixed(1)}s later`
              : "NO — the abandoned call did not come back within the grace window"
          }`,
        ]
      : ["  Cancel: not requested (nothing was cancelled for this choice)"]),
    ...(interval.cleanup
      ? [
          `  Teardown: ${
            interval.cleanup.attempted ? "attempted" : "NOT attempted"
          } — ${interval.cleanup.status}, authorized: ${
            interval.cleanup.authorized ? "yes" : "no"
          }`,
          `    ${interval.cleanup.reason}`,
        ]
      : []),
    ...(interval.nextCandidate
      ? [
          `  Next candidate: ${interval.nextCandidate.modelName} ` +
            `(${interval.nextCandidate.modelId}) · ` +
            `${FALLBACK_LANE_LABELS[interval.nextCandidate.lane]}`,
          `    Why: ${interval.nextCandidate.reason}`,
        ]
      : []),
    ...(interval.freshCheck
      ? [
          `  Fresh gate: ${interval.freshCheck.allowed ? "allowed" : "refused"} — ` +
            interval.freshCheck.reason,
        ]
      : []),
    `  Outcome: ${interval.outcome || "not recorded"}`,
  ];
}

/**
 * The stall test seam's own account of the fallback attempt it silenced.
 *
 * Printed only when the consumed injection belongs to THIS run, beside — never
 * instead of — the executor's interval rows: those say what the production
 * recovery machinery did, this says that the silence it answered was
 * manufactured, and what became of the synthetic call underneath it.
 */
function syntheticStallLines(
  stall: SyntheticStallProvenance,
  record: FallbackExecutionRecord,
): string[] {
  const iso = (at: number) => new Date(at).toISOString();
  const intervals = record.stallRecovery.filter(
    (interval) => interval.attemptNumber === stall.attemptNumber,
  );
  const waits = intervals.filter((interval) => interval.choice === "wait").length;
  const decisive = [...intervals]
    .reverse()
    .find((interval) => interval.cancel !== null || interval.cleanup !== null);
  const settlesOnCancel = stall.mode === "settle-on-cancel";
  return [
    `SYNTHETIC FALLBACK STALL — test seam ${stall.case}. The fallback attempt's silence`,
    "below was MANUFACTURED: its generation was dispatched to a synthetic zero-output",
    "call inside the engine, no native generation was made for it, and no backend hung.",
    "The stall detector, the prompt and every recovery step below are production code.",
    `  Stalled attempt: attempt ${stall.attemptNumber} (the automatic fallback) — ${
      stall.dispatchedAt === null
        ? "NOT dispatched: the run never reached a fallback generation"
        : `dispatched ${iso(stall.dispatchedAt)}`
    }`,
    `  Settles on cancellation: ${
      settlesOnCancel
        ? "yes — a Stop the engine accepts settles it, as a real lane settles a cancelled call"
        : "NO — never-settle mode: a Stop is recorded and ignored, as by a stuck native call"
    }`,
    `  Synthetic calls dispatched: ${stall.dispatches}`,
    `  Prompt intervals on that call: ${intervals.length}` +
      (intervals.length
        ? ` (choices: ${intervals
            .map((interval) =>
              interval.choice === null
                ? "still open"
                : interval.choice === "invalidated" || interval.choice === "unanswered"
                  ? interval.choice
                  : stallRecoveryChoiceLabel(interval.choice),
            )
            .join(", ")})`
        : ""),
    `  Stops that reached it: ${
      stall.stops.length
        ? stall.stops.map((stop) => `${stop.cause} at ${iso(stop.at)}`).join("; ")
        : "none"
    }`,
    `  Settled: ${
      stall.settledAt !== null
        ? `yes, at ${iso(stall.settledAt)}, by a ${stall.settledBy} cancellation`
        : stall.dispatchedAt === null
          ? "not applicable — never dispatched"
          : settlesOnCancel
            ? "not yet — the call is still held"
            : "NO — held for the life of the process; restarting the app clears it"
    }`,
    `  Cleanup after it: ${
      decisive?.cleanup
        ? `${decisive.cleanup.attempted ? "attempted" : "NOT attempted"} — ` +
          `${decisive.cleanup.status}, authorized: ${decisive.cleanup.authorized ? "yes" : "no"}`
        : "none recorded"
    }`,
    `  Runtime blocked: ${intervals.some((interval) => interval.runtimeBlocked) ? "YES" : "no"}`,
    `  User-authorized recovery hop (C): ${
      record.recoveryHops.length
        ? `yes — ${record.recoveryHops.length} attempt(s) ran on a real lane`
        : record.explicitRecoveryHops > 0
          ? `authorized ${record.explicitRecoveryHops} time(s), refused before any load`
          : "no"
    }`,
    `  Wait (D) continued the original call: ${
      waits === 0
        ? "no Wait was chosen"
        : stall.dispatches === 1
          ? `yes — ${waits} wait(s), one synthetic call across ${intervals.length} interval(s)`
          : `NO — ${stall.dispatches} synthetic calls were dispatched`
    }`,
  ];
}

function freshLines(fresh: FallbackFreshProvenance): string[] {
  return [
    `Fresh checks (${fresh.round}) at ${fresh.checkedAt}:`,
    check("payload", fresh.payload),
    check("session ownership", fresh.session),
    check("resources", fresh.resources),
    `  cancellation latch: ${fresh.cancelled ? "cancelled" : "clear"}`,
    `  gate: ${fresh.decision.allowed ? "allowed" : "refused"} — ${fresh.decision.reason}`,
  ];
}

/** The section body. One block, because the whole of it is one run. */
export function fallbackReportBlock(snapshot: FallbackReportSnapshot): string {
  const { record, injected, consumedInjection } = snapshot;
  const relation = consumedInjectionRelation(snapshot);
  const notApplicable = consumedInjection ? notApplicableReason(consumedInjection) : null;
  const header = [
    "LAST FALLBACK EXECUTION",
    "Read-only. Process-local: session serials are meaningful only inside the",
    "process that issued them, so this is never persisted.",
    `Automatic attempt budget in force: ${record?.attemptLimit ?? "not recorded"} (the primary and each`,
    "step of the list once). Attempts that the user explicitly authorized at a",
    "stall-recovery prompt are listed separately below.",
    ...(consumedInjection === null
      ? []
      : notApplicable
        ? [
            "TEST FAILURE INJECTION",
            `case: ${consumedInjection.case}`,
            "result: NOT APPLICABLE",
            `reason: ${notApplicable}`,
            relation === "this-run"
              ? "Spent by THIS run without being applied: nothing was synthesized, and"
              : relation === "earlier-run"
                ? `Spent by an EARLIER run (${consumedInjection.runId}), not the run below:`
                : "Spent by a run that filed no id, which cannot be matched to the run below:",
            relation === "this-run"
              ? "every failure, stall or answer reported below is a real one."
              : "nothing was synthesized for it either.",
          ]
      : relation === "this-run"
        ? [
            `THIS RUN'S PRIMARY FAILURE WAS INJECTED: ${consumedInjection.case}. It was`,
            "synthesized by the test seam on purpose; no real backend error occurred,",
            "and every fallback rule below ran exactly as it does for a real failure.",
          ]
        : relation === "earlier-run"
          ? [
              "AN EARLIER RUN IN THIS PROCESS CONSUMED AN INJECTED FAILURE: " +
                `${consumedInjection.case}`,
              `(run ${consumedInjection.runId}, at ` +
                `${new Date(consumedInjection.at).toISOString()}).`,
              "THE RUN DESCRIBED BELOW IS NOT THAT RUN, so nothing about it was",
              "synthetic: whatever it reports, it reports about a real generation.",
            ]
          : [
              `AN INJECTED FAILURE WAS CONSUMED IN THIS PROCESS: ${consumedInjection.case}`,
              `(at ${new Date(consumedInjection.at).toISOString()}), by a run that filed`,
              "no id. It cannot be matched to the run below either way, and is not",
              "guessed at in either direction.",
            ]),
    ...(injected
      ? [
          `TEST FAILURE INJECTION IS ARMED: ${injected}. The next generation's primary`,
          "attempt will be failed deliberately; no real backend error will occur.",
          ...(injected.startsWith("stall-")
            ? ["Its fallback attempt will then be held with zero output, synthetically."]
            : []),
          "The seam is one-shot, off by default, and cleared by restarting the app.",
        ]
      : []),
  ];
  if (!record) {
    return [
      ...header,
      "",
      "No generation has run through the fallback executor in this process.",
      "That is not the same as 'no fallback was attempted' — nothing has been",
      "observed either way.",
    ].join("\n");
  }
  const headline = fallbackHeadline(snapshot);
  return [
    ...header,
    "",
    `Outcome: ${headline.summary}`,
    `Stage reached: ${record.stage}`,
    `Run: ${record.runId}`,
    `Started: ${new Date(record.startedAt).toISOString()}`,
    `Finished: ${record.finishedAt === null ? "not recorded" : new Date(record.finishedAt).toISOString()}`,
    `Conversation: ${record.conversationId ?? "none"} · user message: ${record.userMessageId ?? "none"}`,
    `Originally requested model: ${record.requestedModelName ?? "not recorded"} (${record.requestedModelId ?? "no row"})`,
    // Whose choice that model was. Only a thread override is named; a run on
    // the global selection prints exactly what it always printed.
    ...(record.requestedBy === "thread-override"
      ? ["  Requested by: this conversation's thread model (not the global selection)"]
      : []),
    "",
    ...attemptLines("Primary", record.primary),
    "",
    ...(record.cleanup
      ? [
          `Cleanup: ${record.cleanup.status} — ${record.cleanup.reason}`,
          `  Receipt session serial: ${record.cleanup.receiptSessionSerial ?? "no receipt"}`,
          `  Receipt outcome: ${record.cleanup.receiptOutcome ?? "no receipt"}`,
          `  Authorized to continue: ${record.cleanup.authorized ? "yes" : "no"}`,
        ]
      : ["Cleanup: not reached"]),
    "",
    ...(record.proposed
      ? [
          `Proposed fallback: ${record.proposed.modelName} · ${record.proposed.backend} · ${record.proposed.computeUnit} · ${FALLBACK_LANE_LABELS[record.proposed.lane]}`,
          `  Exact installed id: ${record.proposed.modelId}`,
          `  Capability: ${record.proposed.capability}`,
        ]
      : ["Proposed fallback: none"]),
    // Configured candidates set aside before anything was loaded for them.
    // Listed without attempt numbers: they spent none of the budget.
    ...(record.skipped?.length
      ? [
          `Skipped fallback candidates (not attempted): ${record.skipped.length}`,
          ...record.skipped.map((c) => `  ${describeSkippedCandidate(c)}`),
        ]
      : []),
    // What the user chose at the confirmation, kept apart from what the
    // profile proposed above — never folded into it.
    ...(record.userChoice
      ? [
          record.userChoice.choice === "suggested"
            ? "User choice: accepted the profile's proposal, for this conversation going forward"
            : `User choice: ${record.userChoice.choice === "alternate" ? "another eligible fallback" : "another model"} for this conversation — ` +
              `${record.userChoice.modelName} · ${record.userChoice.backend} · ${record.userChoice.computeUnit} · ` +
              `${FALLBACK_LANE_LABELS[record.userChoice.lane]} (NOT the profile's proposal)`,
          `  Exact installed id: ${record.userChoice.modelId}`,
          `  Capability: ${record.userChoice.capability}`,
          `  Offered instead of the proposal: ${record.userChoice.offered.alternates} eligible fallback(s), ` +
            `${record.userChoice.offered.otherModels} other model(s)`,
          "  Saved as the conversation's thread model; the global selection and the profile are unchanged.",
        ]
      : []),
    "",
    ...(record.consent
      ? [
          `Consent required: ${record.consent.required ? "yes" : "no"}`,
          `Consent granted: ${record.consent.granted === null ? "not applicable" : record.consent.granted ? "yes" : "no"}`,
          `  ${record.consent.reason}`,
        ]
      : ["Consent: not reached"]),
    "",
    ...(record.fresh.length
      ? record.fresh.flatMap((fresh) => [...freshLines(fresh), ""])
      : ["Fresh checks: not reached", ""]),
    ...attemptLines("Fallback", record.fallback),
    ...(record.further ?? []).flatMap((step) => attemptLines("Next step", step)),
    // The slot number above is the contract's. With a skipped primary it is
    // still "attempt 2", and it is the run's FIRST real execution.
    ...(record.fallback && record.primary?.preparation && !record.primary.preparation.attempted
      ? ["  The primary was skipped, so this was the run's first real execution."]
      : []),
    "",
    // Every zero-output interval in the run, in order, across attempts. Empty
    // on an ordinary run: nothing crossed the bound, so nobody was asked.
    ...(record.stallRecovery.length
      ? [
          `ZERO-OUTPUT RECOVERY: ${record.stallRecovery.length} threshold crossing(s).`,
          "Crossing the bound ASKS the user; it does not end the run by itself.",
          ...record.stallRecovery.flatMap((interval) => [...intervalLines(interval), ""]),
        ]
      : ["Zero-output recovery: no threshold was crossed in this run.", ""]),
    ...(relation === "this-run" && consumedInjection?.syntheticStall
      ? [...syntheticStallLines(consumedInjection.syntheticStall, record), ""]
      : []),
    // Attempts 3 and later. Kept apart from the automatic fallback above so a
    // reader can see at a glance whether LODNARB descended a lane on its own.
    ...(record.recoveryHops.length
      ? [
          `USER-AUTHORIZED RECOVERY HOPS: ${record.recoveryHops.length} attempt(s) ran, ` +
            `from ${record.explicitRecoveryHops} authorization(s).`,
          "Each one required a separate explicit choice at a stall-recovery prompt.",
          "They are NOT counted against the automatic attempt budget above.",
          ...record.recoveryHops.flatMap((hop) => [
            ...attemptLines(`Recovery hop`, hop),
            "",
          ]),
        ]
      : record.explicitRecoveryHops > 0
        ? [
            `USER-AUTHORIZED RECOVERY: ${record.explicitRecoveryHops} authorization(s), and ` +
              "NO attempt ran. Every one was refused before a model was loaded — see the",
            "interval entries above for which gate said no.",
            "",
          ]
        : ["User-authorized recovery hops: none.", ""]),
    `Final model: ${
      record.finalModel
        ? `${record.finalModel.modelName} (${record.finalModel.modelId}) · ${record.finalModel.backend} · ${record.finalModel.computeUnit} · attempt ${record.finalModel.attemptNumber}`
        : "none — this run produced no answer"
    }`,
    `Terminal reason: ${record.terminal ? `${record.terminal.reason} — ${record.terminal.detail}` : "none"}`,
  ].join("\n");
}

/**
 * The compact form, for the clipboard summary.
 *
 * The outcome, the stage and the terminal reason — the three fields that say
 * what happened — and none of the per-check detail, which is what makes the
 * full block long. A summary section must not grow with how much a run had to
 * say; see `SECTION_SUMMARY_MAX_BYTES` in report.ts.
 */
export function fallbackReportSummary(snapshot: FallbackReportSnapshot): string {
  const { record, injected, consumedInjection } = snapshot;
  const relation = consumedInjectionRelation(snapshot);
  const lines = ["LAST FALLBACK EXECUTION", `Outcome: ${fallbackHeadline(snapshot).summary}`];
  const notApplicable = consumedInjection ? notApplicableReason(consumedInjection) : null;
  if (consumedInjection && notApplicable) {
    lines.push(
      `Test failure injection: ${consumedInjection.case} — NOT APPLICABLE (${notApplicable}); ` +
        (relation === "this-run"
          ? "spent by this run, nothing was synthesized."
          : relation === "earlier-run"
            ? `spent by an EARLIER run (${consumedInjection.runId}), not the run below.`
            : "spent by a run that filed no id."),
    );
  } else if (consumedInjection) {
    lines.push(
      relation === "this-run"
        ? `This run's failure was INJECTED by the test seam: ${consumedInjection.case}.`
        : relation === "earlier-run"
          ? `An EARLIER run (${consumedInjection.runId}) consumed an injected ` +
            `${consumedInjection.case}; the run below is not it.`
          : `An injected ${consumedInjection.case} was consumed by a run that filed no ` +
            "id; it cannot be matched to the run below.",
    );
  }
  if (injected) lines.push(`Test failure injection armed: ${injected}.`);
  if (!record) return lines.join("\n");
  lines.push(
    `Stage: ${record.stage}`,
    `Primary: ${record.primary?.modelName || record.primary?.modelId || "not recorded"} · ${
      record.primary?.lane ? FALLBACK_LANE_LABELS[record.primary.lane] : "lane not resolved"
    } · ${
      record.primary?.preparation
        ? `${record.primary.preparation.attempted ? "LOAD FAILED (" : "NOT ATTEMPTED (skipped: "}${record.primary.preparation.stage}, ${record.primary.preparation.code})`
        : `output ${record.primary?.output ?? "unknown"} · ${record.primary?.failure?.kind ?? "no failure"}`
    }`,
    ...(record.skipped?.length
      ? [`Skipped fallbacks (not attempted): ${record.skipped.map((c) => `${c.modelName} (${c.code})`).join(", ")}`]
      : []),
    // The evidence source belongs in the SUMMARY and not only in the body: the
    // clipboard summary is what gets pasted into a bug report, and "unknown"
    // without it cannot be acted on.
    `Failure evidence: ${
      record.primary?.failure
        ? record.primary.failure.evidence
          ? `${record.primary.failure.evidence.source}` +
            `${record.primary.failure.evidence.recognised ? "" : " (unrecognised)"}` +
            `${record.primary.failure.nativeCode ? ` · ${record.primary.failure.nativeCode}` : ""}`
          : "none — the lane declared no class"
        : "no failure"
    }`,
    `Cleanup: ${record.cleanup ? `${record.cleanup.status} (authorized: ${record.cleanup.authorized ? "yes" : "no"})` : "not reached"}`,
    `Consent: ${
      record.consent
        ? record.consent.required
          ? record.consent.granted
            ? "granted"
            : "declined"
          : "not required"
        : "not reached"
    }`,
    `Fallback: ${
      record.fallback
        ? [record.fallback, ...(record.further ?? [])].map((a) =>
            `${a.modelName} · ${a.lane ? FALLBACK_LANE_LABELS[a.lane] : "lane not resolved"} · ${a.result}`).join("; ")
        : "none"
    }`,
    // Two fixed-width facts rather than a per-interval list: a summary section
    // must not grow with how much a run had to say (`SECTION_SUMMARY_MAX_BYTES`
    // in report.ts), and these two are the ones that change what a reader does
    // next — whether the device went silent at all, and whether any hop past
    // the automatic budget was a human's decision.
    `Zero-output crossings: ${record.stallRecovery.length}${
      record.stallRecovery.length
        ? ` · last choice: ${stallChoiceClause(record)}`
        : ""
    }`,
    `User-authorized recovery: ${record.explicitRecoveryHops} authorization(s), ` +
      `${record.recoveryHops.length} attempt(s)`,
    `Terminal: ${record.terminal ? record.terminal.reason : "none"}`,
  );
  const stall = relation === "this-run" ? consumedInjection?.syntheticStall : null;
  if (stall) {
    lines.push(
      `SYNTHETIC fallback stall (${stall.case}): settles on cancel ` +
        `${stall.mode === "settle-on-cancel" ? "yes" : "NO"} · dispatched ` +
        `${stall.dispatches} · stops ${stall.stops.length}` +
        (stall.stops.length ? ` (last: ${stall.stops[stall.stops.length - 1].cause})` : "") +
        ` · settled ${stall.settledAt !== null ? `yes (${stall.settledBy})` : "no"}`,
    );
  }
  return lines.join("\n");
}
