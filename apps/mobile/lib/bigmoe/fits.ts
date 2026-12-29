// What worked for a model on this phone: the number of layers on the NPU that Automatic starts with,
// and for each way of running how fast it was. Valid for one engine, phone, context and memory limit;
// when one of them changes, it is forgotten.

import { getConfig, setConfig } from "../storage/database";
import { checkScope } from "../compute/device";
import { scopeKey } from "../compute/check";
import type { BigMoeCompute } from "./compute";
import { loadLimits } from "../limits";
import { windowBytes } from "./npu-memory";

export interface Speed {
  loadMs?: number;
  /** Tokens a second. */
  read?: number;
  write?: number;
  contextSize?: number;
  at: number;
}

export interface Fits {
  /** What Automatic takes. Absent: the number worked out from the file. */
  start?: BigMoeCompute;
  ways: Partial<Record<BigMoeCompute, Speed>>;
}

const key = (modelId: string) => `bigmoe_fits:${modelId}`;

async function scopeOf(modelId: string): Promise<string> {
  const { loadContextChoice } = require("../context/store") as typeof import("../context/store");
  const [scope, context] = await Promise.all([checkScope(null), loadContextChoice(modelId), loadLimits()]);
  return JSON.stringify([scopeKey(scope), context, windowBytes()]);
}

export async function loadFits(modelId: string): Promise<Fits> {
  try {
    const kept = JSON.parse((await getConfig(key(modelId))) || "null") as (Fits & { scope: string }) | null;
    if (kept && kept.scope === (await scopeOf(modelId))) return { ways: kept.ways, ...(kept.start ? { start: kept.start } : {}) };
  } catch (err) {
    console.warn("[bigmoe] what worked could not be read:", err);
  }
  return { ways: {} };
}

let writing: Promise<unknown> = Promise.resolve();

/** One after the other, so that two results at the same time do not lose one. */
function change(modelId: string, next: (now: Fits) => Fits): Promise<void> {
  const work = writing.then(async () => {
    const fits = next(await loadFits(modelId));
    await setConfig(key(modelId), JSON.stringify({ ...fits, scope: await scopeOf(modelId) }));
  });
  writing = work.catch(() => undefined);
  return work;
}

export const noteStart = (modelId: string, start: BigMoeCompute): Promise<void> => change(modelId, (f) => ({ ...f, start }));

export const noteSpeed = (modelId: string, compute: BigMoeCompute, speed: Omit<Speed, "at">): Promise<void> =>
  change(modelId, (f) => ({ ...f, ways: { ...f.ways, [compute]: { ...f.ways[compute], ...speed, at: Date.now() } } }));

export async function forgetFits(modelId: string): Promise<void> {
  await setConfig(key(modelId), "");
}
