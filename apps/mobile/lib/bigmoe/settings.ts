// What is saved about the BigMoE engine: the choice per model and the switch for ordinary models.
// Apart from compute.ts, so that the backend can be loaded without the database.

import { getConfig, setConfig } from "../storage/database";
import { checkScope } from "../compute/device";
import { parseChecks, type CheckResult } from "../compute/check";
import engineHashes from "../../plugins/bigmoe-engine-hashes.json";
import { fitsWhole, isCompute, layersOnNpu, needsSplit, sharedCompute, type BigMoeCompute, type DenseShape } from "./compute";
import { replacesGenieX } from "./variant";
import type { BigMoeProbe } from "../native/bigmoe";
import { loadFits } from "./fits";
import { onNpuBytes } from "./npu-memory";
import { bigMoeCompute, bigMoeOffers, isLayerSplit, resolveMode } from "../compute/modes";
import type { RiskAnswer } from "../compute/risk";
import { noteModeChange } from "../llm/mode-change";
import { noteUnchecked } from "../compute/unchecked";
import { loadDefaultMode } from "../compute/store";

const key = (modelId: string) => `bigmoe_compute:${modelId}`;

/** The user's choice for this model, or null when none was made. An unknown value is an error. */
export async function loadCompute(modelId: string): Promise<BigMoeCompute | null> {
  const raw = await getConfig(key(modelId));
  if (!raw) return null;
  if (!isCompute(raw)) throw new Error("Unsupported saved compute choice.");
  return raw;
}

/** Null goes back to Automatic. */
export async function saveCompute(modelId: string, compute: BigMoeCompute | null): Promise<void> {
  // Choosing it again is asking for another try.
  const check = compute && (await loadNpuCheck(modelId, compute));
  if (compute && check?.verdict !== "passed" && !check?.accepted) await forgetNpuCheck(modelId, compute);
  await setConfig(key(modelId), compute ?? "");
  noteModeChange(modelId);
}

/** One comparison counts for every number of layers: the same NPU code runs them. */
const checkKey = (modelId: string, compute: BigMoeCompute) =>
  `bigmoe_npu_check:${modelId}:${layersOnNpu(compute) === null ? compute : "npu_layers"}`;

/**
 * Scope that ties a BigMoE NPU-vs-CPU comparison to what can change its result:
 * phone chipset/model, Android system build, and the pinned engine file hashes in this build.
 * Old scopes stored with the app version have a different JSON shape and count as missing.
 */
export async function bigmoeCheckScope(hashes: Readonly<Record<string, string>> = engineHashes): Promise<string> {
  const { phone, system } = await checkScope(null);
  const sorted = Object.keys(hashes).sort().map((k) => [k, hashes[k]]);
  return JSON.stringify({ v: 2, phone, system, bigmoe: sorted });
}

/**
 * The comparison of this mode with the CPU (../compute/check), or null when there is none for this
 * phone, Android build and pinned engine files. The entry stands for its file.
 */
export async function loadNpuCheck(modelId: string, compute: BigMoeCompute): Promise<CheckResult | null> {
  const { result } = parseChecks(await getConfig(checkKey(modelId, compute))) as { result?: CheckResult };
  return result?.scope && result.scope === (await bigmoeCheckScope()) ? result : null;
}

export async function saveNpuCheck(modelId: string, compute: BigMoeCompute, result: Omit<CheckResult, "scope" | "at">): Promise<void> {
  const scope = await bigmoeCheckScope();
  await setConfig(checkKey(modelId, compute), JSON.stringify({ result: { ...result, scope, at: Date.now() } }));
}

/** "Check again": the next load compares once more. */
export async function forgetNpuCheck(modelId: string, compute: BigMoeCompute): Promise<void> {
  await setConfig(checkKey(modelId, compute), "");
}

