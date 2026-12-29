// The one choice of processor, the same for every engine: what the modes are, which of them a
// model can use here, and which one applies. Pure: no storage, no native calls.
//
// Every engine keeps its own saved form (lib/bigmoe/compute.ts, ./llama-compute.ts). This file
// translates between that and what the user sees.

import type { ModelBackendId } from "../models/types";
import { computeOffers, layersOnNpu, type BigMoeCompute, type DenseShape } from "../bigmoe/compute";
import { npuTight, npuUntested, type NpuMemory } from "../bigmoe/npu-memory";
import type { BigMoeProbe } from "../native/bigmoe";
import { genieXComputeOffers, ggufFileTypeLabel, type LaneRef } from "../models/geniex-gguf-lane";
import type { GenieXComputeUnit } from "../native/npu";
import { t, type StringId } from "../strings";

export const COMPUTE_MODES = ["npu_cpu", "npu_gpu", "gpu_cpu", "npu", "gpu", "cpu"] as const;
export type ComputeMode = (typeof COMPUTE_MODES)[number];

export function isComputeMode(raw: unknown): raw is ComputeMode {
  return (COMPUTE_MODES as readonly unknown[]).includes(raw);
}

const LABELS = {
  npu_cpu: "compute.mode.npuCpu", npu_gpu: "compute.mode.npuGpu", gpu_cpu: "compute.mode.gpuCpu",
  npu: "compute.mode.npu", gpu: "compute.mode.gpu", cpu: "compute.mode.cpu",
} as const satisfies Record<ComputeMode, StringId>;

export const modeLabel = (mode: ComputeMode): string => t(LABELS[mode]);

export interface ModeOffer {
  mode: ComputeMode;
  /** Why it cannot work here. Null when it can be chosen. */
  reason: string | null;
  /** It can be chosen, but LODNARB advises against it. The user is asked once. */
  warning?: string;
  /** The warning is a failed comparison with the CPU, which can be repeated. */
  recheck?: boolean;
}

/** What a GGUF says about itself, as far as the choice depends on it. */
export interface FileFacts {
  layers: number | null;
  fileType: number | null;
  expert: boolean;
}

/**
 * The graphics part for llama.cpp models: its device, or why there is none on this phone. `vulkan` is
 * the chip's name where the Vulkan engine runs it and not llama.rn.
 */
export type GpuState = { device: string; vulkan?: string } | { device: null; why?: string };

/**
 * Quantizations llama.rn 0.11.4 has GPU code for (`lm_ggml_opencl_supports_op`), by GGUF file type.
 * With any other the CPU does a part of the work. Expert layers have code for fewer.
 */
const GPU_FILE_TYPES = new Set([1, 2, 3, 7, 14, 15, 18]);
const GPU_EXPERT_FILE_TYPES = new Set([2, 7]);

/** What to know before the GPU is used with this file, or null. */
export function gpuFileWarning(facts: FileFacts | null): string | null {
  if (!facts || facts.fileType === null) return t("compute.no.fileUnknown");
  if ((facts.expert ? GPU_EXPERT_FILE_TYPES : GPU_FILE_TYPES).has(facts.fileType)) return null;
  const type = ggufFileTypeLabel(facts.fileType) ?? String(facts.fileType);
  return t(facts.expert ? "compute.no.fileTypeExpert" : "compute.no.fileType", { type });
}

export function llamaOffers(gpu: GpuState, facts: FileFacts | null): ModeOffer[] {
  const npu = t("compute.no.npuEngine");
  const onGpu = gpu.device === null ? gpu.why ?? t("compute.no.gpu") : null;
  // Vulkan has code for every common quantization, but nobody has tried it on these phones.
  const vulkan = gpu.device === null ? undefined : gpu.vulkan;
  const warning = vulkan ? t(/adreno/i.test(vulkan) ? "compute.warn.vulkanAdreno" : "compute.warn.vulkan", { gpu: vulkan })
    : onGpu === null ? gpuFileWarning(facts) : null;
  return offers({
    npu, npu_cpu: npu, npu_gpu: t("compute.no.npuGpu"), gpu: onGpu, cpu: null,
    gpu_cpu: onGpu ?? (facts?.layers && facts.layers > 1 ? null : t("compute.no.layers")),
  }, { gpu: warning, gpu_cpu: warning });
}

/**
 * For the screens and the list of fallbacks: names the figures where too little is free now. Not for
 * Automatic, which would otherwise change with what other apps hold.
 */
export function withFreeMemory(offers: readonly ModeOffer[], memory: NpuMemory | null, shared: BigMoeCompute = "npu_reads"): ModeOffer[] {
  return offers.map((o) => {
    const compute = o.reason === null && (o.mode === "npu" || o.mode === "npu_cpu") ? bigMoeCompute(o.mode, shared) : null;
    const warnings = compute ? [npuTight(compute, memory), npuUntested(compute, memory)].filter(Boolean) : [];
    return warnings.length > 0 ? { ...o, warning: [o.warning, ...warnings].filter(Boolean).join(" ") } : o;
  });
}

