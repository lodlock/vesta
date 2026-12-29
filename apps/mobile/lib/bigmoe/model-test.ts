// "Test this model": up to three numbers of layers, each with a full load and a short fixed text.
// It starts with the number that should fit; the engine's refusal leads to fewer, and success to one
// or two more. The fastest clean one is what Automatic starts with. Only after the user's tap.
//
// The mark of a load (../llm/load-mark) stands during each run. If the phone dies, the next start says
// so, and nothing of this begins again by itself. The state here is for the screen and is never saved.

import { useSyncExternalStore } from "react";
import { freeMemory } from "../context/device";
import { bigMoeBackend } from "../llm/backends/bigmoe-instance";
import type { Trial } from "../llm/backends/bigmoe-backend";
import type { InstalledModel } from "../models/types";
import { bigMoeNative } from "../native/bigmoe";
import { liveState } from "../native/bug-reports";
import { layersOnNpu, mostLayers, needsSplit, type BigMoeCompute } from "./compute";
import { withPhoneToItself } from "./exclusive";
import { noteStart, type Fits } from "./fits";
import { loadDenseShape, sharedOf } from "./settings";

const RUNS = 3;
const RUN_LIMIT_MS = 5 * 60_000;
export const RUN_LIMIT_MINUTES = RUN_LIMIT_MS / 60_000;
export const TEST_LIMIT_MINUTES = RUNS * RUN_LIMIT_MINUTES;
const LOOK_MS = 1000;

export interface TestedWay {
  compute: BigMoeCompute;
  outcome: "ok" | "careful" | "short" | "failed" | "time";
  reason?: string;
  seen?: Trial;
  at: number;
  lowestFree: number | null;
  fromC: number | null;
  toC: number | null;
}

export interface ModelTestState {
  modelId: string;
  running: boolean;
  stopping: boolean;
  /** What is being tried, and as which number. */
  now: { compute: BigMoeCompute; step: number } | null;
  ways: TestedWay[];
  best: BigMoeCompute | null;
  /** Automatic starts with it. False: a small model, or memory was short today. */
  kept: boolean;
  error: string | null;
}

let state: ModelTestState | null = null;
const listeners = new Set<() => void>();
const update = (next: Partial<ModelTestState>) => {
  if (state) state = { ...state, ...next };
  listeners.forEach((l) => l());
};
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const modelTest = (): ModelTestState | null => state;
export const useModelTest = (): ModelTestState | null => useSyncExternalStore(subscribe, modelTest, modelTest);

export function stopModelTest(): void {
  if (state?.running) update({ stopping: true });
}

/** How long a message of 500 tokens with an answer of 200 takes: a usual one, and only for comparing. */
const turnSeconds = ({ read, write }: Pick<Trial, "read" | "write">) => (read && write ? 500 / read + 200 / write : Infinity);

/** From this model's own earlier figures, or null without them. */
export function expectedMinutes(fits: Fits): number | null {
  const known = Object.values(fits.ways).flatMap((s) => (s?.loadMs && s.read && s.write ? [s.loadMs / 1000 + 300 / s.read + 64 / s.write] : []));
  if (known.length === 0) return null;
  return Math.min(TEST_LIMIT_MINUTES, Math.max(1, Math.ceil((RUNS * Math.max(...known)) / 60)));
}

/** Ends when the test is over. What went wrong is in the state. */
export async function runModelTest(model: InstalledModel): Promise<void> {
  if (state?.running) return;
  state = { modelId: model.id, running: true, stopping: false, now: null, ways: [], best: null, kept: false, error: null };
  update({});
  try {
    await withPhoneToItself(() => tests(model));
  } catch (err) {
    update({ error: err instanceof Error ? err.message : String(err) });
  }
  update({ running: false, stopping: false, now: null });
}

async function tests(model: InstalledModel): Promise<void> {
  const dense = await loadDenseShape(model.id);
  if (!dense) throw new Error("not an ordinary model");
  let next: BigMoeCompute | null = needsSplit(dense) ? await sharedOf(model.id, dense) : "npu_only";
  let best: TestedWay | null = null;
  for (let step = 1; next && step <= RUNS && !state?.stopping; step++) {
    update({ now: { compute: next, step } });
    const way = await oneRun(model, next, step > 1);
    if (!way) break;
    update({ ways: [...state!.ways, way] });
    if (way.outcome !== "ok" || (best && turnSeconds(way.seen!) >= turnSeconds(best.seen!))) break;
    best = way;
    const layers = layersOnNpu(way.compute);
    // After a refusal more is known not to fit.
    next = layers !== null && !way.seen!.fewer && layers < mostLayers(dense) ? `npu_layers:${layers + 1}` : null;
  }
  if (!best) return;
  const kept = layersOnNpu(best.compute) !== null && best.seen!.lasting;
  if (kept) await noteStart(model.id, best.compute);
  update({ best: best.compute, kept });
}

/** Null: the user stopped it. */
async function oneRun(model: InstalledModel, compute: BigMoeCompute, exact: boolean): Promise<TestedWay | null> {
  const { backendModelRef } = require("../llm/backends/registry") as typeof import("../llm/backends/registry");
  const native = bigMoeNative()!;
  const heat = async () => (await liveState().catch(() => null))?.batteryC ?? null;
  const fromC = await heat();
  const until = Date.now() + RUN_LIMIT_MS;
  let lowestFree: number | null = null;
  let late = false;
  let over = false;
  const run = bigMoeBackend.trial(backendModelRef(model), compute, exact).finally(() => { over = true; });
  const watching = (async () => {
    // The engine's own clock: JavaScript's stands still while the app is in the background.
    for (; !over; await native.delay(LOOK_MS)) {
      const free = await freeMemory().catch(() => null);
      if (free !== null) lowestFree = Math.min(free, lowestFree ?? free);
      late ||= Date.now() > until;
      if (!over && (late || state?.stopping)) await bigMoeBackend.cancelLoad().catch(() => undefined);
    }
  })();
  let seen: Trial | undefined;
  let reason: string | undefined;
  try {
    seen = await run;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  await watching;
  if (!seen && state?.stopping) return null;
  return {
    compute: seen?.compute ?? compute, seen, reason, at: Date.now(), lowestFree, fromC, toC: await heat(),
    outcome: !seen ? (late ? "time" : "failed") : seen.careful ? "careful" : turnSeconds(seen) === Infinity ? "short" : "ok",
  };
}

export function resetModelTestForTests(): void {
  state = null;
}
