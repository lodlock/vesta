// Running a corpus through one backend. The harness, over a runner port.
//
// THE RUNNER IS A PORT, AND THAT IS WHAT MAKES THE HARNESS TESTABLE
//
// `RouterEvalRunner` is "give me a decision for this text". On device it is
// `routeRequest` bound to a backend (`device-runner.ts`); in a test it is a table
// of canned decisions. So every property worth asserting - scoring, totals, the
// absent-denominator rule, backend neutrality, what happens when the engine fails
// halfway through - is checked with no device, no native module and no model.
//
// SEQUENTIAL, ALWAYS
//
// One case at a time, in corpus order. The router host serializes native calls on
// one worker thread anyway, so concurrency would buy nothing; and it would ruin
// the only latency figure that is comparable between backends, because a queued
// call's wall time measures the queue rather than the engine. `serialized` in the
// transport already reports contention, and a harness that produced it on purpose
// would be measuring itself.
//
// IT DOES NOT STOP ON FAILURE
//
// A case that fails - malformed output, an engine fault, an unavailable backend -
// is RECORDED and the run continues. A harness that aborted on the first failure
// would report nothing about a model that fails on case 3 of 60, which is exactly
// the model a comparison most needs to describe.
//
// NO RAW MODEL OUTPUT IS REQUESTED
//
// `includeRawOutput` is never set. An eval report is a document a person reads
// and pastes into an issue; the engine's native output belongs in the router
// host's own debug record, correlated with the input that produced it
// (`docs/router-backends.md` §4). The one exception the routing lane already
// makes - output that broke the parser, which the Needle adapter attaches because
// there is no other record of it - is not propagated into a report here either:
// the outcome records THAT the output was malformed, and the bytes stay in the
// host's log.

import { routerBackendLabel } from "../router/registry";
import type { RouterBackendId, RouterDecision, RouterTemporalContext } from "../router/types";
import { totalsFor } from "./report";
import { latencyFrom, SCORER_VERSION, scoreCase } from "./score";
import type {
  RouterEvalCorpus,
  RouterEvalHarness,
  RouterEvalOutcome,
  RouterEvalProvenance,
  RouterEvalRun,
} from "./types";

/**
 * One request in, one canonical decision out. Whatever produced it.
 *
 * Takes the case's frozen temporal context as well as its words, and takes it as a
 * PARAMETER rather than reading a clock, because that is the whole point of router
 * protocol 3: the same corpus run twice, on two machines, in two months, asks the
 * engine the identical question. A runner that captured `new Date()` would make every
 * relative-date case a measurement of when the run happened.
 */
export type RouterEvalRunner = (
  text: string,
  temporal: RouterTemporalContext,
) => Promise<RouterDecision>;

/**
 * The provenance a caller supplies.
 *
 * Everything except `scorerVersion`, which this module stamps from the code that
 * actually did the scoring. A caller that could name its own scorer version could
 * name the wrong one, and the one thing that field has to be is true.
 */
export type RouterEvalProvenanceInput = Omit<RouterEvalProvenance, "harness"> & {
  harness: Omit<RouterEvalHarness, "scorerVersion">;
};

export interface RunEvalOptions {
  backend: RouterBackendId;
  runner: RouterEvalRunner;
  host: { vestaVersion: string; routerProtocolVersion: number; toolSchemaVersions: number[] };
  /**
   * What ran, on what, with which prompt. Required, and not defaulted.
   *
   * There is no sensible default: a report that guessed its own platform or left
   * the artifact digest out would be a report two people could compare when they
   * must not. The same Needle artifact and corpus produced five different outputs
   * across a Windows host and a Linux host, and a run that did not carry the host
   * would have shown that as a difference between the models.
   */
  provenance: RouterEvalProvenanceInput;
  /** The active router model version, when the caller knows it. Null when it does not. */
  modelVersion?: string | null;
  /** Injected so a run's timestamps and latencies are assertable. */
  now?: () => number;
  /** Called after each case, for a progress row. Never given raw model output. */
  onProgress?: (done: number, total: number, outcome: RouterEvalOutcome) => void;
}

/** Runs every case, in order, and returns the machine-readable run. */
export async function runRouterEval(
  corpus: RouterEvalCorpus,
  options: RunEvalOptions,
): Promise<RouterEvalRun> {
  const clock = options.now ?? (() => Date.now());
  const startedAtMs = clock();
  const outcomes: RouterEvalOutcome[] = [];

  // The engine the HOST reported, taken from the first decision that named one -
  // not from the selection. They agree on a correct host, and the difference is
  // exactly what a report needs to be able to show.
  let reportedEngine: string | null = null;

  for (const evalCase of corpus.cases) {
    const before = clock();
    const decision = await options.runner(evalCase.input, evalCase.reference);
    const wallMs = clock() - before;

    if (reportedEngine === null) reportedEngine = decision.diagnostics.engine;

    const outcome = scoreCase(evalCase, decision, latencyFrom(decision, wallMs));
    outcomes.push(outcome);
    options.onProgress?.(outcomes.length, corpus.cases.length, outcome);
  }

  const finishedAtMs = clock();

  return {
    schemaVersion: 3,
    backend: options.backend,
    backendLabel: routerBackendLabel(options.backend),
    engine: reportedEngine,
    modelVersion: options.modelVersion ?? null,
    corpus: {
      revision: corpus.manifest.revision,
      fingerprint: corpus.fingerprint,
      cases: corpus.cases.length,
      toolSchemaVersion: corpus.manifest.toolSchemaVersion,
      // Where LODNARB's reading of a case is narrower than the corpus's own. Today
      // that is exactly one thing — a case carrying conversation state protocol 3
      // cannot transmit — and it belongs in the REPORT rather than only in the
      // loader, because the reader who must not mistake a stale-context row for
      // full coverage is the one holding the report.
      notes: corpus.notes,
    },
    host: {
      vestaVersion: options.host.vestaVersion,
      routerProtocolVersion: options.host.routerProtocolVersion,
      toolSchemaVersions: options.host.toolSchemaVersions,
    },
    provenance: {
      ...options.provenance,
      harness: { ...options.provenance.harness, scorerVersion: SCORER_VERSION },
    },
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    outcomes,
    totals: totalsFor(outcomes),
  };
}
