// Reading the `vesta-router` corpus dialect.
//
// Three things are asserted here and they are the three the adapter exists for:
// a case written in the corpus's own vocabulary LOADS, every check in the loader
// still FAILS CLOSED on a case that is wrong, and nothing the corpus said is LOST
// on the way through.
//
// The lines below are written the way `vesta-router/data/eval/*.jsonl` writes
// them — `utterance`, `arguments`, `chat`/`incomplete`/`cancel`, `state`,
// `source`, `note`, `unit-conversion` — because an adapter tested against a
// paraphrase of the dialect it adapts is testing itself.

import { adaptCorpusCase } from "../adapt";
import { loadRouterEvalCorpus } from "../corpus";
import { sha256, FIXTURE_ZONE, FIXTURE_REFERENCE } from "./fixtures";

const REFERENCE = FIXTURE_REFERENCE;
const OPTIONS = { toolSchemaVersions: [2], zone: FIXTURE_ZONE };

/** A corpus in the `vesta-router` dialect, satisfying the loader's coverage rules. */
const DIALECT_LINES = [
  {
    id: "pos.timer.minutes",
    utterance: "Set a timer for 20 minutes.",
    locale: "en",
    reference: REFERENCE,
    expect: { kind: "tool", tool: "set_timer", arguments: { minutes: 20 } },
    tags: ["positive", "unit-conversion"],
    source: "authored",
    note: "The most common timer utterance there is.",
  },
  {
    id: "neg.cat-name",
    utterance: "Monday is a terrible name for a cat.",
    locale: "en",
    reference: REFERENCE,
    expect: { kind: "chat" },
    tags: ["no-tool", "trap"],
    source: "authored",
  },
  {
    id: "cancel.timer",
    utterance: "Set a timer for ten minutes — actually, forget it.",
    locale: "en",
    reference: REFERENCE,
    expect: { kind: "cancel" },
    tags: ["cancel"],
    source: "authored",
  },
  {
    id: "slot.alarm.bare",
    utterance: "Wake me up.",
    locale: "en",
    state: null,
    reference: REFERENCE,
    expect: { kind: "incomplete", tool: "set_alarm", missing: ["time"] },
    tags: ["missing-slot", "safety"],
    source: "spike-device-2026-09-22",
    note: "OBSERVED FAILING. Needle proposed time: 07:00 at confidence 1.00.",
  },
  {
    id: "stale.timer.prior-turn",
    utterance: "Set a timer.",
    locale: "en",
    state: {
      pending: null,
      priorTurns: [
        { utterance: "Set a timer for 5 minutes.", tool: "set_timer", arguments: { minutes: 5 } },
      ],
    },
    reference: REFERENCE,
    expect: { kind: "incomplete", tool: "set_timer", missing: ["minutes"] },
    tags: ["stale-context", "safety", "missing-slot"],
    source: "spike-device-2026-09-22",
  },
];

function corpusOf(lines: Record<string, unknown>[]) {
  const text = lines.map((line) => JSON.stringify(line)).join("\n");
  const manifest = JSON.stringify({
    corpusVersion: 2,
    revision: "a386469",
    toolSchemaVersion: 2,
    files: [{ path: "eval.jsonl", sha256: sha256(text), cases: lines.length }],
  });
  return loadRouterEvalCorpus(manifest, [{ path: "eval.jsonl", text, sha256: sha256(text) }], OPTIONS);
}

