// Loading a corpus, and refusing one that cannot be trusted to be the same one.
//
// The freeze is the whole subject here. An A/B is only a comparison if both
// engines saw the same bytes, and a revision string does not establish that - a
// dirty checkout has a revision too. So the loader checks a digest and a case
// count per file, and every way that can go wrong is a refusal rather than a
// warning.

import { corpusFingerprint, loadRouterEvalCorpus, parseCorpusManifest } from "../corpus";
import {
  NEGATIVE_LINES,
  POSITIVE_LINES,
  corpusFiles,
  corpusManifestText,
  sha256,
  FIXTURE_ZONE,
  FIXTURE_REFERENCE,
} from "./fixtures";

const OPTIONS = { toolSchemaVersions: [2], zone: FIXTURE_ZONE };

describe("a well-formed corpus loads", () => {
  it("parses every case and fingerprints the bytes", () => {
    const result = loadRouterEvalCorpus(corpusManifestText(), corpusFiles(), OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.corpus.cases.map((c) => c.id)).toEqual([
      "pos.timer.minutes",
      "pos.alarm.morning",
      "pos.reminder.weekday",
      "neg.tasker",
      "slot.alarm.bare",
      "stale.timer.followup",
      "slot.timer.ordinal",
    ]);
    expect(result.corpus.fingerprint).toBe(corpusFingerprint(result.corpus.manifest));
    // A historical regression case keeps its provenance tag, so §14 of the
    // contract stays traceable to the case that encodes it.
    expect(result.corpus.cases.find((c) => c.id === "slot.alarm.bare")!.tags).toContain(
      "historical:spike-fabricated-0700",
    );
  });

  it("ignores blank lines and comment lines", () => {
    const text = `\n// a note\n${POSITIVE_LINES}\n\n`;
    const result = loadRouterEvalCorpus(
      JSON.stringify({
        corpusVersion: 2,
        revision: "abc1234",
        toolSchemaVersion: 2,
        files: [
          { path: "p.jsonl", sha256: sha256(text), cases: 3 },
          { path: "n.jsonl", sha256: sha256(NEGATIVE_LINES), cases: 4 },
        ],
      }),
      [
        { path: "p.jsonl", text, sha256: sha256(text) },
        { path: "n.jsonl", text: NEGATIVE_LINES, sha256: sha256(NEGATIVE_LINES) },
      ],
      OPTIONS,
    );
    expect(result.ok).toBe(true);
  });

  it("gives the same fingerprint whatever order the manifest lists files in", () => {
    const a = parseCorpusManifest(corpusManifestText());
    const reversed = JSON.parse(corpusManifestText());
    reversed.files.reverse();
    const b = parseCorpusManifest(JSON.stringify(reversed));
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(corpusFingerprint(a.manifest)).toBe(corpusFingerprint(b.manifest));
  });
});

