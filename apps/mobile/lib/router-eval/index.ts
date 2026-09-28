// The router evaluation harness: one frozen corpus, any backend, one report.
//
// The corpus itself lives in `vesta-router` and is read by the caller; this
// module verifies its freeze, runs it, scores it and emits a machine-readable
// run. See `docs/router-evaluation.md` for the placement, the command and the
// blocker that still stands between here and an official Needle-vs-FunctionGemma
// number.
//
// NOTHING IMPORTS THIS YET, and `device-runner.ts` is the only file in it that
// touches the transport. The default router backend is unchanged.

export {
  corpusFingerprint,
  describeCorpusProblems,
  loadRouterEvalCorpus,
  parseCorpusManifest,
  SUPPORTED_CORPUS_VERSIONS,
  type CorpusFile,
  type CorpusLoadResult,
  type CorpusProblem,
} from "./corpus";

export { latencyFrom, SCORER_VERSION, scoreCase } from "./score";
export { compareRuns, totalsFor } from "./report";
export {
  runRouterEval,
  type RouterEvalProvenanceInput,
  type RouterEvalRunner,
  type RunEvalOptions,
} from "./run";
export { deviceRouterEvalRunner } from "./device-runner";

export {
  canonicalTemporal,
  isTemporalPartial,
  matchesTemporalPartial,
  partialComponentsFor,
  readTemporalPartial,
  temporalFormat,
  temporalPartialProblems,
  TEMPORAL_PARTIAL_KEY,
  type CanonicalTemporal,
  type TemporalFormat,
  type TemporalPartial,
} from "./temporal";

export { adaptCorpusCase, type CorpusDialectNote } from "./adapt";

export {
  SCORED_TAGS,
  type RouterEvalCase,
  type RouterEvalComparison,
  type RouterEvalCorpus,
  type RouterEvalCorpusManifest,
  type RouterEvalExpectation,
  type RouterEvalLatency,
  type RouterEvalHarness,
  type RouterEvalInference,
  type RouterEvalModelRef,
  type RouterEvalOutcome,
  type RouterEvalPlatform,
  type RouterEvalProvenance,
  type RouterEvalResult,
  type RouterEvalRun,
  type RouterEvalRuntime,
  type RouterEvalTotals,
} from "./types";
