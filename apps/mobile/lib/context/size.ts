// How long a chat a model can hold at once (its context), and the memory that takes.
//
// Every model used to run with 4,096 tokens. Now each has "automatic", which looks at the model,
// the engine and the free memory, or a size the user chose.

import type { GgufShape } from "../models/gguf-header";
import type { ModelBackendId } from "../models/types";
import { kvCacheMib } from "../models/npu-fit";

const MIB = 1024 * 1024;

export const CONTEXT_STEPS = [4096, 8192, 16_384, 32_768, 65_536, 131_072] as const;
export const SMALLEST_CONTEXT = 4096;
/** Automatic does not go further: on BigMoE every MiB more is taken from the cache of experts. */
export const AUTOMATIC_CONTEXT = 16_384;

export interface ContextMemory {
  /** Grows with the context. */
  chat: number;
  /** The same at every size: the state of layers that keep no history. */
  state: number;
}

/** In bytes, or null when the file does not say enough. Layers of the usual kind count at f16. */
export function contextMemory(shape: GgufShape | null, tokens: number): ContextMemory | null {
  if (!shape?.blockCount) return null;
  const stateful = shape.recurrent?.layers ?? 0;
  const chat = kvCacheMib({ ...shape, blockCount: shape.blockCount - stateful }, tokens);
  if (chat === null) return null;
  return { chat: chat * MIB, state: stateful * (shape.recurrent?.bytesPerLayer ?? 0) };
}

export function contextBytes(shape: GgufShape | null, tokens: number): number | null {
  const memory = contextMemory(shape, tokens);
  return memory && memory.chat + memory.state;
}

/** The sizes this model can take. The file says for how much text the model was made. */
export function contextSteps(shape: GgufShape | null): number[] {
  const made = shape?.contextLength ?? null;
  const steps: number[] = CONTEXT_STEPS.filter((s) => made === null || s <= made);
  return steps.length > 0 ? steps : [made!];
}

/** Whether the user can choose at all. A Qualcomm bundle is built for one size. */
export function contextIsFixed(backend: ModelBackendId): boolean {
  return backend === "qualcomm_npu";
}

const LEFT_FOR_THE_PHONE = 1536 * MIB;

/**
 * The size "automatic" stands for. `freeBytes` is read with no chat model in memory.
 *
 * A GenieX model stays at the smallest: its chat memory has to fit into the NPU's own window
 * (lib/models/npu-fit.ts), not into the free memory. An expert model on BigMoE reads its experts from storage, so its
 * size on disk is no memory it needs.
 */
export function automaticContext(input: {
  backend: ModelBackendId;
  shape: GgufShape | null;
  freeBytes: number | null;
  modelBytes: number | null;
}): number {
  const { backend, shape, freeBytes, modelBytes } = input;
  const steps = contextSteps(shape).filter((s) => s <= AUTOMATIC_CONTEXT);
  const smallest = steps[0] ?? contextSteps(shape)[0];
  if (backend === "geniex_llama_cpp" || freeBytes === null) return smallest;
  const streams = backend === "bigmoe" && (shape?.expertCount ?? 0) > 1;
  if (!streams && modelBytes === null) return smallest;
  const room = freeBytes - LEFT_FOR_THE_PHONE - (streams ? 0 : modelBytes!);
  const fits = steps.filter((s) => {
    const bytes = contextBytes(shape, s);
    return bytes !== null && bytes <= room / 4;
  });
  return fits.pop() ?? smallest;
}

/** The next larger size, for the button at the limit. Null: there is none. */
export function largerContext(shape: GgufShape | null, now: number): number | null {
  return contextSteps(shape).find((s) => s > now) ?? null;
}

/** The engines round a smaller size up to this one. */
export const LEAST_CONTEXT = 256;

/** What may go wrong with a size the user typed. It is offered all the same. */
export function contextWarnings(shape: GgufShape | null, tokens: number, freeBytes: number | null): ("made" | "memory" | "small")[] {
  const bytes = contextBytes(shape, tokens);
  return [
    ...(shape?.contextLength && tokens > shape.contextLength ? ["made" as const] : []),
    ...(bytes !== null && freeBytes !== null && bytes > freeBytes - LEFT_FOR_THE_PHONE ? ["memory" as const] : []),
    ...(tokens < SMALLEST_CONTEXT ? ["small" as const] : []),
  ];
}

export function parseContext(raw: string | null | undefined): number | null {
  const value = /^\d{3,8}$/.test(raw ?? "") ? Number(raw) : NaN;
  return value >= LEAST_CONTEXT ? value : null;
}
