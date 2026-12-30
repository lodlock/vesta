// Where the first-launch wait actually goes.
//
// The launch spinner covers several things at once, and guessing which one
// dominates is how people optimize the wrong half. This records each phase as
// it happens, so Diagnostics can show a breakdown rather than a total:
//
//   nativeToJs   Android process start → the first line of JS. Zygote, the
//                native libraries, the RN bundle. Mostly not ours.
//   database     opening SQLite and running migrations
//   restore      language + last conversation + its messages
//   service      starting the keep-alive foreground service
//   model        loading the GGUF and warming the KV prefix — the big one
//   total        mount → the spinner going away. Since #131 the model loads after that, in the
//                background, so `model` is not part of it and may be recorded later
//
// Cheap by construction: a handful of Date.now() calls, kept in memory, never
// written anywhere. The point is to answer "is this us or is this Android",
// which no amount of reasoning about the code can settle.

import { AppState } from "react-native";

export type StartupPhase =
  | "nativeToJs"
  | "database"
  | "restore"
  | "service"
  | "model"
  | "total";

export interface StartupTrace {
  phases: Partial<Record<StartupPhase, number>>;
  /** True when this launch deliberately skipped the model (an assist launch). */
  skippedModel: boolean;
  at: number | null;
  /** When things happened, in ms after JavaScript started. Only the first time each. */
  moments: Partial<Record<StartupMoment, number>>;
  /** The longest time the app could not react to a tap during the start, and when that began. */
  longestPause: { ms: number; at: number } | null;
}

export type StartupMoment =
  | "firstScreen" // the first screen is drawn
  | "responsive" // the JS thread is free again: a tap would be answered
  | "firstTouch" // the user's first touch was handled
  | "modelLoadBegin"
  | "modelLoadEnd";

export const JS_STARTED_AT = Date.now();
const trace: StartupTrace = { phases: {}, skippedModel: false, at: null, moments: {}, longestPause: null };

export function markStartup(moment: StartupMoment, now = Date.now()): void {
  trace.moments[moment] ??= now - JS_STARTED_AT;
}

const BEAT_MS = 100;
const WATCH_MS = 30_000;
/** A model load may go on for longer; after this the watch ends in any case. */
const WATCH_LIMIT_MS = 180_000;

let watching = false;
let stopWatching: () => void = () => {};

/**
 * Measures how long the JS thread stands still during the start: a timer that should fire every
 * 100 ms fires late by exactly that. Ends when the start is over or the app leaves the screen
 * (Android stops timers there, which is not a pause), and then writes one line of numbers to the
 * event log, so that a bug report has it too.
 */
export function watchStartup(): void {
  if (watching) return;
  watching = true;
  const begun = Date.now();
  let last = begun;
  const end = () => {
    stopWatching();
    const { emit } = require("../diagnostics/event-log") as typeof import("../diagnostics/event-log");
    emit({
      category: "lifecycle",
      event: "start_timeline",
      fields: {
        ...trace.moments,
        ...(trace.phases.nativeToJs === undefined ? {} : { beforeJs: trace.phases.nativeToJs }),
        ...(trace.longestPause ? { longestPause: trace.longestPause.ms, longestPauseAt: trace.longestPause.at } : {}),
      },
    });
  };
  const timer = setInterval(() => {
    const now = Date.now();
    const pause = now - last - BEAT_MS;
    if (pause > (trace.longestPause?.ms ?? 0)) trace.longestPause = { ms: pause, at: last - JS_STARTED_AT };
    last = now;
    const loading = trace.moments.modelLoadBegin !== undefined && trace.moments.modelLoadEnd === undefined;
    if (now - begun >= (loading ? WATCH_LIMIT_MS : WATCH_MS)) end();
  }, BEAT_MS);
  const sub = AppState.addEventListener("change", (state) => { if (state !== "active") end(); });
  stopWatching = () => { clearInterval(timer); sub.remove(); };
}

/** Ends the watch without a line in the log. A test that starts it must call this, or it goes on in the next one. */
export function __stopStartupWatchForTests(): void {
  stopWatching();
  watching = false;
}

/** Times `work`, records it under `phase`, and returns its result. */
export async function timePhase<T>(
  phase: StartupPhase,
  work: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  try {
    return await work();
  } finally {
    trace.phases[phase] = Date.now() - started;
  }
}

export function markPhase(phase: StartupPhase, ms: number): void {
  trace.phases[phase] = ms;
}

export function markSkippedModel(skipped: boolean): void {
  trace.skippedModel = skipped;
}

export function finishTrace(totalMs: number): void {
  trace.phases.total = totalMs;
  trace.at = Date.now();
}

export function getStartupTrace(): StartupTrace {
  return trace;
}

/**
 * How long the app took to reach JS, from the OS's own process-start clock.
 * Android-only and API 24+; absent elsewhere, which is honest rather than
 * zero — this is the part of the wait that is not LODNARB's to fix.
 */
/**
 * How old the PROCESS was when JavaScript first ran.
 *
 * On a cold start that is the launch cost LODNARB cannot shorten — Zygote,
 * native libraries, the bundle. On a WARM start it is not a launch metric at
 * all: the process outlived the previous Activity, so this is simply its age,
 * and it reads in the hundreds of thousands of milliseconds while the launch
 * itself took a few. Read beside "total", where a large value here and a tiny
 * one there is the signature of nothing having been reloaded.
 *
 * A true Activity-launch latency would have to come from the Activity's own
 * onCreate timestamp, not from Process.getStartElapsedRealtime().
 */
export function recordNativeToJs(processStartMs: number | null): void {
  if (processStartMs === null || processStartMs <= 0) return;
  trace.phases.nativeToJs = Math.max(0, Date.now() - processStartMs);
}
