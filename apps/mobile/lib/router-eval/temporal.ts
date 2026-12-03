// Partial temporal expectations, for the components an utterance actually fixes.
//
// THE EQUIVALENCE RULE IS NOT HERE ANY MORE
//
// "Which two temporal values are the same answer" is answered by
// `lib/scheduling/temporal-values.ts` and re-exported below, because the
// production routing path asks it too — see the note above the re-export. That
// module's header carries the whole table and every refusal, and
// `__tests__/dispatch-agreement.test.ts` runs the dispatcher's own validator
// against the same probes and fails if the two ever disagree about what is
// executable.
//
// WHAT IS LEFT HERE: THE ONE CONCESSION TO PARTIAL MATCHING
//
// Protocol 3 gives a router a frozen `referenceTime` and `timeZone`, so unlike
// protocol 2 it CAN resolve "Remind me Thursday at 6pm" into an absolute
// `2026-10-01T18:00:00`. That does not make an absolute literal the right
// expectation for every case, for two separate reasons:
//
//   1. A case is frozen bytes and a reference context is per case. An absolute
//      literal is only checkable against the exact context the case declares, and
//      a corpus that hard-codes both has written the same fact twice in two places
//      that can disagree. A partial says what the WORDS fixed, which is the part
//      that cannot drift.
//   2. A canonical expectation like `"Thursday 18:00"` is not a LODNARB value at
//      all. It fails `new Date`, so a model that emitted it exactly would have its
//      call refused at dispatch. Scoring it as the right answer measures agreement
//      with the corpus rather than with the device.
//
// So a case may declare the components of a temporal value that are derivable from
// the utterance — the time of day, the weekday, the month and day — and leave the
// rest unconstrained. The proposed value must still be a fully canonical,
// dispatchable LODNARB value; only the components the corpus names are compared.
//
// An absolute literal is still allowed and is the stronger expectation where the
// case's reference context makes it unambiguous. `weekday` is derived in UTC, so a
// partial cannot move with the machine that computed the score.
//
// WHAT A PARTIAL STILL CANNOT CHECK, STATED RATHER THAN ASSUMED CORRECT
//
// A partial that names only `timeOfDay` and `weekday` is satisfied by the right
// weekday in the wrong WEEK. Under protocol 2 that was unavoidable. Under protocol
// 3 it is a choice the corpus makes per case, and the way to close it on a case
// that matters is an absolute literal read off that case's own reference context.

import { pad2 } from "../orchestrator/date-utils";
import {
  canonicalTemporal,
  readClock,
  temporalFormat,
  type CanonicalTemporal,
  type TemporalFormat,
} from "../scheduling/temporal-values";

// The equivalence rule itself lives in `lib/scheduling/temporal-values.ts` and is
// re-exported here unchanged.
//
// It moved because the production routing path now asks the same question: before
// a routed scheduling call is dispatched, `lib/router/temporal.ts` compares the
// router's temporal argument with the value LODNARB's own scheduling parser resolves
// from the same words. A benchmark that scored two values equal where the device
// refused one — or the reverse — would be a benchmark of the harness. One
// implementation, imported by both, is the only arrangement in which that cannot
// happen.
//
// Re-exported rather than re-pointed at every call site so that
// `docs/router-evaluation.md` §3, the scorer, the corpus loader and every existing
// importer keep reading the module whose header explains the rule.
export {
  canonicalTemporal,
  temporalFormat,
  type CanonicalTemporal,
  type TemporalFormat,
};

/** A temporal value described by the components the utterance actually fixed. */
export interface TemporalPartial {
  /** "HH:MM", 24-hour. The component a relative date leaves fully determined. */
  timeOfDay?: string;
  /** Lowercase English day name. Checkable without knowing which week it is. */
  weekday?: string;
  /** "MM-DD", for an utterance that names a calendar day but not a year. */
  monthDay?: string;
}

/** The key a corpus uses to write a partial expectation in place of a literal. */
export const TEMPORAL_PARTIAL_KEY = "$temporal";

const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

/** Whether an expectation value is a partial rather than a literal. */
export function isTemporalPartial(value: unknown): value is Record<string, TemporalPartial> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    TEMPORAL_PARTIAL_KEY in (value as Record<string, unknown>)
  );
}

