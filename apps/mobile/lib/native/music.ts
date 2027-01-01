// Bridge to LodnarbMusicModule.kt: the optional YuE2 music engine.
// Present only in a build made with LODNARB_ENABLE_MUSIC=1 (plugins/with-music-engine.js).

import { NativeEventEmitter, NativeModules, Platform } from "react-native";
import type {
  MusicAbcConvertResult,
  MusicAbcValidateResult,
  MusicCheckQueueResult,
  MusicEngineError,
  MusicEngineState,
  MusicEnqueueResult,
  MusicFixAvailability,
  MusicHeatInfo,
  MusicJobResult,
  MusicMelodyMidiResult,
  MusicMemoryEstimateResult,
  MusicModelActionResult,
  MusicModelTransferStatus,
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
} from "../music/engine";
import type { MusicJobRequest, MusicModelId } from "../music/types";

export interface NativeMusicModelRow {
  modelId: MusicModelId;
  status: MusicModelTransferStatus;
  bytesDownloaded: number;
  verified: boolean;
  resumable: boolean;
  filePath: string | null;
  error: MusicEngineError | null;
}

export interface NativeMusicModelsSnapshot {
  models: NativeMusicModelRow[];
  freeBytes: number | null;
  activeTransferId: MusicModelId | null;
  lastTransfer?: {
    finished: boolean;
    cancelled: boolean;
    modelId: MusicModelId | null;
    error: MusicEngineError | null;
  } | null;
}

export interface LodnarbMusicNative {
  setAdmitReason(reason: string | null): Promise<void>;
  start(request: MusicJobRequest): Promise<MusicStartResult>;
  state(jobId?: string | null): Promise<MusicEngineState>;
  cancel(jobId: string): Promise<void>;
  result(jobId: string): Promise<MusicJobResult | null>;
  modelsList(): Promise<NativeMusicModelRow[]>;
  modelsFreeBytes(): Promise<number | null>;
  modelDownload(modelId: MusicModelId, resume: boolean): Promise<MusicModelActionResult>;
  modelImport(uri: string, expectedModelId: string | null): Promise<MusicModelActionResult>;
  modelVerify(modelId: MusicModelId): Promise<MusicModelActionResult>;
  modelCancelTransfer(): Promise<void>;
  modelDelete(modelId: MusicModelId): Promise<MusicModelActionResult>;
  deleteSong?(libraryId: string): Promise<boolean>;
  scrubSongTexts?(libraryId: string): Promise<boolean>;
  scrubAllSongTexts?(): Promise<number>;
  snapshotOutputDirs?(): Promise<string[] | null>;
  markJobFinished?(jobId: string): Promise<void>;
  cleanupCancelledJob?(
    jobId: string | null,
    beforeDirs: string[] | null,
    savedAudioPaths: string[],
  ): Promise<boolean>;
  measureScoreDuration?(abc: string): Promise<MusicScoreDurationResult>;
  estimateMemory?(request: MusicJobRequest): Promise<MusicMemoryEstimateResult>;
  estimateAutoLength?(request: MusicJobRequest): Promise<import("../music/engine").MusicAutoLengthEstimateResult>;
  preflightCheck?(request: MusicJobRequest): Promise<MusicPreflightResult>;
  getSongDetails?(libraryId: string): Promise<MusicSongDetailsResult>;
  getSongScore?(libraryId: string): Promise<MusicSongScoreResult>;
  stripChords?(abc: string): Promise<MusicStripChordsResult>;
  renderMelodyMidi?(abc: string): Promise<MusicMelodyMidiResult>;
  compareScores?(inputAbc: string, outputAbc: string): Promise<MusicScoreCompareResult>;
  getSongTags?(libraryId: string): Promise<MusicSongTagsResult>;
  retagSong?(libraryId: string, tags: MusicSongTags): Promise<MusicRetagResult>;
  checkFix?(libraryId: string): Promise<MusicFixAvailability>;
  startFix?(
    libraryId: string,
    newEnding: boolean,
    jobId: string,
    heat: string,
    npuSessions: string,
    power: string,
    device: string,
    cpuThreads: number,
  ): Promise<MusicStartResult>;
  pause?(jobId: string): Promise<void>;
  listUnfinished?(): Promise<MusicUnfinishedSong[]>;
  resume?(libraryId: string, jobId: string, heat: string): Promise<MusicStartResult>;
  deleteUnfinished?(libraryId: string): Promise<boolean>;
  enqueue?(request: MusicJobRequest): Promise<MusicEnqueueResult>;
  enqueueFix?(
    libraryId: string,
    newEnding: boolean,
    heat: string,
    npuSessions: string,
    power: string,
    device: string,
    cpuThreads: number,
  ): Promise<MusicEnqueueResult>;
  removeQueued?(libraryId: string): Promise<boolean>;
  removeQueuedDetailed?(libraryId: string): Promise<{ ok: boolean; reason?: string | null }>;
  holdQueue?(hold: boolean): Promise<void>;
  checkQueue?(nowId: string | null): Promise<MusicCheckQueueResult | void>;
  getQueueState?(): Promise<MusicQueueState>;
  speedTest?(
    jobId: string,
    backboneId: string,
    device: string,
    power: string,
    npuSessions: string,
    cpuThreads: number,
  ): Promise<MusicStartResult>;
  getHeatNow?(): Promise<MusicHeatInfo>;
  describeScoreSource?(score: string, abc: string | null, lyrics: string): Promise<MusicScoreSourceResult>;
  getSongRecordMeta?(libraryId: string): Promise<MusicSongRecordMetaResult>;
  setRestingDim?(dim: boolean): Promise<void>;
  transcribe?(recordingUri: string, jobId: string, cpuThreads: number): Promise<MusicStartResult>;
  validateAbc?(
    text: string,
    arrangement: string,
    policy: string,
    outro: string,
  ): Promise<MusicAbcValidateResult>;
  convertAbc?(
    text: string,
    arrangement: string,
    policy: string,
    outro: string,
  ): Promise<MusicAbcConvertResult>;
  addListener?(eventName: string): void;
  removeListeners?(count: number): void;
}

export const MUSIC_STATE_EVENT = "LodnarbMusicState";
export const MUSIC_MODELS_EVENT = "LodnarbMusicModels";

/** Null in a build without the YuE2 music AAR. */
export function lodnarbMusicNative(): LodnarbMusicNative | null {
  if (Platform.OS !== "android") return null;
  return (NativeModules.LodnarbMusic as LodnarbMusicNative | undefined) ?? null;
}

export function isMusicEngineInBuild(): boolean {
  return lodnarbMusicNative() !== null;
}

export function musicEventEmitter(): NativeEventEmitter | null {
  const mod = lodnarbMusicNative();
  if (!mod) return null;
  return new NativeEventEmitter(mod as unknown as ConstructorParameters<typeof NativeEventEmitter>[0]);
}
