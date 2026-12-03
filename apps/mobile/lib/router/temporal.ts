// LODNARB's own reading of a routed scheduling call's temporal arguments.
//
// THE RULE
//
//     A routed temporal argument is admitted only when it is the value LODNARB's
//     OWN scheduling rules resolve from the same words at the same reference
//     instant. Anything else — a different value, or no reading at all — refuses
//     the call and the turn escalates to the chat model.
//
// WHY THIS EXISTS AT ALL
//
// Protocol 3 gives a router `referenceTime` and `timeZone`, which is what makes an
// absolute `set_reminder.datetime` producible for "Don't let me forget the vet on
// Friday". It also makes a ~100-300M-parameter classifier responsible for calendar
// arithmetic, next-occurrence choice and meridiem policy — three things LODNARB
// already decides, deterministically, in `lib/scheduling/parse.ts`, and decided
// that way precisely because a model asked to do them produces confidently wrong
// answers (ADR-019).
//
// The choice was therefore not "who resolves" but "whose answer wins". There is
// only one defensible answer for a value that arms a device alarm:
//
//     The router PROPOSES a resolution. LODNARB's parser is the authority.
//
// And the way that is made true in code rather than in a document is that a
// disagreement REFUSES. LODNARB does not quietly substitute its own value: a routed
// call silently rewritten is a call the eval corpus scores as correct and the
// device executes as something else, and the divergence would never be visible.
// It refuses, records both readings, and lets the turn escalate — the same
// fail-closed direction every other refusal in this lane takes.
//
// WHAT IS *NOT* CLAIMED
//
// This is not a second scheduling parser. Every rule below is a call INTO
// `lib/scheduling/parse.ts`: its scanners (`scanClock`, `scanDay`, `scanDuration`),
// its day arithmetic (`dateForHit`), its meridiem policy (`resolveClockInstant`,
// `prefersMorning`, `isNamedFutureDay`) and its own definition of what is
// executable (`lib/scheduling/temporal-values.ts`). Nothing here restates a rule;
// if it did, the two would drift and the drift would be invisible.
//
// WHAT LODNARB CONSTRAINS, AND WHAT IT DELIBERATELY DOES NOT
//
// Only what it can actually read, because a guard that constrains what it cannot
// read refuses correct answers. LODNARB's day vocabulary is narrower than a model's
// — it knows `today`, `tomorrow`, `stasera` and the seven weekday names, and it
// does NOT know "the 14th", "the day after tomorrow", "next week" or "in three
// weeks".
//
//   the clock (HH:MM)  constrained whenever `scanClock` finds one. This is the
//                      value a wrong answer gets wrong by twelve hours.
//   the date           constrained ONLY when `scanDay` finds a day. Otherwise the
//                      date is unconstrained apart from a sanity window, because
//                      "the 14th at 10am" is a correct answer LODNARB cannot derive
//                      and must not refuse.
//   the duration       constrained whenever `scanDuration` finds one. This is where
//                      "two hours" answered as `minutes: 2` is caught.
//
// THE ONE CASE THE CLOCK IS NOT DATE-INDEPENDENT
//
// A bare 1-12 hour with no meridiem, no part-of-day word and no wake-up phrasing
// is settled by rule 6 — the next plausible occurrence, which is a reading of the
// user's intent only while the event is today or tomorrow. When a router places
// such an hour further out, it has not contradicted rule 6; it has left the premise
// rule 6 rests on. That is exactly rule 5's situation (a named future day with a
// bare hour), and LODNARB's answer to rule 5 is to ASK. So it asks.
//
// WHAT A REFUSAL COSTS
//
// Nothing but a model call. `tryRoutedToolCall` returns null for every outcome but
// `act`, so a refused routed call becomes an ordinary chat turn — with the chat
// model's own `[Time context: ...]` line and the dispatcher's grounding guard still
// in front of it. The lane can only save a model call, never cost an answer.
//
// WHAT IS MEASURED RATHER THAN ASSUMED
//
// `unverifiable` is recorded, not swallowed. A corpus case whose temporal
// expression LODNARB cannot scan will never route, and the honest fix is to widen
// `lib/scheduling` — which is LODNARB's work, not the model's. Hiding those behind a
// trusted model value would turn a measurable gap into a silent one.

