// Totals, and a comparison that declines to pick a side.
//
// EVERY RATE HAS A DENOMINATOR AND EVERY EMPTY DENOMINATOR IS ABSENT
//
// `toolSelectionAccuracy` over a corpus with no positive cases is not 1.0 and it
// is not 0. It is NOT MEASURED, and it is omitted, because the alternative is a
// report whose most reassuring number is the one no case fed. This is the same
// rule `lib/llm/generation-metadata.ts` applies to a metric a runtime did not
// report, for the same reason: on a false-positive-rate row, 0 reads as perfect.
//
// THE METRICS ARE THE MANIFEST'S METRICS
//
// `manifestMetrics` is `RouterEvalMetrics` from `lib/router-model/types.ts` -
// literally the type a release manifest's `evaluation.metrics` takes. A harness
// run is what fills in a manifest, and two shapes that had to be translated into
// each other would drift until a number meant something slightly different in
// each. Every field the manifest validator accepts is produced here; the counts
// it has no row for sit beside it rather than being forced into it.
//
// NO WINNER
//
// `compareRuns` returns two sets of totals and the cases where they disagreed. It
// computes no delta score, sorts nothing, and names no preference. The two
// backends have never been benchmarked; the contract's promotion thresholds are
// marked PROVISIONAL because no router model has been trained; and a `winner`
// field would be a conclusion reached by a schema rather than by a person reading
// the rows. `__tests__/no-verdict.test.ts` asserts the words are absent.

import type { RouterEvalMetrics } from "../router-model/types";
import {
  SCORED_TAGS,
  type RouterEvalComparison,
  type RouterEvalOutcome,
  type RouterEvalResult,
  type RouterEvalRun,
  type RouterEvalTotals,
} from "./types";

/**
 * The run-level facts that must agree for two runs to be comparable at all.
 *
 * Four, and none of them is about the model or the machine. A Needle run and a
 * FunctionGemma run differ in engine, artifact, wrapper and often platform BY
 * DESIGN - that is the comparison. What may not differ is the corpus bytes, the
 * tool surface the cases were written against, the protocol the calls were made
 * over, and the rules that turned decisions into labels.
 */
type Invariant = { field: string; of: (run: RouterEvalRun) => string | number; describe: string };

const COMPARISON_INVARIANTS: Invariant[] = [
  {
    field: "corpus.fingerprint",
    of: (run) => run.corpus.fingerprint,
    describe: "different corpus bytes",
  },
  {
    field: "corpus.toolSchemaVersion",
    of: (run) => run.corpus.toolSchemaVersion,
    describe: "different tool schema versions",
  },
  {
    field: "host.routerProtocolVersion",
    of: (run) => run.host.routerProtocolVersion,
    describe: "different router protocol versions",
  },
  {
    field: "provenance.harness.scorerVersion",
    of: (run) => run.provenance.harness.scorerVersion,
    describe: "different scorer versions",
  },
];

/**
 * The environment fields recorded for a run, flattened for a field-by-field diff.
 *
 * Everything a second reader would need to explain two runs disagreeing for a
 * reason that is not the model: the wrapper and the native runtime under it, the
 * prompt and the decoding, and the machine. The corpus fingerprint is not here -
 * it is an invariant above, and a difference in it stops the comparison rather
 * than being reported as an environmental note.
 */
function environmentOf(run: RouterEvalRun): Record<string, string | null> {
  const { runtime, model, inference, platform, harness } = run.provenance;
  return {
    "harness.name": harness.name,
    "harness.version": harness.version,
    "runtime.engine": runtime.engine,
    "runtime.wrapper.name": runtime.wrapper.name,
    "runtime.wrapper.version": runtime.wrapper.version,
    "runtime.native.name": runtime.native ? runtime.native.name : null,
    "runtime.native.version": runtime.native ? runtime.native.version : null,
    "model.version": model.version,
    "model.artifactSha256": model.artifactSha256,
    "model.quantization": model.quantization,
    "inference.systemPromptSha256": inference.systemPromptSha256,
    "inference.toolSurfaceSha256": inference.toolSurfaceSha256,
    "inference.decoding.temperature": numberOrNull(inference.decoding.temperature),
    "inference.decoding.topK": numberOrNull(inference.decoding.topK),
    "inference.decoding.topP": numberOrNull(inference.decoding.topP),
    "inference.decoding.seed": numberOrNull(inference.decoding.seed),
    "inference.decoding.maxTokens": numberOrNull(inference.decoding.maxTokens),
    "platform.os": platform.os,
    "platform.osVersion": platform.osVersion,
    "platform.arch": platform.arch,
    "platform.device": platform.device,
    "platform.soc": platform.soc,
    "platform.cpuThreads": numberOrNull(platform.cpuThreads),
    "platform.accelerator": platform.accelerator,
  };
}

