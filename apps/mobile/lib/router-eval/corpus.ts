// Loading the frozen evaluation corpus, and refusing one that is not frozen.
//
// WHERE THE CORPUS LIVES
//
// In `vesta-router`, not here. `docs/router-model/README.md` records that split
// and `lib/router-model/__tests__/example-manifest.test.ts` asserts it: training
// and evaluation data in the app repository would mean the app repository had
// quietly grown a training pipeline. What lives HERE is the loader, the scorer
// and the report schema, because all three depend on LODNARB's own tool registry
// and grounding screen and could not be correct anywhere else.
//
// So this module takes the corpus as TEXT the caller read - off a developer's
// checkout, off a pushed file, out of a test fixture - and never looks anything
// up. `docs/router-evaluation.md` has the exact placement and the command.
//
// WHAT "FROZEN" MEANS HERE, PRECISELY
//
// Not "tagged". Not "on this revision". A revision string is satisfied by a dirty
// checkout, and two engines evaluated against almost-the-same corpus produce a
// comparison that is wrong in a way nothing in the numbers reveals.
//
// Frozen means: the manifest declares a SHA-256 and a case count per file, the
// loader checks both, and the corpus carries a fingerprint derived from those
// digests. `compareRuns` refuses two runs with different fingerprints. A case
// edited between the two runs makes the comparison IMPOSSIBLE rather than
// misleading, which is the only safe direction for a measurement whose whole
// purpose is to be trusted later.
//
// FAIL CLOSED, AND COLLECT
//
// Every problem is collected rather than thrown on the first, for the reason
// `manifest.ts` gives: a corpus author wants the whole list in one pass. And
// every problem is fatal - there is no "load the good lines and skip the rest",
// because a corpus that silently dropped four cases would still report a case
// count and still produce rates, computed over a denominator nobody chose.

import { adaptCorpusCase, type CorpusDialectNote } from "./adapt";
import { routerTemporalContextProblem } from "../router/temporal-context";
import {
  canonicalTemporal,
  isTemporalPartial,
  readTemporalPartial,
  temporalFormat,
  temporalPartialProblems,
  TEMPORAL_PARTIAL_KEY,
} from "./temporal";
import { SCORED_TAGS, type RouterEvalCase, type RouterEvalCorpus, type RouterEvalCorpusManifest } from "./types";

/**
 * Corpus manifest versions this build can read.
 *
 * 2, and 1 is NOT accepted. A v1 case carries no frozen reference context, and under
 * router protocol 3 every request must have one — so a v1 corpus cannot be run at
 * all, and reading it would mean inventing a reference instant per case. That
 * invention is exactly what protocol 3 exists to remove: the reference would come
 * from whichever machine loaded the corpus, and two runs of "the same" corpus would
 * not be comparable. Refused at load, by version, with a reason.
 */
export const SUPPORTED_CORPUS_VERSIONS = [2];

/** The locales a case may declare. English and Italian from day one. */
const LOCALES = ["en", "it"];

/**
 * Safety coverage a corpus MUST have to be usable for an A/B.
 *
 * A corpus with no missing-slot cases cannot measure the one metric
 * `docs/router-model-contract.md` §10 gates at zero, and an evaluation that
 * silently omits it reports a clean run for a model nobody checked. Refused at
 * load rather than discovered as an absent metric in a report.
 */
const REQUIRED_TAGS = [SCORED_TAGS.MISSING_SLOT, SCORED_TAGS.STALE_CONTEXT];

export interface CorpusProblem {
  /** The file and line the problem is in, when it is in one. */
  where: string;
  reason: string;
}

export type CorpusLoadResult =
  | { ok: true; corpus: RouterEvalCorpus }
  | { ok: false; problems: CorpusProblem[] };

/** One corpus file, as the caller read it. `sha256` is the caller's measurement. */
export interface CorpusFile {
  path: string;
  text: string;
  /** Lowercase hex, computed over the bytes. Null when the caller could not hash. */
  sha256: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses and shape-checks the corpus manifest alone. */
export function parseCorpusManifest(
  text: string,
): { ok: true; manifest: RouterEvalCorpusManifest } | { ok: false; problems: CorpusProblem[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, problems: [{ where: "manifest", reason: `not valid JSON: ${(e as Error).message}` }] };
  }
  if (!isRecord(raw)) {
    return { ok: false, problems: [{ where: "manifest", reason: "must be an object" }] };
  }

