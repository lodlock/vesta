// A processor or number of layers chosen while the model is loaded. The loaded engine still runs as
// before, and a turn only compares models, not modes. So the next turn asks the loader once more; it
// does nothing if the engine already runs in the chosen mode.

const changed = new Set<string>();
let all = false;

/** Null: the default for all models. */
export function noteModeChange(modelId: string | null): void {
  if (modelId === null) all = true;
  else changed.add(modelId);
}

export const modeChanged = (modelId: string): boolean => all || changed.has(modelId);

/** The entry was loaded, or tried, by its own choice. */
export function modeSettled(modelId: string): void {
  changed.delete(modelId);
  all = false;
}
