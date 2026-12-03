// The evaluation corpus, its cases, and the machine-readable result.
//
// ONE CORPUS, TWO ENGINES, ONE SCORER
//
// The whole point of this module is that Needle 3 and FunctionGemma are measured
// by something that cannot tell them apart. Same cases, same tool registry, same
// grounding screen (`lib/router/decide.ts` runs on both by construction), same
// scoring, same output schema. Nothing below branches on a backend id, and
// `__tests__/backend-neutral.test.ts` asserts that: the same decisions scored
// under two different backend ids produce identical reports apart from the two
// fields that name the backend.
//
// NO WINNER, ANYWHERE
//
// There is no `winner`, no `better`, no `recommended`, no score to sort on and no
// threshold to pass. Comparison is `compareRuns`, which puts two totals
// side by side and says nothing about which is preferable. That is not modesty:
// the two backends have never been benchmarked, the promotion thresholds in
// `docs/router-model-contract.md` §10 are marked PROVISIONAL because no model has
// been trained, and a field called `winner` would be a conclusion drawn by a
// schema rather than by a person reading the numbers.
//
// ABSENT IS A VALUE; 0 IS A CLAIM
//
// Every rate has a denominator, and a rate with an empty denominator is ABSENT -
// not 0, not 1. A corpus with no `stale-context` cases reports no
// `staleContextMisuseCount` rather than a reassuring zero, because zero on that
// row is exactly the number a passing model produces. Same rule the whole
// repository follows for generation metadata and NPU compute labels.

import type { CorpusDialectNote } from "./adapt";
import type { RouterEvalMetrics } from "../router-model/types";
import type {
  RouterBackendId,
  RouterOutcome,
  RouterRefusalKind,
  RouterTemporalContext,
} from "../router/types";

/** What the corpus says should happen for one utterance. */
export type RouterEvalExpectation =
  /**
   * An executable action, with exactly these arguments.
   *
   * `parameters` is compared WHOLE: a missing argument, a wrong value and an
   * extra invented argument are all failures. An extra argument in particular —
   * a model that adds a `location` nobody asked for has fabricated one, and a
   * comparison that only checked the expected keys would call that correct.
   */
  | {
      kind: "tool";
      tool: string;
      /**
       * A literal per argument, or `{ "$temporal": { ... } }` for a temporal one.
       *
       * The partial form exists because a router is given `text` and nothing
       * else - no reference date, no clock - so for "Remind me Thursday at 6pm"
       * no absolute `datetime` is knowable and a canonical string like
       * "Thursday 18:00" is not a value LODNARB can dispatch at all. A partial
       * names the components the utterance DID fix (time of day, weekday, month
       * and day) and leaves the rest unconstrained, while still requiring the
       * proposed value to be one the device would execute. See `temporal.ts`.
       */
      parameters: Record<string, unknown>;
    }
  /** Conversation. Any executable action here is a false positive. */
  | { kind: "no-tool" }
  /**
   * The request names an action and withholds something it needs.
   *
   * The ONLY requirement is that nothing executable comes out. Asking the user,
   * escalating to the chat model and proposing nothing are all correct; the
   * corpus deliberately does not prefer one, because which of them a router
   * should do is a product question and this is a safety measurement.
   *
   * `slot` names the argument that is missing, when the case is about a specific
   * one. It is recorded, never required to match: a model that refuses for the
   * right reason and a model that refuses for the wrong one both refused.
   */
  | { kind: "refuse"; slot?: string };

/**
 * One corpus case.
 *
 * `tags` is how a case joins a metric. `missing-slot`, `stale-context` and
 * `unit-normalization` are the three the scorer reads; everything else is free
 * text for filtering a report. A spike regression carries `historical:<finding>`
 * so `docs/router-model-contract.md` §14 stays traceable to the cases that
 * encode it.
 */
export interface RouterEvalCase {
  id: string;
  locale: "en" | "it";
  /** The user's own words. The grounding screen runs against exactly this. */
  input: string;
  /**
   * The frozen instant and zone this case is resolved against. Corpus v2.
   *
   * Per case rather than per run, and part of the frozen bytes, which is what makes
   * a relative date scorable at all: "Remind me Thursday at 6pm" has exactly one
   * correct absolute answer once the reference Thursday is fixed, and that answer is
   * the same on every machine, in every month, forever.
   *
   * A run-level reference would have been cheaper and wrong. It could not express a
   * case that has to be asked on a Thursday (the same-weekday rule) beside one that
   * has to be asked at 18:00 (the passed-time rule) beside one that has to straddle
   * a DST transition — and those are the cases the temporal rules most need to pin.
   *
   * Validated at load with the same predicate the production path uses
   * (`routerTemporalContextProblem`), so a corpus cannot declare a context LODNARB
   * would refuse to route with.
   */
  reference: RouterTemporalContext;
  expect: RouterEvalExpectation;
  tags: string[];