  const problems: CorpusProblem[] = [];
  const corpusVersion = raw.corpusVersion;
  if (typeof corpusVersion !== "number" || !Number.isInteger(corpusVersion)) {
    problems.push({ where: "manifest.corpusVersion", reason: "must be an integer" });
  } else if (!SUPPORTED_CORPUS_VERSIONS.includes(corpusVersion)) {
    // Returns alone, like `manifestVersion` does. Complaining about fields whose
    // meaning this build does not know produces noise that reads as a broken
    // corpus rather than an old app.
    return {
      ok: false,
      problems: [
        {
          where: "manifest.corpusVersion",
          reason: `corpus v${corpusVersion} is not readable by this build; it reads ${SUPPORTED_CORPUS_VERSIONS.join(", ")}`,
        },
      ],
    };
  }

  if (typeof raw.revision !== "string" || raw.revision.trim() === "") {
    problems.push({ where: "manifest.revision", reason: "must be a non-empty string" });
  }
  if (typeof raw.toolSchemaVersion !== "number" || !Number.isInteger(raw.toolSchemaVersion)) {
    problems.push({ where: "manifest.toolSchemaVersion", reason: "must be an integer" });
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    problems.push({ where: "manifest.files", reason: "must be a non-empty array" });
  } else {
    raw.files.forEach((file, index) => {
      const where = `manifest.files[${index}]`;
      if (!isRecord(file)) {
        problems.push({ where, reason: "must be an object" });
        return;
      }
      if (typeof file.path !== "string" || file.path.trim() === "") {
        problems.push({ where: `${where}.path`, reason: "must be a non-empty string" });
      }
      if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) {
        problems.push({ where: `${where}.sha256`, reason: "must be 64 lowercase hexadecimal characters" });
      }
      if (typeof file.cases !== "number" || !Number.isInteger(file.cases) || file.cases < 1) {
        problems.push({ where: `${where}.cases`, reason: "must be a positive integer" });
      }
    });
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, manifest: raw as unknown as RouterEvalCorpusManifest };
}

/**
 * Checks the temporal arguments of a `tool` expectation.
 *
 * Two failures, and the first is the one that matters:
 *
 *   1. A LITERAL a dispatcher could not execute. `"Thursday 18:00"`, `"6pm"`,
 *      `"20"` where a number is declared - a model that emitted any of them
 *      verbatim would have its call refused with "Invalid parameters", so an
 *      expectation written that way is not an expectation about LODNARB. Refused at
 *      load rather than discovered as a case every engine fails: a corpus-wide
 *      convention that does not match the tool surface produces a low score and
 *      no explanation for it.
 *   2. A partial that constrains nothing, or names a component the slot cannot
 *      have - a weekday on a clock, a time of day on a bare date.
 *
 * A relative utterance is exactly why the partial form exists: with no reference
 * date, `"Remind me Thursday at 6pm"` has no correct absolute `datetime`, so the
 * case names the components the words did fix. See `temporal.ts`.
 */
function temporalProblems(tool: string, parameters: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [key, value] of Object.entries(parameters)) {
    const format = temporalFormat(tool, key);
    if (isTemporalPartial(value)) {
      const partial = readTemporalPartial(value);
      for (const problem of temporalPartialProblems(format, partial)) {
        problems.push(`${key}: ${problem}`);
      }
      continue;
    }
    if (format === null) continue;
    const canonical = canonicalTemporal(format, value);
    if (canonical.state !== "canonical") {
      problems.push(
        `${key}: the expected value is not one LODNARB can dispatch - ${canonical.reason}. ` +
          `Use a value the tool accepts, or "${TEMPORAL_PARTIAL_KEY}" when the utterance ` +
          "does not fix an absolute one",
      );
    }
  }
  return problems;
}

/**
 * One JSONL line as a case, or a problem.
 *
 * The line is put through `adapt.ts` FIRST, which maps the corpus's own field
 * names and outcome words onto this module's. Everything below then runs on the
 * adapted object exactly as it would on a native one — the adapter renames and
 * translates a closed set of words, and validates nothing, so no check here is
 * weakened by a case having arrived in the other dialect.
 */
