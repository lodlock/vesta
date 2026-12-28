// What is saved about the choice of processor: the default for all models, the choice per model on
// llama.rn, the results of the check, and the mark that a mode is being started.

import { getConfig, setConfig } from "../storage/database";
import { noteModeChange } from "../llm/mode-change";
import { isLlamaCompute, type LlamaCompute } from "./llama-compute";
import { parseChecks, type CheckResult, type Checks } from "./check";
import { isComputeMode, type ComputeMode } from "./modes";

const DEFAULT = "compute_default";
const choiceKey = (id: string) => `llama_compute:${id}`;
const checkKey = (id: string) => `llama_compute_check:${id}`;
const startKey = (id: string) => `llama_compute_starting:${id}`;

/** Null is Automatic. */
export async function loadDefaultMode(): Promise<ComputeMode | null> {
  const raw = await getConfig(DEFAULT);
  return isComputeMode(raw) ? raw : null;
}

export async function saveDefaultMode(mode: ComputeMode | null): Promise<void> {
  await setConfig(DEFAULT, mode ?? "");
  noteModeChange(null);
}

export async function loadLlamaCompute(modelId: string): Promise<LlamaCompute | null> {
  const raw = await getConfig(choiceKey(modelId));
  if (!raw) return null;
  if (!isLlamaCompute(raw)) throw new Error("Unsupported saved compute choice.");
  return raw;
}

/** The user's choice, also when it is the same again: what stood against it is asked anew, unless they accepted it. */
export async function saveLlamaCompute(modelId: string, compute: LlamaCompute | null): Promise<void> {
  if (compute && compute !== "cpu") {
    await setConfig(startKey(modelId), "");
    const { [compute]: gone, ...rest } = await loadChecks(modelId);
    if (gone && gone.verdict !== "passed" && !gone.accepted) await setConfig(checkKey(modelId), JSON.stringify(rest));
  }
  await setConfig(choiceKey(modelId), compute ?? "");
  noteModeChange(modelId);
}

export async function loadChecks(modelId: string): Promise<Checks> {
  return parseChecks(await getConfig(checkKey(modelId)));
}

export async function saveCheck(modelId: string, compute: LlamaCompute, result: CheckResult): Promise<void> {
  await setConfig(checkKey(modelId), JSON.stringify({ ...(await loadChecks(modelId)), [compute]: result }));
}

/** "Use anyway" after a failed comparison. */
export async function acceptLlamaCheck(modelId: string, compute: LlamaCompute): Promise<void> {
  const check = (await loadChecks(modelId))[compute];
  if (check && check.verdict !== "passed") await saveCheck(modelId, compute, { ...check, accepted: true });
}

/** "Check again": the next start compares once more. */
export async function forgetLlamaCheck(modelId: string, compute: LlamaCompute): Promise<void> {
  const { [compute]: gone, ...rest } = await loadChecks(modelId);
  if (gone) await setConfig(checkKey(modelId), JSON.stringify(rest));
}

/**
 * Written before a GPU mode starts and removed when it has started or failed. Found at the next
 * start, it says that the app ended in between.
 */
export async function markStarting(modelId: string, compute: LlamaCompute | null): Promise<void> {
  await setConfig(startKey(modelId), compute ?? "");
}

export async function unfinishedStart(modelId: string): Promise<LlamaCompute | null> {
  const raw = await getConfig(startKey(modelId));
  return raw && isLlamaCompute(raw) ? raw : null;
}
