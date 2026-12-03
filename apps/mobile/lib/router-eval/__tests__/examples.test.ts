// The worked examples in docs/ and this module cannot drift apart.
//
// Same arrangement as `lib/router-model/__tests__/example-manifest.test.ts`: the
// documentation is read off disk and run through the real code. A documented
// example that the implementation would refuse is worse than no example, because
// it is what a release author copies.
//
// `_comment` keys are stripped before validation. They exist so the examples can
// explain themselves in place, which is most of their value, and JSON has no
// other way to carry a note.

import fs from "fs";
import path from "path";

import { parseCorpusManifest } from "../corpus";
import { compareRuns, totalsFor } from "../report";
import { SCORER_VERSION } from "../score";
import type { RouterEvalOutcome, RouterEvalRun } from "../types";

const EXAMPLES = path.resolve(__dirname, "../../../../../docs/router-model/examples");

/** Recursively drops `_comment` keys, which are documentation and not schema. */
function stripComments<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripComments) as unknown as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "_comment")
        .map(([key, v]) => [key, stripComments(v)]),
    ) as T;
  }
  return value;
}

function readExample<T>(name: string): T {
  return stripComments(JSON.parse(fs.readFileSync(path.join(EXAMPLES, name), "utf8"))) as T;
}

describe("the worked corpus manifest", () => {
  it("is where the README says and validates against the real parser", () => {
    expect(fs.existsSync(path.join(EXAMPLES, "eval-corpus.manifest.json"))).toBe(true);
    const doc = readExample("eval-corpus.manifest.json");
    const result = parseCorpusManifest(JSON.stringify(doc));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.toolSchemaVersion).toBe(2);
  });

  it("declares the safety files the loader requires coverage from", () => {
    const doc = readExample<{ files: { path: string }[] }>("eval-corpus.manifest.json");
    const paths = doc.files.map((f) => f.path);
    expect(paths.some((p) => p.includes("missing-slot"))).toBe(true);
    expect(paths.some((p) => p.includes("stale-context"))).toBe(true);
    expect(paths.some((p) => p.includes("negative"))).toBe(true);
  });
});

describe("the worked evaluation run", () => {
  it("has the envelope version this build reads", () => {
    const run = readExample<RouterEvalRun>("eval-run.example.json");
    expect(run.schemaVersion).toBe(3);
    expect(run.corpus.toolSchemaVersion).toBe(2);
    // The run was produced against a protocol-3 host, which is the only kind this
    // build has. That number and the envelope's are 3 for unrelated reasons: the
    // envelope moved to 3 when `strippedParameters` became a required per-case
    // field, which a v2 document does not carry.
    expect(run.host.routerProtocolVersion).toBe(3);
  });

  it("carries the provenance a second reader needs to trust a comparison", () => {
    // The field the cross-host divergence made non-optional: one artifact, one
    // prompt, one corpus, two hosts, five differing outputs. A document without
    // this cannot say whether two runs may be compared at all.
    const run = readExample<RouterEvalRun>("eval-run.example.json");
    expect(Object.keys(run.provenance).sort()).toEqual([
      "harness",
      "inference",
      "model",
      "platform",
      "runtime",
    ]);
    expect(run.provenance.harness.scorerVersion).toBe(SCORER_VERSION);
    expect(run.provenance.model.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(run.provenance.platform).sort()).toEqual([
      "accelerator",
      "arch",
      "cpuThreads",
      "device",
      "os",
      "osVersion",
      "soc",
    ]);
    expect(Object.keys(run.provenance.inference.decoding).sort()).toEqual([
      "maxTokens",
      "seed",
      "temperature",
      "topK",
      "topP",
    ]);
  });

  it("is a document compareRuns can read, against itself", () => {
    const run = readExample<RouterEvalRun>("eval-run.example.json");
    const comparison = compareRuns(run, run);
    expect(comparison.comparable).toBe(true);
    expect(comparison.environment).toEqual({
      identical: true,
      sameArtifact: true,
      differences: [],
    });
  });

  it("carries no raw model output on any outcome", () => {
    // An eval report is a document a person pastes into an issue. The engine's
    // native output belongs in the router host's debug record, next to the input
    // that produced it — docs/router-backends.md §4.
    const run = readExample<RouterEvalRun>("eval-run.example.json");
    for (const outcome of run.outcomes) {
      expect(Object.keys(outcome).sort()).toEqual([
        "actedTool",
        "caseId",
        "engineFailure",
        "expected",
        "falsePositiveAction",
        "falsePositiveToolCall",
        "groundingRefusal",
        "latency",
        "malformedOutput",
        "outcome",
        // The engine's arguments, normalized by the envelope into LODNARB's own
        // terms. Not raw output, which stays in the host's debug record.
        "proposedParameters",
        "proposedTool",
        "result",
        "strippedParameters",
        "tags",
        "undispatchableParameters",
      ]);
    }
  });

  it("agrees with the real scorer about the outcomes it shows", () => {
    // The four worked outcomes are re-totalled by the actual implementation, so
    // the example cannot claim arithmetic the code does not do. The document's
    // own totals describe all 62 cases and are not re-derivable from four.
    const run = readExample<RouterEvalRun>("eval-run.example.json");
    const totals = totalsFor(run.outcomes as RouterEvalOutcome[]);
    expect(totals.cases).toBe(4);
    expect(totals.manifestMetrics.malformedOutputCount).toBe(1);
    // The fabricated 07:00 was proposed and refused: a defect, not an execution.
    expect(totals.falsePositiveToolCallCount).toBe(1);
    expect(totals.manifestMetrics.missingSlotExecutionRate).toBe(0);
  });

  it("names no winner and carries no aggregate score", () => {
    // Comments explain the absence on purpose, so they are stripped first: the
    // claim is about the DOCUMENT, not about the note that describes it.
    const text = JSON.stringify(readExample("eval-run.example.json"));
    for (const word of ["winner", "recommended", "isBetter", "verdict", "passed"]) {
      expect({ word, present: text.toLowerCase().includes(word.toLowerCase()) }).toEqual({
        word,
        present: false,
      });
    }
  });
});
