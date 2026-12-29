// Real MusicEngine adapter backed by LodnarbMusicModule.kt (YuE2 AAR),
// plus UnavailableMusicEngine used when a build does not carry the AAR.

import {
  lodnarbMusicNative,
  musicEventEmitter,
  MUSIC_MODELS_EVENT,
  MUSIC_STATE_EVENT,
  type LodnarbMusicNative,
  type NativeMusicModelRow,
  type NativeMusicModelsSnapshot,
} from "../native/music";
import type {
  MusicEngine,
  MusicEngineState,
  MusicJobResult,
  MusicModelActionResult,
  MusicModelDownloadOptions,
  MusicModelState,
  MusicModelsApi,
  MusicModelsSnapshot,
  MusicStartResult,
} from "./engine";
import { MUSIC_MODELS, type MusicJobRequest, type MusicModelId } from "./types";

function mapModelRow(row: NativeMusicModelRow): MusicModelState | null {
  const asset = MUSIC_MODELS.find((m) => m.id === row.modelId);
  if (!asset) return null;
  return {
    asset,
    status: row.status,
    bytesDownloaded: row.bytesDownloaded,
    verified: row.verified,
    resumable: row.resumable,
    filePath: row.filePath,
    error: row.error,
  };
}

function mapModelsSnapshot(raw: NativeMusicModelsSnapshot): MusicModelsSnapshot {
  const byId = new Map<MusicModelId, MusicModelState>();
  for (const row of raw.models) {
    const mapped = mapModelRow(row);
    if (mapped) byId.set(mapped.asset.id, mapped);
  }
  return {
    models: MUSIC_MODELS.map(
      (asset) =>
        byId.get(asset.id) ?? {
          asset,
          status: "not_installed",
          bytesDownloaded: 0,
          verified: false,
          resumable: false,
          filePath: null,
          error: null,
        },
    ),
    freeBytes: raw.freeBytes,
    activeTransferId: raw.activeTransferId,
    lastTransfer: raw.lastTransfer ?? null,
  };
}

export class NativeMusicEngine implements MusicEngine {
  readonly isFake = false;
  readonly models: MusicModelsApi;
  private readonly native: LodnarbMusicNative;

  constructor(native: LodnarbMusicNative) {
    this.native = native;
    this.models = {
      list: async () => {
        const rows = await this.native.modelsList();
        return mapModelsSnapshot({ models: rows, freeBytes: null, activeTransferId: null }).models;
      },
      freeBytes: () => this.native.modelsFreeBytes(),
      download: (modelId: MusicModelId, options?: MusicModelDownloadOptions) =>
        this.native.modelDownload(modelId, options?.resume ?? true),
      resume: (modelId: MusicModelId) => this.native.modelDownload(modelId, true),
      importFile: (uri: string, expectedModelId?: MusicModelId) =>
        this.native.modelImport(uri, expectedModelId ?? null),
      verify: (modelId: MusicModelId) => this.native.modelVerify(modelId),
      cancelTransfer: () => this.native.modelCancelTransfer(),
      delete: (modelId: MusicModelId) => this.native.modelDelete(modelId),
    };
  }

  /** Called by the controller/suspender once the chat model is off (null) or back (reason string). */
  setAdmitReason(reason: string | null): Promise<void> {
    return this.native.setAdmitReason(reason);
  }

  async start(request: MusicJobRequest): Promise<MusicStartResult> {
    return this.native.start(request);
  }

  async state(jobId?: string): Promise<MusicEngineState> {
    return this.native.state(jobId ?? null);
  }

  async cancel(jobId: string): Promise<void> {
    await this.native.cancel(jobId);
  }

  async result(jobId: string): Promise<MusicJobResult | null> {
    return this.native.result(jobId);
  }

  async deleteSong(libraryId: string): Promise<boolean> {
    return (await this.native.deleteSong?.(libraryId)) ?? false;
  }

