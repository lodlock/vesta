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
