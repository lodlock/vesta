// The frozen temporal context a protocol 3 routing request carries.
//
// WHAT PROBLEM THIS SOLVES
//
// Under protocol 2 a `RouterRequest` carried `text` and nothing else. That made a
// whole class of request unroutable rather than badly routed: "Don't let me forget
// the vet on Friday" needs an absolute `set_reminder.datetime`, and a host with no
// reference date cannot produce one. There is no clever answer available to it —
// only a guess.
//
// The dangerous fix is the obvious one: let the host, or the engine, read the
// clock. Then the same utterance means different things in two processes, an
// evaluation run is a property of when it was run, and a request that queued behind
// another is resolved against a later instant than the turn it belongs to. None of
// those failures leaves a trace.
//
// So the clock is read ONCE, in LODNARB's main process, at the point that already
// owns the turn's instant, and travels with the request as data.
//
//     referenceTime   offset-aware ISO 8601, seconds required
//     timeZone        an IANA zone name this device's ICU data knows
//
// Both are required, and the offset must be the one `timeZone` was actually at
// that instant. That pair is redundant on purpose, and the redundancy is the
// check: a naive local time is ambiguous across a fall-back hour and a bare offset
// cannot say which zone's rules apply to the days AFTER the reference instant —
// which is exactly what "next Friday" needs. Requiring both, and requiring them to
// agree, makes an inconsistent context a refused request rather than a resolution
// nobody can reproduce.
//
// WHERE THE INSTANT COMES FROM
//
// `processMessage`'s `sentAt` — the same instant the message is persisted with and
// the same one the deterministic scheduling layer already resolves against. A
// second `new Date()` anywhere downstream would be a second answer to a question
// the turn has already answered. Nothing under `lib/router/` calls `Date.now()`,
// and `__tests__/temporal-context.test.ts` asserts it.
//
// WHAT IS NOT HERE
//
// No rendering. How a host presents this to a model — a `[Time context: ...]`
// line, a system-prompt block, a tool argument — is the host's business, and it
// must be identical for every engine it runs. LODNARB sends two fields.
//
// And nothing is concatenated into `text`. `text` is the user's own words, which is
// what the grounding screen runs against; a context block inside it would put
// four-digit years and two-digit clock readings into the haystack that decides
// whether a model-produced number came from the user.

import { deviceZone, isKnownZone, offsetMinutes, partsIn } from "../time/world-time";
import { isValidYMD, pad2 } from "../orchestrator/date-utils";
import type { RouterTemporalContext } from "./types";

/**
 * `referenceTime`'s accepted shape.
 *
 * Seconds are REQUIRED. A minute-precision reference would make "is 07:00 still
 * ahead of us" ambiguous for up to a minute, which is the one comparison the
 * next-occurrence rule turns on. Fractional seconds are accepted and ignored.
 *
 * An offset is REQUIRED, and `Z` counts as `+00:00`. A naive local time names two
 * different instants during a fall-back hour, and this is the value every other
 * temporal decision in the turn is measured from.
 */
const REFERENCE_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** `+02:00` / `-05:30` / `+00:00` for a whole number of minutes east of UTC. */
export function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const absolute = Math.abs(minutes);
  return `${sign}${pad2(Math.floor(absolute / 60))}:${pad2(absolute % 60)}`;
}

/**
 * The turn's temporal context, captured once.
 *
 * `now` is injected rather than read here, so the caller that owns the turn's
 * instant is the only thing that decides what it is. `zone` defaults to the
 * device's, which is the only zone LODNARB's own scheduling resolves in
 * (`buildTurnContext` and `atTime` both format LOCAL fields — see
 * `docs/ARCHITECTURE.md` §4.3).
 */
export function captureRouterTemporalContext(
  now: Date,
  zone: string = deviceZone(),
): RouterTemporalContext {
  const parts = partsIn(now, zone);
  const offset = offsetMinutes(now, zone);
  return {
    referenceTime:
      `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}` +
      `T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(now.getSeconds())}` +
      formatOffset(offset),
    timeZone: zone,
  };
}

