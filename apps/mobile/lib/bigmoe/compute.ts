// Who does what for a model on the BigMoE engine, and which of the two this phone can offer.
//
// Expert models: the NPU reads the prompt and the CPU writes, or the CPU does both. Ordinary
// (dense) models can also have all or some of their layers on the NPU. "CPU only" is something the
// user picks. It is never what happens when the NPU does not start.

import type { BigMoeProbe } from "../native/bigmoe";
import { t } from "../strings";
import type { CheckResult } from "../compute/check";
import { isTestedDense } from "./engine-models";
import type { LayerSizes } from "./layer-sizes";
import type { NpuRefusal } from "./npu-refusal";
import { averageSizes, npuTooLarge, onNpuBytes, ownLimitBytes, readsTwiceBytes, windowBytes, WORK_BYTES, type NpuMemory } from "./npu-memory";

/**
 * `npu_layers:16` is "the last 16 layers on the NPU", of which the output layer is one, as llama.cpp
 * counts. Also the saved form and the native one.
 */
export type BigMoeCompute = "npu_reads" | "npu_only" | "cpu_only" | `npu_layers:${number}`;

/** What the choices depend on. Saved at registration for a dense model; none means expert. */
export interface DenseShape {
  layers: number;
  sizeBytes: number;
  /** What tells whether it was tested. Absent on entries from before it was kept. */
  architecture?: string;
  width?: number | null;
  fileType?: number | null;
  /** Null: the file does not say it. Absent on entries from before it was read. */
  sizes?: LayerSizes | null;
}

/** True when the facts are known and not on the list of tested models. */
export function untested(dense: DenseShape | null): boolean {
  return !!dense?.architecture && !isTestedDense({
    architecture: dense.architecture, layers: dense.layers, width: dense.width ?? null, fileType: dense.fileType ?? null,
  });
}

/** True only when the phone's own NPU-vs-CPU comparison passed (never for failed/accepted checks). */
export function denseCheckedOnPhone(check: CheckResult | null | undefined): boolean {
  return check?.verdict === "passed" && !check.accepted;
}

/** Coarse mode kind saved on run records / generation metadata so labels follow the mode that ran. */
export type BigMoeComputeMode = "npu_only" | "npu_layers" | "npu_reads" | "cpu_only";

export function bigMoeComputeMode(compute: BigMoeCompute): BigMoeComputeMode {
  return layersOnNpu(compute) !== null ? "npu_layers" : compute as BigMoeComputeMode;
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
  if (compute === "npu_only") return t(needsSplit(dense) ? "bigmoe.compute.npuOnlyLarge" : "bigmoe.compute.unchecked");
  return layersOnNpu(compute) !== null ? t("bigmoe.compute.unchecked") : null;
}

/**
 * Weights the NPU can hold at once, with room left in its 3,200 MiB window for the attention
 * cache and the work buffer. From the engine package's PC runs: 16 of 40 layers of a 6.9 GB model
 * stayed mapped, 18 did not. For a model whose file does not give the size of each layer.
 */
const NPU_WEIGHT_BYTES = 2650 * 1024 * 1024;

/** The engine takes the number with two digits, and one more than all layers is "NPU only". */
export const mostLayers = ({ layers }: Pick<DenseShape, "layers">) => Math.min(layers, 98);

/** As many layers as one NPU session can have mapped, with the chat's memory (`contextBytes`) for them. */
export function layersThatFit(dense: DenseShape, contextBytes = 0): number {
  const { sizeBytes, layers, sizes } = dense;
  const most = mostLayers(dense);
  if (!sizes && ownLimitBytes() === null) return Math.max(1, Math.min(most, Math.floor((NPU_WEIGHT_BYTES / sizeBytes) * layers)));
  let n = 1;
  while (n < most && onNpuBytes(sizes ?? averageSizes(dense), n + 1, contextBytes) + WORK_BYTES <= windowBytes()) n++;
  return n;
}

/**
 * After the engine refused `n` layers: a smaller number that fits what it said, or null where fewer
 * do not help. What it would give right now counts only if memory was short at that moment.
 */
export function fewerLayers(dense: DenseShape, n: number, contextBytes: number, { reason, limits }: NpuRefusal): number | null {
  const short = reason === "not_freed_in_time" || reason === "critical_level";
  if (!short && reason !== "phone_too_small" && reason !== "set_limit") return null;
  const room = short ? limits.now : limits.most;
  const sizes = dense.sizes ?? averageSizes(dense);
  let fewer = Math.min(n, mostLayers(dense)) - 1;
  while (fewer > 0 && onNpuBytes(sizes, fewer, contextBytes) + WORK_BYTES > room) fewer--;
  return fewer > 0 ? fewer : null;
}

/** An ordinary model that is too large for the NPU alone. */
export function needsSplit(dense: DenseShape | null): dense is DenseShape {
  return dense !== null && !fitsWhole(dense);
}

/** What "NPU + CPU" is for this model, unless the user says otherwise. */
export function sharedCompute(dense: DenseShape | null, memory: Pick<NpuMemory, "contextBytes"> | null): BigMoeCompute {
  return needsSplit(dense) ? `npu_layers:${layersThatFit(dense, memory?.contextBytes)}` : "npu_reads";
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
  if (needsSplit(dense)) onNpu.push(sharedCompute(dense, memory));
  const warning = (compute: BigMoeCompute) => chip ?? (!dense && compute === "npu_only" ? t("compute.warn.npuOnlyExpert")
    : needsSplit(dense) && compute === "npu_reads" ? t("bigmoe.warn.readsSlow", { needed: readsTwiceBytes(dense, memory) }) : null);
  return [...onNpu.map((compute) => {
    const reason = npu ?? npuTooLarge(compute, memory);
    return { compute, reason, ...(reason === null && warning(compute) ? { warning: warning(compute)! } : {}) };
  }), { compute: "cpu_only", reason: engine }];
}

/** An ordinary model the NPU can hold is much faster there. Qwen3 4B read 1,240 instead of 130 tokens a second. */
export function fitsWhole(dense: DenseShape | null): boolean {
  return dense !== null && dense.sizeBytes <= NPU_WEIGHT_BYTES;
}

/** The NPU where the phone has it, otherwise nothing: "CPU only" is picked by the user or not at all. */
export function defaultCompute(offers: readonly ComputeOffer[], dense: DenseShape | null): BigMoeCompute | null {
  const possible = offers.filter((o) => o.reason === null && !o.warning && o.compute !== "cpu_only").map((o) => o.compute);
  if (needsSplit(dense)) return possible.find((c) => layersOnNpu(c) !== null) ?? null;
  return dense && possible.includes("npu_only") ? "npu_only" : possible[0] ?? null;
}