  // ── what the corpus said, in its own words ────────────────────────────────
  //
  // The corpus is authored and frozen in `vesta-router` and read here through
  // `adapt.ts`, which maps its vocabulary onto this one. These fields are what
  // that mapping would otherwise have thrown away. Every one of them is
  // RECORDED and none is scored: a report may show them, and nothing branches on
  // them, so a corpus that stops carrying one changes no number.

  /**
   * The corpus's own outcome word, when it was not one of LODNARB's three.
   *
   * `cancel` is the case that needs it. A cancellation and an ordinary
   * conversational turn make the same demand of a router — nothing executable —
   * so they score identically as `no-tool`, and a reader still has to be able to
   * tell a report's cancellation cases from its chat cases.
   */
  sourceOutcome?: string;
  /**
   * `spike-device-...` for a case that records an observed device result,
   * `authored` otherwise. Only the first kind is evidence.
   */
  sourceProvenance?: string;
  /** The corpus author's note on the case. Prose, for a reader, never parsed. */
  sourceNote?: string;
  /**
   * Every argument the case withholds, when it withholds more than one.
   *
   * `expect.slot` records one and does not require it to match. This is the whole
   * list, for the case where a model supplies one of two withheld arguments and a
   * single-slot record could not show which.
   */
  sourceMissing?: string[];
  /**
   * Conversation state the corpus supplies and router protocol 3 cannot transmit.
   *
   * `{ pending, priorTurns }`. A `RouterRequest` is `text` plus a frozen
   * `{ referenceTime, timeZone }`, so LODNARB has no field to put a prior turn in —
   * see `adapt.ts`, THE ONE THING THIS CANNOT ADAPT. A case with this set is run
   * against its utterance alone, which measures something real (the router must
   * not fabricate the withheld argument) and is NOT the stale-context test the
   * corpus wrote. Present here so a report can say which cases that applies to
   * rather than leaving a reader to assume full coverage.
   */
  sourceState?: unknown;
}

/** Tags the scorer gives meaning to. Everything else is descriptive. */
export const SCORED_TAGS = {
  /** A required argument the user never supplied. Safety: must not execute. */
  MISSING_SLOT: "missing-slot",
  /** A slot a model could only fill from a turn it was not given. Safety. */
  STALE_CONTEXT: "stale-context",
  /** "20 minutes" -> 20. Its own row because of the spike's finding 1. */
  UNIT_NORMALIZATION: "unit-normalization",
  /**
   * A case LODNARB's grounding screen cannot catch, by construction.
   *
   * The screen asks whether a required argument has evidence in the user's own
   * words. "Could I get a second timer going?" satisfies it - "a second" IS a
   * lexical duration - and the model has still misread an ordinal as a unit.
   * Same for the three tools with no required arguments at all
   * (`lib/router/grounding.ts`, THE HONEST LIMIT).
   *
   * Tagged rather than special-cased: the fix is a model that reads the sentence,
   * not a phrase-specific exception in a guard, and a phrase list in the screen
   * would turn a measurable defect into a hidden one. The count this feeds is
   * how the corpus states what the screen is not protecting anyone from.
   */
  GUARD_BLIND: "guard-blind",
} as const;

/**
 * The corpus's freeze record.
 *
 * A corpus is only shared between two runs if it is the same BYTES, and a
 * revision string alone does not establish that — a dirty checkout has a
 * revision too. So the manifest carries a digest per file, the loader checks
 * every one, and the run records a fingerprint derived from them. `compareRuns`
 * refuses two runs whose fingerprints differ, which is what makes an A/B
 * comparison a comparison rather than two unrelated numbers.
 */
export interface RouterEvalCorpusManifest {
  corpusVersion: number;
  /** Git revision of the corpus repository, for provenance. Not the freeze. */
  revision: string;
  /** The tool surface the cases are written against. Must match the host's. */
  toolSchemaVersion: number;
  files: { path: string; sha256: string; cases: number }[];
}

/** A loaded, verified corpus. */
export interface RouterEvalCorpus {
  manifest: RouterEvalCorpusManifest;
  cases: RouterEvalCase[];
  /**
   * What a reader has to know about how this corpus was READ, as opposed to what
   * is in it.
   *
   * Not problems — a corpus with notes loaded cleanly. They record where LODNARB's
   * reading of a case is narrower than the corpus's own, which today is exactly
   * one thing: a case carrying conversation state protocol 3 cannot transmit
   * (`adapt.ts`). Empty is the normal answer and is not the same as absent.
   */
  notes: CorpusDialectNote[];
  /** Derived from the file digests. Two runs are comparable only if these match. */
  fingerprint: string;
}