import { localDateStr, addDays, pad2 } from "../orchestrator/date-utils";
import {
  dateForHit,
  isNamedFutureDay,
  prefersMorning,
  resolveClockInstant,
  scanClock,
  scanDay,
  scanDuration,
  type AmbiguityDetail,
  type AmbiguityReason,
  type ClockHit,
  type Family,
} from "../scheduling/parse";
import { normalizeUtterance } from "../scheduling/normalize";
import { temporalFields } from "../scheduling/grounding";
import { canonicalTemporal, temporalFormat } from "../scheduling/temporal-values";
import { matchesDeviceZone, referenceInstant } from "./temporal-context";
import type { Language } from "../orchestrator/types";
import type { RouterTemporalContext, RouterToolCall } from "./types";

/**
 * How far out a date LODNARB could not derive is still allowed to be.
 *
 * A sanity window, not a semantic claim — it exists so that a model which answered
 * "remind me about the taxes" with a year in 2031 is refused, while "the 14th",
 * "next month" and "in ten weeks" still pass. Slightly over a year, so an utterance
 * naming a calendar day just past the current one ("remind me on the 3rd of March")
 * is inside it whatever month the request is made in.
 */
const MAX_UNDERIVED_HORIZON_DAYS = 400;

/** The scheduling family each dispatcher tool belongs to, or none. */
const FAMILY_BY_TOOL: Record<string, Family> = {
  set_alarm: "alarm",
  set_reminder: "reminder",
  create_event: "calendar",
  set_timer: "timer",
};

/**
 * What LODNARB made of a routed call's temporal arguments.
 *
 * Four states, and they are four rather than two because they lead to four
 * different places:
 *
 *   `not-temporal`   the tool schedules nothing. There is nothing to screen and
 *                    nothing to report; the call is admitted on the grounding
 *                    screen's verdict alone.
 *   `agreed`         LODNARB re-derived the same value. Recorded, so an agreement is
 *                    distinguishable from a screen that never ran.
 *   `clarify`        LODNARB's rules say this is genuinely two-way (a bare hour, noon
 *                    vs midnight) or already past. The refusal has a QUESTION
 *                    behind it, and the question is the parser's own wording.
 *   `disagreed`      LODNARB resolved a different value, or one the dispatcher could
 *                    not execute at all.
 *   `unverifiable`   LODNARB has no reading of its own. Fail closed: a value nothing
 *                    checked is not thereby correct.
 */
export type RoutedTemporalVerdict =
  | { state: "not-temporal" }
  | { state: "agreed"; checked: RoutedTemporalCheck[] }
  | {
      state: "clarify";
      reason: AmbiguityReason;
      detail?: AmbiguityDetail;
      /** One line for a developer surface. The user-facing question is the parser's. */
      note: string;
    }
  | {
      state: "disagreed";
      argument: string;
      /** What the router proposed, as it proposed it. */
      proposed: unknown;
      /** What LODNARB resolved, in the form the argument takes. Null when unexecutable. */
      resolved: string | number | null;
      note: string;
    }
  | { state: "unverifiable"; note: string };

/** One argument LODNARB was able to check, and against what. */
export interface RoutedTemporalCheck {
  argument: string;
  /** `clock`, `date`, `duration`, or `horizon` for the sanity window. */
  against: "clock" | "date" | "duration" | "horizon";
  /** The value both sides came to. */
  value: string | number;
}

/** Whether `state` means the call must not be dispatched. */
export function refusesDispatch(verdict: RoutedTemporalVerdict): boolean {
  return verdict.state === "clarify" || verdict.state === "disagreed" || verdict.state === "unverifiable";
}

/**
 * Screens one proposed call's temporal arguments against LODNARB's own reading.
 *
 * Pure: the reference instant comes from `context`, never from the clock, so the
 * same (call, text, context) triple always gives the same verdict. That is the same
 * property `parseSchedulingCommand` has, and for the same reason — a screen whose
 * answer moved between two runs could not be the authority on anything.
 */
