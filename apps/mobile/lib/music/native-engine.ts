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
  MusicAbcConvertResult,
  MusicAbcValidateResult,
  MusicCheckQueueResult,
  MusicEngine,
  MusicEngineState,
  MusicEnqueueResult,
  MusicFixAvailability,
  MusicHeatInfo,
  MusicJobResult,
  MusicMelodyMidiResult,
  MusicMemoryEstimateResult,
  MusicModelActionResult,
  MusicModelDownloadOptions,
  MusicModelState,
  MusicModelsApi,
  MusicModelsSnapshot,
  MusicPreflightResult,
  MusicQueueState,
  MusicRetagResult,
  MusicScoreCompareResult,
  MusicScoreDurationResult,
  MusicScoreSourceResult,
  MusicSongDetailsResult,
  MusicSongRecordMetaResult,
  MusicSongScoreResult,
  MusicSongTags,
  MusicSongTagsResult,
  MusicStartResult,
  MusicStripChordsResult,
  MusicUnfinishedSong,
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
        null,
        options?.savedAudioPaths ?? [],
      )) ?? false
    );
  }

  async measureScoreDuration(abc: string): Promise<MusicScoreDurationResult> {
    if (!this.native.measureScoreDuration) {
      return {
        ok: false,
        nominalSeconds: null,
        suggestedCapSeconds: null,
        measureCount: null,
        bpm: null,
        clampedToLimit: false,
        scoreSha256: null,
        errorMessage: "Score length check is not available in this build.",
        infoMessage: "Score length check is not available in this build.",
      };
    }
    return this.native.measureScoreDuration(abc);
  }

  async estimateMemory(request: MusicJobRequest): Promise<MusicMemoryEstimateResult> {
    if (!this.native.estimateMemory) {
      return {
        ok: false,
        maxSeq: 0,
        sessions: 1,
        splitLayer: 0,
        fits: false,
        lmMb: 0,
        firstSessionMb: null,
        secondSessionMb: null,
        kvMb: 0,
        kvSets: 1,
        marginMb: 0,
        windowMb: 3192,
        headroomMb: null,
        longestFittingSeconds: 0,
        description: "",
        errorMessage: "Memory estimate is not available in this build.",
      };
    }
    return this.native.estimateMemory(request);
  }

  async estimateAutoLength(request: MusicJobRequest): Promise<import("./engine").MusicAutoLengthEstimateResult> {
    if (!this.native.estimateAutoLength) {
      return {
        ok: false,
        likelySeconds: 0,
        capSeconds: 0,
        fromScore: false,
        limitedByMemory: false,
        reason: "",
        fits: true,
        errorMessage: "Automatic length estimate is not available in this build.",
      };
    }
    return this.native.estimateAutoLength(request);
  }

  async preflightCheck(request: MusicJobRequest): Promise<MusicPreflightResult> {
    if (!this.native.preflightCheck) {
      return {
        ok: true,
        findings: [],
        abcInLyrics: false,
        scoreNominalSeconds: null,
        scoreSuggestedCapSeconds: null,
      };
    }
    return this.native.preflightCheck(request);
  }

  async getSongDetails(libraryId: string): Promise<MusicSongDetailsResult> {
    if (!this.native.getSongDetails) {
      return {
        ok: false,
        text: "",
        items: [],
        hasScore: false,
        hasLyrics: false,
        textsMissing: true,
        errorMessage: "Song details are not available in this build.",
      };
    }
    return this.native.getSongDetails(libraryId);
  }

  async getSongScore(libraryId: string): Promise<MusicSongScoreResult> {
    if (!this.native.getSongScore) {
      return {
        ok: false,
        abc: null,
        inputAbc: null,
        scoreGenerated: null,
        textsMissing: true,
        errorMessage: "Song score is not available in this build.",
      };
    }
    return this.native.getSongScore(libraryId);
  }

  async stripChords(abc: string): Promise<MusicStripChordsResult> {
    if (!this.native.stripChords) {
      return { ok: false, abc: null, errorMessage: "Chord removal is not available in this build." };
    }
    return this.native.stripChords(abc);
  }

  async renderMelodyMidi(abc: string): Promise<MusicMelodyMidiResult> {
    if (!this.native.renderMelodyMidi) {
      return { ok: false, filePath: null, errorMessage: "Melody playback is not available in this build." };
    }
    return this.native.renderMelodyMidi(abc);
  }

  async compareScores(inputAbc: string, outputAbc: string): Promise<MusicScoreCompareResult> {
    if (!this.native.compareScores) {
      return { ok: false, match: false, summary: "", errorMessage: "Score comparison is not available in this build." };
    }
    return this.native.compareScores(inputAbc, outputAbc);
  }

  async getSongTags(libraryId: string): Promise<MusicSongTagsResult> {
    if (!this.native.getSongTags) {
      return { ok: false, tags: null, errorMessage: "Song tags are not available in this build." };
    }
    return this.native.getSongTags(libraryId);
  }

  async retagSong(libraryId: string, tags: MusicSongTags): Promise<MusicRetagResult> {
    if (!this.native.retagSong) {
      return { ok: false, title: null, errorMessage: "Saving song tags is not available in this build." };
    }
    return this.native.retagSong(libraryId, tags);
  }

  async checkFix(libraryId: string): Promise<MusicFixAvailability> {
    if (!this.native.checkFix) {
      return {
        canFix: false,
        fixReason: "Fix is not available in this build.",
        canNewEnding: false,
        newEndingReason: "New ending is not available in this build.",
        faults: [],
      };
    }
    return this.native.checkFix(libraryId);
  }

  async startFix(
    libraryId: string,
    newEnding: boolean,
    jobId: string,
    heat: string,
    npuSessions: string,
    power: string,
    device: string,
    cpuThreads: number,
  ): Promise<MusicStartResult> {
    if (!this.native.startFix) {
      return { ok: false, jobId, error: NOT_IN_BUILD_ERROR };
    }
    return this.native.startFix(libraryId, newEnding, jobId, heat, npuSessions, power, device, cpuThreads);
  }

  async pause(jobId: string): Promise<void> {
    await this.native.pause?.(jobId);
  }

  async listUnfinished(): Promise<MusicUnfinishedSong[]> {
    return (await this.native.listUnfinished?.()) ?? [];
  }

  async resume(libraryId: string, jobId: string, heat: string): Promise<MusicStartResult> {
    if (!this.native.resume) {
      return { ok: false, jobId, error: NOT_IN_BUILD_ERROR };
    }
    return this.native.resume(libraryId, jobId, heat);
  }

  async deleteUnfinished(libraryId: string): Promise<boolean> {
    return (await this.native.deleteUnfinished?.(libraryId)) ?? false;
  }

  async enqueue(request: MusicJobRequest): Promise<MusicEnqueueResult> {
    if (!this.native.enqueue) {
      return { ok: false, id: null, errorMessage: NOT_IN_BUILD_ERROR.detail };
    }
    return this.native.enqueue(request);
  }

  async enqueueFix(
    libraryId: string,
    newEnding: boolean,
    heat: string,
    npuSessions: string,
    power: string,
    device: string,
    cpuThreads: number,
  ): Promise<MusicEnqueueResult> {
    if (!this.native.enqueueFix) {
      return { ok: false, id: null, errorMessage: NOT_IN_BUILD_ERROR.detail };
    }
    return this.native.enqueueFix(libraryId, newEnding, heat, npuSessions, power, device, cpuThreads);
  }

  async removeQueued(libraryId: string): Promise<boolean> {
    return (await this.native.removeQueued?.(libraryId)) ?? false;
  }

  async removeQueuedDetailed(libraryId: string): Promise<{ ok: boolean; reason?: "not_queued" | "already_started" | "still_queued" | "failed" | null }> {
    if (this.native.removeQueuedDetailed) {
      const res = await this.native.removeQueuedDetailed(libraryId);
      const reason =
        res.reason === "not_queued" ||
        res.reason === "already_started" ||
        res.reason === "still_queued" ||
        res.reason === "failed"
          ? res.reason
          : null;
      return { ok: Boolean(res.ok), reason };
    }
    const ok = await this.removeQueued(libraryId);
    return { ok, reason: ok ? null : "failed" };
  }

  async holdQueue(hold: boolean): Promise<void> {
    await this.native.holdQueue?.(hold);
  }

  async checkQueue(nowId?: string | null): Promise<MusicCheckQueueResult | void> {
    return this.native.checkQueue?.(nowId ?? null);
  }

  async getQueueState(): Promise<MusicQueueState> {
    if (!this.native.getQueueState) {
      return {
        items: [],
        held: false,
        hostWait: null,
        note: null,
        thermalStatus: 0,
        batteryC: null,
        cool: true,
      };
    }
    return this.native.getQueueState();
  }

  async speedTest(
    jobId: string,
    backboneId: string,
    device: string,
    power: string,
    npuSessions: string,
    cpuThreads: number,
  ): Promise<MusicStartResult> {
    if (!this.native.speedTest) {
      return { ok: false, jobId, error: NOT_IN_BUILD_ERROR };
    }
    return this.native.speedTest(jobId, backboneId, device, power, npuSessions, cpuThreads);
  }

  async getHeatNow(): Promise<MusicHeatInfo> {
    if (!this.native.getHeatNow) {
      return { thermalStatus: 0, thermalLabel: "no heat", batteryC: null, charging: false, cool: true };
    }
    return this.native.getHeatNow();
  }

  async describeScoreSource(
    score: string,
    abc: string | null,
    lyrics: string,
  ): Promise<MusicScoreSourceResult> {
    if (!this.native.describeScoreSource) {
      return {
        kind: score === "off" ? "NONE" : "MODEL_GENERATED",
        label: "Score source: unavailable",
        detail: "",
        abcInLyricsDetected: false,
        normalizedNote: null,
      };
    }
    return this.native.describeScoreSource(score, abc, lyrics);
  }

  async getSongRecordMeta(libraryId: string): Promise<MusicSongRecordMetaResult> {
    if (!this.native.getSongRecordMeta) {
      return { ok: false };
    }
    return this.native.getSongRecordMeta(libraryId);
  }

  async setRestingDim(dim: boolean): Promise<void> {
    await this.native.setRestingDim?.(dim);
  }

  async transcribe(recordingUri: string, jobId: string, cpuThreads: number): Promise<MusicStartResult> {
    if (!this.native.transcribe) {
      return { ok: false, jobId, error: NOT_IN_BUILD_ERROR };
    }
    return this.native.transcribe(recordingUri, jobId, cpuThreads);
  }

  async validateAbc(
    text: string,
    arrangement: string,
    policy: string,
    outro: string,
  ): Promise<MusicAbcValidateResult> {
    if (!this.native.validateAbc) {
      return {
        dialect: "UNKNOWN",
        nativeValid: false,
        summary: "ABC validator is not available in this build.",
        warnings: [],
      };
    }
    return this.native.validateAbc(text, arrangement, policy, outro);
  }

  async convertAbc(
    text: string,
    arrangement: string,
    policy: string,
    outro: string,
  ): Promise<MusicAbcConvertResult> {
    if (!this.native.convertAbc) {
      return {
        ok: false,
        dialect: "UNKNOWN",
        convertedAbc: null,
        nativeValidationPassed: false,
        lossless: false,
        isAlreadyNative: false,
        suggestedCot: null,
        summary: "ABC converter is not available in this build.",
        warnings: [],
      };
    }
    return this.native.convertAbc(text, arrangement, policy, outro);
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
