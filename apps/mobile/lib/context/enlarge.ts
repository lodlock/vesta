// "Larger context" at the end of an answer: the next size for the loaded model, and its price.

import { getContextSize, loadedSession } from "../llm/llm-engine";
import { getModelById } from "../models/model-registry";
import { useModelStore } from "../store/model-store";
import { contextBytes, contextIsFixed, largerContext } from "./size";
import { contextShape, saveContextChoice } from "./store";

export interface Enlargement {
  modelId: string;
  tokens: number;
  /** More memory than now, or null when the file does not say. */
  extraBytes: number | null;
}

/** Null when the loaded model cannot take more. */
export async function nextEnlargement(): Promise<Enlargement | null> {
  const modelId = loadedSession()?.modelId;
  const model = modelId ? await getModelById(modelId) : null;
  if (!model || contextIsFixed(model.backend) || model.artifact !== "gguf") return null;
  const shape = await contextShape(model.filePath);
  const now = getContextSize();
  const tokens = largerContext(shape, now);
  if (tokens === null) return null;
  const [before, after] = [contextBytes(shape, now), contextBytes(shape, tokens)];
  return { modelId: model.id, tokens, extraBytes: before === null || after === null ? null : after - before };
}

/** Saves it and loads the model again. A model that only this chat uses is loaded by its next message. */
export async function enlarge({ modelId, tokens }: Enlargement): Promise<void> {
  await saveContextChoice(modelId, tokens);
  const store = useModelStore.getState();
  if (store.installed.find((m) => m.id === modelId)?.isActive) await store.reloadActive(modelId);
}