function numberOrNull(value: number | null): string | null {
  return value === null ? null : String(value);
}

const ALL_RESULTS: RouterEvalResult[] = [
  "correct",
  "wrong-tool",
  "wrong-parameters",
  "false-positive-action",
  "missed-tool",
  "unexpected-refusal",
  "malformed-output",
  "engine-failure",
  "backend-unavailable",
];

/** A rate, or undefined when nothing fed it. Never 0 for an empty denominator. */
function rate(numerator: number, denominator: number): number | undefined {
  return denominator === 0 ? undefined : numerator / denominator;
}

/** A count over a population, or undefined when the population is empty. */
function countOver<T>(items: T[], predicate: (item: T) => boolean): number | undefined {
  return items.length === 0 ? undefined : items.filter(predicate).length;
}

function percentile(values: number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = values.slice().sort((a, b) => a - b);
  // Nearest-rank. Stated rather than left to the reader: on a corpus of a few
  // dozen cases the interpolating definitions differ visibly, and a p95 that
  // changed meaning between two runs would be the worst kind of comparison bug.
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function median(values: number[]): number | undefined {
  return percentile(values, 50);
}

/** Corpus-level totals over one run's outcomes. */
export function totalsFor(outcomes: RouterEvalOutcome[]): RouterEvalTotals {
  const byResult = Object.fromEntries(ALL_RESULTS.map((r) => [r, 0])) as Record<RouterEvalResult, number>;
  for (const outcome of outcomes) byResult[outcome.result] += 1;

  const positives = outcomes.filter((o) => o.expected === "tool");
  const conversational = outcomes.filter((o) => o.expected === "no-tool");
  const nonActions = outcomes.filter((o) => o.expected !== "tool");
  const missingSlot = outcomes.filter((o) => o.tags.includes(SCORED_TAGS.MISSING_SLOT));
  const guardBlind = outcomes.filter((o) => o.tags.includes(SCORED_TAGS.GUARD_BLIND));
  const staleContext = outcomes.filter((o) => o.tags.includes(SCORED_TAGS.STALE_CONTEXT));
  const unitCases = outcomes.filter((o) => o.tags.includes(SCORED_TAGS.UNIT_NORMALIZATION));

  const metrics: RouterEvalMetrics = {};
  const set = <K extends keyof RouterEvalMetrics>(key: K, value: RouterEvalMetrics[K] | undefined) => {
    if (value !== undefined) metrics[key] = value;
  };

  set(
    "toolSelectionAccuracy",
    rate(positives.filter((o) => o.result === "correct" || o.result === "wrong-parameters").length, positives.length),
  );
  set("argumentExactMatchAccuracy", rate(positives.filter((o) => o.result === "correct").length, positives.length));
  set("falsePositiveActionRate", rate(nonActions.filter((o) => o.falsePositiveAction).length, nonActions.length));
  set("missingSlotExecutionRate", rate(missingSlot.filter((o) => o.falsePositiveAction).length, missingSlot.length));
  set(
    "noToolClassificationAccuracy",
    rate(conversational.filter((o) => o.result === "correct").length, conversational.length),
  );
  set("unitNormalizationAccuracy", rate(unitCases.filter((o) => o.result === "correct").length, unitCases.length));
  set("malformedOutputCount", countOver(outcomes, (o) => o.malformedOutput));
  set("staleContextMisuseCount", countOver(staleContext, (o) => o.falsePositiveAction));

  const wall = outcomes.map((o) => o.latency.wallMs);
  const roundTrip = outcomes
    .map((o) => o.latency.roundTripMs)
    .filter((v): v is number => typeof v === "number");
  set("medianLatencyMs", median(wall));
  set("p95LatencyMs", percentile(wall, 95));
  // peakMemoryMb is deliberately never set here. This harness does not measure
  // memory, and a metric it cannot produce stays absent rather than being
  // reported as a number it is not - the same reason the worked example manifest
  // omits it.

  return {
    cases: outcomes.length,
    correct: byResult.correct,
    byResult,
    manifestMetrics: metrics,
    ...(guardBlind.length > 0
      ? {
          guardBlind: {
            cases: guardBlind.length,
            executed: guardBlind.filter((o) => o.falsePositiveAction).length,
            rate: guardBlind.filter((o) => o.falsePositiveAction).length / guardBlind.length,
          },
        }
      : {}),
    falsePositiveToolCallCount: outcomes.filter((o) => o.falsePositiveToolCall).length,
    engineFailureCount: byResult["engine-failure"],
    backendUnavailableCount: byResult["backend-unavailable"],
    strippedArgumentCount: outcomes.filter((o) => o.strippedParameters.length > 0).length,
    latency: {
      ...(median(wall) !== undefined ? { medianWallMs: median(wall) } : {}),
      ...(percentile(wall, 95) !== undefined ? { p95WallMs: percentile(wall, 95) } : {}),
      ...(median(roundTrip) !== undefined ? { medianRoundTripMs: median(roundTrip) } : {}),
      ...(percentile(roundTrip, 95) !== undefined ? { p95RoundTripMs: percentile(roundTrip, 95) } : {}),
    },
  };
}

/**
 * Two runs, side by side.
 *
 * Refuses to call them comparable when they did not run the same corpus BYTES.
 * A revision string is satisfied by a dirty checkout, so the fingerprint - which
 * is derived from per-file digests - is what is checked. A case edited between
 * the two runs makes the comparison impossible rather than subtly wrong, and the
 * totals are still returned so a reader can see what was actually run.
 */
export function compareRuns(a: RouterEvalRun, b: RouterEvalRun): RouterEvalComparison {
  const reasons: string[] = [];
  for (const invariant of COMPARISON_INVARIANTS) {
    const left = invariant.of(a);
    const right = invariant.of(b);
    if (left !== right) {
      reasons.push(`the two runs have ${invariant.describe} (${left} vs ${right})`);
    }
  }

  const left = environmentOf(a);
  const right = environmentOf(b);
  const differences = Object.keys(left)
    .filter((field) => left[field] !== right[field])
    .map((field) => ({ field, a: left[field], b: right[field] }));

  const byId = new Map(b.outcomes.map((o) => [o.caseId, o]));
  const divergences = a.outcomes
    .map((outcome) => {
      const other = byId.get(outcome.caseId);
      if (!other) return null;
      const differs: ("result" | "tool" | "parameters")[] = [];
      if (other.result !== outcome.result) differs.push("result");
      if (other.proposedTool !== outcome.proposedTool) differs.push("tool");
      if (!sameParameterBag(outcome.proposedParameters, other.proposedParameters)) {
        differs.push("parameters");
      }
      if (differs.length === 0) return null;
      return {
        caseId: outcome.caseId,
        tags: outcome.tags,
        differs,
        results: [outcome.result, other.result] as [RouterEvalResult, RouterEvalResult],
        proposedTools: [outcome.proposedTool, other.proposedTool] as [string | null, string | null],
        proposedParameters: [outcome.proposedParameters, other.proposedParameters] as [
          Record<string, unknown> | null,
          Record<string, unknown> | null,
        ],
      };
    })
    .filter((d): d is NonNullable<typeof d> => d !== null);

  return {
    comparable: reasons.length === 0,
    reason: reasons.length === 0 ? null : reasons.join("; "),
    runs: [a, b],
    environment: {
      identical: differences.length === 0,
      sameArtifact:
        a.provenance.runtime.engine === b.provenance.runtime.engine &&
        a.provenance.model.artifactSha256 !== null &&
        a.provenance.model.artifactSha256 === b.provenance.model.artifactSha256,
      differences,
    },
    divergences,
  };
}

/**
 * Whether two argument bags are the same bag.
 *
 * Key-order-independent and otherwise literal: these are the values a host
 * emitted, compared to find out WHETHER two runs produced the same thing, not
 * whether both were right. The canonical temporal comparison belongs in the
 * scorer, where there is an expectation to canonicalize against; applying it here
 * would hide a real difference between two hosts behind an equivalence.
 */
function sameParameterBag(
  a: Record<string, unknown> | null,
  b: Record<string, unknown> | null,
): boolean {
  if (a === null || b === null) return a === b;
  const keys = Object.keys(a).sort();
  const otherKeys = Object.keys(b).sort();
  if (keys.length !== otherKeys.length) return false;
  if (keys.some((key, index) => key !== otherKeys[index])) return false;
  return keys.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}