/** "Use anyway" after a failed comparison. */
export async function acceptNpuCheck(modelId: string, compute: BigMoeCompute): Promise<void> {
  const check = await loadNpuCheck(modelId, compute);
  if (check && check.verdict !== "passed") await setConfig(checkKey(modelId, compute), JSON.stringify({ result: { ...check, accepted: true } }));
}

/** The user's answer to the warning, before the choice itself is saved. */
export async function settleNpuCheck(modelId: string, compute: BigMoeCompute | null, answer: RiskAnswer): Promise<void> {
  if (compute && answer === "anyway") await acceptNpuCheck(modelId, compute);
  if (compute && answer === "again") await forgetNpuCheck(modelId, compute);
}

/** For a load: a mode that the user accepted counts as passed, and its answers say "not checked". */
export async function npuCheckForLoad(modelId: string, compute: BigMoeCompute): Promise<CheckResult | null> {
  const check = await loadNpuCheck(modelId, compute);
  const accepted = !!check?.accepted && check.verdict !== "passed";
  noteUnchecked("bigmoe", modelId, accepted);
  return accepted ? { ...check, verdict: "passed" } : check;
}

/** Whether Automatic puts this model wholly on the NPU: it fits, and no comparison spoke against it. */
export async function wholeOnNpu(modelId: string): Promise<boolean> {
  if (!fitsWhole(await loadDenseShape(modelId))) return false;
  const check = await loadNpuCheck(modelId, "npu_only");
  return !check || check.verdict === "passed";
}

const pins = new Map<string, BigMoeCompute>();

/**
 * Lets `prepare` find the processor that a chat or the list of fallbacks names, in place of the
 * saved choice, which is neither used nor changed. Nobody else is asked when it fails.
 */
export async function withPinnedCompute(modelId: string, unit: "npu" | "gpu" | "cpu" | "hybrid", prepare: () => Promise<void>): Promise<void> {
  if (!(await savedDenseShape(modelId))) {
    // An entry that has only run on llama.cpp so far.
    const { previewRegistration } = require("./registration") as typeof import("./registration");
    const found = await previewRegistration(modelId);
    if (found.ok && found.dense) await saveDenseShape(modelId, found.dense);
  }
  const own = unit === "hybrid" ? await loadCompute(modelId) : null;
  pins.set(modelId, unit === "npu" ? "npu_only" : unit === "cpu" ? "cpu_only"
    : own && layersOnNpu(own) !== null ? own : await sharedOf(modelId, await loadDenseShape(modelId)));
  try {
    await prepare();
  } finally {
    pins.delete(modelId);
  }
}

/** The model's own choice, then the default from the settings where this model can use it, or Automatic. */
export async function currentCompute(modelId: string, probe: BigMoeProbe | null): Promise<CurrentCompute> {
  noteUnchecked("bigmoe", modelId, false);
  const pin = pins.get(modelId);
  if (pin) return { compute: pin, automatic: false };
  const own = await loadCompute(modelId);
  if (own) return { compute: own, automatic: false };
  const [dense, preset] = await Promise.all([loadDenseShape(modelId), loadDefaultMode()]);
  // For a small ordinary model the size only matters with a default of "NPU only".
  const memory = preset === "npu" || needsSplit(dense) ? await memoryOf(modelId, dense) : null;
  const offers = bigMoeOffers(probe, dense, memory);
  const { mode, from } = resolveMode(null, preset, offers, "bigmoe", await wholeOnNpu(modelId));
  const shared = sharedCompute(dense, memory);
  return { compute: mode && bigMoeCompute(mode, isLayerSplit(shared) ? (await loadFits(modelId)).start ?? shared : shared), automatic: from === "automatic" };
}

/** What "NPU + CPU" is for this model. */
export const sharedOf = async (modelId: string, dense: DenseShape | null): Promise<BigMoeCompute> =>
  sharedCompute(dense, needsSplit(dense) ? await memoryOf(modelId, dense) : null);