export function screenRoutedTemporal(
  call: RouterToolCall,
  text: string,
  context: RouterTemporalContext,
  lang: Language = "en",
): RoutedTemporalVerdict {
  const family = FAMILY_BY_TOOL[call.tool];
  if (family === undefined) return { state: "not-temporal" };

  // LODNARB's resolution runs on LOCAL date fields, which resolve against the
  // device's OS timezone (`docs/ARCHITECTURE.md` §4.3). A context in another zone
  // is a well-formed request LODNARB cannot re-derive, so it says so rather than
  // comparing against the wrong zone's calendar.
  if (!matchesDeviceZone(context)) {
    return {
      state: "unverifiable",
      note:
        `the request is anchored in ${context.timeZone}, which is not this device's zone; ` +
        "LODNARB resolves scheduling in local fields and cannot re-derive the value here",
    };
  }

  const now = referenceInstant(context);
  if (Number.isNaN(now.getTime())) {
    return { state: "unverifiable", note: "the reference instant could not be read" };
  }

  const norm = normalizeUtterance(text, lang);
  if (!norm.text) {
    return { state: "unverifiable", note: "nothing survived normalization of the request" };
  }
  const segments = norm.segments.map((segment) => segment.split(" ").filter(Boolean));
  const tokens = norm.text.split(" ").filter(Boolean);

  // The LAST segment that states a value wins, exactly as the parser does it: a
  // self-correction supersedes everything before it ("…no, make it eight thirty").
  const pickLast = <T,>(read: (t: string[]) => T | null): T | null => {
    for (let i = segments.length - 1; i >= 0; i--) {
      const hit = read(segments[i]);
      if (hit) return hit;
    }
    return read(tokens);
  };

  if (family === "timer") {
    return screenDuration(call, pickLast((t) => scanDuration(t, lang)));
  }

  const clock = pickLast((t) => scanClock(t, lang));
  const day = pickLast((t) => scanDay(t, lang));
  const duration = pickLast((t) => scanDuration(t, lang));

  // "remind me in ten minutes" — a duration with no clock is an offset from the
  // reference instant, and it is fully determined, so it is the strongest reading
  // available. Only reminders take it; an alarm or an event phrased that way is not
  // something the parser resolves either.
  if (!clock && duration && family === "reminder") {
    const at = new Date(now.getTime() + duration.seconds * 1000);
    return compareInstant(call, family, at, { constrainDate: true, checks: [] });
  }

  if (!clock) {
    return {
      state: "unverifiable",
      note:
        "LODNARB reads no clock time in the request, so it cannot say whether the proposed " +
        "value is the one its own rules would resolve",
    };
  }

  const settled = resolveClockInstant(
    clock,
    dateForHit(day, now),
    isNamedFutureDay(day),
    now,
    norm.text,
    lang,
    prefersMorning(norm.text, lang),
  );

  if ("ambiguous" in settled) {
    return {
      state: "clarify",
      reason: settled.ambiguous,
      detail: { hour12: settled.hour12 },
      note: `LODNARB's rules make this hour two-way ambiguous; the router resolved it anyway`,
    };
  }

  // Already past. Only reachable when the user named a day and that time on it has
  // gone — the same condition, and the same question, the parser's reminder branch
  // applies. Alarms are excluded for the same reason they are there: an alarm is a
  // clock reading, and Android arms the next occurrence of one.
  if (family !== "alarm" && settled.at.getTime() <= now.getTime()) {
    return {
      state: "clarify",
      reason: "time-in-past",
      note: `LODNARB resolves this request to ${localIso(settled.at)}, which is already past`,
    };
  }

  return compareInstant(call, family, settled.at, {
    // The date is LODNARB's to insist on only when it actually read a day.
    constrainDate: day !== null,
    // A bare hour settled by proximity is only a reading while the event is today
    // or tomorrow — see the header.
    proximityHour: settled.rule === "next-occurrence" ? clock : null,
    now,
    checks: [],
  });
}

// ── duration ────────────────────────────────────────────────────────────────

function screenDuration(
  call: RouterToolCall,
  duration: { seconds: number } | null,
): RoutedTemporalVerdict {
  const argument = temporalFields(call.tool)[0];
  if (argument === undefined) return { state: "not-temporal" };

  if (!duration) {
    return {
      state: "unverifiable",
      note: "LODNARB reads no duration in the request, so the proposed one is unchecked",
    };
  }

  const format = temporalFormat(call.tool, argument);
  if (format === null) return { state: "not-temporal" };

  const proposed = canonicalTemporal(format, call.parameters[argument]);
  if (proposed.state !== "canonical") {
    return {
      state: "disagreed",
      argument,
      proposed: call.parameters[argument],
      resolved: duration.seconds,
      note: proposed.reason,
    };
  }
  if (proposed.value !== duration.seconds) {
    return {
      state: "disagreed",
      argument,
      proposed: call.parameters[argument],
      resolved: duration.seconds,
      note:
        `LODNARB reads ${duration.seconds} seconds in the request and the router proposed ` +
        `${proposed.value}`,
    };
  }
  return {
    state: "agreed",
    checked: [{ argument, against: "duration", value: duration.seconds }],
  };
}

// ── clock and date ──────────────────────────────────────────────────────────

interface CompareOptions {
  constrainDate: boolean;
  proximityHour?: ClockHit | null;
  now?: Date;
  checks: RoutedTemporalCheck[];
}

