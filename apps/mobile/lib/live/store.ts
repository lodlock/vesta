/** The user's choices for the live figures, and the newest look. */

import { create } from "zustand";
import { getConfig, setConfig } from "../storage/database";
import { LINES, type LiveLimits, type LineId, type LiveSample } from "./figures";

const KEY = "live_figures";
export const SIZES = ["small", "medium", "large"] as const;
export type PanelSize = (typeof SIZES)[number];
export const EDGES = ["left", "right"] as const;
export type PanelEdge = (typeof EDGES)[number];
/** Faster than this the looks would overlap on a slow phone. */
export const LEAST_SECONDS = 0.2;

export interface LiveSettings {
  shown: boolean;
  folded: boolean;
  /** Put away as a slim tab at the screen edge. `folded` keeps the form to restore. */
  parked: boolean;
  /** Which side edge the tab sits at. */
  edge: PanelEdge;
  /** Vertical position of the tab. */
  edgeY: number;
  /** True after the one-time notice about where to turn a hidden panel back on. */
  hideHintShown: boolean;
  size: PanelSize;
  lines: LineId[];
  seconds: number;
  limits: LiveLimits;
  record: boolean;
  /** Top left corner on the screen. */
  x: number;
  y: number;
}

/** Suggestions, not measurements: many phones start to slow down around a battery temperature of 40 to 45 °C. */
export const SUGGESTED_LIMITS: LiveLimits = {
  batteryWarm: 40, batteryHot: 45, cpuWarm: 80, cpuHot: 95, heatWarm: 1, heatHot: 3, headroomWarm: 85, headroomHot: 100,
  freeWarm: 2000, freeHot: 1000, contextWarm: 80, contextHot: 95, loadWarm: 80, loadHot: 95,
};

export const DEFAULTS: LiveSettings = {
  shown: false, folded: false, parked: false, edge: "right", edgeY: 120, hideHintShown: false,
  size: "medium", lines: ["temperature", "heat", "phase", "speed", "context", "memory"],
  seconds: 1, limits: SUGGESTED_LIMITS, record: false, x: 8, y: 100,
};

/** Anything unreadable falls back to its default. */
export function parseSettings(text: string | null): LiveSettings {
  let saved: Partial<Record<keyof LiveSettings, unknown>> = {};
  try {
    const value: unknown = JSON.parse(text || "{}");
    if (value && typeof value === "object") saved = value;
  } catch { /* the defaults */ }
  const number = (v: unknown, fallback: number, least = -Infinity) =>
    typeof v === "number" && Number.isFinite(v) && v >= least ? v : fallback;
  const flag = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  const limits = (saved.limits ?? {}) as Partial<Record<keyof LiveLimits, unknown>>;
  return {
    shown: flag(saved.shown, DEFAULTS.shown),
    folded: flag(saved.folded, DEFAULTS.folded),
    parked: flag(saved.parked, DEFAULTS.parked),
    edge: EDGES.find((e) => e === saved.edge) ?? DEFAULTS.edge,
    edgeY: number(saved.edgeY, DEFAULTS.edgeY),
    hideHintShown: flag(saved.hideHintShown, DEFAULTS.hideHintShown),
    record: flag(saved.record, DEFAULTS.record),
    size: SIZES.find((s) => s === saved.size) ?? DEFAULTS.size,
    lines: Array.isArray(saved.lines) ? LINES.filter((l) => (saved.lines as unknown[]).includes(l)) : DEFAULTS.lines,
    seconds: number(saved.seconds, DEFAULTS.seconds, LEAST_SECONDS),
    limits: Object.fromEntries((Object.keys(SUGGESTED_LIMITS) as (keyof LiveLimits)[])
      .map((id) => [id, number(limits[id], SUGGESTED_LIMITS[id])])) as unknown as LiveLimits,
    x: number(saved.x, DEFAULTS.x),
    y: number(saved.y, DEFAULTS.y),
  };
}

interface LiveStore {
  /** Null = not read yet; the panel waits for it. */
  settings: LiveSettings | null;
  sample: LiveSample | null;
  /** Mean time of the last looks, so that the cost can be seen. */
  lookMs: number | null;
  change: (part: Partial<LiveSettings>) => Promise<void>;
}

export const useLiveStore = create<LiveStore>((set, get) => ({
  settings: null,
  sample: null,
  lookMs: null,
  change: async (part) => {
    const prev = get().settings ?? DEFAULTS;
    const settings = { ...prev, ...part };
    // Re-opening from the edge tab (or unhiding) must never flash an old sample before the fresh look lands.
    const reopening = (part.parked === false && prev.parked) || (part.shown === true && !prev.shown);
    set(reopening ? { settings, sample: null } : { settings });
    await setConfig(KEY, JSON.stringify(settings));
  },
}));

export async function loadLiveSettings(): Promise<void> {
  if (useLiveStore.getState().settings) return;
  const settings = parseSettings(await getConfig(KEY));
  useLiveStore.setState((s) => (s.settings ? {} : { settings }));
}
