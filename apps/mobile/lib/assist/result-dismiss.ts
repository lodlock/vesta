// How long a completed assistant result (a timer set, an alarm set, a cancelled handoff)
// stays on screen once it has been spoken.
//
// The countdown is POST-speech and post-presentation: it starts only once the result card is
// actually on screen and speech has ended (finished, stopped, failed, unavailable or switched
// off). Until then the card is never taken away. The old fixed 400 ms grace after speech left
// no time to reach Open chat or Done.
//
// Stored as a string of whole seconds in the config table. Unset or anything not in the offered
// list reads as the default, so an existing install needs no migration and a bad value can
// never become a zero-length (or unbounded) window.

import { getConfig, setConfig } from "../storage/database";

export const RESULT_DISMISS_KEY = "assist_result_dismiss_seconds";

export const RESULT_DISMISS_CHOICES = [5, 8, 10, 15, 30, 60] as const;
export type ResultDismissSeconds = (typeof RESULT_DISMISS_CHOICES)[number];

export const DEFAULT_RESULT_DISMISS_SECONDS: ResultDismissSeconds = 10;

/** A stored value, or the default for anything that is not exactly one of the choices. */
export function parseResultDismissSeconds(raw: string | null | undefined): ResultDismissSeconds {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return DEFAULT_RESULT_DISMISS_SECONDS;
  const n = Number(raw.trim());
  return (RESULT_DISMISS_CHOICES as readonly number[]).includes(n)
    ? (n as ResultDismissSeconds)
    : DEFAULT_RESULT_DISMISS_SECONDS;
}

/** The configured window. A failed read is the default, never a reason to keep the card up. */
export async function loadResultDismissSeconds(): Promise<ResultDismissSeconds> {
  try {
    return parseResultDismissSeconds(await getConfig(RESULT_DISMISS_KEY));
  } catch {
    return DEFAULT_RESULT_DISMISS_SECONDS;
  }
}

/** Persists one of the offered choices; anything else is refused rather than stored. */
export async function saveResultDismissSeconds(seconds: number): Promise<void> {
  if (!(RESULT_DISMISS_CHOICES as readonly number[]).includes(seconds)) {
    throw new Error(`Unsupported result dismissal: ${seconds}s`);
  }
  await setConfig(RESULT_DISMISS_KEY, String(seconds));
}

/**
 * Whole seconds left before `deadline`, as the card's countdown shows them: rounded UP, so the
 * number never reads 0 while the card is still legitimately up, and never below 0.
 */
export function secondsUntil(deadline: number, now: number): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

/**
 * Milliseconds from `now` until the shown number next changes (the next whole-second boundary
 * before `deadline`), or null once it reads 0. One update per displayed second, never more.
 */
export function msUntilNextTick(deadline: number, now: number): number | null {
  const left = deadline - now;
  if (left <= 0) return null;
  const intoSecond = left % 1000;
  return intoSecond === 0 ? 1000 : intoSecond;
}
