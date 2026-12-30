// One entry per model file, whichever engine runs it.
//
// A GGUF can run on llama.cpp (CPU, GPU) or on the NPU engine. The entry's `backend` says which, and
// it changes with the mode: when the user picks one on the card, or when Automatic finds a model
// that the NPU was tested with. The id, the file, the chats and the other settings stay. An entry
// "(BigMoE)" beside its original, from before this, is left as it is.

import { Alert, AppState } from "react-native";
import type { InstalledModel } from "../models/types";
import { ggufFileTypeLabel } from "../models/geniex-gguf-lane";
import { bigMoeNative, isBigMoeBuild } from "../native/bigmoe";
import type { LlamaCompute } from "../compute/llama-compute";
import { bigMoeCompute, bigMoeMode, bigMoeOffers, type ModeOffer } from "../compute/modes";
import { loadDefaultMode, loadLlamaCompute, saveLlamaCompute } from "../compute/store";
import { getConfig, setConfig } from "../storage/database";
import { t } from "../strings";
import { computeLabel, computeOffers, defaultCompute, denseCheckedOnPhone, fitsWhole, placesLayers, untested, type BigMoeCompute, type DenseShape } from "./compute";
import { previewRegistration } from "./registration";
import { npuMemoryOf } from "./npu-memory-device";
import type { NpuMemory } from "./npu-memory";
import { loadNpuCheck, saveCompute, saveDenseShape } from "./settings";

const registry = () => require("../models/model-registry") as typeof import("../models/model-registry");

type Row = Pick<InstalledModel, "id" | "displayName" | "backend" | "artifact" | "role" | "state">;

/** What the NPU engine can do for an entry that llama.cpp runs now. */
export interface NpuPlan {
  offers: ModeOffer[];
  /** Null for an expert model, or when `offers` are all refused. */
  dense: DenseShape | null;
  memory: NpuMemory | null;
  /** What Automatic takes by itself. */
  move: BigMoeCompute | null;
  /** What it takes only after a yes: nobody has tested this ordinary model on the NPU. */
  ask: BigMoeCompute | null;
}

const askedKey = (id: string) => `npu_offer:${id}`;

/** Null: not a chat model in GGUF format on llama.cpp, or no NPU engine in this app. */
export async function npuPlan(model: Row): Promise<NpuPlan | null> {
  if (!isBigMoeBuild() || model.backend !== "llama_cpp" || model.artifact !== "gguf" || model.role !== "primary" ||
      model.state !== "ready") return null;
  const [verdict, probe, asked] = await Promise.all([
    previewRegistration(model.id), bigMoeNative()?.probe().catch(() => null) ?? null,
    getConfig(askedKey(model.id)),
  ]);
  if (!verdict.ok) {
    return { offers: bigMoeOffers(probe, null).map((o) => ({ ...o, reason: verdict.reason })), dense: null, memory: null, move: null, ask: null };
  }
  const { dense } = verdict;
  const memory = await npuMemoryOf({ id: model.id, filePath: verdict.parts[0] }, dense);
  const best = defaultCompute(computeOffers(probe, dense, memory), dense);
  const check = best && placesLayers(best) ? await loadNpuCheck(model.id, best) : null;
  const tested = !dense || (fitsWhole(dense) && (!untested(dense) || denseCheckedOnPhone(check)));
  return {
    offers: bigMoeOffers(probe, dense, memory), dense, memory,
    move: tested ? best : null,
    ask: tested || asked ? null : best,
  };
}

export type SwitchResult = { ok: true } | { ok: false; reason: string };

/** `compute` null is Automatic. Decided anew here: files may have changed meanwhile. */
export async function runOnNpu(modelId: string, compute: BigMoeCompute | null): Promise<SwitchResult> {
  const verdict = await previewRegistration(modelId);
  if (!verdict.ok) return verdict;
  if (verdict.dense) await saveDenseShape(modelId, verdict.dense);
  await saveCompute(modelId, compute);
  await saveLlamaCompute(modelId, null);
  const { getModelById, setGgufEngine, setModelGgufMetadata } = registry();
  const label = ggufFileTypeLabel(verdict.facts.fileType);
  if (label && (await getModelById(modelId))?.ggufFileType == null) {
    await setModelGgufMetadata(modelId, verdict.facts.fileType, label);
  }
  // The entry last: until it is written, the model runs as before.
  await setGgufEngine(modelId, "bigmoe");
  return { ok: true };
}

export async function runOnLlama(modelId: string, compute: LlamaCompute): Promise<void> {
  await saveCompute(modelId, null);
  await saveLlamaCompute(modelId, compute);
  await registry().setGgufEngine(modelId, "llama_cpp");
}

/** An entry that can change its engine. One beside its original shares the file and cannot. */
export const canChangeEngine = (model: Pick<InstalledModel, "sharedArtifactOf">): boolean => !model.sharedArtifactOf;

/**
 * Before a load: puts a model without a choice of its own on the engine that Automatic, or the
 * default from the settings, means. Returns the changed entry, or null when nothing changed.
 * `ask`: the user has just tapped the model, so an untested one may be asked about.
 */
export async function settleEngine(model: InstalledModel, ask: boolean): Promise<InstalledModel | null> {
  if (!isBigMoeBuild() || model.backend !== "llama_cpp" || model.artifact !== "gguf") return null;
  try {
    if (await loadLlamaCompute(model.id)) return null;
    const preset = await loadDefaultMode();
    if (preset === "cpu" || preset === "gpu" || preset === "gpu_cpu") return null;
    const plan = await npuPlan(model);
    if (!plan) return null;
    const wished = preset && plan.offers.find((o) => o.mode === preset)?.reason === null ? bigMoeCompute(preset) : null;
    let go = !!(wished ?? plan.move);
    if (!go && plan.ask && ask && AppState.currentState === "active") {
      go = await askForNpu(model.displayName, plan.ask);
      await setConfig(askedKey(model.id), go ? "yes" : "no");
    }
    if (!go) return null;
    const moved = await runOnNpu(model.id, null);
    return moved.ok ? await registry().getModelById(model.id) : null;
  } catch (err) {
    console.warn("[bigmoe] engine not changed:", err);
    return null;
  }
}

function askForNpu(model: string, compute: BigMoeCompute): Promise<boolean> {
  return new Promise((resolve) => Alert.alert(
    t("bigmoe.offerNpu.title"), t("bigmoe.offerNpu.body", { model, mode: computeLabel(compute) }),
    [
      { text: t("bigmoe.offerNpu.no"), style: "cancel", onPress: () => resolve(false) },
      { text: t("bigmoe.offerNpu.yes"), onPress: () => resolve(true) },
    ],
    { cancelable: true, onDismiss: () => resolve(false) },
  ));
}

/** The mode that the card shows as Automatic's for an entry on llama.cpp. */
export const automaticNpuMode = (plan: NpuPlan | null) => (plan?.move ? bigMoeMode(plan.move) : null);
