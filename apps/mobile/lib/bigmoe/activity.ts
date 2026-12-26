// What the engine is doing right now, for screens: starting, loading, reading, writing.
// Process state only. It is never saved and holds no text of a conversation.

import { useSyncExternalStore } from "react";
import type { EnginePhase } from "./engine";

let current: EnginePhase = { phase: "idle" };
const listeners = new Set<() => void>();

export function setBigMoeActivity(next: EnginePhase): void {
  current = next;
  listeners.forEach((l) => l());
}

export function bigMoeActivity(): EnginePhase {
  return current;
}

export function subscribeBigMoeActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBigMoeActivity(): EnginePhase {
  return useSyncExternalStore(subscribeBigMoeActivity, bigMoeActivity, bigMoeActivity);
}
