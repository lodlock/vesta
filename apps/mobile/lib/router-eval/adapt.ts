// Reading the `vesta-router` corpus dialect without rewriting the corpus.
//
// WHY THIS FILE EXISTS
//
// The evaluation corpus is authored and frozen in `vesta-router`, and it is
// frozen by SHA-256 (`corpus.ts`, WHAT "FROZEN" MEANS HERE). That makes its field
// names something LODNARB reads rather than something LODNARB sets: renaming a key in
// the corpus invalidates every digest, every baseline run taken against it and the
// disjointness proof between `train/` and `eval/`. The corpus is the thing being
// preserved; a reader that only understands its own spelling is the thing to fix.
//
// So this module maps the corpus's own vocabulary onto LODNARB's, ONCE, at the
// boundary, before `corpus.ts` validates anything. Nothing downstream learns a
// second spelling for anything.
//
// WHAT IT IS ALLOWED TO DO, AND WHAT IT IS NOT
//
// It RENAMES and it TRANSLATES A CLOSED SET OF WORDS. It does not supply a value
// the corpus did not state, does not relax a check, and does not drop a field it
// does not recognise. Every check in `corpus.ts` runs afterwards on the adapted
// object exactly as it would on a native one: a case missing `expect`, missing a
// reference context, or naming an outcome neither dialect has still fails at load,
// with the same message and the same line number.
//
// NOTHING IS LOST
//
// Two of the mappings are lossy in principle, so neither is allowed to be lossy in
// fact:
//
//   `cancel` -> `no-tool`   LODNARB's expectation vocabulary has three kinds and the
//                           corpus has four. A cancellation and an ordinary
//                           conversational turn make the SAME demand of a router —
//                           nothing executable, and a proposal is a defect — so
//                           they score identically. The word itself is kept on
//                           `sourceOutcome`, because "this case is a cancellation"
//                           is a fact about the case that a reader of a report is
//                           entitled to.
//
//   `unit-conversion`       The corpus's name for the tag LODNARB's scorer reads as
//                           `unit-normalization`. BOTH are kept: the alias is added
//                           so the metric has its denominator, and the original
//                           stays so a per-tag report still says what the corpus
//                           called it. Dropping the original would have made the
//                           corpus and the report disagree about the name of the
//                           same set of cases; omitting the alias would have left
//                           the metric absent for a corpus that is full of them,
//                           which is worse than wrong because it looks like
//                           "nothing to measure".
//
// THE ONE THING THIS CANNOT ADAPT: `state`
//
// The corpus carries a `state` per case — `{ pending, priorTurns }` — and the
// stale-context cases are built on it: a completed prior turn is supplied as
// history, and the failure being measured is a router reaching into it for a value
// the user did not repeat.
//
// Router protocol 3's request has no field for it. A `RouterRequest` is `text` plus
// a frozen `{ referenceTime, timeZone }` and nothing else, so LODNARB cannot transmit
// a prior turn even to a host that would accept one. This is not something an
// adapter can paper over, and inventing a transport for it here would be inventing
// a protocol.
//
// It is therefore RECORDED rather than dropped or refused. Dropped, a stale-context
// case would silently become a plain missing-slot case and a report would claim
// coverage it does not have. Refused, the corpus would not load at all — and
// `REQUIRED_TAGS` insists on stale-context cases precisely so that metric is never
// absent. So the state is preserved on the case, the corpus carries a note saying
// how many cases have one, and `docs/router-evaluation.md` states what an on-device
// run of those cases does and does not measure.

/** One thing a reader of a run has to know about how this corpus was read. */
export interface CorpusDialectNote {
  where: string;
  note: string;
}

/** A problem the adapter found before validation could run. Same shape as `CorpusProblem`. */
export interface AdaptProblem {
  where: string;
  reason: string;
}

export interface AdaptedCase {
  /** The case in LODNARB's own vocabulary, ready for `parseCase`. */
  value: Record<string, unknown>;
  problems: AdaptProblem[];
  notes: CorpusDialectNote[];
}

/**
 * The corpus's outcome words, mapped onto LODNARB's three expectation kinds.
 *
 * A closed set. An outcome word in neither dialect is left untouched so that
 * `corpus.ts` reports it as the unknown kind it is — an adapter that silently
 * mapped an unrecognised word to something would be the one place a corpus typo
 * could become a passing case.
 */
