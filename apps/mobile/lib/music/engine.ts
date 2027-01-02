// The single TypeScript interface between LODNARB's Music page and the YuE2 engine.
// The real bridge will come from the YuE2 thread; tests and the current UI use FakeMusicEngine.

import type {
  MusicFault,
  MusicJobRequest,
  MusicModelAsset,
  MusicModelId,
  MusicOutputFormat,
  MusicProgress,
} from "./types";

export type MusicJobStatus =
  | "idle"
  | "running"
  | "cancelling"
  | "paused"
  | "completed"
  | "cancelled"
  | "failed";

export type MusicErrorCode =
  | "invalid_request"
  | "model_missing"
  | "busy"
  | "npu_unavailable"
  | "npu_library"
  | "unexpected_device_fallback"
  | "engine_failed"
  | "cancelled"
  | "nothing_to_fix"
  | "insufficient_space"
  | "sha256_mismatch"
  | "unknown_model"
  | "not_found";

export interface MusicEngineError {
  code: MusicErrorCode;
  /** Safe diagnostic detail; must never contain style, lyrics, or ABC. */
  detail?: string;
}

export type MusicModelTransferStatus =
  | "not_installed"
  | "downloading"
  | "paused"
  | "verifying"
  | "installed"
  | "failed";

export interface MusicModelState {
  asset: MusicModelAsset;
  status: MusicModelTransferStatus;
  bytesDownloaded: number;
  verified: boolean;
  resumable: boolean;
  filePath: string | null;
  error: MusicEngineError | null;
}

export interface MusicLastTransfer {
  finished: boolean;
  cancelled: boolean;
  modelId: MusicModelId | null;
  error: MusicEngineError | null;
}

export interface MusicModelsSnapshot {
  models: MusicModelState[];
  freeBytes: number | null;
  activeTransferId: MusicModelId | null;
  lastTransfer?: MusicLastTransfer | null;
}

export interface MusicStartResult {
  ok: boolean;
  jobId: string;
  error?: MusicEngineError;
}