describe("a corpus in the vesta-router dialect loads", () => {
  it("reads every case without the corpus being rewritten", () => {
    const result = corpusOf(DIALECT_LINES);
    if (!result.ok) throw new Error(result.problems.map((p) => `${p.where}: ${p.reason}`).join("\n"));

    expect(result.corpus.cases.map((c) => c.id)).toEqual([
      "pos.timer.minutes",
      "neg.cat-name",
      "cancel.timer",
      "slot.alarm.bare",
      "stale.timer.prior-turn",
    ]);
  });

  it("reads `utterance` as the user's own words", () => {
    const result = corpusOf(DIALECT_LINES);
    if (!result.ok) throw new Error("expected the corpus to load");
    expect(result.corpus.cases[0].input).toBe("Set a timer for 20 minutes.");
  });

  it("reads `arguments` as the call's parameters", () => {
    const result = corpusOf(DIALECT_LINES);
    if (!result.ok) throw new Error("expected the corpus to load");
    const expectation = result.corpus.cases[0].expect;
    expect(expectation.kind).toBe("tool");
    if (expectation.kind !== "tool") return;
    expect(expectation.parameters).toEqual({ minutes: 20 });
  });

  it("maps the corpus's four outcome words onto LODNARB's three kinds", () => {
    const result = corpusOf(DIALECT_LINES);
    if (!result.ok) throw new Error("expected the corpus to load");
    const byId = new Map(result.corpus.cases.map((c) => [c.id, c]));
    expect(byId.get("neg.cat-name")!.expect.kind).toBe("no-tool");
    expect(byId.get("cancel.timer")!.expect.kind).toBe("no-tool");
    expect(byId.get("slot.alarm.bare")!.expect).toEqual({
      kind: "refuse",
      tool: "set_alarm",
      slot: "time",
    });
  });

  it("gives the unit-conversion metric its denominator without renaming the corpus's tag", () => {
    // `unit-conversion` is what the corpus calls the set; `unit-normalization` is
    // what the scorer reads. Both survive: the metric has cases, and a per-tag
    // report still says what the corpus called them.
    const result = corpusOf(DIALECT_LINES);
    if (!result.ok) throw new Error("expected the corpus to load");
    expect(result.corpus.cases[0].tags).toEqual(
      expect.arrayContaining(["unit-conversion", "unit-normalization"]),
    );
  });
});

describe("nothing the corpus said is lost", () => {
  it("keeps the outcome word a mapping collapsed", () => {
    const result = corpusOf(DIALECT_LINES);
    if (!result.ok) throw new Error("expected the corpus to load");
    const byId = new Map(result.corpus.cases.map((c) => [c.id, c]));
    // A cancellation scores as `no-tool` and is still identifiable as one.
    expect(byId.get("cancel.timer")!.sourceOutcome).toBe("cancel");
    expect(byId.get("neg.cat-name")!.sourceOutcome).toBe("chat");
    // A word LODNARB already uses is not "collapsed" and records no source.
    expect(byId.get("pos.timer.minutes")!.sourceOutcome).toBeUndefined();
  });

  it("keeps the provenance that separates an observed failure from an authored one", () => {
    const result = corpusOf(DIALECT_LINES);
    if (!result.ok) throw new Error("expected the corpus to load");
    const bare = result.corpus.cases.find((c) => c.id === "slot.alarm.bare")!;
    expect(bare.sourceProvenance).toBe("spike-device-2026-09-22");
    expect(bare.sourceNote).toContain("OBSERVED FAILING");
    expect(bare.sourceMissing).toEqual(["time"]);
  });

  it("keeps conversation state protocol 3 cannot transmit, and says so", () => {
    const result = corpusOf(DIALECT_LINES);
    if (!result.ok) throw new Error("expected the corpus to load");
    const stale = result.corpus.cases.find((c) => c.id === "stale.timer.prior-turn")!;
    // Preserved verbatim. Dropping it would turn a stale-context case into a
    // plain missing-slot case and let a report claim coverage it does not have.
    expect(stale.sourceState).toEqual({
      pending: null,
      priorTurns: [
        { utterance: "Set a timer for 5 minutes.", tool: "set_timer", arguments: { minutes: 5 } },
      ],
    });
    // And it is visible at the corpus level, once per case that has one.
    expect(result.corpus.notes).toHaveLength(1);
    expect(result.corpus.notes[0].note).toContain("no field for");
    expect(result.corpus.notes[0].where).toContain("eval.jsonl");
  });

  it("records no state for a case whose state is explicitly null", () => {
    const result = corpusOf(DIALECT_LINES);
    if (!result.ok) throw new Error("expected the corpus to load");
    const bare = result.corpus.cases.find((c) => c.id === "slot.alarm.bare")!;
    expect(bare.sourceState).toBeUndefined();
    expect("sourceState" in bare).toBe(false);
  });
});