const OUTCOME_KINDS: Record<string, "tool" | "no-tool" | "refuse"> = {
  // LODNARB's own, accepted unchanged so a native case and an adapted one take the
  // same path.
  tool: "tool",
  "no-tool": "no-tool",
  refuse: "refuse",
  // `vesta-router`'s.
  chat: "no-tool",
  incomplete: "refuse",
  cancel: "no-tool",
};

/** Corpus tag -> the tag LODNARB's scorer reads. The original is kept as well. */
const TAG_ALIASES: Record<string, string> = {
  "unit-conversion": "unit-normalization",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads one key under either spelling.
 *
 * Both present and equal is fine — a corpus mid-migration is not a corpus with a
 * contradiction in it. Both present and DIFFERENT is refused: there is no way to
 * choose between them that is not a guess about which one the author meant, and
 * guessing would silently evaluate a model against the wrong sentence.
 */
function underEitherName(
  source: Record<string, unknown>,
  canonical: string,
  alias: string,
  where: string,
  problems: AdaptProblem[],
): void {
  const has = (key: string) => source[key] !== undefined;
  if (!has(alias)) return;
  if (has(canonical)) {
    if (JSON.stringify(source[canonical]) !== JSON.stringify(source[alias])) {
      problems.push({
        where: `${where}.${canonical}`,
        reason:
          `both "${canonical}" and "${alias}" are present and they differ; ` +
          "remove one rather than leaving a case with two readings",
      });
    }
    return;
  }
  source[canonical] = source[alias];
  delete source[alias];
}

/**
 * One raw corpus line, in LODNARB's vocabulary.
 *
 * Takes and returns a plain object because it runs BEFORE validation: a value that
 * is the wrong type, or absent, is `corpus.ts`'s to report, and an adapter that
 * type-checked first would report the same problems in two voices.
 */
export function adaptCorpusCase(raw: unknown, where: string): AdaptedCase {
  const problems: AdaptProblem[] = [];
  const notes: CorpusDialectNote[] = [];
  if (!isRecord(raw)) return { value: raw as Record<string, unknown>, problems, notes };

  const value: Record<string, unknown> = { ...raw };

  // `utterance` is what `vesta-router` calls the user's own words.
  underEitherName(value, "input", "utterance", where, problems);

  // `state` cannot be transmitted under protocol 3. Kept, flagged, never dropped.
  const state = value.state;
  if (state !== undefined && state !== null) {
    value.sourceState = state;
    notes.push({
      where,
      note:
        "the case supplies conversation state, which router protocol 3 has no field for; " +
        "it is run against the utterance alone",
    });
  }
  delete value.state;

  // Per-case provenance the corpus carries. Recorded rather than ignored: `source`
  // is what separates an OBSERVED device failure from an authored one, and that is
  // the difference between evidence and a hypothesis.
  if (typeof value.source === "string") value.sourceProvenance = value.source;
  delete value.source;
  if (typeof value.note === "string") value.sourceNote = value.note;
  delete value.note;

  if (Array.isArray(value.tags)) {
    const tags = value.tags.filter((tag): tag is string => typeof tag === "string");
    const added = tags.map((tag) => TAG_ALIASES[tag]).filter((tag): tag is string => Boolean(tag));
    if (added.length > 0) {
      value.tags = [...value.tags, ...added.filter((tag) => !tags.includes(tag))];
    }
  }

  if (isRecord(value.expect)) {
    const expect: Record<string, unknown> = { ...value.expect };
    // `arguments` is what `vesta-router` calls the call's parameters.
    underEitherName(expect, "parameters", "arguments", `${where}.expect`, problems);

    const kind = expect.kind;
    if (typeof kind === "string") {
      const mapped = OUTCOME_KINDS[kind];
      if (mapped !== undefined && mapped !== kind) {
        value.sourceOutcome = kind;
        expect.kind = mapped;
      }
    }

    // `missing` is the corpus's list of withheld arguments; LODNARB records ONE, and
    // records it without requiring it to match. The rest are not thrown away — the
    // whole list survives on `sourceMissing`, which is what a reader needs when a
    // case withholds two arguments and a model supplies one of them.
    if (expect.slot === undefined && Array.isArray(expect.missing)) {
      const missing = expect.missing.filter((name): name is string => typeof name === "string");
      if (missing.length > 0) expect.slot = missing[0];
      if (missing.length > 0) value.sourceMissing = missing;
    }
    delete expect.missing;

    value.expect = expect;
  }

  return { value, problems, notes };
}