  async scrubSongTexts(libraryId: string): Promise<boolean> {
    return (await this.native.scrubSongTexts?.(libraryId)) ?? false;
  }

  async scrubAllSongTexts(): Promise<number> {
    return (await this.native.scrubAllSongTexts?.()) ?? 0;
  }

  async snapshotOutputDirs(): Promise<string[] | null> {
    return (await this.native.snapshotOutputDirs?.()) ?? null;
  }

  async markJobFinished(jobId: string): Promise<void> {
    await this.native.markJobFinished?.(jobId);
  }

  async cleanupCancelledJob(
    jobId?: string | null,
    options?: import("./engine").MusicCleanupOptions,
  ): Promise<boolean> {
    return (
      (await this.native.cleanupCancelledJob?.(
        jobId ?? null,
        options?.beforeDirs ?? null,
        options?.savedAudioPaths ?? [],
      )) ?? false
    );
  }

  subscribe(listener: (state: MusicEngineState) => void): () => void {
    const emitter = musicEventEmitter();
    if (!emitter) return () => {};
    const sub = emitter.addListener(MUSIC_STATE_EVENT, (payload: unknown) => {
      listener(payload as MusicEngineState);
    });
    return () => sub.remove();
  }

  subscribeModels(listener: (snapshot: MusicModelsSnapshot) => void): () => void {
    const emitter = musicEventEmitter();
    if (!emitter) return () => {};
    const sub = emitter.addListener(MUSIC_MODELS_EVENT, (payload: unknown) => {
      listener(mapModelsSnapshot(payload as NativeMusicModelsSnapshot));
    });
    return () => sub.remove();
  }
}

const NOT_IN_BUILD_ERROR = {
  code: "engine_failed" as const,
  detail: "The music engine is not in this app.",
};

/** Used when the APK was built without `yue2.aar`. Never fakes music generation. */
export class UnavailableMusicEngine implements MusicEngine {
  readonly isFake = false;
  readonly models: MusicModelsApi = {
    list: async () =>
      MUSIC_MODELS.map((asset) => ({
        asset,
        status: "not_installed" as const,
        bytesDownloaded: 0,
        verified: false,
        resumable: false,
        filePath: null,
        error: null,
      })),
    freeBytes: async () => null,
    download: async (): Promise<MusicModelActionResult> => ({ ok: false, modelId: null, error: NOT_IN_BUILD_ERROR }),
    resume: async (): Promise<MusicModelActionResult> => ({ ok: false, modelId: null, error: NOT_IN_BUILD_ERROR }),
    importFile: async (): Promise<MusicModelActionResult> => ({ ok: false, modelId: null, error: NOT_IN_BUILD_ERROR }),
    verify: async (): Promise<MusicModelActionResult> => ({ ok: false, modelId: null, error: NOT_IN_BUILD_ERROR }),
    cancelTransfer: async () => {},
    delete: async (): Promise<MusicModelActionResult> => ({ ok: false, modelId: null, error: NOT_IN_BUILD_ERROR }),
  };

  async start(request: MusicJobRequest): Promise<MusicStartResult> {
    return { ok: false, jobId: request.jobId, error: NOT_IN_BUILD_ERROR };
  }

  async state(jobId?: string): Promise<MusicEngineState> {
    return {
      status: "failed",
      jobId: jobId ?? null,
      progress: null,
      deviceUsed: null,
      error: NOT_IN_BUILD_ERROR,
      startedAt: null,
      finishedAt: null,
    };
  }

  async cancel(): Promise<void> {}

  async result(): Promise<MusicJobResult | null> {
    return null;
  }
}

export function createDefaultMusicEngine(): { engine: MusicEngine; available: boolean } {
  const native = lodnarbMusicNative();
  if (native) return { engine: new NativeMusicEngine(native), available: true };
  return { engine: new UnavailableMusicEngine(), available: false };
}