/** The components a partial declares. Call only after `isTemporalPartial`. */
export function readTemporalPartial(value: unknown): TemporalPartial {
  return (value as Record<string, TemporalPartial>)[TEMPORAL_PARTIAL_KEY] ?? {};
}

/**
 * Which components a corpus may declare for a slot of this format.
 *
 * A clock has no weekday and a date has no time of day. Checked at corpus load,
 * so a partial that could never match is a load failure rather than a case every
 * model fails for a reason nobody can see.
 */
export function partialComponentsFor(format: TemporalFormat): (keyof TemporalPartial)[] {
  if (format === "HH:MM") return ["timeOfDay"];
  if (format === "YYYY-MM-DD") return ["weekday", "monthDay"];
  if (format === "ISO8601") return ["timeOfDay", "weekday", "monthDay"];
  return [];
}

/** Every problem with a declared partial, for the corpus loader. */
export function temporalPartialProblems(
  format: TemporalFormat | null,
  partial: TemporalPartial,
): string[] {
  const problems: string[] = [];
  if (format === null) {
    return [`${TEMPORAL_PARTIAL_KEY} is only meaningful on an argument that carries a time`];
  }
  const allowed = partialComponentsFor(format);
  if (allowed.length === 0) {
    return [`${TEMPORAL_PARTIAL_KEY} cannot describe a ${format} argument`];
  }

  const declared = Object.keys(partial) as (keyof TemporalPartial)[];
  if (declared.length === 0) {
    problems.push(`${TEMPORAL_PARTIAL_KEY} declares no components, so it constrains nothing`);
  }
  for (const key of declared) {
    if (!allowed.includes(key)) {
      problems.push(`${TEMPORAL_PARTIAL_KEY}.${key} does not apply to a ${format} argument`);
    }
  }
  if (partial.timeOfDay !== undefined && readClock(partial.timeOfDay) === null) {
    problems.push(`${TEMPORAL_PARTIAL_KEY}.timeOfDay must be HH:MM in 24-hour form`);
  }
  if (partial.weekday !== undefined && !WEEKDAYS.includes(partial.weekday)) {
    problems.push(`${TEMPORAL_PARTIAL_KEY}.weekday must be one of ${WEEKDAYS.join(", ")}`);
  }
  if (partial.monthDay !== undefined && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(partial.monthDay)) {
    problems.push(`${TEMPORAL_PARTIAL_KEY}.monthDay must be MM-DD`);
  }
  return problems;
}

/**
 * The weekday of a YYYY-MM-DD date, computed in UTC.
 *
 * UTC on purpose: a weekday derived through the local constructor would be the
 * evaluating machine's answer, and the whole reason this module exists is that a
 * score must not depend on where it was computed.
 */
function weekdayOf(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
}

/**
 * Whether a proposed value satisfies a partial expectation.
 *
 * The value must canonicalize first. A partial relaxes WHICH components are
 * compared; it never relaxes the requirement that the model produced something
 * LODNARB can run.
 */
export function matchesTemporalPartial(
  format: TemporalFormat,
  partial: TemporalPartial,
  value: unknown,
): boolean {
  const canonical = canonicalTemporal(format, value);
  if (canonical.state !== "canonical" || typeof canonical.value !== "string") return false;

  const text = canonical.value;
  const date = format === "YYYY-MM-DD" ? text : text.slice(0, 10);
  const clock = format === "HH:MM" ? text : text.slice(11, 16);
  const seconds = format === "ISO8601" ? text.slice(17, 19) : "00";

  if (partial.timeOfDay !== undefined) {
    const wanted = readClock(partial.timeOfDay);
    if (!wanted) return false;
    if (clock !== `${pad2(wanted.hours)}:${pad2(wanted.minutes)}`) return false;
    // A corpus writes a time to the minute, so a value carrying seconds is a
    // different moment than the one it asked for.
    if (seconds !== "00") return false;
  }
  if (partial.weekday !== undefined && weekdayOf(date) !== partial.weekday) return false;
  if (partial.monthDay !== undefined && date.slice(5) !== partial.monthDay) return false;
  return true;
}