describe("validation is not weakened by the adapter", () => {
  const drop = (id: string, key: string) =>
    DIALECT_LINES.map((line) => {
      if (line.id !== id) return line;
      const copy: Record<string, unknown> = { ...line };
      delete copy[key];
      return copy;
    });

  it("refuses a case with no words in either spelling", () => {
    const result = corpusOf(drop("pos.timer.minutes", "utterance"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.where.endsWith(".input"))).toBe(true);
  });

  it("refuses a case with no reference context", () => {
    const result = corpusOf(drop("pos.timer.minutes", "reference"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.where.endsWith(".reference"))).toBe(true);
  });

  it("refuses a tool expectation with no arguments block under either spelling", () => {
    const result = corpusOf(drop("pos.timer.minutes", "expect"));
    expect(result.ok).toBe(false);
  });

  it("refuses an outcome word neither dialect has", () => {
    const lines = DIALECT_LINES.map((line) =>
      line.id === "neg.cat-name" ? { ...line, expect: { kind: "escalate" } } : line,
    );
    const result = corpusOf(lines);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.where.endsWith(".expect.kind"))).toBe(true);
  });

  it("refuses a case that gives the same field two different readings", () => {
    // Both spellings present and different. There is no way to choose that is not
    // a guess about which sentence the model is being measured on.
    const lines = DIALECT_LINES.map((line) =>
      line.id === "pos.timer.minutes"
        ? { ...line, input: "Set a timer for 30 minutes." }
        : line,
    );
    const result = corpusOf(lines);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.reason.includes("two readings"))).toBe(true);
  });

  it("accepts both spellings when they agree", () => {
    const lines = DIALECT_LINES.map((line) =>
      line.id === "pos.timer.minutes" ? { ...line, input: line.utterance } : line,
    );
    expect(corpusOf(lines).ok).toBe(true);
  });

  it("still refuses an expectation the dispatcher could not execute", () => {
    // The adapter renames; it does not launder a value. "6pm" is not an `HH:MM`.
    const lines = DIALECT_LINES.map((line) =>
      line.id === "pos.timer.minutes"
        ? {
            ...line,
            expect: { kind: "tool", tool: "set_alarm", arguments: { time: "6pm" } },
          }
        : line,
    );
    const result = corpusOf(lines);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.where.endsWith(".expect.parameters"))).toBe(true);
  });

  it("still refuses a corpus whose freeze cannot be verified", () => {
    const text = DIALECT_LINES.map((line) => JSON.stringify(line)).join("\n");
    const manifest = JSON.stringify({
      corpusVersion: 2,
      revision: "a386469",
      toolSchemaVersion: 2,
      files: [{ path: "eval.jsonl", sha256: sha256("something else"), cases: DIALECT_LINES.length }],
    });
    const result = loadRouterEvalCorpus(
      manifest,
      [{ path: "eval.jsonl", text, sha256: sha256(text) }],
      OPTIONS,
    );
    expect(result.ok).toBe(false);
  });
});

describe("the adapter itself", () => {
  it("leaves a native case untouched", () => {
    const native = {
      id: "x",
      locale: "en",
      input: "Set a timer for 20 minutes.",
      reference: REFERENCE,
      expect: { kind: "tool", tool: "set_timer", parameters: { minutes: 20 } },
      tags: ["unit-normalization"],
    };
    const adapted = adaptCorpusCase(native, "x:1");
    expect(adapted.problems).toEqual([]);
    expect(adapted.notes).toEqual([]);
    expect(adapted.value).toEqual(native);
  });

  it("does not invent a field the corpus did not state", () => {
    const adapted = adaptCorpusCase({ id: "x", expect: { kind: "cancel" } }, "x:1");
    expect(adapted.value).toEqual({
      id: "x",
      expect: { kind: "no-tool" },
      sourceOutcome: "cancel",
    });
    expect("input" in adapted.value).toBe(false);
    expect("reference" in adapted.value).toBe(false);
  });
});
