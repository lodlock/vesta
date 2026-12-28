// The user's choice of context per model, and what a load takes when there is none.
//
// The registry's `context_size` is not such a choice: LODNARB wrote 4,096 into every row. It is
// used only for a Qualcomm bundle, whose size is fixed, and where a file cannot be read.

import { getConfig, setConfig } from "../storage/database";
import { readGgufFileShape, type GgufShape } from "../models/gguf-header";
import type { BackendModelRef } from "../llm/backends/types";
import { automaticContext, contextBytes, contextIsFixed, parseContext, SMALLEST_CONTEXT } from "./size";
import { knownContextChoice, noteContextChoice } from "./wanted";

const key = (modelId: string) => `context_size:${modelId}`;

/** Null is Automatic. */
export async function loadContextChoice(modelId: string): Promise<number | null> {
  return parseContext(await getConfig(key(modelId)));
}

export async function saveContextChoice(modelId: string, tokens: number | null): Promise<void> {
  await setConfig(key(modelId), tokens === null ? "" : String(tokens));
  noteContextChoice(modelId, tokens);
}

const shapes = new Map<string, GgufShape | null>();

export async function contextShape(filePath: string): Promise<GgufShape | null> {
  if (!shapes.has(filePath)) shapes.set(filePath, await readGgufFileShape(filePath));
  return shapes.get(filePath) ?? null;
}

/** Storage that cannot be read is no reason to refuse a load: what was known before stands. */
export async function prepareContext(model: BackendModelRef): Promise<number | null> {
  if (!model.id) return null;
  try {
    noteContextChoice(model.id, await loadContextChoice(model.id));
  } catch (err) {
    console.warn("[Context] the choice could not be read:", err);
  }
  return knownContextChoice(model.id);
}

/** The size for a load that starts now. `free` is asked only when nothing was chosen. */
export async function contextForLoad(
  model: BackendModelRef,
  ports: { free: () => Promise<number | null>; modelBytes: () => Promise<number | null> },
): Promise<number> {
  if (!model.id || !model.backend || contextIsFixed(model.backend) || model.artifact !== "gguf") return model.contextSize;
  const choice = await prepareContext(model);
  if (choice !== null) return choice;
  const shape = await contextShape(model.filePath);
  if (!shape) return model.contextSize;
  const [freeBytes, modelBytes] = await Promise.all([ports.free().catch(() => null), ports.modelBytes().catch(() => null)]);
  return automaticContext({ backend: model.backend, shape, freeBytes, modelBytes });
}

/** What a chat of this length takes in memory. 0 where the file does not say. */
export async function chatBytes(model: BackendModelRef, tokens: number): Promise<number> {
  return contextBytes(await contextShape(model.filePath), tokens) ?? 0;
}

/** What a context needs beyond the smallest one, in bytes. 0 where the file does not say. */
export async function contextExtra(model: BackendModelRef, tokens: number): Promise<number> {
  const shape = await contextShape(model.filePath);
  const [all, smallest] = [contextBytes(shape, tokens), contextBytes(shape, SMALLEST_CONTEXT)];
  return all === null || smallest === null ? 0 : Math.max(0, all - smallest);
}
