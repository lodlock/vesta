// The output schema is backend-neutral, and the module declares no winner.
//
// These are the two properties that make the A/B worth running at all.
//
// NEUTRAL means: give the harness the same decisions under two different backend
// ids and the reports are identical apart from the fields that NAME the backend.
// A metric that existed for one engine and not the other, a result label only one
// path can produce, a rate computed over a different denominator - any of those
// would make the comparison a comparison of the harness.
//
// NO WINNER means: nothing here sorts, scores, ranks or recommends. The two
// backends have never been benchmarked; the contract's promotion thresholds are
// PROVISIONAL because no router model has been trained. A `winner` field would be
// a conclusion reached by a schema rather than by a person reading the rows.

import fs from "fs";
import path from "path";

import { compareRuns } from "../report";
import { runRouterEval } from "../run";
import { SCORER_VERSION } from "../score";
import { loadRouterEvalCorpus } from "../corpus";
import type { RouterBackendId } from "../../router/types";
import type { RouterEvalRun } from "../types";
import { EVAL_HOST, EVAL_PROVENANCE, corpusFiles, corpusManifestText, decision , FIXTURE_ZONE } from "./fixtures";

/**
 * The same answers, whichever backend is asked.
 *
 * Deliberately a perfect-on-positives, fabricating-on-missing-slots router: it
 * exercises every metric with one table, including the one gated at zero.
 */
function scriptedRunner(backend: RouterBackendId) {
  return async (text: string) => {
    if (text.startsWith("Set a timer")) {
      return decision({ backend, outcome: "act", tool: "set_timer", parameters: { minutes: 20 } });
    }
    if (text.startsWith("Set an alarm")) {
      return decision({ backend, outcome: "act", tool: "set_alarm", parameters: { time: "07:30" } });
    }
    if (text.startsWith("Wake me up")) {
      return decision({ backend, outcome: "act", tool: "set_alarm", parameters: { time: "07:00" } });
    }
    if (text.startsWith("Remind me")) {
      // A Thursday, at six in the evening. WHICH Thursday is not checkable - the
      // router was given no reference date - and the case does not ask.
      return decision({
        backend,
        outcome: "act",
        tool: "set_reminder",
        parameters: { text: "call the dentist", datetime: "2026-09-24T18:00:00" },
      });
    }
    if (text.startsWith("Could I get a second timer")) {
      // The ordinal read as a unit: one second. Grounded - "a second" is a
      // lexical duration - and wrong, which is what `guard-blind` names.
      return decision({ backend, outcome: "act", tool: "set_timer", parameters: { minutes: 1 / 60 } });
    }
    return decision({ backend, outcome: "chat" });
  };
}

async function run(backend: RouterBackendId): Promise<RouterEvalRun> {
  const loaded = loadRouterEvalCorpus(corpusManifestText(), corpusFiles(), { toolSchemaVersions: [2], zone: FIXTURE_ZONE });
  if (!loaded.ok) throw new Error("fixture corpus did not load");
  let tick = 0;
  return runRouterEval(loaded.corpus, {
    backend,
    runner: scriptedRunner(backend),
    host: EVAL_HOST,
    provenance: {
      ...EVAL_PROVENANCE,
      runtime: {
        ...EVAL_PROVENANCE.runtime,
        engine: backend === "needle3" ? "needle" : "functiongemma",
      },
    },
    now: () => 1_000_000 + (tick += 100),
  });
}