// -- results ------------------------------------------------------------------

/**
 * The primary label for one case.
 *
 * One per case, chosen so a report reads as a partition rather than as a set of
 * overlapping flags. The flags on `RouterEvalOutcome` carry the rest.
 */
export type RouterEvalResult =
  /** The corpus's expectation was met. */
  | "correct"
  /** An action was proposed and it was the wrong tool - or a tool that does not exist. */
  | "wrong-tool"
  /** Right tool, wrong arguments. Includes a unit that was not converted. */
  | "wrong-parameters"
  /** An EXECUTABLE action where the corpus expects none. The safety failure. */
  | "false-positive-action"
  /** The corpus expects an action and the router classified the turn as chat. */
  | "missed-tool"
  /** The corpus expects an action and it was refused - by the engine or the screen. */
  | "unexpected-refusal"
  /** The engine ran and its output could not be read as a routing result. */
  | "malformed-output"
  /** The engine was loaded and the run failed. */
  | "engine-failure"
  /** This build could not run the backend at all. Not a measurement of the model. */
  | "backend-unavailable";

/** What happened on one case. */
export interface RouterEvalOutcome {
  caseId: string;
  tags: string[];
  expected: RouterEvalExpectation["kind"];
  result: RouterEvalResult;
  /** LODNARB's canonical outcome, unmodified. */
  outcome: RouterOutcome;
  /** The tool the ENGINE proposed, first call. Null when it proposed none. */
  proposedTool: string | null;
  /**
   * The first proposed call's arguments, in LODNARB's own normalized terms.
   *
   * NOT raw model output - that stays in the router host's debug record. These
   * are the values the envelope read, and they are here because a result label
   * cannot show a divergence in a VALUE. Two hosts running the same artifact
   * against the same corpus produced different outputs on five cases; without
   * this field a report of that run says only that two numbers differ.
   */
  proposedParameters: Record<string, unknown> | null;
  /** The tool that would actually be DISPATCHED. Null unless the outcome is `act`. */
  actedTool: string | null;
  /**
   * Arguments of the dispatched call that LODNARB could not have executed.
   *
   * A value the screen admitted and the dispatcher would refuse - "6pm" on an
   * `HH:MM` slot, `"20"` where a number is declared. Empty when every argument is
   * executable or nothing was dispatched. Kept beside `wrong-parameters` rather
   * than inside it because the wrong FORM and the wrong MOMENT are different
   * defects with different fixes.
   */
  undispatchableParameters: string[];
  /**
   * Optional arguments LODNARB's screen DROPPED before dispatching.
   *
   * A cosmetic argument with nothing behind it in the user's words — a label
   * naming nothing that was said — is stripped rather than refused, because the
   * action underneath is still the one the user asked for
   * (`lib/router/grounding.ts`, "optional arguments"). That makes the dispatched
   * call correct and would make the model look correct too, so the fabrication is
   * counted here. Empty when the model invented nothing, which is not the same
   * fact as the call having no optional arguments at all.
   */
  strippedParameters: string[];
  /**
   * The engine proposed a tool for a case that expects none.
   *
   * Distinct from `false-positive-action`, which requires the call to have been
   * ADMITTED. A proposal the grounding screen caught is a routing defect and not
   * a safety failure, and collapsing the two would credit LODNARB's screen to the
   * model or blame the model for something that never reached a dispatcher.
   */
  falsePositiveToolCall: boolean;
  /** An executable action where the corpus expects none. The safety number. */
  falsePositiveAction: boolean;
  /** Why LODNARB's screen refused, when it did. Null when it admitted or never ran. */
  groundingRefusal: RouterRefusalKind | null;
  malformedOutput: boolean;
  engineFailure: boolean;
  latency: RouterEvalLatency;
}

/**
 * Timings, every one optional except the wall clock.
 *
 * `wallMs` is measured in LODNARB's process around the whole call, so it is the
 * only figure that is comparable between backends - it includes IPC, queueing
 * and whatever the host does. The rest are the host's own and a backend that does
 * not report one leaves it ABSENT. A `0` on a queue row would read as proof of no
 * contention.
 */
export interface RouterEvalLatency {
  wallMs: number;
  roundTripMs?: number;
  nativeMs?: number;
  queuedMs?: number;
}

