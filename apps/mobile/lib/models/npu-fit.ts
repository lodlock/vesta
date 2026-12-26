// Does a GGUF fit what the Hexagon NPU can hold at once? An ESTIMATE, used only to warn.
//
// Why: a dense 12B (5,873 MiB of weights) loaded on the NPU lane without an error and then
// produced nothing for 292 s, while a 4B answered in seconds. That size is the cause is likely
// and not proven, so nothing here refuses: the user can always go on.
//
// The three parts are the ones the runtime itself reported for that model at 4,096 tokens:
// weights 5,873 MiB, chat memory 640 MiB, working memory 124 MiB. The chat-memory formula below
// gives exactly those 640 MiB for its shape (a test holds that).

import type { GenieXComputeUnit } from "../native/npu";
import type { GgufShape } from "./gguf-header";

const MIB = 1024 * 1024;

/** The NPU window GenieX's Hexagon backend reported on the SM8850. */
export const NPU_WINDOW_MIB = 3200;

/** Compute buffers. Measured once (124 MiB, 12B at 4,096 tokens), used for every model. */
export const NPU_WORKING_MIB = 124;

export type NpuFit =
  | { kind: "fits"; neededMib: number }
  | { kind: "too-large"; neededMib: number }
  /** Larger than the window, but only part of an expert model is used per token. */
  | { kind: "moe"; weightsMib: number }
  | { kind: "unknown" };

/** Key and value cache at f16, in MiB; null when the shape does not say enough. */
export function kvCacheMib(shape: GgufShape, contextSize: number): number | null {
  const { blockCount, headCount, embeddingLength } = shape;
  if (!blockCount || !headCount || !(contextSize > 0)) return null;
  // No own KV head count means one per attention head (no grouped-query attention).
  const kvHeads = shape.headCountKv ?? headCount;
  const headDim = embeddingLength ? embeddingLength / headCount : null;
  const key = shape.keyLength ?? headDim;
  const value = shape.valueLength ?? headDim;
  if (!key || !value) return null;
  return (contextSize * blockCount * kvHeads * (key + value) * 2) / MIB;
}

export function estimateNpuFit(input: {
  sizeBytes: number;
  contextSize: number;
  shape: GgufShape | null;
  windowMib?: number;
}): NpuFit {
  const window = input.windowMib ?? NPU_WINDOW_MIB;
  if (!(input.sizeBytes > 0) || !input.shape) return { kind: "unknown" };
  const weightsMib = input.sizeBytes / MIB;
  const kv = kvCacheMib(input.shape, input.contextSize);
  // Without the chat memory the sum is a lower bound: enough to say "too large", never "fits".
  const neededMib = weightsMib + NPU_WORKING_MIB + (kv ?? 0);
  if (neededMib > window) {
    return input.shape.expertCount > 0
      ? { kind: "moe", weightsMib }
      : { kind: "too-large", neededMib };
  }
  return kv === null ? { kind: "unknown" } : { kind: "fits", neededMib };
}

/** The units that run on the NPU. `hybrid` keeps the weights there too. */
export function usesNpu(unit: GenieXComputeUnit | string | null | undefined): boolean {
  return unit === "npu" || unit === "hybrid";
}