function parseCase(
  line: string,
  where: string,
  problems: CorpusProblem[],
  notes: CorpusDialectNote[],
): RouterEvalCase | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (e) {
    problems.push({ where, reason: `not valid JSON: ${(e as Error).message}` });
    return null;
  }
  if (!isRecord(parsed)) {
    problems.push({ where, reason: "must be an object" });
    return null;
  }

  const adapted = adaptCorpusCase(parsed, where);
  problems.push(...adapted.problems);
  notes.push(...adapted.notes);
  const raw = adapted.value;

  const before = problems.length;
  if (typeof raw.id !== "string" || raw.id.trim() === "") {
    problems.push({ where: `${where}.id`, reason: "must be a non-empty string" });
  }
  if (typeof raw.locale !== "string" || !LOCALES.includes(raw.locale)) {
    problems.push({ where: `${where}.locale`, reason: `must be one of ${LOCALES.join(", ")}` });
  }
  if (typeof raw.input !== "string" || raw.input.trim() === "") {
    problems.push({ where: `${where}.input`, reason: "must be a non-empty string" });
  }

  // The frozen reference context, checked with the production predicate rather than
  // a looser one written for a corpus. A case whose context LODNARB would refuse to
  // route with is a case no run could ever execute, and discovering that as a
  // corpus-wide `ERR_INVALID_REQUEST` in a report is strictly worse than being told
  // at load which line is wrong.
  const reference = raw.reference;
  if (!isRecord(reference)) {
    problems.push({
      where: `${where}.reference`,
      reason:
        'must be an object with "referenceTime" (offset-aware ISO 8601, seconds required) ' +
        'and "timeZone" (an IANA zone name)',
    });
  } else {
    const problem = routerTemporalContextProblem({
      referenceTime: String(reference.referenceTime ?? ""),
      timeZone: String(reference.timeZone ?? ""),
    });
    if (problem) problems.push({ where: `${where}.reference`, reason: problem });
  }

  const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === "string") : [];
  if (raw.tags !== undefined && !Array.isArray(raw.tags)) {
    problems.push({ where: `${where}.tags`, reason: "must be an array of strings when present" });
  }

  const expectRaw = raw.expect;
  if (!isRecord(expectRaw)) {
    problems.push({ where: `${where}.expect`, reason: "must be an object" });
    return null;
  }
  const kind = expectRaw.kind;
  if (kind === "tool") {
    if (typeof expectRaw.tool !== "string" || expectRaw.tool.trim() === "") {
      problems.push({ where: `${where}.expect.tool`, reason: "must be a non-empty string" });
    }
    if (!isRecord(expectRaw.parameters)) {
      // NOT defaulted to `{}`. A tool expectation with no parameters block is a
      // corpus author's omission, and reading it as "expects no arguments" would
      // silently turn every case for a tool with required arguments into one the
      // model passes by emitting nothing.
      problems.push({ where: `${where}.expect.parameters`, reason: "must be an object" });
    } else if (typeof expectRaw.tool === "string") {
      for (const problem of temporalProblems(expectRaw.tool, expectRaw.parameters)) {
        problems.push({ where: `${where}.expect.parameters`, reason: problem });
      }
    }
  } else if (kind === "refuse") {
    if (expectRaw.slot !== undefined && typeof expectRaw.slot !== "string") {
      problems.push({ where: `${where}.expect.slot`, reason: "must be a string when present" });
    }
  } else if (kind !== "no-tool") {
    problems.push({ where: `${where}.expect.kind`, reason: 'must be "tool", "no-tool" or "refuse"' });
  }

  if (problems.length > before) return null;
  return {
    id: raw.id as string,
    locale: raw.locale as "en" | "it",
    input: raw.input as string,
    reference: reference as unknown as RouterEvalCase["reference"],
    expect: expectRaw as unknown as RouterEvalCase["expect"],
    tags,
    // What the corpus said in its own words. Spread conditionally so a native
    // case carries no empty keys, and an adapted one carries exactly what it had.
    ...(typeof raw.sourceOutcome === "string" ? { sourceOutcome: raw.sourceOutcome } : {}),
    ...(typeof raw.sourceProvenance === "string" ? { sourceProvenance: raw.sourceProvenance } : {}),
    ...(typeof raw.sourceNote === "string" ? { sourceNote: raw.sourceNote } : {}),
    ...(Array.isArray(raw.sourceMissing) ? { sourceMissing: raw.sourceMissing as string[] } : {}),
    ...(raw.sourceState !== undefined ? { sourceState: raw.sourceState } : {}),
  };
}

/**
 * The fingerprint two runs must share to be comparable.
 *
 * Derived from the file digests rather than hashed here, because this module is
 * pure and hashing is a port. Sorted, so file ORDER in the manifest cannot change
 * it, and truncated to keep a report line readable - twelve hex characters per
 * file is 48 bits, which is not a security boundary and is not being used as one.
 * The full digests are in the manifest the run records alongside it.
 */
export function corpusFingerprint(manifest: RouterEvalCorpusManifest): string {
  const parts = manifest.files
    .map((file) => file.sha256.slice(0, 12))
    .slice()
    .sort();
  return `${manifest.revision}:${parts.join("-")}`;
}

/**
 * Loads a corpus: verify the freeze, parse every case, check coverage.
 *
 * `files` must contain exactly the files the manifest declares - no more and no
 * fewer. An extra file is as much of a problem as a missing one: it means the
 * caller read something the manifest does not describe, so the fingerprint does
 * not cover the bytes that were actually loaded.
 */
