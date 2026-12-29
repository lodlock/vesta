// Small facts that the stores and the watch share. Nothing is imported here, so that anyone can read them.

/** Why the selected model is not in memory: LODNARB unloaded it, or the user cancelled its load. */
export type RestReason = "memory" | "background" | "cancelled";

let resting: Promise<unknown> | null = null;

/** Notes a model being unloaded, until it is done. */
export function noteResting(work: Promise<unknown>): void {
  resting = work;
  const over = () => { if (resting === work) resting = null; };
  work.then(over, over);
}

export const isResting = (): boolean => resting !== null;

/** A message sent in the middle of it waits, then loads the model again. */
export async function restSettled(): Promise<void> {
  await resting?.catch(() => undefined);
}

let stoppedTurn: string | null = null;
export const noteStoppedForMemory = (turnId: string): void => { stoppedTurn = turnId; };
export const wasStoppedForMemory = (turnId: string | null): boolean => turnId !== null && turnId === stoppedTurn;
