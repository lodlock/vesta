// Which mode applies to a model on llama.rn, and what happens when it does not start. Between the
// saved choices and the engine; loaded by the engine only for a model with an entry.

import type { BackendModelRef } from "../llm/backends/types";
import { checkScope, fileFacts, gpuState } from "./device";
import { llamaCompute, llamaMode, type LlamaCompute } from "./llama-compute";
import { llamaOffers, resolveMode } from "./modes";
import { askForOtherMode } from "./question";
import type { StartPorts } from "./start-llama";
import { noteUnchecked } from "./unchecked";
import * as store from "./store";

/** The model's own choice, then the default from the settings where it is possible, then the CPU. */
export async function currentLlamaCompute(model: { id: string; filePath: string }): Promise<LlamaCompute> {
  const own = await store.loadLlamaCompute(model.id);
  if (own) return own;
  const preset = await store.loadDefaultMode();
  // The phone and the file are asked only when the answer can depend on them.
  if (preset !== "gpu" && preset !== "gpu_cpu") return "cpu";
  const facts = await fileFacts(model.filePath);
  const { mode } = resolveMode(null, preset, llamaOffers(await gpuState(), facts), "llama_cpp");
  return (mode && llamaCompute(mode, facts)) ?? "cpu";
}

/** Layers as the user split them for this model, otherwise half of them. */
export async function pinnedLlamaCompute(model: { id: string; filePath: string }, unit: "gpu" | "hybrid"): Promise<LlamaCompute> {
  if (unit === "gpu") return "gpu";
  const own = await store.loadLlamaCompute(model.id);
  if (own && llamaMode(own) === "gpu_cpu") return own;
  return llamaCompute("gpu_cpu", await fileFacts(model.filePath)) ?? "gpu";
}

export function devicePorts(model: { id: string; filePath: string }): Omit<StartPorts, "open" | "close"> {
  return {
    gpu: gpuState,
    scope: () => checkScope(model.filePath),
    checks: () => store.loadChecks(model.id),
    saveCheck: (compute, result) => store.saveCheck(model.id, compute, result),
    unchecked: (on) => noteUnchecked("llama_cpp", model.id, on),
    unfinished: () => store.unfinishedStart(model.id),
    mark: (compute) => store.markStarting(model.id, compute),
  };
}

export async function askAfterFailure(model: BackendModelRef & { id: string }, compute: LlamaCompute, reason: string): Promise<void> {
  const facts = await fileFacts(model.filePath);
  const mode = llamaMode(compute);
  const others = llamaOffers(await gpuState(), facts)
    .filter((o) => o.reason === null && !o.warning && o.mode !== mode).map((o) => o.mode).reverse();
  const activate = async () => {
    const { useModelStore } = require("../store/model-store") as typeof import("../store/model-store");
    await useModelStore.getState().activate(model.id);
  };
  const failed = (await store.loadChecks(model.id))[compute]?.verdict === "failed";
  askForOtherMode({
    modelName: model.displayName, mode, reason, others,
    ...(failed ? { anyway: async () => { await store.acceptLlamaCheck(model.id, compute); await activate(); } } : {}),
    use: async (next) => {
      const chosen = llamaCompute(next, facts);
      if (!chosen) return;
      await store.saveLlamaCompute(model.id, chosen);
      await activate();
    },
  });
}
