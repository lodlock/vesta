// The user's choice for the moment when memory gets scarce, and what the watch has seen and done.

import { create } from "zustand";
import { getConfig, setConfig } from "../storage/database";

const KEY = "low_memory_action";
/** What happens at the second level while LODNARB is on screen. The first is the default. */
export const ACTIONS = ["warn", "finish", "stop"] as const;
export type LowMemoryAction = (typeof ACTIONS)[number];

export const useLowMemory = create<{
  action: LowMemoryAction;
  /** Free memory above the point where Android starts to close apps. Null: not looked yet. */
  freeMb: number | null;
  /** Since the app started. */
  givenBack: number;
  unloaded: number;
}>(() => ({ action: ACTIONS[0], freeMb: null, givenBack: 0, unloaded: 0 }));

export async function loadLowMemoryAction(): Promise<void> {
  const saved = await getConfig(KEY);
  useLowMemory.setState({ action: ACTIONS.find((a) => a === saved) ?? ACTIONS[0] });
}
export async function saveLowMemoryAction(action: LowMemoryAction): Promise<void> {
  await setConfig(KEY, action);
  useLowMemory.setState({ action });
}
