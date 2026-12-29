// What a mode puts into the NPU's memory, and whether this phone has that much.
//
// Memory given to the NPU can neither be swapped out nor be taken back by Android, and it is not
// counted as the app's own. When it runs out, the whole phone can stop answering (docs/BUGS.md
// #167). The engine has the last word on every request (./npu-refusal); this is what can be said
// before it runs, with the same estimate of what a phone can hold.
//
// Only modes with model layers on the NPU are counted. "NPU reads, CPU writes" copies weights through
// buffers that its cache bounds, and the model itself stays in ordinary memory.

import { limit } from "../limits";
import { t } from "../strings";
import { layersOnNpu, type BigMoeCompute, type DenseShape } from "./compute";
import type { LayerSizes } from "./layer-sizes";

export interface NpuMemory {
  /** All parts of the model together. */
  modelBytes: number;
  /** Null where it is not known: the layers of an expert model. */
  layers: number | null;
  sizes?: LayerSizes | null;
  /** The memory of the chat at the chosen context, or the smallest one for Automatic. */
  contextBytes: number;
  /** Null: the phone does not say. */
  totalBytes: number | null;
  freeBytes: number | null;
}

/** An estimate, for the narrow batch that these modes run with. */
export const WORK_BYTES = 0.3e9;
const GIB = 1024 ** 3;
/** What one NPU session can have mapped at a time, by the engine's own assumption for this chip. */
export const ASSUMED_WINDOW_BYTES = 3200 * 1024 * 1024;
/** Weights take more room there than in the file: 1,405 MiB for 1,300 of a Q5_K_M (measured by Bestagon). */
const NPU_FACTOR = 1.08;

/** Weights and chat memory of the last `n` layers, the output layer among them. More than all: everything. */
export function onNpuBytes({ layers, output, factor = NPU_FACTOR }: LayerSizes, n: number, contextBytes: number): number {
  const placed = n > 1 ? layers.slice(-(n - 1)) : [];
  return (output + placed.reduce((a, b) => a + b, 0)) * factor + contextBytes * (placed.length / layers.length);
}

/** Where the file does not give the sizes: all layers alike, and the output as one more. */
export function averageSizes({ layers, sizeBytes }: DenseShape): LayerSizes {
  const each = sizeBytes / (layers + 1);
  return { layers: new Array<number>(layers).fill(each), output: each };
}

/** GB that "NPU reads, CPU writes" needs for an ordinary model: it holds the weights for both. */
export const readsTwiceBytes = (dense: DenseShape, memory: Pick<NpuMemory, "contextBytes"> | null): string =>
  up(2 * dense.sizeBytes + (memory?.contextBytes ?? 0) + WORK_BYTES);
/** The engine's own estimate: Android needs a quarter of the memory, however much is closed. */
export const mostForNpu = (totalBytes: number) => Math.max(0, totalBytes - Math.max(2 * GIB, totalBytes / 4));
/** The user's own limit in bytes, or null for Automatic. */
export const ownLimitBytes = (): number | null => limit("modelMemoryMib") * 1024 * 1024 || null;
/** What one NPU session can have mapped, or the user's own limit where that is lower. */
export const windowBytes = () => Math.min(ASSUMED_WINDOW_BYTES, ownLimitBytes() ?? Infinity);
/** What the engine keeps free when it takes memory without waiting. */
const keptFree = (totalBytes: number | null) => Math.max(GIB, (totalBytes ?? 0) / 10);

/** Bytes that must be there for this mode, or null when it puts no model layers on the NPU. */
export function npuBytes(compute: BigMoeCompute, memory: Pick<NpuMemory, "modelBytes" | "layers" | "contextBytes" | "sizes">): number | null {
  const layers = layersOnNpu(compute);
  if (compute !== "npu_only" && layers === null) return null;
  if (memory.sizes) return onNpuBytes(memory.sizes, layers ?? memory.sizes.layers.length + 1, memory.contextBytes) + WORK_BYTES;
  const part = layers === null || !memory.layers ? 1 : Math.min(1, layers / memory.layers);
  return (memory.modelBytes + memory.contextBytes) * part + WORK_BYTES;
}

/** Rounded so that a figure never reads as smaller than it is. */
const up = (bytes: number) => (Math.ceil(bytes / 1e8) / 10).toFixed(1);
const down = (bytes: number) => (Math.floor(bytes / 1e8) / 10).toFixed(1);

/** Why the mode cannot work on this phone at all, or null. */
export function npuTooLarge(compute: BigMoeCompute, memory: NpuMemory | null): string | null {
  const needed = memory && npuBytes(compute, memory);
  const own = ownLimitBytes();
  if (needed && own !== null && needed > own) return t("bigmoe.refused.ownLimit", { most: down(own) });
  if (!needed || !memory.totalBytes || needed <= mostForNpu(memory.totalBytes)) return null;
  return t("compute.no.npuMemory", {
    needed: up(needed), total: down(memory.totalBytes), most: down(mostForNpu(memory.totalBytes)),
  });
}

/** It could work, but Android has to close other apps for it. */
export function npuTight(compute: BigMoeCompute, memory: NpuMemory | null): string | null {
  const needed = memory && npuBytes(compute, memory);
  if (!needed || memory.freeBytes === null || needed + keptFree(memory.totalBytes) <= memory.freeBytes) return null;
  return t("compute.warn.npuMemory", { needed: up(needed), free: down(memory.freeBytes) });
}

/** The most that a phone has been seen to give the NPU (Bestagon's second phone check, without a model). */
const SEEN_BYTES = 9e9;

/** It may well work, but more has not been tried yet. */
export function npuUntested(compute: BigMoeCompute, memory: NpuMemory | null): string | null {
  const needed = memory && npuBytes(compute, memory);
  return needed && needed > SEEN_BYTES ? t("compute.warn.npuUntested") : null;
}
