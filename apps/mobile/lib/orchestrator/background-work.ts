// When memories may be read out of past messages. The engine runs one thing at a time, so this work
// waits until the chat has been quiet for a while, ends when the user writes, and leaves a large
// model alone where a small one is installed: then the messages wait until the small one is loaded.
// Titles are the first words of the chat and need no model.

import { getConfig, setConfig } from "../storage/database";
import { currentEngineOwner } from "../llm/engine-owner";
import { loadedSession } from "../llm/llm-engine";
import { cancelExtraction } from "./memory-manager";
import { runSessionBoundary } from "./session-boundary";

const SWITCH = "background_memories";
export const QUIET_MS = 20_000;
/** About the size at which writing falls to a few words per second on a phone. */
export const LARGE_MODEL_BYTES = 4e9;

/** On unless it was turned off. */
export async function backgroundMemoriesOn(): Promise<boolean> {
  return (await getConfig(SWITCH)) !== "off";
}

export async function setBackgroundMemories(on: boolean): Promise<void> {
  await setConfig(SWITCH, on ? "on" : "off");
  if (!on) stopBackgroundWork();
}

interface Row {
  id: string;
  sizeBytes: number;
  role: string;
  state: string;
}

/** True when a large model is loaded although a small one could do this. */
export function leaveToSmallModel(loadedId: string | null, installed: readonly Row[]): boolean {
  const loaded = installed.find((m) => m.id === loadedId);
  return !!loaded && loaded.sizeBytes > LARGE_MODEL_BYTES &&
    installed.some((m) => m.role !== "embedding" && m.state === "ready" && m.sizeBytes > 0 && m.sizeBytes <= LARGE_MODEL_BYTES);
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;

async function run(): Promise<void> {
  timer = null;
  if (currentEngineOwner()) return;
  running = true;
  try {
    if (!(await backgroundMemoriesOn())) return;
    const { listInstalled } = require("../models/model-registry") as typeof import("../models/model-registry");
    if (leaveToSmallModel(loadedSession()?.modelId ?? null, await listInstalled())) return;
    // The user may have written while this was read.
    if (running) await runSessionBoundary();
  } catch (err) {
    console.warn("[Background] memories were not looked for:", err);
  } finally {
    running = false;
  }
}

/** A chat was left, or a model was loaded. What waits is done once it stays quiet. */
export function scheduleBackgroundWork(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void run(), QUIET_MS);
}

/** The user is typing: stop now, and look again once it is quiet. */
export function pauseBackgroundWork(): void {
  if (!timer && !running) return;
  stopBackgroundWork();
  scheduleBackgroundWork();
}

/** A message was sent. The chat is live now, so nothing runs until it is left. */
export function stopBackgroundWork(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  running = false;
  cancelExtraction();
}
