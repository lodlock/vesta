// What the next load of an entry is to use as its context. "Is the loaded session still the right
// one" is asked without waiting, so the user's choice is kept here once it was read from storage
// (./store). Null is Automatic. Without the database, so that every engine can ask.

import type { BackendModelRef } from "../llm/backends/types";
import { contextIsFixed } from "./size";

const wanted = new Map<string, number | null>();

export function noteContextChoice(modelId: string, tokens: number | null): void {
  wanted.set(modelId, tokens);
}

export function knownContextChoice(modelId: string): number | null {
  return wanted.get(modelId) ?? null;
}

/**
 * For the comparison of a loaded session with its entry. "automatic" and not the size it stood
 * for: the free memory differs from turn to turn, and that is no reason to load again.
 */
export function contextLabel(model: Pick<BackendModelRef, "id" | "backend" | "contextSize">): string {
  const choice = model.id ? wanted.get(model.id) : undefined;
  if (choice) return String(choice);
  return !model.id || (model.backend && contextIsFixed(model.backend)) ? String(model.contextSize) : "automatic";
}