export function bigMoeOffers(probe: BigMoeProbe | null, dense: DenseShape | null, memory: NpuMemory | null = null): ModeOffer[] {
  const found = computeOffers(probe, dense, memory);
  // A large ordinary model shares its layers; that the NPU only reads is its second way (./compute).
  const shared = found.find((o) => isLayerSplit(o.compute))?.compute ?? "npu_reads";
  const reason = (compute: BigMoeCompute, missing: string) => {
    const offer = found.find((o) => o.compute === compute);
    return offer ? offer.reason : missing;
  };
  const warning = (compute: BigMoeCompute) => found.find((o) => o.compute === compute)?.warning ?? null;
  return offers({
    npu_cpu: reason(shared, ""), cpu: reason("cpu_only", ""),
    npu: reason("npu_only", ""),
    npu_gpu: t("compute.no.npuGpu"), gpu: t("compute.no.bigmoeGpu"), gpu_cpu: t("compute.no.bigmoeGpu"),
  }, { npu_cpu: warning(shared), npu: warning("npu_only") });
}

const NPU_MODES: readonly ComputeMode[] = ["npu_cpu", "npu"];

/**
 * All modes of one GGUF entry: the NPU modes are the NPU engine's, the GPU modes are llama.cpp's.
 * The CPU stays with the engine that has the entry; the caller decides that.
 */
export function ggufOffers(llama: readonly ModeOffer[], npu: readonly ModeOffer[] | null): ModeOffer[] {
  return llama.map((o) => (NPU_MODES.includes(o.mode) ? npu?.find((n) => n.mode === o.mode) ?? o : o));
}

export function genieXOffers(model: LaneRef): ModeOffer[] {
  const reason = (unit: GenieXComputeUnit) => genieXComputeOffers(model).find((o) => o.unit === unit)!.reason;
  return offers({
    npu_cpu: reason("hybrid"), npu: reason("npu"), gpu: reason("gpu"), cpu: reason("cpu"),
    npu_gpu: t("compute.no.npuGpu"), gpu_cpu: t("compute.no.genieXSplit"),
  });
}

export function genieXMode(unit: GenieXComputeUnit): ComputeMode {
  return unit === "hybrid" ? "npu_cpu" : unit;
}

/** Null for a mode that GenieX does not have. */
export function genieXUnit(mode: ComputeMode): GenieXComputeUnit | null {
  return mode === "npu_cpu" ? "hybrid" : mode === "npu" || mode === "gpu" || mode === "cpu" ? mode : null;
}

/** A Qualcomm bundle is compiled for the NPU and holds nothing another processor could run. */
export function bundleOffers(): ModeOffer[] {
  const no = t("compute.no.bundle");
  return offers({ npu: null, npu_cpu: no, npu_gpu: no, gpu: no, gpu_cpu: no, cpu: no });
}

function offers(reasons: Record<ComputeMode, string | null>, warnings: Partial<Record<ComputeMode, string | null>> = {}): ModeOffer[] {
  return COMPUTE_MODES.map((mode) => ({ mode, reason: reasons[mode],
    ...(reasons[mode] === null && warnings[mode] ? { warning: warnings[mode]! } : {}) }));
}

export function bigMoeMode(compute: BigMoeCompute): ComputeMode {
  if (compute === "cpu_only") return "cpu";
  return compute === "npu_only" ? "npu" : "npu_cpu";
}

export const isLayerSplit = (compute: BigMoeCompute | null) => !!compute && layersOnNpu(compute) !== null;

/** Null for a mode that BigMoE does not have. `shared`: what "NPU + CPU" is for the model (`sharedCompute`). */
export function bigMoeCompute(mode: ComputeMode, shared: BigMoeCompute = "npu_reads"): BigMoeCompute | null {
  return mode === "npu_cpu" ? shared : mode === "npu" ? "npu_only" : mode === "cpu" ? "cpu_only" : null;
}

export interface Resolved {
  /** Null: nothing can be chosen without the user (BigMoE without an NPU). */
  mode: ComputeMode | null;
  from: "model" | "default" | "automatic";
  /** The default from the settings and why it does not apply to this model. */
  skipped: ModeOffer | null;
}

/**
 * The model's own choice, then the default from the settings where this model can use it, then
 * Automatic. A model's own choice is never replaced, also when it cannot be used: the load then
 * says so. A mode with a warning is only ever the model's own choice.
 */
export function resolveMode(own: ComputeMode | null, preset: ComputeMode | null, list: readonly ModeOffer[],
  backend: ModelBackendId, whole = false): Resolved {
  if (own) return { mode: own, from: "model", skipped: null };
  const wish = preset ? list.find((o) => o.mode === preset) ?? null : null;
  if (wish && wish.reason === null && !wish.warning) return { mode: wish.mode, from: "default", skipped: null };
  return { mode: automaticMode(list, backend, whole), from: "automatic", skipped: wish };
}

/**
 * What "Automatic" is. On llama.cpp the CPU: the GPU part is experimental, and nothing has shown yet
 * that it is faster. On BigMoE the NPU reads (or has a part of the layers), or does all of it when the model is an ordinary one that
 * it can hold (`whole`); without an NPU nothing, because the CPU alone is only
 * ever the user's own choice there.
 */
export function automaticMode(list: readonly ModeOffer[], backend: ModelBackendId, whole = false): ComputeMode | null {
  const mode: ComputeMode = backend === "bigmoe" ? (whole ? "npu" : "npu_cpu") : backend === "qualcomm_npu" ? "npu" : "cpu";
  return list.find((o) => o.mode === mode)?.reason === null ? mode : null;
}