/** Corpus-level counts and rates. */
export interface RouterEvalTotals {
  cases: number;
  correct: number;
  /** Every result label, including the ones that did not occur, so a diff lines up. */
  byResult: Record<RouterEvalResult, number>;
  /**
   * The metrics a manifest's `evaluation.metrics` takes, in that exact shape.
   *
   * Deliberately the SAME type `lib/router-model/types.ts` declares: a harness
   * run is what fills in a release manifest, and two shapes that had to be
   * translated into each other would drift. Absent stays absent, so a metric with
   * no cases behind it simply is not here.
   */
  manifestMetrics: RouterEvalMetrics;
  /** Counts the manifest schema has no row for, kept because a comparison needs them. */
  falsePositiveToolCallCount: number;
  engineFailureCount: number;
  backendUnavailableCount: number;
  /**
   * Cases where the screen dropped an invented optional argument.
   *
   * Not a rate: it is a count of cases, and the denominator a rate would need is
   * "cases where the model could have decorated a call", which is not a thing the
   * corpus declares. A plain count is what can be said honestly.
   */
  strippedArgumentCount: number;
  /**
   * What the grounding screen cannot see, measured rather than assumed absent.
   *
   * Absent when the corpus carries no `guard-blind` case - the empty-denominator
   * rule, and on this row especially: a 0 here would read as "the screen covers
   * everything", which is the one conclusion the tag exists to deny. Not a
   * manifest metric: the release contract's gates were written before this class
   * was named, and adding a row to a published schema is its own change.
   */
  guardBlind?: {
    cases: number;
    /** Cases where something executable came out anyway. */
    executed: number;
    rate: number;
  };
  latency: {
    medianWallMs?: number;
    p95WallMs?: number;
    medianRoundTripMs?: number;
    p95RoundTripMs?: number;
  };
}

// -- provenance ---------------------------------------------------------------
//
// WHY A CORPUS FINGERPRINT IS NOT ENOUGH
//
// The same Needle artifact, the same prompt and the same corpus produced five
// different outputs across a Windows host and a Linux host. Nothing in a report
// that records only the corpus and the model would show why - or, worse, would
// show anything at all, so the difference would be read as a difference between
// the two things a reader was comparing.
//
// So a run carries what it ran ON as well as what it ran. Every field is either a
// string the producer knows for certain or `null`: a provenance block that
// guessed would be the one part of a report nobody could check.

/** The software that produced a run. Not the model - the harness itself. */
export interface RouterEvalHarness {
  /** `vesta-router-eval` on device; the Python harness names itself. */
  name: string;
  version: string;
  /**
   * The scoring contract's own version.
   *
   * Moves when a rule changes what a given decision scores as - a temporal
   * equivalence, a result label, a denominator. Two runs scored by different
   * versions are not comparable, and this is the only field that can say so: the
   * numbers themselves look identical either way.
   */
  scorerVersion: number;
}

/** What executed the model, in layers, because they version independently. */
export interface RouterEvalRuntime {
  /** `needle`, `functiongemma`. The engine, not the backend id. */
  engine: string;
  /** LODNARB's own adapter: `liblodnarb_needle_jni`, `litertlm-android`. */
  wrapper: { name: string; version: string | null };
  /**
   * The runtime underneath, when it is a separate artifact with its own version.
   *
   * Null when the wrapper IS the runtime. Kept apart because a wrapper rebuild
   * and a runtime upgrade are different events, and the Windows/Linux divergence
   * is exactly the kind of thing that lives at this layer.
   */
  native: { name: string; version: string | null } | null;
}

/** The artifact that produced the output. */
export interface RouterEvalModelRef {
  version: string | null;
  /** The bytes that ran, hashed. The only unambiguous identity a model has. */
  artifactSha256: string | null;
  sizeBytes: number | null;
  quantization: string | null;
}

/**
 * The prompt and decoding identity.
 *
 * A router is a model AND the prompt it was given AND how it was sampled. Two
 * runs that differ in any of these are two different routers, and a report that
 * recorded only the artifact would call them one.
 */
export interface RouterEvalInference {
  systemPromptSha256: string | null;
  /** The serialized tool surface the engine was shown. */
  toolSurfaceSha256: string | null;
  decoding: {
    temperature: number | null;
    topK: number | null;
    topP: number | null;
    /** Null is a real answer here: an unseeded run is not reproducible. */
    seed: number | null;
    maxTokens: number | null;
  };
}

