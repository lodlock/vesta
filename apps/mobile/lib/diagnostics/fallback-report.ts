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
} from "../llm/fallback-attempt-log";
import { FALLBACK_LANE_LABELS } from "../models/fallback-profile";
import type { FreshCheck } from "../models/fallback-execution-contract";
import {
  fallbackFailureInjection,
  lastConsumedFallbackInjection,
  type ConsumedFallbackInjection,
} from "../llm/fallback-failure-injection";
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
  const consumedClause =
    consumedInjection === null
      ? ""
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
          `fallback succeeded: ${lane(record.primary)} → ${lane(record.fallback)}` +
          ` (${record.fallback?.modelName ?? "unknown model"})${armed}`,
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
      return { summary: `fallback attempted and failed after primary failure${armed}`, attention: true };
  }
}

function check(label: string, value: FreshCheck): string {
  return `  ${label}: ${value.status} — ${value.reason}`;
}

function attemptLines(label: string, attempt: FallbackAttemptProvenance | null): string[] {
  if (!attempt) return [`${label}: not recorded`];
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
            `(${attempt.stall.tokensObserved} token(s) observed)`,
          `  Engine cursor at the deadline: ${attempt.stall.progress}`,
          `  Cancel requested: ${attempt.stall.cancelRequested ? "yes" : "no"}` +
            (attempt.stall.cancelError ? ` — IT FAILED: ${attempt.stall.cancelError}` : ""),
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
  const header = [
    "LAST FALLBACK EXECUTION",
    "Read-only. Process-local: session serials are meaningful only inside the",
    "process that issued them, so this is never persisted.",
    `Attempt budget in force: ${record?.attemptLimit ?? 2} (primary + one fallback).`,
    ...(consumedInjection === null
      ? []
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
    "",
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
  if (consumedInjection) {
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
    } · output ${record.primary?.output ?? "unknown"} · ${record.primary?.failure?.kind ?? "no failure"}`,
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
        ? `${record.fallback.modelName} · ${record.fallback.lane ? FALLBACK_LANE_LABELS[record.fallback.lane] : "lane not resolved"} · ${record.fallback.result}`
        : "none"
    }`,
    `Terminal: ${record.terminal ? record.terminal.reason : "none"}`,
  );
  return lines.join("\n");
}
