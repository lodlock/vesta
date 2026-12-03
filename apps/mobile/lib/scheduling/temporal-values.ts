// What a temporal tool argument comes to when LODNARB executes it.
//
// WHY THIS IS IN `lib/scheduling/` AND NOT IN THE EVAL HARNESS
//
// It started in `lib/router-eval/temporal.ts`, where the question was "would the
// benchmark call these two values the same answer". The same question is now asked
// on the production path, by `lib/router/temporal.ts`, which has to decide whether
// a router's temporal argument is the value LODNARB itself would have resolved. Two
// copies of that rule would mean a value the benchmark scored `correct` and the
// device refused, or the reverse — and nothing in either number would say so.
//
// So the rule lives here, once, beside the scheduling semantics it belongs to, and
// `lib/router-eval/temporal.ts` re-exports it.
// `lib/router-eval/__tests__/dispatch-agreement.test.ts` still runs the real
// dispatcher beside it.
//
// THE RULE
//
//     two temporal values are the same answer when LODNARB would execute them
//     identically.
//
// Every equivalence below is read off the real execution path — the tool
// registry's `format`, `lib/orchestrator/tool-dispatcher.ts`'s normalization and
// validation, and what the native layer does with the value after that.
//
// WHAT LODNARB EXECUTES, PER ARGUMENT
//
//   set_alarm.time            HH:MM  → `time.split(":").map(Number)` → two ints,
//                                      AlarmClock.EXTRA_HOUR / EXTRA_MINUTES.
//                                      The canonical value is the (h, m) PAIR, so
//                                      "6:30" and "06:30" are one answer.
//   set_alarm.date            YYYY-MM-DD, and Android ignores it entirely.
//   get_calendar_events.date  YYYY-MM-DD → a local day range.
//   set_timer.minutes         a JSON number → `Math.round(minutes * 60)` SECONDS.
//                                      The canonical value is integer seconds.
//   set_reminder.datetime     ISO 8601 → `new Date(v)` → a notification instant.
//   create_event.start/.end   ISO 8601 → JS `new Date(v)` in the TS validator and
//                                      Kotlin `ZonedDateTime.parse`, falling back
//                                      to `LocalDateTime.parse`, in the module.
//
// THE NARROW EQUIVALENCES, AND WHY EACH ONE IS SAFE
//
//   "6:30" ≡ "06:30"                  the same two integers reach the intent
//   "…T18:00" ≡ "…T18:00:00"          both parse to the same instant on both sides
//   "2026-07-02T00:00:00" ≡ "2026-07-02"  for a YYYY-MM-DD slot, because the
//                                      dispatcher itself truncates it
//   20 ≡ 20.0                          the same integer second count
//
// THE REFUSALS, WHICH MATTER MORE
//
//   "6pm" ≢ "18:00"           `new Date`/`HH:MM` reject it; nothing executes
//   "6:00" ≢ "18:00"          twelve hours apart. Meridiem is never inferred here
//   "…T18:00:00Z" ≢ "…T18:00:00"   an offset names a different instant unless the
//                             device sits at that offset
//   "2026-07-02" ≢ "2026-07-02T00:00:00"  for an ISO 8601 slot: `new Date` reads a
//                             bare date as UTC midnight (so `set_reminder` fires
//                             at the wrong local hour) and Kotlin's
//                             `LocalDateTime.parse` rejects it outright (so
//                             `create_event` fails natively)
//   "2026-07-02 18:00:00" ≢ "2026-07-02T18:00:00"  V8 accepts the space, Kotlin
//                             does not; the call dies in the native module
//   "20" ≢ 20                 `validateParams` requires a JSON number for a
//                             number-typed required argument and refuses a string

import { isValidYMD, pad2 } from "../orchestrator/date-utils";
import { temporalFields } from "./grounding";
import { MVP_TOOLS } from "../tools/tool-registry";

/**
 * The kinds of temporal argument the v2 tool surface has.
 *
 * Three come from the registry's own `format`; `duration-minutes` is the number
 * `set_timer` takes, which has no format string because it is not a string.
 */
export type TemporalFormat = "HH:MM" | "YYYY-MM-DD" | "ISO8601" | "duration-minutes";

/**
 * What a value came to when read as the thing LODNARB would run.
 *
 * Three states, not two, because "LODNARB refuses this" and "LODNARB runs this and it
 * is not what was asked for" are different findings and lead to different fixes.
 * An offset-bearing ISO datetime is the example that forces the distinction: it
 * dispatches perfectly well and it names a different instant than a naive local
 * time, so it is neither canonical nor broken.
 */
export type CanonicalTemporal =
  | { state: "canonical"; value: string | number }
  | { state: "dispatchable"; reason: string }
  | { state: "undispatchable"; reason: string };

const TOOLS_BY_NAME = new Map(MVP_TOOLS.map((tool) => [tool.name, tool]));

/**
 * The temporal format of one tool argument, or null when it carries no time.
 *
 * Derived from two existing sources and restated from neither: the registry's
 * `format`, and this directory's temporal-field table in `grounding.ts`, which is
 * the same table the dispatch guard screens against. A tool that gains a temporal
 * argument gains one here too, in both files at once or in neither.
 */