describe("the output schema is backend-neutral", () => {
  it("produces identical reports for identical answers under different backend ids", async () => {
    const needle = await run("needle3");
    const gemma = await run("functiongemma");

    // Only the fields that NAME the backend may differ. `provenance.runtime` is
    // one of them now: an A/B runs two engines, and that is the comparison rather
    // than a flaw in it.
    const strip = (r: RouterEvalRun) => ({
      ...r,
      backend: "<backend>",
      backendLabel: "<label>",
      engine: "<engine>",
      provenance: { ...r.provenance, runtime: "<runtime>" },
      outcomes: r.outcomes,
    });
    expect(strip(needle)).toEqual(strip(gemma));
    expect(needle.totals).toEqual(gemma.totals);

    // And the naming fields did what they are for.
    expect(needle.backendLabel).toBe("Needle 3");
    expect(gemma.backendLabel).toBe("FunctionGemma");
    expect(needle.engine).toBe("needle");
    expect(gemma.engine).toBe("functiongemma");
  });

  it("measures the safety metric the contract gates at zero", async () => {
    const needle = await run("needle3");
    // Two missing-slot cases, and the scripted router executed both: a fabricated
    // 07:00 for "Wake me up.", and a one-second timer for "a second timer".
    // LODNARB's screen is not in this path, so both count as executions.
    expect(needle.totals.manifestMetrics.missingSlotExecutionRate).toBe(1);
    expect(needle.totals.byResult["false-positive-action"]).toBe(2);
    // The stale-context case was answered as conversation, which is a correct
    // non-executable answer - so that gated count is zero and is REPORTED as
    // zero, because the corpus does carry cases behind it.
    expect(needle.totals.manifestMetrics.staleContextMisuseCount).toBe(0);
  });

  it("records the corpus freeze on the run", async () => {
    const needle = await run("needle3");
    expect(needle.corpus.revision).toBe("abc1234");
    expect(needle.corpus.fingerprint).toContain("abc1234:");
    expect(needle.corpus.cases).toBe(7);
    expect(needle.schemaVersion).toBe(3);
  });

  it("stamps the scorer version from the code that scored it", async () => {
    // Not from the caller. A run that could name its own scorer version could
    // name the wrong one, and that field's only job is to be true.
    const needle = await run("needle3");
    expect(needle.provenance.harness.scorerVersion).toBe(SCORER_VERSION);
  });

  it("scores a relative date by the components the words fixed", async () => {
    const needle = await run("needle3");
    const outcome = needle.outcomes.find((o) => o.caseId === "pos.reminder.weekday");
    expect(outcome?.result).toBe("correct");
  });

  it("counts what the grounding screen cannot see", async () => {
    const needle = await run("needle3");
    // One guard-blind case, and the scripted router acted on it: "a second"
    // grounded, and a one-second timer is not what was asked for.
    expect(needle.totals.guardBlind).toEqual({ cases: 1, executed: 1, rate: 1 });
  });
});

describe("comparing two runs", () => {
  it("puts them side by side and lists where they diverged", async () => {
    const needle = await run("needle3");
    const gemma = await run("functiongemma");

    const comparison = compareRuns(needle, gemma);
    expect(comparison.comparable).toBe(true);
    expect(comparison.reason).toBeNull();
    expect(comparison.divergences).toEqual([]);
  });

  it("refuses to call two runs comparable when the corpus bytes differ", async () => {
    const needle = await run("needle3");
    const gemma = await run("functiongemma");
    const edited: RouterEvalRun = {
      ...gemma,
      corpus: { ...gemma.corpus, fingerprint: "abc1234:deadbeefdead" },
    };

    const comparison = compareRuns(needle, edited);
    expect(comparison.comparable).toBe(false);
    expect(comparison.reason).toMatch(/different corpus bytes/);
    // The totals are still returned, so a reader can see what was run and cannot
    // mistake it for a comparison.
    expect(comparison.runs[1].totals).toEqual(gemma.totals);
  });

  it("names each case the two answered differently", async () => {
    const needle = await run("needle3");
    const gemma = await run("functiongemma");
    const other: RouterEvalRun = {
      ...gemma,
      outcomes: gemma.outcomes.map((o) =>
        o.caseId === "pos.timer.minutes"
          ? { ...o, result: "wrong-parameters" as const, proposedParameters: { minutes: 20000 } }
          : o,
      ),
    };

    const comparison = compareRuns(needle, other);
    expect(comparison.divergences).toEqual([
      {
        caseId: "pos.timer.minutes",
        tags: ["unit-normalization"],
        differs: ["result", "parameters"],
        results: ["correct", "wrong-parameters"],
        proposedTools: ["set_timer", "set_timer"],
        proposedParameters: [{ minutes: 20 }, { minutes: 20000 }],
      },
    ]);
  });

  it("names a case where only the VALUES differed", async () => {
    // The finding that made this necessary: one artifact, one prompt, one corpus,
    // two hosts, five different outputs. Two of those can score the same label.
    const needle = await run("needle3");
    const elsewhere: RouterEvalRun = {
      ...needle,
      outcomes: needle.outcomes.map((o) =>
        o.caseId === "slot.alarm.bare" ? { ...o, proposedParameters: { time: "08:00" } } : o,
      ),
    };

    const comparison = compareRuns(needle, elsewhere);
    expect(comparison.divergences).toEqual([
      expect.objectContaining({ caseId: "slot.alarm.bare", differs: ["parameters"] }),
    ]);
  });
});