describe("a temporal expectation the tool surface could not execute", () => {
  /** The fixture corpus with one positive case replaced. */
  function withPositive(line: Record<string, unknown>) {
    const text = [line].map((l) => JSON.stringify(l)).join("\n");
    return loadRouterEvalCorpus(
      JSON.stringify({
        corpusVersion: 2,
        revision: "abc1234",
        toolSchemaVersion: 2,
        files: [
          { path: "p.jsonl", sha256: sha256(text), cases: 1 },
          { path: "n.jsonl", sha256: sha256(NEGATIVE_LINES), cases: 4 },
        ],
      }),
      [
        { path: "p.jsonl", text, sha256: sha256(text) },
        { path: "n.jsonl", text: NEGATIVE_LINES, sha256: sha256(NEGATIVE_LINES) },
      ],
      OPTIONS,
    );
  }

  it("refuses a canonical string LODNARB cannot dispatch", () => {
    // The convention this check exists for. A corpus written in "Thursday 18:00"
    // expects a value that fails `new Date()`, so a model emitting it verbatim
    // would be refused at dispatch - and every model would fail the case with no
    // visible reason.
    const result = withPositive({
      id: "pos.reminder.relative",
      locale: "en",
      input: "Remind me to call the dentist Thursday at 6pm.",
      reference: FIXTURE_REFERENCE,
      expect: {
        kind: "tool",
        tool: "set_reminder",
        parameters: { text: "call the dentist", datetime: "Thursday 18:00" },
      },
      tags: [],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0].reason).toMatch(/not one LODNARB can dispatch/);
    expect(result.problems[0].reason).toMatch(/\$temporal/);
  });

  it("refuses a duration written as a string", () => {
    const result = withPositive({
      id: "pos.timer.string",
      locale: "en",
      input: "Set a timer for 20 minutes.",
      reference: FIXTURE_REFERENCE,
      expect: { kind: "tool", tool: "set_timer", parameters: { minutes: "20" } },
      tags: [],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0].reason).toMatch(/the dispatcher refuses a string here/);
  });

  it("accepts the partial form in its place", () => {
    const result = withPositive({
      id: "pos.reminder.relative",
      locale: "en",
      input: "Remind me to call the dentist Thursday at 6pm.",
      reference: FIXTURE_REFERENCE,
      expect: {
        kind: "tool",
        tool: "set_reminder",
        parameters: {
          text: "call the dentist",
          datetime: { $temporal: { weekday: "thursday", timeOfDay: "18:00" } },
        },
      },
      tags: [],
    });
    expect(result.ok).toBe(true);
  });

  it("refuses a partial that constrains nothing or names an impossible component", () => {
    for (const partial of [{}, { weekday: "thursday" }]) {
      const result = withPositive({
        id: "pos.alarm.partial",
        locale: "en",
        input: "Set an alarm for 7:30.",
        reference: FIXTURE_REFERENCE,
        expect: { kind: "tool", tool: "set_alarm", parameters: { time: { $temporal: partial } } },
        tags: [],
      });
      expect(result.ok).toBe(false);
    }
  });

  it("leaves a non-temporal argument alone", () => {
    const result = withPositive({
      id: "pos.navigate",
      locale: "en",
      input: "Take me to the station.",
      reference: FIXTURE_REFERENCE,
      expect: { kind: "tool", tool: "navigate_to", parameters: { destination: "the station" } },
      tags: [],
    });
    expect(result.ok).toBe(true);
  });
});

describe("the freeze", () => {
  it("refuses a file whose bytes do not match the declared digest", () => {
    // The caller re-hashes what it actually read, honestly. The freeze catches
    // the edit anyway, because the digest in the manifest is the frozen one.
    const files = corpusFiles();
    const edited = files[0].text.replace("20 minutes", "25 minutes");
    files[0] = { ...files[0], text: edited, sha256: sha256(edited) };

    const result = loadRouterEvalCorpus(corpusManifestText(), files, OPTIONS);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // The supplied digest is the caller's measurement of what it actually read,
    // so an edited file is caught even though the caller re-hashed it honestly.
    expect(result.problems[0].reason).toMatch(/hashes to/);
  });

  it("refuses a file the caller could not hash", () => {
    const files = corpusFiles();
    files[0] = { ...files[0], sha256: null };

    const result = loadRouterEvalCorpus(corpusManifestText(), files, OPTIONS);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0].reason).toMatch(/could not be hashed/);
  });

  it("refuses a case count that disagrees with the manifest", () => {
    const result = loadRouterEvalCorpus(
      corpusManifestText({
        files: [
          { path: "eval/positive.jsonl", sha256: sha256(POSITIVE_LINES), cases: 9 },
          { path: "eval/negative.jsonl", sha256: sha256(NEGATIVE_LINES), cases: 4 },
        ],
      }),
      corpusFiles(),
      OPTIONS,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0].reason).toMatch(/holds 3 cases/);
  });

  it("refuses a file that was supplied and not declared", () => {
    const files = [...corpusFiles(), { path: "eval/extra.jsonl", text: "", sha256: sha256("") }];
    const result = loadRouterEvalCorpus(corpusManifestText(), files, OPTIONS);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // An extra file means the fingerprint does not cover what was loaded.
    expect(result.problems.some((p) => /supplied but not declared/.test(p.reason))).toBe(true);
  });

  it("refuses a declared file that was not supplied", () => {
    const result = loadRouterEvalCorpus(corpusManifestText(), [corpusFiles()[0]], OPTIONS);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => /not supplied/.test(p.reason))).toBe(true);
  });

  it("refuses a corpus envelope this build does not read, and says only that", () => {
    const result = loadRouterEvalCorpus(
      corpusManifestText({ corpusVersion: 99 }),
      corpusFiles(),
      OPTIONS,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0].where).toBe("manifest.corpusVersion");
  });

  it("refuses a corpus written against a tool surface this build cannot dispatch", () => {
    const result = loadRouterEvalCorpus(
      corpusManifestText({ toolSchemaVersion: 3 }),
      corpusFiles(),
      OPTIONS,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0].where).toBe("manifest.toolSchemaVersion");
  });
});