export interface MusicEngineState {
  status: MusicJobStatus;
  jobId: string | null;
  progress: MusicProgress | null;
  /** What the engine actually ran on, never what was requested. Null until known. */
  deviceUsed: "npu" | "cpu" | null;
  /** Optional thermal throttling message from YuE2 snapshot(). */
  heat?: string | null;
  /** Optional short status line from YuE2 statusLine(). */
  statusLine?: string | null;
  /** True when native `Yue2Host.admit()` was asked while closed (drives queue coordinator). */
  admitRequested?: boolean;
  paused?: boolean;
  pausable?: boolean;
  error: MusicEngineError | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export type MusicEndedBy = "model" | "score" | "limit";

export interface MusicAutoLengthEstimateResult {
  ok: boolean;
  likelySeconds: number;
  capSeconds: number;
  fromScore: boolean;
  limitedByMemory: boolean;
  reason: string;
  fits: boolean;
  errorMessage: string | null;
}

export interface MusicJobResult {
  jobId: string;
  /** YuE2 `outputs/<id>` folder name when known; used for delete/scrub without guessing. */
  libraryId?: string | null;
  filePath: string;
  format: MusicOutputFormat;
  durationSeconds: number;
  sizeBytes: number;
  /** Reported by the engine as the device that actually executed the job. */
  deviceUsed: "npu" | "cpu";
  /** True when the engine stopped early at a cap or limit. */
  truncated?: boolean;
  /** How the song ended (YuE2 API v3): model, score, or limit. */
  endedBy?: MusicEndedBy | null;
  /** Length limit in seconds used by the engine (YuE2 API v3). */
  limitSeconds?: number | null;
  /** Seconds the engine rested because the phone was hot. */
  restedSeconds?: number;
  /** Seconds faded out at the end when cut at the length cap. */
  fadedSeconds?: number;
  /** True when the model wrote its own score instead of using a supplied ABC score. */
  scoreGenerated?: boolean;
  /** Human-readable timing breakdown from YuE2 EngineResult.timingSummary. */
  timingSummary?: string;
  /** ABC score text produced by `transcribe()`. */
  transcriptionScore?: string | null;
  faults: MusicFault[];
}

export interface MusicAbcConvertOptions {
  arrangement: string;
  policy: string;
  outro: string;
}

export interface MusicAbcValidateResult {
  dialect: string;
  nativeValid: boolean;
  summary: string;
  warnings: string[];
}

export interface MusicAbcConvertResult {
  ok: boolean;
  dialect: string;
  convertedAbc: string | null;
  nativeValidationPassed: boolean;
  lossless: boolean;
  isAlreadyNative: boolean;
  suggestedCot: string | null;
  summary: string;
  warnings: string[];
}

export interface MusicHeatInfo {
  thermalStatus: number;
  thermalLabel: string;
  batteryC: number | null;
  charging: boolean;
  cool: boolean;
}

export type MusicScoreSourceKind = "SUPPLIED" | "INVALID_SUPPLIED" | "MODEL_GENERATED" | "NONE";

export interface MusicScoreSourceResult {
  kind: MusicScoreSourceKind;
  label: string;
  detail: string;
  abcInLyricsDetected: boolean;
  normalizedNote: string | null;
}

export interface MusicSongRecordMetaResult {
  ok: boolean;
  modelId?: string | null;
  seed?: number | null;
  steps?: number | null;
  score?: string | null;
  guidance?: number | null;
  styleBytes?: number;
  lyricsBytes?: number;
  abcBytes?: number;
  endedItself?: boolean | null;
  endedBy?: MusicEndedBy | null;
  automaticLength?: boolean | null;
  restedSeconds?: number;
  scoreGenerated?: boolean;
  speedTest?: boolean;
}

export interface MusicScoreDurationResult {
  ok: boolean;
  nominalSeconds: number | null;
  suggestedCapSeconds: number | null;
  measureCount: number | null;
  bpm: number | null;
  clampedToLimit: boolean;
  scoreSha256: string | null;
  normalizedNote?: string | null;
  errorMessage: string | null;
  infoMessage: string;
}

export interface MusicMemoryEstimateResult {
  ok: boolean;
  maxSeq: number;
  sessions: number;
  splitLayer: number;
  fits: boolean;
  lmMb: number;
  firstSessionMb: number | null;
  secondSessionMb: number | null;
  kvMb: number;
  kvSets: number;
  marginMb: number;
  windowMb: number;
  headroomMb: number | null;
  longestFittingSeconds: number;
  description: string;
  errorMessage: string | null;
}

export interface MusicPreflightFinding {
  severity: "ERROR" | "WARNING" | "INFO";
  code: string;
  message: string;
}

export interface MusicPreflightResult {
  ok: boolean;
  findings: MusicPreflightFinding[];
  abcInLyrics: boolean;
  scoreNominalSeconds: number | null;
  scoreSuggestedCapSeconds: number | null;
}

export interface MusicSongCustomTag {
  key: string;
  value: string;
}

export interface MusicSongTags {
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  track: string;
  disc: string;
  year: string;
  genre: string;
  composer: string;
  comment: string;
  custom: MusicSongCustomTag[];
}

export interface MusicSongDetailsResult {
  ok: boolean;
  text: string;
  items: Array<{ label: string; value: string }>;
  hasScore: boolean;
  hasLyrics: boolean;
  textsMissing: boolean;
  errorMessage: string | null;
}

export interface MusicSongScoreResult {
  ok: boolean;
  abc: string | null;
  inputAbc: string | null;
  /** True only when the song has a real saved output score distinct from the pasted input. */
  hasOutputScore?: boolean;
  scoreGenerated: boolean | null;
  textsMissing: boolean;
  errorMessage: string | null;
}

export interface MusicStripChordsResult {
  ok: boolean;
  abc: string | null;
  errorMessage: string | null;
}

export interface MusicMelodyMidiResult {
  ok: boolean;
  filePath: string | null;
  errorMessage: string | null;
}

export interface MusicScoreCompareResult {
  ok: boolean;
  match: boolean;
  summary: string;
  errorMessage: string | null;
}

export interface MusicSongTagsResult {
  ok: boolean;
  tags: MusicSongTags | null;
  errorMessage: string | null;
}

export interface MusicRetagResult {
  ok: boolean;
  title: string | null;
  errorMessage: string | null;
}

export interface MusicFixFault {
  kind: string;
  seconds: number;
  description: string;
}

export interface MusicFixAvailability {
  canFix: boolean;
  fixReason: string | null;
  canNewEnding: boolean;
  newEndingReason: string | null;
  faults: MusicFixFault[];
}

export interface MusicUnfinishedSong {
  id: string;
  seconds: number;
  musicSeconds: number;
  musicDone: boolean;
  soundSteps: number;
  steps: number;
  hasCheckpoint: boolean;
  modelId: string;
  format: string;
  score: string;
  isFix: boolean;
  newEnding: boolean;
  progressText: string;
}

export interface MusicQueuedItem {
  id: string;
  seconds: number;
  modelId: string;
  format: string;
  score: string;
  seed?: number;
  steps?: number;
  guidance?: number | null;
  styleBytes?: number;
  lyricsBytes?: number;
  abcBytes?: number;
  isFix: boolean;
  newEnding: boolean;
  lengthMode?: "auto" | "fixed";
  versionOf?: string | null;
}

export interface MusicCheckQueueResult {
  started: boolean;
  jobId: string | null;
  held: boolean;
  note: string | null;
  hostWait: string | null;
}

export interface MusicQueueState {
  items: MusicQueuedItem[];
  held: boolean;
  hostWait: string | null;
  note: string | null;
  thermalStatus: number;
  batteryC: number | null;
  cool: boolean;
}

export interface MusicEnqueueResult {
  ok: boolean;
  id: string | null;
  errorMessage: string | null;
}

export type MusicRemoveQueuedReason = "not_queued" | "already_started" | "still_queued" | "failed";

export interface MusicRemoveQueuedResult {
  ok: boolean;
  reason?: MusicRemoveQueuedReason | null;
}

export interface MusicModelDownloadOptions {
  resume?: boolean;
}

export interface MusicModelActionResult {
  ok: boolean;
  modelId: MusicModelId | null;
  error?: MusicEngineError;
}

export interface MusicModelsApi {
  list(): Promise<MusicModelState[]>;
  freeBytes(): Promise<number | null>;
  download(modelId: MusicModelId, options?: MusicModelDownloadOptions): Promise<MusicModelActionResult>;
  resume(modelId: MusicModelId): Promise<MusicModelActionResult>;
  importFile(uri: string, expectedModelId?: MusicModelId): Promise<MusicModelActionResult>;
  verify(modelId: MusicModelId): Promise<MusicModelActionResult>;
  cancelTransfer(): Promise<void>;
  delete(modelId: MusicModelId): Promise<MusicModelActionResult>;
}

export interface MusicCleanupOptions {
  /** Folder names that existed BEFORE this job started (for OS-kill recovery across processes). */
  beforeDirs?: string[] | null;
  /** Audio file paths of saved songs whose folders must never be deleted. */
  savedAudioPaths?: string[];
}

/**
 * Contract for the music engine (brief 042 §4):
 * - start, state, cancel, result, models.
 * Implementations must never silently change device "npu" to "cpu".
 */
export interface MusicEngine {
  readonly isFake: boolean;
  start(request: MusicJobRequest): Promise<MusicStartResult>;
  state(jobId?: string): Promise<MusicEngineState>;
  cancel(jobId: string): Promise<void>;
  /** Optional hook to terminate the music engine process when cancel does not confirm stop in time. */
  stopEngineProcess?(): Promise<boolean>;
  result(jobId: string): Promise<MusicJobResult | null>;
  deleteSong?(libraryId: string): Promise<boolean>;
  scrubSongTexts?(libraryId: string): Promise<boolean>;
  scrubAllSongTexts?(): Promise<number>;
  snapshotOutputDirs?(): Promise<string[] | null>;
  markJobFinished?(jobId: string): Promise<void>;
  cleanupCancelledJob?(jobId?: string | null, options?: MusicCleanupOptions): Promise<boolean>;
  measureScoreDuration?(abc: string): Promise<MusicScoreDurationResult>;
  estimateMemory?(request: MusicJobRequest): Promise<MusicMemoryEstimateResult>;
  estimateAutoLength?(request: MusicJobRequest): Promise<MusicAutoLengthEstimateResult>;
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
  removeQueuedDetailed?(libraryId: string): Promise<MusicRemoveQueuedResult>;
  holdQueue?(hold: boolean): Promise<void>;
  checkQueue?(nowId?: string | null): Promise<MusicCheckQueueResult | void>;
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
  readonly models: MusicModelsApi;
  subscribe?(listener: (state: MusicEngineState) => void): () => void;
  subscribeModels?(listener: (snapshot: MusicModelsSnapshot) => void): () => void;
}