async function memoryOf(modelId: string, dense: DenseShape | null) {
  const { getModelById } = require("../models/model-registry") as typeof import("../models/model-registry");
  const { npuMemoryOf } = require("./npu-memory-device") as typeof import("./npu-memory-device");
  const model = await getModelById(modelId).catch(() => null);
  return model && npuMemoryOf(model, dense);
}

export interface CurrentCompute {
  /** Null: nothing is possible here without the user. */
  compute: BigMoeCompute | null;
  /** Nobody chose it, so another way with the NPU may replace it. */
  automatic: boolean;
}

const shapeKey = (modelId: string) => `bigmoe_dense_shape:${modelId}`;

export async function saveDenseShape(modelId: string, shape: DenseShape): Promise<void> {
  await setConfig(shapeKey(modelId), JSON.stringify(shape));
}

/** Null: an expert model. What an older entry lacks is read from its file first. */
export async function loadDenseShape(modelId: string): Promise<DenseShape | null> {
  const shape = await savedDenseShape(modelId);
  if (!shape || (shape.architecture && shape.fileType != null && shape.sizes !== undefined)) return shape;
  const { completeFacts } = require("./registration") as typeof import("./registration");
  await completeFacts(modelId).catch((err) => console.warn("[bigmoe] model file not read:", err));
  return savedDenseShape(modelId);
}

export async function savedDenseShape(modelId: string): Promise<DenseShape | null> {
  const raw = await getConfig(shapeKey(modelId));
  return raw ? (JSON.parse(raw) as DenseShape) : null;
}

/** The engine names what the layers take on the NPU. From then on the estimate is this model's own. */
export async function noteNpuWeights(modelId: string, compute: BigMoeCompute, npuBytes: number): Promise<void> {
  const shape = await savedDenseShape(modelId);
  if (!shape?.sizes || npuBytes <= 0) return;
  const factor = npuBytes / onNpuBytes({ ...shape.sizes, factor: 1 }, layersOnNpu(compute) ?? shape.layers + 1, 0);
  // Outside of this, something else was counted than what is known here.
  if (factor < 0.8 || factor > 1.5 || Math.abs(factor - (shape.sizes.factor ?? 0)) < 0.005) return;
  await saveDenseShape(modelId, { ...shape, sizes: { ...shape.sizes, factor } });
}

/**
 * Ordinary models on this engine are off until a phone has shown right results. Expert models do
 * not need the switch. Where GenieX is not in the app, there is no switch: every ordinary model may
 * be used, and one that is not on the list of tested models says so (./engine-models).
 */
const DENSE_SWITCH = "bigmoe_dense_models";

export async function denseModelsAllowed(): Promise<boolean> {
  return replacesGenieX() || (await getConfig(DENSE_SWITCH)) === "on";
}

export async function allowDenseModels(on: boolean): Promise<void> {
  await setConfig(DENSE_SWITCH, on ? "on" : "off");
}

const KEEP_APPS = "npu_keep_apps";

/** On: a model takes only what is free, and Android need not close other apps for it. */
export const loadKeepApps = async (): Promise<boolean> => (await getConfig(KEEP_APPS)) === "on";
export const saveKeepApps = (on: boolean): Promise<void> => setConfig(KEEP_APPS, on ? "on" : "");

const NPU_WAIT = "bigmoe_npu_wait_seconds";
export const DEFAULT_NPU_WAIT_SECONDS = 120;

/** Whole seconds up to a day; 0 is "no limit". Null for anything else. */
export function parseNpuWaitSeconds(text: string): number | null {
  const value = /^\d{1,5}$/.test(text.trim()) ? Number(text) : NaN;
  return value <= 86_400 ? value : null;
}

export async function loadNpuWaitSeconds(): Promise<number> {
  return parseNpuWaitSeconds((await getConfig(NPU_WAIT)) ?? "") ?? DEFAULT_NPU_WAIT_SECONDS;
}

export async function saveNpuWaitSeconds(seconds: number): Promise<void> {
  await setConfig(NPU_WAIT, String(seconds));
}
