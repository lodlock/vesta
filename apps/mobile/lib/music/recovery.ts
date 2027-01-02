// Tracks an in-flight song so if Android ends the app during generation,
// the next launch tells the user and restores the suspended chat model.

import { getConfig, setConfig } from "../storage/database";
import type { EngineClaim } from "../llm/engine-owner";
import { ChatRestoreError, type ChatSuspendToken } from "./chat-suspender";

export const MUSIC_ACTIVE_SONG_KEY = "music_active_song";

export type ActiveSongStage = "running" | "finished";

export type ActiveJobKind = "song" | "image";

export interface ActiveImageMarkerMeta {
  fileName: string;
  moduleId: string;
  moduleVersion: string;
  prompt: string;
  width: number;
  height: number;
  steps: number;
  seed: number;
  durationMs?: number;
}

export interface ActiveSongMarker {
  jobId: string;
  startedAt: number;
  suspendToken: ChatSuspendToken | null;
  /** Which feature owns this marker; absent on older saved markers means `"song"`. */
  kind?: ActiveJobKind;
  /** `"finished"` once the engine reports success (before DB save); never cleaned up as a killed job. */
  stage?: ActiveSongStage;
  /** Output folder names present BEFORE `engine.start()`, so a new process deletes only the interrupted job. */
  outputDirsBeforeStart?: string[] | null;
  /** Saved details for an in-flight/finished picture so startup gallery recovery restores them. */
  imageMeta?: ActiveImageMarkerMeta;
}

export async function saveActiveSongMarker(marker: ActiveSongMarker): Promise<void> {
  await setConfig(MUSIC_ACTIVE_SONG_KEY, JSON.stringify(marker));
}

export const saveActiveJobMarker = saveActiveSongMarker;

export async function clearActiveSongMarker(): Promise<void> {
  await setConfig(MUSIC_ACTIVE_SONG_KEY, "");
}

function parseImageMarkerMeta(raw: unknown): ActiveImageMarkerMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const m = raw as Partial<ActiveImageMarkerMeta>;
  if (
    typeof m.fileName !== "string" || !m.fileName ||
    typeof m.moduleId !== "string" || !m.moduleId ||
    typeof m.moduleVersion !== "string" ||
    typeof m.prompt !== "string" ||
    typeof m.width !== "number" || !Number.isFinite(m.width) ||
    typeof m.height !== "number" || !Number.isFinite(m.height) ||
    typeof m.steps !== "number" || !Number.isFinite(m.steps) ||
    typeof m.seed !== "number" || !Number.isFinite(m.seed)
  ) {
    return undefined;
  }
  return {
    fileName: m.fileName,
    moduleId: m.moduleId,
    moduleVersion: m.moduleVersion,
    prompt: m.prompt,
    width: m.width,
    height: m.height,
    steps: m.steps,
    seed: m.seed,
    ...(typeof m.durationMs === "number" && Number.isFinite(m.durationMs)
      ? { durationMs: m.durationMs }
      : {}),
  };
}

