// Who does what for a model on the BigMoE engine, and which of the two this phone can offer.
//
// Expert models: the NPU reads the prompt and the CPU writes, or the CPU does both. Ordinary
// (dense) models can also have all or some of their layers on the NPU. "CPU only" is something the
// user picks. It is never what happens when the NPU does not start.

import type { BigMoeProbe } from "../native/bigmoe";
import { t } from "../strings";
import { isTestedDense } from "./engine-models";
import { npuTooLarge, type NpuMemory } from "./npu-memory";

/** `npu_layers:16` is "the last 16 layers on the NPU". Also the saved form and the native one. */
export type BigMoeCompute = "npu_reads" | "npu_only" | "cpu_only" | `npu_layers:${number}`;

/** What the choices depend on. Saved at registration for a dense model; none means expert. */
export interface DenseShape {
  layers: number;
  sizeBytes: number;
  /** What tells whether it was tested. Absent on entries from before it was kept. */
  architecture?: string;
  width?: number | null;
  fileType?: number | null;
}

/** True when the facts are known and not on the list of tested models. */
export function untested(dense: DenseShape | null): boolean {
  return !!dense?.architecture && !isTestedDense({
    architecture: dense.architecture, layers: dense.layers, width: dense.width ?? null, fileType: dense.fileType ?? null,
  });
}

export function layersOnNpu(compute: BigMoeCompute): number | null {
  const m = /^npu_layers:([1-9]\d?)$/.exec(compute);
  return m ? Number(m[1]) : null;
}

export function isCompute(raw: string): raw is BigMoeCompute {
  return raw === "npu_reads" || raw === "npu_only" || raw === "cpu_only" || layersOnNpu(raw as BigMoeCompute) !== null;
}

/** Model layers are on the NPU, so the engine's log must show them there. */
export function placesLayers(compute: BigMoeCompute): boolean {
  return compute === "npu_only" || layersOnNpu(compute) !== null;
}

export function computeLabel(compute: BigMoeCompute): string {
  const layers = layersOnNpu(compute);
  if (layers !== null) return t("bigmoe.compute.npuLayers", { layers });
  return t(compute === "npu_reads" ? "bigmoe.compute.npuReads"
    : compute === "npu_only" ? "bigmoe.compute.npuOnly" : "bigmoe.compute.cpuOnly");
}

/** What to know before choosing it, or null. */
export function computeHint(compute: BigMoeCompute, dense: DenseShape | null): string | null {
  if (compute === "cpu_only") return t("bigmoe.compute.cpuHint");
  if (compute === "npu_only") return t(dense && isLarge(dense) ? "bigmoe.compute.npuOnlyLarge" : "bigmoe.compute.unchecked");
  return layersOnNpu(compute) !== null ? t("bigmoe.compute.unchecked") : null;
}

const isLarge = (shape: DenseShape) => shape.sizeBytes > 3e9;

/**
 * Weights the NPU can hold at once, with room left in its 3,200 MiB window for the attention
 * cache and the work buffer. From the engine package's PC runs: 16 of 40 layers of a 6.9 GB model
 * stayed mapped, 18 did not.
 */
const NPU_WEIGHT_BYTES = 2650 * 1024 * 1024;

export function layersThatFit({ layers, sizeBytes }: DenseShape): number {
  return Math.max(1, Math.min(layers, 98, Math.floor((NPU_WEIGHT_BYTES / sizeBytes) * layers)));
}

export interface ComputeOffer {
  compute: BigMoeCompute;
  /** Why it cannot work here. Null when it can be chosen. */
  reason: string | null;
  /** It can be chosen, but LODNARB advises against it. */
  warning?: string;
}

/** The packaged NPU library is for Hexagon v81, which is this chipset. */
const NPU_CHIPSET = /^SM8850/i;

/**
 * Every choice for this model, the default first. `dense` is null for an expert model. `memory` null
 * is "not known here"; what is free now is no part of this, because it differs from minute to minute.
 */
export function computeOffers(probe: BigMoeProbe | null, dense: DenseShape | null = null, memory: NpuMemory | null = null): ComputeOffer[] {
  const engine = !probe || !probe.engineFile ? t("bigmoe.offer.noEngine")
    : !probe.cpuSupported ? t("bigmoe.offer.cpuTooOld") : null;
  const npu = engine ?? (!probe!.npuFile ? t("bigmoe.offer.noNpuFile")
    : probe!.soc && !NPU_CHIPSET.test(probe!.soc) ? t("bigmoe.offer.otherChip", { chip: probe!.soc }) : null);
  const chip = npu === null && !probe!.soc ? t("bigmoe.offer.chipNotNamed") : null;
  const onNpu: BigMoeCompute[] = ["npu_reads", "npu_only"];
  if (dense && isLarge(dense)) onNpu.push(`npu_layers:${layersThatFit(dense)}`);
  const warning = (compute: BigMoeCompute) => chip ?? (!dense && compute === "npu_only" ? t("compute.warn.npuOnlyExpert") : null);
  return [...onNpu.map((compute) => {
    const reason = npu ?? npuTooLarge(compute, memory);
    return { compute, reason, ...(reason === null && warning(compute) ? { warning: warning(compute)! } : {}) };
  }), { compute: "cpu_only", reason: engine }];
}

/** An ordinary model the NPU can hold is much faster there. Qwen3 4B read 1,240 instead of 130 tokens a second. */
export function fitsWhole(dense: DenseShape | null): boolean {
  return dense !== null && layersThatFit(dense) === dense.layers;
}

/** The NPU where the phone has it, otherwise nothing: "CPU only" is picked by the user or not at all. */
export function defaultCompute(offers: readonly ComputeOffer[], dense: DenseShape | null): BigMoeCompute | null {
  const possible = offers.filter((o) => o.reason === null && !o.warning && o.compute !== "cpu_only").map((o) => o.compute);
  return fitsWhole(dense) && possible.includes("npu_only") ? "npu_only" : possible[0] ?? null;
}