/**
 * Why this context may not be sent, or null when it may.
 *
 * Fail closed, and check the agreement rather than trusting either side: a request
 * whose declared offset is not the one its zone was at its own instant is
 * self-contradictory, and there is no reading of it that is safe to pick.
 *
 * Seconds are compared out of the comparison deliberately — the offset is a
 * property of the minute, and every real zone transition happens on one.
 */
export function routerTemporalContextProblem(
  context: RouterTemporalContext | undefined | null,
): string | null {
  if (!context) return "no temporal context was supplied";

  const { referenceTime, timeZone } = context;
  if (typeof referenceTime !== "string" || referenceTime.trim() === "") {
    return "referenceTime is missing";
  }
  if (typeof timeZone !== "string" || timeZone.trim() === "") {
    return "timeZone is missing";
  }

  const match = REFERENCE_TIME.exec(referenceTime);
  if (!match) {
    return (
      `referenceTime "${referenceTime}" is not an offset-aware ISO 8601 instant with seconds ` +
      "(YYYY-MM-DDTHH:MM:SS followed by Z or ±HH:MM)"
    );
  }
  if (!isValidYMD(match[1])) {
    return `referenceTime "${referenceTime}" names no real calendar day`;
  }
  if (Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) {
    return `referenceTime "${referenceTime}" is not a real clock reading`;
  }

  const instant = new Date(referenceTime);
  if (Number.isNaN(instant.getTime())) {
    return `referenceTime "${referenceTime}" could not be read as an instant`;
  }

  // Shape FIRST, then tzdata. `Intl.DateTimeFormat` accepts an offset string such
  // as "+02:00" as a timeZone, and `ZoneId.of` on the host side accepts it too — so
  // `isKnownZone` alone would admit exactly the value this field exists to rule out.
  // An offset says what the clock reads now and nothing about the rules that apply to
  // the days AFTER the reference instant, which is what "next Friday" needs.
  //
  // An IANA name is `Region/City` (possibly with a third part, as in
  // America/Argentina/Buenos_Aires) or the bare `UTC`.
  if (!/^[A-Za-z][A-Za-z0-9+_-]*(\/[A-Za-z0-9+_-]+)+$/.test(timeZone) && timeZone !== "UTC") {
    return (
      `timeZone "${timeZone}" is not an IANA zone name; an abbreviation or a bare offset ` +
      "cannot say which rules apply after the reference instant"
    );
  }
  if (!isKnownZone(timeZone)) {
    return `timeZone "${timeZone}" is not an IANA zone this device's tzdata knows`;
  }

  const declared = match[5] === "Z" ? 0 : offsetToMinutes(match[5]);
  const actual = offsetMinutes(instant, timeZone);
  if (declared !== actual) {
    return (
      `referenceTime declares offset ${match[5]} and ${timeZone} was at ` +
      `${formatOffset(actual)} at that instant`
    );
  }

  return null;
}

function offsetToMinutes(offset: string): number {
  const sign = offset[0] === "-" ? -1 : 1;
  const hours = Number(offset.slice(1, 3));
  const minutes = Number(offset.slice(4, 6));
  return sign * (hours * 60 + minutes);
}

/**
 * The reference instant, as a `Date`, for a context that has already been checked.
 *
 * Every temporal rule LODNARB applies to a routed call is expressed in LOCAL fields
 * (`getHours`, `getDay`, `addDays`), so the instant is what the rest of the screen
 * needs — not the string. Callers run `routerTemporalContextProblem` first; an
 * unchecked context returns an invalid date here rather than a plausible one.
 */
export function referenceInstant(context: RouterTemporalContext): Date {
  return new Date(context.referenceTime);
}

/**
 * Whether this context's zone is the one the DEVICE is in.
 *
 * Not a validation — a context from another zone is well formed. It is a fact the
 * reconciliation screen needs, because LODNARB's own resolution runs on local fields
 * that resolve against the device's OS timezone (the accepted limitation in
 * `docs/ARCHITECTURE.md` §4.3). When the two differ, LODNARB cannot re-derive the
 * router's answer in the context's zone and says so instead of comparing anyway.
 */
export function matchesDeviceZone(context: RouterTemporalContext): boolean {
  return context.timeZone === deviceZone();
}