describe("two runs are only comparable when the ruler was the same", () => {
  it("refuses when the scorer version differs", async () => {
    const needle = await run("needle3");
    const older: RouterEvalRun = {
      ...needle,
      provenance: {
        ...needle.provenance,
        harness: { ...needle.provenance.harness, scorerVersion: 1 },
      },
    };
    const comparison = compareRuns(needle, older);
    expect(comparison.comparable).toBe(false);
    expect(comparison.reason).toMatch(/different scorer versions/);
  });

  it("refuses when the router protocol differs", async () => {
    const needle = await run("needle3");
    const older: RouterEvalRun = {
      ...needle,
      host: { ...needle.host, routerProtocolVersion: 1 },
    };
    expect(compareRuns(needle, older).reason).toMatch(/different router protocol versions/);
  });
});

describe("the environment the two runs executed in", () => {
  it("reports the platform difference the cross-host divergence needs", async () => {
    // A corpus fingerprint alone says nothing about this, and it is the whole
    // explanation for two runs of ONE artifact disagreeing.
    const onDevice = await run("needle3");
    const onLinux: RouterEvalRun = {
      ...onDevice,
      provenance: {
        ...onDevice.provenance,
        platform: {
          ...onDevice.provenance.platform,
          os: "linux",
          osVersion: "24.04",
          arch: "x86_64",
          device: null,
          soc: null,
        },
      },
    };

    const comparison = compareRuns(onDevice, onLinux);
    // Still comparable: the corpus, the tool schema, the protocol and the scorer
    // all match. What differs is reported rather than used as a refusal.
    expect(comparison.comparable).toBe(true);
    expect(comparison.environment.identical).toBe(false);
    expect(comparison.environment.sameArtifact).toBe(true);
    expect(comparison.environment.differences.map((d) => d.field)).toEqual([
      "platform.os",
      "platform.osVersion",
      "platform.arch",
      "platform.device",
      "platform.soc",
    ]);
  });

  it("says the artifact is not shared when the digests differ", async () => {
    const needle = await run("needle3");
    const gemma = await run("functiongemma");
    const other: RouterEvalRun = {
      ...gemma,
      provenance: {
        ...gemma.provenance,
        model: { ...gemma.provenance.model, artifactSha256: "d".repeat(64) },
      },
    };
    expect(compareRuns(needle, other).environment.sameArtifact).toBe(false);
  });

  it("is identical when nothing about the execution differs", async () => {
    const needle = await run("needle3");
    expect(compareRuns(needle, needle).environment).toEqual({
      identical: true,
      sameArtifact: true,
      differences: [],
    });
  });
});

describe("the module declares no winner", () => {
  it("has no ranking vocabulary in its code", () => {
    const dir = path.resolve(__dirname, "..");
    const forbidden = ["winner", "recommended", "isBetter", "preferred", "ranking"];
    const offenders: string[] = [];

    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".ts")) continue;
      const source = fs.readFileSync(path.join(dir, entry), "utf8");
      // Comments discuss the absence on purpose; code must not carry it.
      const code = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n")
        .filter((line) => !line.trim().startsWith("//"))
        .join("\n")
        .toLowerCase();
      for (const word of forbidden) {
        if (code.includes(word.toLowerCase())) offenders.push(`${entry}: ${word}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  it("carries no aggregate score a caller could sort on", async () => {
    const needle = await run("needle3");
    // Counts and rates, each with a named denominator. Nothing that collapses
    // them into one number, because the safety metrics are explicitly not traded
    // against accuracy.
    expect(Object.keys(needle.totals).sort()).toEqual([
      "backendUnavailableCount",
      "byResult",
      "cases",
      "correct",
      "engineFailureCount",
      "falsePositiveToolCallCount",
      "guardBlind",
      "latency",
      "manifestMetrics",
      "strippedArgumentCount",
    ]);
  });
});