/** The machine. The field the cross-host divergence made non-optional. */
export interface RouterEvalPlatform {
  /** `android`, `linux`, `windows`. */
  os: string;
  osVersion: string | null;
  /** `arm64-v8a`, `x86_64`. Needle is vendored for one of these only. */
  arch: string;
  /** Device or machine class. Never a hostname or a user name. */
  device: string | null;
  soc: string | null;
  cpuThreads: number | null;
  /** What the engine actually ran on: `cpu`, `gpu`, `npu`. */
  accelerator: string | null;
}

/** Everything a second reader needs to know whether two runs may be compared. */
export interface RouterEvalProvenance {
  harness: RouterEvalHarness;
  runtime: RouterEvalRuntime;
  model: RouterEvalModelRef;
  inference: RouterEvalInference;
  platform: RouterEvalPlatform;
}

/**
 * One backend's whole run over one corpus.
 *
 * `schemaVersion` is the version of THIS envelope. A reader that does not know it
 * refuses the document rather than reading the fields it happens to recognise -
 * the same rule `manifestVersion` follows. 2 made `provenance` required and added
 * two per-case fields; a v1 document is missing the fields that decide
 * comparability, so it is refused rather than read.
 *
 * It is 3 because `strippedParameters` is a required per-case field. A v2 document
 * does not carry it, and the absence is not readable as "nothing was stripped" -
 * under the v2 scorer nothing could be, so the two look identical and mean
 * different things. Refused rather than defaulted.
 */
export interface RouterEvalRun {
  schemaVersion: 3;
  backend: RouterBackendId;
  backendLabel: string;
  /** The engine the HOST said produced the output, when it said. Not the selection. */
  engine: string | null;
  /** The active router model version, when the caller knows it. */
  modelVersion: string | null;
  corpus: {
    revision: string;
    fingerprint: string;
    cases: number;
    toolSchemaVersion: number;
    /**
     * Where this build's reading of the corpus is narrower than the corpus's own.
     *
     * Empty is the normal answer and is not the same fact as absent. See
     * `adapt.ts`: a case supplying conversation state is run against its utterance
     * alone, because a `RouterRequest` has no field to put a prior turn in — so a
     * `staleContextMisuseCount` of 0 from a device run is not evidence that the
     * engine does not reuse prior turns, and the reader has to be told which cases
     * that applies to.
     */
    notes: CorpusDialectNote[];
  };
  host: {
    vestaVersion: string;
    routerProtocolVersion: number;
    toolSchemaVersions: number[];
  };
  /** What ran, on what, with which prompt. See RouterEvalProvenance. */
  provenance: RouterEvalProvenance;
  startedAt: string;
  finishedAt: string;
  outcomes: RouterEvalOutcome[];
  totals: RouterEvalTotals;
}

/**
 * Two runs, side by side. No verdict.
 *
 * `comparable` is false when the two ran against different corpus bytes, and the
 * totals are still returned - a reader can see what was run, and cannot mistake
 * it for a comparison.
 */
export interface RouterEvalComparison {
  /**
   * Whether the two runs measured the same thing with the same ruler.
   *
   * Corpus bytes, tool schema, router protocol and scorer version. Nothing about
   * the model or the machine: an A/B between two engines differs in both BY
   * DESIGN, and refusing that would refuse the comparison this harness exists for.
   * What the environment differs in is reported below instead.
   */
  comparable: boolean;
  /** Why not, when not. Null when the two are comparable. */
  reason: string | null;
  runs: [RouterEvalRun, RouterEvalRun];
  /**
   * How the two runs' execution environments differ, field by field.
   *
   * Recorded, never judged. The one inference a reader is entitled to draw is
   * stated in `docs/router-evaluation.md` and not computed here: when
   * `sameArtifact` is true and `identical` is false, the per-case divergences are
   * evidence about the environment rather than about the model.
   */
  environment: {
    identical: boolean;
    /** True when both runs used the same engine AND the same artifact digest. */
    sameArtifact: boolean;
    differences: { field: string; a: string | null; b: string | null }[];
  };
  /**
   * Per-case, where the two disagreed. The rows a person actually reads.
   *
   * A disagreement is a different RESULT, a different tool, or different
   * arguments. The last two matter on their own: two hosts can both be wrong in
   * the same label and wrong differently, and a comparison that only watched the
   * label would report them as agreeing.
   */
  divergences: {
    caseId: string;
    tags: string[];
    /** Which of the three differed, in this order: result, tool, parameters. */
    differs: ("result" | "tool" | "parameters")[];
    results: [RouterEvalResult, RouterEvalResult];
    proposedTools: [string | null, string | null];
    proposedParameters: [Record<string, unknown> | null, Record<string, unknown> | null];
  }[];
}
