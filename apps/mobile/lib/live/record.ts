// The user's own record of the live figures, on this phone only. Figures and the model's name,
// never a word of a conversation. In the database of the bug reports, which no backup takes.

import { diagnosticRecordingEnabled } from "../diagnostics/privacy-policy";
import { addFigures, deleteFigures, readFigures } from "../bug-reports/store";
import type { LiveSample } from "./figures";

/** Written together. After a crash at most this many are missing. */
const TOGETHER = 5;
let waiting: LiveSample[] = [];

export function recordFigures(sample: LiveSample): void {
  if (!diagnosticRecordingEnabled()) return;
  waiting.push(sample);
  if (waiting.length >= TOGETHER) flushFigures();
}

export function flushFigures(): void {
  if (waiting.length === 0) return;
  const samples = waiting;
  waiting = [];
  addFigures(samples);
}

export function figuresBetween(from: number, to: number): LiveSample[] {
  flushFigures();
  return readFigures<LiveSample>(from, to);
}

export function forgetFigures(): void {
  waiting = [];
  deleteFigures();
}
