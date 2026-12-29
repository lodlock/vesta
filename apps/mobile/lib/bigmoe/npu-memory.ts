// What a mode puts into the NPU's memory, and whether this phone has that much.
//
// Memory given to the NPU can neither be swapped out nor be taken back by Android, and it is not
// counted as the app's own. When it runs out, the whole phone can stop answering (docs/BUGS.md
// #167). The engine has the last word on every request (./npu-refusal); this is what can be said
// before it runs, with the same estimate of what a phone can hold.
//
// Only modes with model layers on the NPU are counted. "NPU reads, CPU writes" copies weights through
// buffers that its cache bounds, and the model itself stays in ordinary memory.

import { t } from "../strings";
import { layersOnNpu, type BigMoeCompute } from "./compute";

export interface NpuMemory {
  /** All parts of the model together. */
  modelBytes: number;
  /** Null where it is not known: the layers of an expert model. */
  layers: number | null;
  /** The memory of the chat at the chosen context, or the smallest one for Automatic. */
  contextBytes: number;
  /** Null: the phone does not say. */
  totalBytes: number | null;
  freeBytes: number | null;
}

/** An estimate, for the narrow batch that these modes run with. */
const WORK_BYTES = 0.3e9;
const GIB = 1024 ** 3;
/** The engine's own estimate: Android needs a quarter of the memory, however much is closed. */
export const mostForNpu = (totalBytes: number) => Math.max(0, totalBytes - Math.max(2 * GIB, totalBytes / 4));
/** What the engine keeps free when it takes memory without waiting. */
const keptFree = (totalBytes: number | null) => Math.max(GIB, (totalBytes ?? 0) / 10);

/** Bytes that must be there for this mode, or null when it puts no model layers on the NPU. */
export function npuBytes(compute: BigMoeCompute, memory: Pick<NpuMemory, "modelBytes" | "layers" | "contextBytes">): number | null {
  const layers = layersOnNpu(compute);
  if (compute !== "npu_only" && layers === null) return null;
  const part = layers === null || !memory.layers ? 1 : Math.min(1, layers / memory.layers);
  return (memory.modelBytes + memory.contextBytes) * part + WORK_BYTES;
}

/** Rounded so that a figure never reads as smaller than it is. */
const up = (bytes: number) => (Math.ceil(bytes / 1e8) / 10).toFixed(1);
const down = (bytes: number) => (Math.floor(bytes / 1e8) / 10).toFixed(1);

/** Why the mode cannot work on this phone at all, or null. */
export function npuTooLarge(compute: BigMoeCompute, memory: NpuMemory | null): string | null {
  const needed = memory && npuBytes(compute, memory);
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