export async function loadActiveSongMarker(): Promise<ActiveSongMarker | null> {
  const raw = await getConfig(MUSIC_ACTIVE_SONG_KEY);
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveSongMarker>;
    if (!parsed || typeof parsed.jobId !== "string" || !parsed.jobId) return null;
    const kind: ActiveJobKind = parsed.kind === "image" ? "image" : "song";
    const imageMeta = kind === "image" ? parseImageMarkerMeta(parsed.imageMeta) : undefined;
    return {
      jobId: parsed.jobId,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : Date.now(),
      suspendToken: parsed.suspendToken ?? null,
      kind,
      stage: parsed.stage === "finished" ? "finished" : "running",
      outputDirsBeforeStart: Array.isArray(parsed.outputDirsBeforeStart)
        ? parsed.outputDirsBeforeStart.filter((x): x is string => typeof x === "string")
        : null,
      ...(imageMeta ? { imageMeta } : {}),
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
  // Let runRecovery() (which calls maybeRestoreSavedChatBeforeLoad) own bootRecoveryChecked
  // and bootRecoveryPromise so concurrent callers never self-await or double-restore.
  await runRecovery().catch(() => undefined);
}

/** Allows the next chat model load to retry restoring a saved chat left on disk after `no_room`. */
export function allowMusicRecoveryRetry(): void {
  bootRecoveryChecked = false;
}

export type MusicRecoveryOutcome =
  | "none"
  | "already_loaded"
  | "no_chat"
  | "mismatch"
  | "restored"
  | "no_room"
  | "fallback";

export interface RestoreBeforeLoadParams {
  /** The model id about to be loaded (null when unknown). */
  wantedModelId: string | null;
  /** Optional lazy resolver for the compute mode that will be used for `wantedModelId`. */
  resolveWantedCompute?: (modelId: string) => Promise<string | null>;
  /** True when any local model is already resident in memory. */
  isAlreadyLoaded: () => boolean;
  /** Live claim already held by the caller (e.g. a chat turn's claim). */
  claim?: EngineClaim;
  /** Runs the actual restore with the saved token and optional caller claim. */
  restore: (token: ChatSuspendToken, claim?: EngineClaim) => Promise<void>;
  /** Optional cleanup hook to remove the killed song's job/text files on recovery. */
  cleanupKilledJob?: (jobId: string, beforeDirs: string[] | null) => Promise<unknown>;
  /** Optional callback receiving the terminal outcome of this recovery attempt. */
  onOutcome?: (outcome: MusicRecoveryOutcome) => void;
}

/**
 * Unified recovery step before EVERY chat model load (`loadSelectedModel`, `prepareEngine`,
 * `activate`):
 * - Waits for any in-flight boot recovery first.
 * - If no marker exists, returns `false`.
 * - If a model is ALREADY loaded, drops the marker without touching the loaded model.
 * - Restores ONLY when the wanted model (and compute choice, when known) matches the saved chat.
 * - Otherwise drops the marker without starting BigMoE or touching any model.
 * - Clears the marker after the attempt so a failed restore falls through to the normal load.
 */
async function clearChatTokenOrMarker(marker: ActiveSongMarker): Promise<void> {
  // Brief 093 P4: When a finished picture still has imageMeta awaiting gallery save,
  // drop only suspendToken so prompt/steps/seed survive until Images saves the entry.
  if (marker.kind === "image" && marker.stage === "finished" && marker.imageMeta) {
    await saveActiveSongMarker({ ...marker, suspendToken: null }).catch(() => undefined);
    return;
  }
  await clearActiveSongMarker().catch(() => undefined);
}

export async function maybeRestoreSavedChatBeforeLoad(
  params: RestoreBeforeLoadParams,
): Promise<boolean> {
  const existing = currentBootRecoveryPromise();
  if (existing) {
    await existing.catch(() => undefined);
    // Do not run a second concurrent recovery after awaiting the in-flight one.
    return false;
  }
  if (bootRecoveryChecked) {
    return false;
  }

  let restored = false;
  let outcome: MusicRecoveryOutcome = "none";
  let tracked!: Promise<void>;
  const work = (async () => {
    const marker = await loadActiveSongMarker().catch(() => null);
    if (!marker) {
      bootRecoveryChecked = true;
      outcome = "none";
      return;
    }

    // An app kill NEVER deletes output folders (brief 086 Q1/Q9):
    // interrupted songs stay under Unfinished with Continue and Delete.

    // Never touch or unload an already-resident model.
    if (params.isAlreadyLoaded()) {
      await clearChatTokenOrMarker(marker);
      bootRecoveryChecked = true;
      outcome = "already_loaded";
      return;
    }

    const token = marker.suspendToken;
    const saved = token?.mode === "bigmoe_suspended" ? token.saved : undefined;
    if (!token || !saved) {
      // Brief 089 (3): Keep imageMeta when chat is already restored but the finished
      // picture has not yet been written to the gallery list.
      const keepImageMeta =
        marker.kind === "image" && marker.stage === "finished" && Boolean(marker.imageMeta);
      if (!keepImageMeta) {
        await clearActiveSongMarker().catch(() => undefined);
      }
      bootRecoveryChecked = true;
      outcome = "no_chat";
      return;
    }

    // Only restore if the model wanted NOW is the saved model (with the same compute mode when known).
    if (!params.wantedModelId || params.wantedModelId !== saved.model.id) {
      await clearChatTokenOrMarker(marker);
      bootRecoveryChecked = true;
      outcome = "mismatch";
      return;
    }
    if (params.resolveWantedCompute) {
      const wantedCompute = await params.resolveWantedCompute(params.wantedModelId).catch(() => null);
      if (wantedCompute !== null && wantedCompute !== saved.compute) {
        await clearChatTokenOrMarker(marker);
        bootRecoveryChecked = true;
        outcome = "mismatch";
        return;
      }
    }

    // Keep the marker on `no_room` so the next load retries with `--state-keep`;
    // clear on every other outcome.
    let keepMarker = false;
    try {
      await params.restore(token, params.claim);
      restored = true;
      outcome = "restored";
    } catch (err) {
      restored = false;
      if (err instanceof ChatRestoreError && err.kind === "no_room") {
        keepMarker = true;
        outcome = "no_room";
      } else {
        outcome = "fallback";
      }
    } finally {
      if (keepMarker) {
        allowMusicRecoveryRetry();
      } else {
        await clearChatTokenOrMarker(marker);
        bootRecoveryChecked = true;
      }
    }
  })();

  tracked = work.finally(() => {
    if (bootRecoveryPromise === tracked) bootRecoveryPromise = null;
  });
  bootRecoveryPromise = tracked;
  await tracked;
  params.onOutcome?.(outcome);
  return restored;
}

export function resetMusicRecoveryForTests(): void {
  bootRecoveryChecked = false;
  bootRecoveryPromise = null;
}