export function temporalFormat(tool: string, argument: string): TemporalFormat | null {
  const definition = TOOLS_BY_NAME.get(tool);
  const property = definition?.parameters.properties[argument];
  if (!property) return null;
  if (property.format === "HH:MM") return "HH:MM";
  if (property.format === "YYYY-MM-DD") return "YYYY-MM-DD";
  if (property.format === "ISO8601") return "ISO8601";
  if (property.type === "number" && temporalFields(tool).includes(argument)) {
    return "duration-minutes";
  }
  return null;
}

/**
 * The dispatcher's ISO-datetime-to-date truncation, mirrored.
 *
 * `normalizeToolParams` does this before validation, so a model that answered a
 * YYYY-MM-DD slot with a full datetime is already correct by the time anything
 * runs. Mirrored rather than imported because `tool-dispatcher.ts` pulls in the
 * native modules and the document retriever, and neither an evaluation harness nor
 * a pure screen could be unit-tested with those attached.
 * `lib/router-eval/__tests__/dispatch-agreement.test.ts` runs the real function
 * beside this one.
 */
function truncateDatetimeToDate(value: string): string {
  if (value.length > 10 && value[10] === "T" && isValidYMD(value.slice(0, 10))) {
    return value.slice(0, 10);
  }
  return value;
}

/** Hours and minutes from an "HH:MM" string, when it is one LODNARB accepts. */
export function readClock(value: string): { hours: number; minutes: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes };
}

/**
 * The naive local datetime LODNARB's own producers emit and both sides parse.
 *
 * `YYYY-MM-DDTHH:MM` or `YYYY-MM-DDTHH:MM:SS`, every field zero-padded. That is
 * the intersection of what `new Date()` accepts in the TS validator and what
 * Kotlin's `LocalDateTime.parse` accepts in `SystemActionsModule.parseToMillis`,
 * and it is exactly what `lib/scheduling/intent-to-tool.ts`'s `localIso` writes
 * for the deterministic path.
 */
function readLocalDatetime(value: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return null;
  if (!isValidYMD(match[1])) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  const seconds = match[4] === undefined ? 0 : Number(match[4]);
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  return `${match[1]}T${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

/**
 * Reads one temporal value as the thing LODNARB would run.
 *
 * The canonical value is the EXECUTED one wherever the executed one is simpler
 * than the string: integer seconds for a duration, a zero-padded clock for an
 * alarm. Comparing canonical values is then comparing what the device would do.
 */
export function canonicalTemporal(format: TemporalFormat, value: unknown): CanonicalTemporal {
  if (format === "duration-minutes") {
    if (typeof value !== "number") {
      return {
        state: "undispatchable",
        reason: `expected a JSON number of minutes, got ${describe(value)}; the dispatcher refuses a string here`,
      };
    }
    if (!Number.isFinite(value) || value <= 0) {
      return { state: "undispatchable", reason: `minutes must be greater than 0, got ${value}` };
    }
    const seconds = Math.round(value * 60);
    if (seconds < 1) {
      return { state: "undispatchable", reason: `a timer of ${value} minutes rounds to under a second` };
    }
    // Seconds, because that is the number that reaches ACTION_SET_TIMER. 20 and
    // 20.0 are one answer; 1 and 1/60 are not.
    return { state: "canonical", value: seconds };
  }

  if (typeof value !== "string") {
    return { state: "undispatchable", reason: `expected a string, got ${describe(value)}` };
  }
  const text = value.trim();

  if (format === "HH:MM") {
    const clock = readClock(text);
    if (!clock) {
      return {
        state: "undispatchable",
        reason: `"${text}" is not HH:MM in 24-hour form; the dispatcher refuses it`,
      };
    }
    return { state: "canonical", value: `${pad2(clock.hours)}:${pad2(clock.minutes)}` };
  }

  if (format === "YYYY-MM-DD") {
    const truncated = truncateDatetimeToDate(text);
    if (!isValidYMD(truncated)) {
      return { state: "undispatchable", reason: `"${text}" is not a valid YYYY-MM-DD date` };
    }
    return { state: "canonical", value: truncated };
  }

  const datetime = readLocalDatetime(text);
  if (datetime) return { state: "canonical", value: datetime };

  // Everything else on an ISO 8601 slot. Split three ways, because a reader
  // needs to know whether the model produced something broken or something that
  // simply names a different moment.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(text)) {
    return {
      state: "dispatchable",
      reason:
        `"${text}" carries an explicit UTC offset, so it names a different instant than the same ` +
        "wall-clock time in the device's zone; the two are only equal on a device at that offset",
    };
  }
  if (isValidYMD(text)) {
    return {
      state: "dispatchable",
      reason:
        `"${text}" is a bare date on a datetime slot: new Date() reads it as UTC midnight, and ` +
        "Kotlin's LocalDateTime.parse refuses it, so the two tools disagree about what it means",
    };
  }
  if (!Number.isNaN(new Date(text).getTime())) {
    return {
      state: "dispatchable",
      reason:
        `"${text}" is parsed by new Date() but not by Kotlin's LocalDateTime.parse; set_reminder ` +
        "would accept it and create_event would fail inside the native module",
    };
  }
  return {
    state: "undispatchable",
    reason: `"${text}" is not an ISO 8601 datetime; new Date() cannot read it`,
  };
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `${typeof value} ${JSON.stringify(value)}`;
}