/**
 * Compares every temporal argument of a call against one resolved instant.
 *
 * `set_alarm` takes the clock alone plus an optional date; the reminder and event
 * tools take a whole local datetime. Both are driven from the same instant, so the
 * two can never disagree about what "Friday at six" means.
 */
function compareInstant(
  call: RouterToolCall,
  family: Family,
  at: Date,
  options: CompareOptions,
): RoutedTemporalVerdict {
  const checks = options.checks;
  const wantedClock = `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
  const wantedDate = localDateStr(at);

  const arguments_ = family === "alarm"
    ? (["time", "date"] as const).filter((name) => call.parameters[name] !== undefined)
    : temporalFields(call.tool);

  for (const argument of arguments_) {
    const format = temporalFormat(call.tool, argument);
    if (format === null) continue;
    const raw = call.parameters[argument];
    const proposed = canonicalTemporal(format, raw);
    if (proposed.state !== "canonical") {
      return {
        state: "disagreed",
        argument,
        proposed: raw,
        resolved: format === "HH:MM" ? wantedClock : format === "YYYY-MM-DD" ? wantedDate : localIso(at),
        note: proposed.reason,
      };
    }

    const value = String(proposed.value);
    const proposedDate = format === "HH:MM" ? null : value.slice(0, 10);
    const proposedClock = format === "YYYY-MM-DD" ? null : format === "HH:MM" ? value : value.slice(11, 16);

    if (proposedClock !== null) {
      // A bare hour placed outside today and tomorrow leaves rule 6's premise. Ask,
      // because that is what LODNARB's own rule 5 does with a future day and a bare
      // hour — see the header.
      if (options.proximityHour && proposedDate !== null && options.now) {
        if (!withinProximityWindow(proposedDate, options.now)) {
          return {
            state: "clarify",
            reason: "ambiguous-meridiem",
            detail: { hour12: options.proximityHour.hour },
            note:
              `the request states a bare hour, which LODNARB settles by which reading comes ` +
              `sooner; the router placed it on ${proposedDate}, where that rule says nothing`,
          };
        }
      }
      if (proposedClock !== wantedClock) {
        return {
          state: "disagreed",
          argument,
          proposed: raw,
          resolved: format === "HH:MM" ? wantedClock : localIso(at),
          note: `LODNARB resolves the time in this request to ${wantedClock}, not ${proposedClock}`,
        };
      }
      checks.push({ argument, against: "clock", value: wantedClock });
    }

    if (proposedDate !== null) {
      if (options.constrainDate) {
        if (proposedDate !== wantedDate) {
          return {
            state: "disagreed",
            argument,
            proposed: raw,
            resolved: format === "YYYY-MM-DD" ? wantedDate : localIso(at),
            note: `the request names a day LODNARB resolves to ${wantedDate}, not ${proposedDate}`,
          };
        }
        checks.push({ argument, against: "date", value: wantedDate });
      } else {
        const problem = horizonProblem(proposedDate, at);
        if (problem) {
          return { state: "disagreed", argument, proposed: raw, resolved: null, note: problem };
        }
        checks.push({ argument, against: "horizon", value: proposedDate });
      }
    }
  }

  if (checks.length === 0) {
    return {
      state: "unverifiable",
      note: "the call carries no temporal argument LODNARB was able to compare",
    };
  }
  return { state: "agreed", checked: checks };
}

/** Whether a router's date is one rule 6 could have been talking about. */
function withinProximityWindow(date: string, now: Date): boolean {
  return date === localDateStr(now) || date === localDateStr(addDays(now, 1));
}

/**
 * The sanity window for a date LODNARB could not derive.
 *
 * Measured from the resolved instant's own day rather than from the reference
 * instant, because when the date is unconstrained the resolved instant IS the
 * reference day or the next one — so this is "how far from now", stated in the one
 * form both branches share.
 */
function horizonProblem(proposedDate: string, resolvedFrom: Date): string | null {
  const floor = localDateStr(resolvedFrom);
  if (proposedDate < floor) {
    return `the router placed this on ${proposedDate}, which is already past on ${floor}`;
  }
  const ceiling = localDateStr(addDays(resolvedFrom, MAX_UNDERIVED_HORIZON_DAYS));
  if (proposedDate > ceiling) {
    return (
      `the router placed this on ${proposedDate}, more than ${MAX_UNDERIVED_HORIZON_DAYS} days ` +
      `after ${floor}, and the request names no day LODNARB can derive that from`
    );
  }
  return null;
}

/** The naive local datetime LODNARB's own producers write. Mirrors `intent-to-tool`. */
function localIso(d: Date): string {
  return `${localDateStr(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:00`;
}