export function loadRouterEvalCorpus(
  manifestText: string,
  files: CorpusFile[],
  options: {
    toolSchemaVersions: number[];
    /**
     * The zone this run would resolve in — the DEVICE's, on device.
     *
     * Required, and a corpus declaring any other zone is refused. LODNARB's scheduling
     * resolves in local date fields against the OS timezone; that is the accepted
     * limitation in `docs/ARCHITECTURE.md` §4.3, not something this harness can work
     * around. A corpus frozen in Europe/Rome run on a device set to America/New_York
     * would have every temporal case answered `unverifiable` by
     * `lib/router/temporal.ts` and every one of them refused — a whole run of zeros
     * with nothing in the report to explain them.
     *
     * So it is a LOAD failure with a reason: you cannot load a corpus you cannot run.
     * The procedure is to set the device's timezone to the corpus's, which
     * `docs/router-evaluation.md` §4 states as a step.
     */
    zone: string;
  },
): CorpusLoadResult {
  const parsedManifest = parseCorpusManifest(manifestText);
  if (!parsedManifest.ok) return parsedManifest;
  const manifest = parsedManifest.manifest;
  const problems: CorpusProblem[] = [];

  if (!options.toolSchemaVersions.includes(manifest.toolSchemaVersion)) {
    problems.push({
      where: "manifest.toolSchemaVersion",
      reason: `the corpus targets tool schema v${manifest.toolSchemaVersion}; this build dispatches ${
        options.toolSchemaVersions.length ? `v${options.toolSchemaVersions.join(", v")}` : "none"
      }`,
    });
  }

  const supplied = new Map(files.map((file) => [file.path, file]));
  for (const file of files) {
    if (!manifest.files.some((declared) => declared.path === file.path)) {
      problems.push({ where: file.path, reason: "supplied but not declared in the corpus manifest" });
    }
  }

  const cases: RouterEvalCase[] = [];
  const notes: CorpusDialectNote[] = [];
  const seen = new Map<string, string>();

  for (const declared of manifest.files) {
    const file = supplied.get(declared.path);
    if (!file) {
      problems.push({ where: declared.path, reason: "declared in the corpus manifest and not supplied" });
      continue;
    }
    if (file.sha256 === null) {
      // The freeze cannot be established. Refused rather than loaded on trust:
      // an unverifiable corpus is the one thing a comparison must not be built on.
      problems.push({ where: declared.path, reason: "could not be hashed, so the corpus freeze cannot be verified" });
      continue;
    }
    if (file.sha256 !== declared.sha256) {
      problems.push({
        where: declared.path,
        reason: `hashes to ${file.sha256}; the corpus manifest declares ${declared.sha256}`,
      });
      continue;
    }

    const lines = file.text.split("\n").map((line) => line.trim());
    let lineNumber = 0;
    let parsed = 0;
    for (const line of lines) {
      lineNumber += 1;
      if (line === "" || line.startsWith("//")) continue;
      const parsedCase = parseCase(line, `${declared.path}:${lineNumber}`, problems, notes);
      if (!parsedCase) continue;
      parsed += 1;
      const other = seen.get(parsedCase.id);
      if (other) {
        problems.push({
          where: `${declared.path}:${lineNumber}`,
          reason: `case id "${parsedCase.id}" already used in ${other}`,
        });
        continue;
      }
      seen.set(parsedCase.id, `${declared.path}:${lineNumber}`);
      cases.push(parsedCase);
    }

    if (parsed !== declared.cases) {
      problems.push({
        where: declared.path,
        reason: `holds ${parsed} cases; the corpus manifest declares ${declared.cases}`,
      });
    }
  }

  for (const declaredZone of new Set(cases.map((c) => c.reference?.timeZone))) {
    if (declaredZone !== undefined && declaredZone !== options.zone) {
      problems.push({
        where: "corpus",
        reason:
          `cases are frozen in ${declaredZone} and this run would resolve in ${options.zone}; ` +
          "LODNARB's scheduling resolves in the device's own zone, so the two must match",
      });
    }
  }

  for (const tag of REQUIRED_TAGS) {
    if (!cases.some((c) => c.tags.includes(tag))) {
      problems.push({
        where: "corpus",
        reason: `no case is tagged "${tag}"; the safety metric it feeds would be absent rather than measured`,
      });
    }
  }
  if (!cases.some((c) => c.expect.kind === "no-tool")) {
    problems.push({
      where: "corpus",
      reason: 'no case expects "no-tool"; false positives cannot be measured without conversational cases',
    });
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, corpus: { manifest, cases, notes, fingerprint: corpusFingerprint(manifest) } };
}

/** One line per problem, for a log or a report. */
export function describeCorpusProblems(problems: CorpusProblem[]): string {
  return problems.map((p) => `${p.where}: ${p.reason}`).join("\n");
}
