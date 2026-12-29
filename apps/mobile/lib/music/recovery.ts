// Tracks an in-flight song so if Android ends the app during generation,
// the next launch tells the user and restores the suspended chat model.

import { getConfig, setConfig } from "../storage/database";
import type { ChatSuspendToken } from "./chat-suspender";

export const MUSIC_ACTIVE_SONG_KEY = "music_active_song";

export interface ActiveSongMarker {
  jobId: string;
  startedAt: number;
  suspendToken: ChatSuspendToken | null;
}

export async function saveActiveSongMarker(marker: ActiveSongMarker): Promise<void> {
  await setConfig(MUSIC_ACTIVE_SONG_KEY, JSON.stringify(marker));
}

export async function clearActiveSongMarker(): Promise<void> {
  await setConfig(MUSIC_ACTIVE_SONG_KEY, "");
}

export async function loadActiveSongMarker(): Promise<ActiveSongMarker | null> {
  const raw = await getConfig(MUSIC_ACTIVE_SONG_KEY);
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveSongMarker>;
    if (!parsed || typeof parsed.jobId !== "string" || !parsed.jobId) return null;
    return {
      jobId: parsed.jobId,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : Date.now(),
      suspendToken: parsed.suspendToken ?? null,
    };
  } catch {
    return null;
  }
}

let bootRecoveryChecked = false;
let bootRecoveryPromise: Promise<void> | null = null;

/** Registers an in-flight recovery task so the first chat model load waits for it. */
export function trackMusicRecovery(promise: Promise<void>): void {
  bootRecoveryChecked = true;
  let tracked!: Promise<void>;
  tracked = promise.finally(() => {
    if (bootRecoveryPromise === tracked) bootRecoveryPromise = null;
  });
  bootRecoveryPromise = tracked;
}

const currentBootRecoveryPromise = (): Promise<void> | null => bootRecoveryPromise;

/**
 * Ensures any persisted active-song marker is recovered BEFORE the first chat model load
 * starts (so boot never launches BigMoE without `--state-keep` and discards the saved chat).
 */
export async function ensureMusicRecoveryBeforeModelLoad(
  runRecovery: () => Promise<void>,
): Promise<void> {
  const existing = currentBootRecoveryPromise();
  if (existing) {
    await existing.catch(() => undefined);
    return;
  }
  if (bootRecoveryChecked) return;
  const marker = await loadActiveSongMarker().catch(() => null);
  if (!marker) {
    bootRecoveryChecked = true;
    return;
  }
  const active = currentBootRecoveryPromise();
  if (active) {
    await active.catch(() => undefined);
    return;
  }
  bootRecoveryChecked = true;
  let tracked!: Promise<void>;
  tracked = runRecovery()
    .catch(() => undefined)
    .finally(() => {
      if (bootRecoveryPromise === tracked) bootRecoveryPromise = null;
    });
  bootRecoveryPromise = tracked;
  await tracked;
}

/** Allows the next chat model load to retry restoring a saved chat left on disk after `no_room`. */
export function allowMusicRecoveryRetry(): void {
  bootRecoveryChecked = false;
}

export function resetMusicRecoveryForTests(): void {
  bootRecoveryChecked = false;
  bootRecoveryPromise = null;
}
