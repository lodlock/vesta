// The watch on free memory (docs/LOW-MEMORY.md). Android gives an app no usable notice before it
// closes it, so LODNARB looks itself, gives back what it can spare, and unloads the model in good time.

import { saveRunningAnswerNow } from "../chat/running-answer";
import { limit, loadLimits } from "../limits";
import { isEmbeddingLoaded, unloadEmbeddingModel } from "../llm/embed-engine";
import { currentEngineOwner } from "../llm/engine-owner";
import { isLoaded, loadedSession, stopGeneration } from "../llm/llm-engine";
import { useLoadProgress } from "../llm/load-progress";
import { getLastRun } from "../llm/run-record";
import { memoryState, type MemoryState } from "../native/bug-reports";
import { useChatStore } from "../store/chat-store";
import { activationInFlight, unloadInFlight, useModelStore } from "../store/model-store";
import { t } from "../strings";
import { loadLowMemoryAction, useLowMemory } from "./choice";
import { noteStoppedForMemory } from "./state";

let running = false;
let level: 0 | 1 | 2 = 0;
/** The model goes as soon as the answer is there. */
let unloadNext = false;
let session: number | null = null;
let leftAt: number | null = null;
let busyAt = 0;
/** The newest run of the engine that the background place has seen. */
let seenRun: number | null = null;

/**
 * The app has been in the background for the set time, no answer runs, and the model has worked
 * since the last call. The place where the engine's state will be saved (step 3 in
 * docs/LOW-MEMORY.md, PLANNED); the unload after it waits for this.
 */
async function appWentToBackground(): Promise<void> {}

async function rest(why: "memory" | "background"): Promise<void> {
  if (!(await useModelStore.getState().rest(why))) return;
  unloadNext = false;
  useLowMemory.setState((s) => ({ unloaded: s.unloaded + 1 }));
  if (why === "memory") useChatStore.getState().showNotice(t("lowMemory.unloaded"));
}

/** One look. False: nothing is left to watch until the app is on screen again. */
export async function lookAtMemory(memory: MemoryState, now: number): Promise<boolean> {
  const free = memory.availableMb - memory.thresholdMb;
  useLowMemory.setState({ freeMb: free });
  const owner = currentEngineOwner();
  if (owner) busyAt = now;
  // While a model loads, free memory falls by design, and nothing can be taken back.
  if (useLoadProgress.getState().startedAt !== null || useChatStore.getState().modelLoading || activationInFlight() || unloadInFlight()) {
    busyAt = now;
    return true;
  }
  const minutes = limit("backgroundUnloadMinutes");
  const inBackground = leftAt !== null && minutes > 0;
  const first = limit("memoryFirstMb");
  const second = limit("memorySecondMb");
  const loadedAt = loadedSession()?.loadedAt ?? null;
  // Recovered with room to spare, or another model: the next shortage counts anew.
  if (free > Math.max(first, second) * 1.25 || (loadedAt !== null && loadedAt !== session)) {
    level = 0;
    unloadNext = false;
  }
  if (loadedAt !== null) session = loadedAt;

  if (free < first && level < 1) level = 1;
  if (level >= 1 && isEmbeddingLoaded()) {
    await unloadEmbeddingModel();
    useLowMemory.setState((s) => ({ givenBack: s.givenBack + 1 }));
  }
  if (free < second && level < 2) {
    level = 2;
    await saveRunningAnswerNow();
    const { action } = useLowMemory.getState();
    // In the background the model goes below, and an answer is always finished first.
    if (isLoaded() && !inBackground) {
      unloadNext = action !== "warn";
      if (action === "warn") useChatStore.getState().showNotice(t("lowMemory.warn"));
      // A spoken answer is short, and its card has no "Continue".
      else if (owner?.surface === "chat" && action === "stop" && leftAt === null) {
        noteStoppedForMemory(owner.turnId);
        await stopGeneration({ surface: "chat", conversationId: owner.conversationId }).catch(() => undefined);
      } else if (owner?.surface === "chat") useChatStore.getState().showNotice(t("lowMemory.afterAnswer"));
    }
  }
  if (currentEngineOwner()) return true;
  if (unloadNext) await rest("memory");

  if (leftAt === null) return true;
  // An idle model is the first thing to spare while nobody looks at the app. 0 minutes: it always stays.
  if (inBackground && level >= 1) {
    await rest("background");
    return isLoaded();
  }
  const idle = now - Math.max(leftAt, busyAt);
  if (idle < limit("backgroundWaitSeconds") * 1000) return true;
  const run = getLastRun()?.at ?? null;
  if (run !== seenRun) {
    seenRun = run;
    await appWentToBackground();
  }
  if (inBackground && idle >= minutes * 60_000) await rest("background");
  return isLoaded();
}

/** Looks for as long as there is something to watch. Android's own clock: JS timers stand still in the background. */
export async function startMemoryWatch(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await Promise.all([loadLimits(), loadLowMemoryAction().catch(() => undefined)]);
    for (;;) {
      const seconds = limit("memoryCheckSeconds") / (currentEngineOwner() ? 3 : 1);
      const memory = await memoryState(Math.round(seconds * 1000));
      if (!memory) return;
      const more = await lookAtMemory(memory, Date.now());
      // The app may have been opened again while it looked.
      if (!more && leftAt !== null) return;
    }
  } catch (err) {
    // Starts again when the app is next opened.
    console.warn("[LowMemory] the watch ended:", err);
  } finally {
    running = false;
  }
}

export function noteAppState(state: string, now = Date.now()): void {
  if (state === "background") {
    leftAt ??= now;
  } else if (state === "active") {
    leftAt = null;
    void startMemoryWatch();
  }
}

export function lowMemoryLines(): [string, string][] {
  const { freeMb, givenBack, unloaded } = useLowMemory.getState();
  return [
    ["Free above Android's limit", freeMb === null ? "not measured" : `${Math.round(freeMb)} MB`],
    ["Unloaded by the memory watch", `${unloaded} (search model given back: ${givenBack}), since the app started`],
  ];
}

export function resetMemoryWatchForTests(): void {
  running = false; level = 0; unloadNext = false; session = null; leftAt = null; busyAt = 0; seenRun = null;
  useLowMemory.setState({ action: "warn", freeMb: null, givenBack: 0, unloaded: 0 });
}
