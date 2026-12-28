// How far the running model load is, for the user. Only llama.rn reports a real percentage;
// for the GenieX lanes there is none, and the display shows the seconds so far instead.

import { create } from "zustand";
import { markStartup } from "../dev/startup-trace";
import { t } from "../strings";

interface LoadProgress {
  /** When the running load began; null when none is running. */
  startedAt: number | null;
  /** The runtime's own figure, or null when it gives none. */
  percent: number | null;
  /** What the same load took the last time, in milliseconds. */
  expected: number | null;
}

const NONE: LoadProgress = { startedAt: null, percent: null, expected: null };
export const useLoadProgress = create<LoadProgress>(() => NONE);

export function beginModelLoad(now = Date.now()): void {
  markStartup("modelLoadBegin");
  useLoadProgress.setState({ startedAt: now, percent: null, expected: null });
}

export function expectModelLoad(ms: number | null): void {
  if (useLoadProgress.getState().startedAt !== null) useLoadProgress.setState({ expected: ms });
}

export function endModelLoad(): void {
  if (useLoadProgress.getState().startedAt === null) return;
  markStartup("modelLoadEnd");
  useLoadProgress.setState(NONE);
}

/** 0 and 100 say nothing useful: llama.rn sends both by itself, also without a real figure. */
export function noteModelLoadPercent(raw: number): void {
  const { startedAt, percent } = useLoadProgress.getState();
  if (startedAt === null || !Number.isFinite(raw)) return;
  const next = raw > 0 && raw < 100 ? Math.floor(raw) : null;
  if (next !== percent) useLoadProgress.setState({ percent: next });
}

export function modelLoadText(p: LoadProgress, now: number): string {
  if (p.percent !== null) return t("model.loading.percent", { percent: p.percent });
  const seconds = p.startedAt === null ? 0 : Math.max(0, Math.floor((now - p.startedAt) / 1000));
  const expected = p.expected === null ? 0 : Math.round(p.expected / 1000);
  if (expected > 1) return t("model.loading.expected", { seconds, expected });
  return seconds < 1 ? t("model.loading") : t("model.loading.seconds", { seconds });
}