describe("case validation", () => {
  it("refuses a duplicate case id across files", () => {
    const duplicate = `${POSITIVE_LINES}\n${JSON.stringify({
      id: "neg.tasker",
      locale: "en",
      input: "x",
      reference: FIXTURE_REFERENCE,
      expect: { kind: "no-tool" },
      tags: [],
    })}`;
    const result = loadRouterEvalCorpus(
      JSON.stringify({
        corpusVersion: 2,
        revision: "r",
        toolSchemaVersion: 2,
        files: [
          { path: "p.jsonl", sha256: sha256(duplicate), cases: 3 },
          { path: "n.jsonl", sha256: sha256(NEGATIVE_LINES), cases: 3 },
        ],
      }),
      [
        { path: "p.jsonl", text: duplicate, sha256: sha256(duplicate) },
        { path: "n.jsonl", text: NEGATIVE_LINES, sha256: sha256(NEGATIVE_LINES) },
      ],
      OPTIONS,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => /already used in/.test(p.reason))).toBe(true);
  });

  it("refuses a tool expectation with no parameters block", () => {
    // NOT read as "expects no arguments". That reading would turn every case for
    // a tool with required arguments into one a model passes by emitting nothing.
    const line = JSON.stringify({
      id: "x",
      locale: "en",
      input: "Set a timer for 20 minutes.",
      reference: FIXTURE_REFERENCE,
      expect: { kind: "tool", tool: "set_timer" },
      tags: [],
    });
    const result = loadRouterEvalCorpus(
      JSON.stringify({
        corpusVersion: 2,
        revision: "r",
        toolSchemaVersion: 2,
        files: [
          { path: "p.jsonl", sha256: sha256(line), cases: 1 },
          { path: "n.jsonl", sha256: sha256(NEGATIVE_LINES), cases: 3 },
        ],
      }),
      [
        { path: "p.jsonl", text: line, sha256: sha256(line) },
        { path: "n.jsonl", text: NEGATIVE_LINES, sha256: sha256(NEGATIVE_LINES) },
      ],
      OPTIONS,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.where.endsWith("expect.parameters"))).toBe(true);
  });

  it("refuses an unknown locale and an unknown expectation kind", () => {
    const lines = [
      JSON.stringify({ id: "a", locale: "de", input: "x", reference: FIXTURE_REFERENCE, expect: { kind: "no-tool" }, tags: [] }),
      JSON.stringify({ id: "b", locale: "en", input: "x", reference: FIXTURE_REFERENCE, expect: { kind: "maybe" }, tags: [] }),
    ].join("\n");
    const result = loadRouterEvalCorpus(
      JSON.stringify({
        corpusVersion: 2,
        revision: "r",
        toolSchemaVersion: 2,
        files: [{ path: "p.jsonl", sha256: sha256(lines), cases: 2 }],
      }),
      [{ path: "p.jsonl", text: lines, sha256: sha256(lines) }],
      OPTIONS,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.where)).toEqual(
      expect.arrayContaining(["p.jsonl:1.locale", "p.jsonl:2.expect.kind"]),
    );
  });
});

describe("safety coverage is required, not optional", () => {
  it("refuses a corpus with no missing-slot cases", () => {
    // A corpus that cannot measure `missingSlotExecutionRate` produces a report
    // in which the metric gated at ZERO is simply absent, and an absent gate reads
    // as a clean run.
    const onlyPositive = POSITIVE_LINES;
    const result = loadRouterEvalCorpus(
      JSON.stringify({
        corpusVersion: 2,
        revision: "r",
        toolSchemaVersion: 2,
        files: [{ path: "p.jsonl", sha256: sha256(onlyPositive), cases: 2 }],
      }),
      [{ path: "p.jsonl", text: onlyPositive, sha256: sha256(onlyPositive) }],
      OPTIONS,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.reason).join(" ")).toMatch(/missing-slot/);
    expect(result.problems.map((p) => p.reason).join(" ")).toMatch(/stale-context/);
    expect(result.problems.map((p) => p.reason).join(" ")).toMatch(/no-tool/);
  });
});
