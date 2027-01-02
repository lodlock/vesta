// State and wiring for the official Music add-on.
// Persists enabled flag and engine settings in SQLite `config`.
// Song texts (style, lyrics, ABC) live in a separate no-backup DB (`music-texts.db`).

import { create } from "zustand";
import { getConfig, setConfig } from "../storage/database";
import { formatBytes, formatDuration, percent } from "../models/format";
import { t, type StringId } from "../strings";
import {
  createDefaultMusicAudioPlayer,
  createDefaultMusicFilePicker,
  createDefaultMusicSharer,
  deleteCachedPickedAudio,
  FakeMusicAudioPlayer,
  FakeMusicFilePicker,
  FakeMusicSharer,
  type MusicAudioPlayer,
  type MusicFilePicker,
  type MusicPlaybackState,
  type MusicSharer,
} from "./audio-and-share";
import {
  ChatRestoreError,
  FakeChatEngineSuspender,
  RealChatEngineSuspender,
  type ChatEngineSuspender,
  type ChatSuspendToken,
} from "./chat-suspender";
import { MusicController, persistCompletedSongRecord, resolveCompletedSongMeta, type MusicRunOutcome } from "./controller";
import type {
  MusicAbcConvertOptions,
  MusicAbcConvertResult,
  MusicAbcValidateResult,
  MusicCheckQueueResult,
  MusicEngine,
  MusicEngineError,
  MusicEngineState,
  MusicFixAvailability,
  MusicHeatInfo,
  MusicJobResult,
  MusicMelodyMidiResult,
  MusicMemoryEstimateResult,
  MusicModelsSnapshot,
  MusicPreflightResult,
  MusicQueuedItem,
  MusicQueueState,
  MusicRetagResult,
  MusicScoreCompareResult,
  MusicSongDetailsResult,
  MusicSongTags,
  MusicSongTagsResult,
  MusicStripChordsResult,
  MusicUnfinishedSong,
} from "./engine";
import {
  areTranscriberModelsInstalled,
  FakeMusicEngine,
  isRequiredModelSetInstalled,
  missingRequiredModels,
  validateCustomSongTags,
} from "./fake-engine";
import { createDefaultMusicEngine } from "./native-engine";
import {
  allowMusicRecoveryRetry,
  clearActiveSongMarker,
  maybeRestoreSavedChatBeforeLoad,
  resetMusicRecoveryForTests,
  saveActiveSongMarker,
  type MusicRecoveryOutcome,
} from "./recovery";
import { currentEngineOwner, onEngineReleased, type EngineClaim } from "../llm/engine-owner";
import { acquireNpuOwner, getNpuOwner, onNpuOwnerChange, releaseNpuOwner } from "../engine-modules/npu-guard";
import { eventLogSafeMusicFields, sanitizeMusicMessage, type MusicLogEntry, type MusicLogger } from "./privacy";
import { extractSongLibraryId, normalizeSongTitle, sqliteMusicSongStore, type MusicSongStore } from "./songs";
import {
  InMemoryMusicSongTextStore,
  sqliteMusicSongTextStore,
  type MusicSongTextStore,
} from "./song-texts";
import {
  buildMusicJobRequest,
  DEFAULT_MUSIC_ADDON_CONFIG,
  DEFAULT_MUSIC_SETTINGS,
  EMPTY_MUSIC_DRAFT,
  isMusicNumericSettingKey,
  MUSIC_LIMITS,
  MUSIC_MODELS,
  parseMusicAddonConfig,
  parseMusicSettings,
  parseNumericDraftValue,
  resolveNumericDrafts,
  validateMusicInput,
  type MusicAddonConfig,
  type MusicBackboneId,
  type MusicDraft,
  type MusicFieldErrorKey,
  type MusicModelId,
  type MusicNumericDrafts,
  type MusicNumericSettingKey,
  type MusicScoreMode,
  type MusicSettings,
  type MusicSongRecord,
  type MusicSongTexts,
  type MusicValidationError,
} from "./types";

export const MUSIC_ADDON_CONFIG_KEY = "music_addon";
export const MUSIC_JOB_TEXT_PREFS_KEY = "music_job_text_prefs";
export const MUSIC_UNSAVED_SONGS_KEY = "music_unsaved_songs";

export interface PendingUnsavedSong {
  jobId: string;
  libraryId: string | null;
  filePath: string;
  format: MusicJobResult["format"];
  durationSeconds: number;
  sizeBytes: number;
  deviceUsed: MusicJobResult["deviceUsed"];
  faults: MusicJobResult["faults"];
  createdAt: number;
  modelId: MusicBackboneId;
  seed: number;
  steps: number;
  score: MusicScoreMode;
  guidance: number | null;
  styleBytes: number;
  lyricsBytes: number;
  abcBytes: number;
  keepSongTexts: boolean;
  scrubOnDisk: boolean;
  saveError: string;
  /** True when engine.result threw or returned null; retryUnsavedSongs re-reads engine.result. */
  resultMissing?: boolean;
}

let jobTextPrefsChain: Promise<void> = Promise.resolve();
function withJobTextPrefsLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = jobTextPrefsChain.then(fn, fn);
  jobTextPrefsChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function loadJobTextPrefsStrict(): Promise<{ ok: boolean; prefs: Record<string, boolean> }> {
  let raw: string | null;
  try {
    raw = await getConfig(MUSIC_JOB_TEXT_PREFS_KEY);
  } catch {
    return { ok: false, prefs: {} };
  }
  if (!raw || !raw.trim()) return { ok: true, prefs: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, prefs: {} };
    }
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return { ok: true, prefs: out };
  } catch {
    return { ok: false, prefs: {} };
  }
}

async function saveJobKeepTextsChoice(jobId: string, keep: boolean): Promise<boolean> {
  return withJobTextPrefsLock(async () => {
    const loaded = await loadJobTextPrefsStrict();
    if (!loaded.ok) return false;
    loaded.prefs[jobId] = keep;
    try {
      await setConfig(MUSIC_JOB_TEXT_PREFS_KEY, JSON.stringify(loaded.prefs));
      return true;
    } catch {
      return false;
    }
  });
}

async function loadJobKeepTextsChoice(jobId: string): Promise<boolean | null> {
  return withJobTextPrefsLock(async () => {
    const loaded = await loadJobTextPrefsStrict();
    if (!loaded.ok) return null;
    return Object.prototype.hasOwnProperty.call(loaded.prefs, jobId) ? loaded.prefs[jobId] : null;
  });
}

async function deleteJobKeepTextsChoice(jobId: string): Promise<boolean> {
  return withJobTextPrefsLock(async () => {
    const loaded = await loadJobTextPrefsStrict();
    if (!loaded.ok) return false;
    if (!Object.prototype.hasOwnProperty.call(loaded.prefs, jobId)) return true;
    delete loaded.prefs[jobId];
    try {
      await setConfig(MUSIC_JOB_TEXT_PREFS_KEY, JSON.stringify(loaded.prefs));
      return true;
    } catch {
      return false;
    }
  });
}

let unsavedSongsReadFailed = false;
let unsavedSongsDirty = false;
let unsavedSongsChain: Promise<void> = Promise.resolve();
function withUnsavedSongsLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = unsavedSongsChain.then(fn, fn);
  unsavedSongsChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function loadUnsavedSongs(): Promise<PendingUnsavedSong[]> {
  return withUnsavedSongsLock(async () => {
    let raw: string | null;
    try {
      raw = await getConfig(MUSIC_UNSAVED_SONGS_KEY);
    } catch {
      unsavedSongsReadFailed = true;
      return [];
    }
    unsavedSongsReadFailed = false;
    if (!raw || !raw.trim()) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        unsavedSongsReadFailed = true;
        return [];
      }
      return parsed.filter(
        (item): item is PendingUnsavedSong =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as PendingUnsavedSong).jobId === "string" &&
          typeof (item as PendingUnsavedSong).filePath === "string",
      );
    } catch {
      unsavedSongsReadFailed = true;
      return [];
    }
  });
}

async function saveUnsavedSongs(items: PendingUnsavedSong[]): Promise<boolean> {
  return withUnsavedSongsLock(async () => {
    if (unsavedSongsReadFailed) {
      unsavedSongsDirty = true;
      return false;
    }
    try {
      await setConfig(MUSIC_UNSAVED_SONGS_KEY, JSON.stringify(items));
      unsavedSongsDirty = false;
      return true;
    } catch {
      unsavedSongsDirty = true;
      return false;
    }
  });
}

async function flushDirtyUnsavedSongs(): Promise<void> {
  if (!unsavedSongsDirty || unsavedSongsReadFailed) return;
  await saveUnsavedSongs(useMusicAddonStore.getState().unsavedSongs);
}

async function recordUnsavedSongEntry(entry: PendingUnsavedSong): Promise<{
  nextUnsaved: PendingUnsavedSong[];
  persisted: boolean;
}> {
  const currentUnsaved = useMusicAddonStore.getState().unsavedSongs;
  const nextUnsaved = [
    ...currentUnsaved.filter((item) => item.jobId !== entry.jobId),
    entry,
  ];
  const persisted = await saveUnsavedSongs(nextUnsaved);
  return { nextUnsaved, persisted };
}

function formatUnsavedWarning(count: number, reason: string, persisted: boolean): string {
  const base = t("music.songs.unsavedWarning", { count, reason });
  return persisted ? base : `${base} ${t("music.songs.unsavedNotPersisted")}`;
}

async function recordUnsavedFromCompletedOutcome(
  outcome: Extract<MusicRunOutcome, { kind: "completed" }>,
): Promise<{ nextUnsaved: PendingUnsavedSong[]; warning: string } | null> {
  if (!outcome.saveError || !outcome.unsavedMeta) return null;
  const m = outcome.unsavedMeta;
  const entry: PendingUnsavedSong = {
    jobId: outcome.jobId,
    libraryId: m.libraryId,
    filePath: m.filePath,
    format: m.format,
    durationSeconds: m.durationSeconds,
    sizeBytes: m.sizeBytes,
    deviceUsed: m.deviceUsed,
    faults: m.faults,
    createdAt: m.createdAt,
    modelId: m.modelId,
    seed: m.seed,
    steps: m.steps,
    score: m.score,
    guidance: m.guidance,
    styleBytes: m.styleBytes,
    lyricsBytes: m.lyricsBytes,
    abcBytes: m.abcBytes,
    keepSongTexts: m.keepSongTexts,
    scrubOnDisk: m.scrubOnDisk,
    saveError: outcome.saveError,
  };
  const { nextUnsaved, persisted } = await recordUnsavedSongEntry(entry);
  return {
    nextUnsaved,
    warning: formatUnsavedWarning(nextUnsaved.length, entry.saveError, persisted),
  };
}

export interface MusicDependencies {
  engine: MusicEngine;
  suspender: ChatEngineSuspender;
  songStore: MusicSongStore;
  songTextStore: MusicSongTextStore;
  player: MusicAudioPlayer;
  sharer: MusicSharer;
  filePicker: MusicFilePicker;
  logger: MusicLogger;
}

export interface MusicDiagnosticFacts {
  builtIn: boolean;
  enabled: boolean;
  engineVersion: string | null;
  lastStage: string | null;
  lastErrorCode: string | null;
  deviceUsed: string | null;
  chatRestored: boolean | null;
}

let lastMusicDiag: {
  lastStage: string | null;
  lastErrorCode: string | null;
  deviceUsed: string | null;
  chatRestored: boolean | null;
} = {
  lastStage: null,
  lastErrorCode: null,
  deviceUsed: null,
  chatRestored: null,
};

function readMusicEngineVersion(): string | null {
  try {
    const pins = require("../../plugins/music-engine-hashes.json") as { aar?: { sha256?: string } };
    const sha = pins?.aar?.sha256;
    return typeof sha === "string" && sha.length >= 12 ? `yue2-api-v3-${sha.slice(0, 12)}` : "yue2-api-v3";
  } catch {
    return "yue2-api-v3";
  }
}

/** Failures that come with free text only. What a bug report may say about them is fixed here. */
const FIXED_FAILURES: Record<string, { stage: string; code: string }> = {
  "music.job_exception": { stage: "exception", code: "engine_failed" },
  "music.song_save_failed": { stage: "save_song", code: "song_save_failed" },
  "music.song_texts_save_failed": { stage: "save_texts", code: "song_texts_save_failed" },
};

function defaultMusicEventLogger(entry: MusicLogEntry): void {
  const fixed = FIXED_FAILURES[entry.event];
  const safe: ReturnType<typeof eventLogSafeMusicFields> = { ...eventLogSafeMusicFields(entry.fields), ...fixed };
  if (typeof safe.stage === "string") lastMusicDiag.lastStage = safe.stage;
  if (typeof safe.code === "string") lastMusicDiag.lastErrorCode = safe.code;
  if (typeof safe.deviceUsed === "string") lastMusicDiag.deviceUsed = safe.deviceUsed;
  if (entry.event === "music.chat_restored") lastMusicDiag.chatRestored = true;
  if (entry.event === "music.chat_restore_failed") lastMusicDiag.chatRestored = false;
  if (entry.event === "music.job_failed" && !lastMusicDiag.lastStage) lastMusicDiag.lastStage = "failed";
  if (entry.event === "music.job_completed") lastMusicDiag.lastStage = "done";
  if (entry.event === "music.job_cancelled") lastMusicDiag.lastStage = "cancelled";
  if (entry.event === "music.engine_start_refused") lastMusicDiag.lastStage = "start_refused";
  if (entry.event === "music.chat_suspend_failed") lastMusicDiag.lastStage = "suspend_failed";

  try {
    const { emit } = require("../diagnostics/event-log") as typeof import("../diagnostics/event-log");
    const outcome =
      fixed ||
      entry.event === "music.job_failed" ||
      entry.event === "music.engine_start_refused" ||
      entry.event === "music.chat_suspend_failed" ||
      entry.event === "music.chat_restore_failed" ||
      entry.event === "music.unexpected_device_fallback"
        ? "failed"
        : entry.event === "music.job_cancelled" || entry.event === "music.hash_cancelled"
          ? "cancelled"
          : "ok";
    emit({
      category: "action",
      event: entry.event,
      outcome,
      fields: safe,
    });
  } catch {
    // Diagnostic logging must never break music flows.
  }
}

export function getMusicDiagnosticFacts(): MusicDiagnosticFacts {
  const builtIn = createDefaultMusicEngine().available;
  const enabled = useMusicAddonStore.getState().config.enabled;
  return {
    builtIn,
    enabled,
    engineVersion: builtIn || enabled ? readMusicEngineVersion() : null,
    lastStage: lastMusicDiag.lastStage,
    lastErrorCode: lastMusicDiag.lastErrorCode,
    deviceUsed: lastMusicDiag.deviceUsed,
    chatRestored: lastMusicDiag.chatRestored,
  };
}

const initialEngine = createDefaultMusicEngine();

const defaultDeps: MusicDependencies = {
  engine: initialEngine.engine,
  suspender: new RealChatEngineSuspender(),
  songStore: sqliteMusicSongStore,
  songTextStore: sqliteMusicSongTextStore,
  player: createDefaultMusicAudioPlayer(),
  sharer: createDefaultMusicSharer(),
  filePicker: createDefaultMusicFilePicker(),
  logger: defaultMusicEventLogger,
};

let deps: MusicDependencies = defaultDeps;
let controller = makeController(deps);

function makeController(d: MusicDependencies): MusicController {
  return new MusicController({
    engine: d.engine,
    suspender: d.suspender,
    songStore: d.songStore,
    songTextStore: d.songTextStore,
    logger: d.logger,
    onSongStart: (jobId, suspendToken, startedAt, outputDirsBeforeStart) =>
      saveActiveSongMarker({
        jobId,
        suspendToken,
        startedAt,
        stage: "running",
        outputDirsBeforeStart: outputDirsBeforeStart ?? null,
      }),
    onSongFinished: (jobId, suspendToken, startedAt) =>
      saveActiveSongMarker({
        jobId,
        suspendToken,
        startedAt,
        stage: "finished",
        outputDirsBeforeStart: null,
      }),
    onSongSettled: () => clearActiveSongMarker(),
    onRestoreNoRoom: () => allowMusicRecoveryRetry(),
    onHashProgress: (progress) => {
      const pct = progress.bytesTotal > 0 ? Math.round((progress.bytesDone / progress.bytesTotal) * 100) : 0;
      const text = progress.partCount > 1
        ? t("music.status.hashingPart", {
            part: progress.partIndex,
            parts: progress.partCount,
            percent: pct,
          })
        : t("music.status.hashing", { percent: pct });
      useMusicAddonStore.setState({
        isHashing: true,
        statusText: text,
        progressText: text,
        statusTone: "running",
      });
    },
    onHashDone: () => {
      if (useMusicAddonStore.getState().isHashing) {
        useMusicAddonStore.setState({ isHashing: false });
      }
    },
  });
}
let unsubEngine: (() => void) | null = null;
let unsubModels: (() => void) | null = null;
let unsubPlayer: (() => void) | null = null;
let unsubOwnerRelease: (() => void) | null = null;
let unsubNpuOwner: (() => void) | null = null;
let hydratePromise: Promise<void> | null = null;

interface PendingTransfer {
  kind: "download" | "verify" | "import";
  modelId: MusicModelId | null;
  prevInstalledIds: Set<MusicModelId>;
  seenActive: boolean;
  cancelled: boolean;
}
let pendingTransfer: PendingTransfer | null = null;
let lastMissingStatusText: string | null = null;

function clearMissingStatusIfReady(
  s: MusicStoreState,
  models: MusicModelsSnapshot["models"],
): Partial<MusicStoreState> {
  if (
    !s.isRunning &&
    s.engineAvailable &&
    lastMissingStatusText !== null &&
    s.statusText === lastMissingStatusText &&
    isRequiredModelSetInstalled(models, s.config.settings.model)
  ) {
    lastMissingStatusText = null;
    return { statusText: t("music.status.idle"), statusTone: "idle" };
  }
  return {};
}

function isTransferActive(snapshot: MusicModelsSnapshot): boolean {
  return (
    snapshot.activeTransferId !== null ||
    snapshot.models.some((m) => m.status === "downloading" || m.status === "verifying")
  );
}

function transferStartedText(kind: PendingTransfer["kind"], modelId: MusicModelId | null): string {
  if (kind === "import") return t("music.models.importStarted");
  if (kind === "verify") return t("music.models.verifyStarted", { model: modelId ?? "" });
  return t("music.models.downloadStarted", { model: modelId ?? "" });
}

function formatTransferFinished(pending: PendingTransfer, snapshot: MusicModelsSnapshot): string | null {
  if (pending.cancelled || snapshot.lastTransfer?.cancelled) {
    return t("music.models.transferCancelled");
  }
  const failKey =
    pending.kind === "import"
      ? "music.models.importFailed"
      : pending.kind === "verify"
        ? "music.models.verifyFailed"
        : "music.models.downloadFailed";

  const targetId = pending.modelId ?? snapshot.lastTransfer?.modelId ?? null;
  const targetRow = targetId ? snapshot.models.find((m) => m.asset.id === targetId) ?? null : null;

  if (snapshot.lastTransfer?.finished && snapshot.lastTransfer.error) {
    return t(failKey, { reason: formatEngineError(snapshot.lastTransfer.error) });
  }
  if (targetRow?.status === "failed" && targetRow.error) {
    return t(failKey, { reason: formatEngineError(targetRow.error) });
  }
  if (pending.kind === "import") {
    const newlyInstalled =
      (targetRow && targetRow.status === "installed" && targetRow.verified ? targetRow : null) ??
      snapshot.models.find(
        (m) => m.status === "installed" && m.verified && !pending.prevInstalledIds.has(m.asset.id),
      ) ??
      null;
    if (newlyInstalled) {
      return t("music.models.importDone", { model: newlyInstalled.asset.id });
    }
    const anyFailed = snapshot.models.find((m) => m.status === "failed" && m.error);
    if (anyFailed?.error) {
      return t("music.models.importFailed", { reason: formatEngineError(anyFailed.error) });
    }
    return null;
  }
  if (targetRow && targetRow.status === "installed" && targetRow.verified) {
    return t("music.models.verifyOk", { model: targetRow.asset.id });
  }
  return null;
}

function handleTransferSnapshot(snapshot: MusicModelsSnapshot): string | null {
  if (!pendingTransfer) return null;
  if (isTransferActive(snapshot)) {
    pendingTransfer.seenActive = true;
    const activeRow = snapshot.activeTransferId
      ? snapshot.models.find((m) => m.asset.id === snapshot.activeTransferId)
      : snapshot.models.find((m) => m.status === "downloading" || m.status === "verifying");
    if (activeRow) {
      return `${activeRow.asset.id}: ${formatMusicModelStatus(activeRow)}`;
    }
    return transferStartedText(pendingTransfer.kind, pendingTransfer.modelId);
  }
  if (!pendingTransfer.seenActive && !snapshot.lastTransfer?.finished) {
    return null;
  }
  const doneText = formatTransferFinished(pendingTransfer, snapshot);
  pendingTransfer = null;
  return doneText;
}

const ERROR_KEYS: Readonly<Record<MusicEngineError["code"], StringId>> = {
  invalid_request: "music.error.invalidRequest",
  model_missing: "music.error.modelMissing",
  busy: "music.error.busy",
  npu_unavailable: "music.error.npuUnavailable",
  npu_library: "music.error.npuLibrary",
  unexpected_device_fallback: "music.error.unexpectedDeviceFallback",
  engine_failed: "music.error.engineFailed",
  cancelled: "music.error.cancelled",
  nothing_to_fix: "music.error.nothingToFix",
  insufficient_space: "music.error.insufficientSpace",
  sha256_mismatch: "music.error.sha256Mismatch",
  unknown_model: "music.error.unknownModel",
  not_found: "music.error.notFound",
};

const STAGE_KEYS: Readonly<Record<NonNullable<MusicEngineState["progress"]>["stage"], StringId>> = {
  start: "music.stage.start",
  load_lm: "music.stage.loadLm",
  plan: "music.stage.plan",
  semantic: "music.stage.semantic",
  load_nar: "music.stage.loadNar",
  nar: "music.stage.nar",
  load_vae: "music.stage.loadVae",
  vae: "music.stage.vae",
  done: "music.stage.done",
  failed: "music.stage.failed",
};

const VALIDATION_KEYS: Readonly<Record<import("./types").MusicFieldErrorCode, StringId>> = {
  required: "music.validation.required",
  invalid_choice: "music.validation.invalidChoice",
  invalid_number: "music.validation.invalidNumber",
  invalid_integer: "music.validation.invalidInteger",
  out_of_range: "music.validation.outOfRange",
  abc_not_allowed_when_score_off: "music.validation.abcNotAllowedWhenScoreOff",
};

const FIELD_NODE_IDS: Readonly<Partial<Record<MusicFieldErrorKey, string>>> = {
  style: "music.field.style",
  lyrics: "music.field.lyrics",
  abc: "music.field.abc",
  seconds: "music.field.seconds",
  seed: "music.field.seed",
  lmSeed: "music.field.lmSeed",
  steps: "music.field.steps",
  guidance: "music.field.guidance",
  cpuThreads: "music.field.cpuThreads",
  abcTemp: "music.field.abcTemp",
  abcTopP: "music.field.abcTopP",
  abcTopK: "music.field.abcTopK",
  abcRepPenalty: "music.field.abcRepPenalty",
  abcPenaltyWindow: "music.field.abcPenaltyWindow",
  semTemp: "music.field.semTemp",
  semTopP: "music.field.semTopP",
  semTopK: "music.field.semTopK",
  semRepPenalty: "music.field.semRepPenalty",
  semPenaltyWindow: "music.field.semPenaltyWindow",
};

const PANEL_FIELDS: Readonly<Record<string, readonly MusicNumericSettingKey[]>> = {
  "music.compose.samplingPanel": [
    "lmSeed",
    "abcTemp",
    "abcTopP",
    "abcTopK",
    "abcRepPenalty",
    "abcPenaltyWindow",
    "semTemp",
    "semTopP",
    "semTopK",
    "semRepPenalty",
    "semPenaltyWindow",
  ],
  "music.compose.optionsPanel": ["steps", "guidance", "cpuThreads"],
};

function formatValidationError(error: MusicValidationError): string {
  switch (error.field) {
    case "seconds":
      return t("music.validation.seconds");
    case "seed":
    case "lmSeed":
      return t("music.validation.seed", { max: MUSIC_LIMITS.seed.max });
    case "steps":
      return t("music.validation.steps");
    case "guidance":
      return t("music.validation.guidance");
    case "cpuThreads":
      return t("music.validation.cpuThreads");
    case "abcTemp":
    case "semTemp":
      return t("music.validation.temperature");
    case "abcTopP":
    case "semTopP":
      return t("music.validation.topP");
    case "abcTopK":
    case "semTopK":
      return t("music.validation.topK");
    case "abcRepPenalty":
    case "semRepPenalty":
      return t("music.validation.repPenalty");
    case "abcPenaltyWindow":
    case "semPenaltyWindow":
      return t("music.validation.penaltyWindow");
    default:
      return t(VALIDATION_KEYS[error.code]);
  }
}

function nodeIdsForValidationErrors(errors: readonly MusicValidationError[]): string[] {
  const ids: string[] = [];
  for (const err of errors) {
    const id = FIELD_NODE_IDS[err.field];
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function mergeRevealNodeIds(existing: readonly string[], next: readonly string[]): string[] {
  if (next.length === 0) return existing.length === 0 ? [] : [...existing];
  const merged = [...existing];
  for (const id of next) {
    if (!merged.includes(id)) merged.push(id);
  }
  return merged;
}

const CONTEXT_EXCEEDED_RE = /prefix\s+\d+.*\+\s*budget\s+\d+.*exceeds\s+context/i;

function formatEngineError(error: MusicEngineError | null | undefined, draft?: MusicDraft): string {
  if (!error) return t("music.error.engineFailed");
  if (CONTEXT_EXCEEDED_RE.test(error.detail ?? "")) {
    return t("music.error.contextExceeded");
  }
  const base = t(ERROR_KEYS[error.code]);
  if (!error.detail) return base;
  return `${base} (${sanitizeMusicMessage(error.detail, draft)})`;
}

export function formatMusicProgress(state: MusicEngineState): string {
  const p = state.progress;
  if (!p) return "";
  const stage = t(STAGE_KEYS[p.stage]);
  if (p.done !== null && p.total !== null && p.total > 0) {
    const pct = Math.round(percent(p.done, p.total));
    return p.total <= 10
      ? t("music.status.runningSteps", { stage, done: p.done, total: p.total })
      : t("music.status.runningProgress", { stage, percent: pct });
  }
  return t("music.status.running", { stage });
}

export function formatMusicDevice(device: "npu" | "cpu" | null): string {
  if (device === "npu") return t("music.songs.deviceNpu");
  if (device === "cpu") return t("music.songs.deviceCpu");
  return t("music.songs.deviceUnknown");
}

export function formatMissingModelsStatus(
  models: MusicModelsSnapshot["models"],
  selectedBackbone: MusicSettings["model"],
): string {
  const missing = missingRequiredModels(models, selectedBackbone);
  if (missing.length === 0) return t("music.status.modelsMissing");
  const [first, second] = missing.map((m) => m.fileName);
  const files =
    second !== undefined
      ? t("music.status.modelsMissingAnd", { first, second })
      : (first ?? "");
  return t("music.status.modelsMissingFiles", { files });
}

function modelChoiceStatusPatch(
  state: MusicStoreState,
  nextModel: MusicSettings["model"],
): Partial<MusicStoreState> {
  if (state.isRunning || !state.engineAvailable) return {};
  const ready = isRequiredModelSetInstalled(state.models.models, nextModel);
  if (!ready) {
    const missingText = formatMissingModelsStatus(state.models.models, nextModel);
    lastMissingStatusText = missingText;
    return { statusText: missingText, statusTone: "warning" };
  }
  if (lastMissingStatusText !== null && state.statusText === lastMissingStatusText) {
    lastMissingStatusText = null;
    return { statusText: t("music.status.idle"), statusTone: "idle" };
  }
  return {};
}

export function formatMusicModelStatus(model: MusicModelsSnapshot["models"][number]): string {
  switch (model.status) {
    case "not_installed":
      return t("music.models.status.notInstalled");
    case "downloading":
      return t("music.models.status.downloading", {
        percent: Math.round(percent(model.bytesDownloaded, model.asset.sizeBytes)),
      });
    case "paused":
      return t("music.models.status.paused", {
        percent: Math.round(percent(model.bytesDownloaded, model.asset.sizeBytes)),
      });
    case "verifying":
      return t("music.models.status.verifying");
    case "installed":
      return t("music.models.status.installed");
    case "failed":
      return t("music.models.status.failed", { reason: formatEngineError(model.error) });
  }
}

export function formatMusicSongMeta(song: MusicSongRecord): string {
  return t("music.songs.meta", {
    format: song.format.toUpperCase(),
    duration: formatDuration(song.durationSeconds),
    size: formatBytes(song.sizeBytes),
    device: formatMusicDevice(song.deviceUsed),
    seed: song.seed >= 0 ? song.seed : t("music.songs.seedUnknown"),
  });
}

const LONG_SONG_CHARGING_BURST_SECONDS = 90;
const RESTING_DIM_DELAY_MS = 20_000;

/** Checks YuE2's two pre-start heat warnings (the user may still continue). */
export function checkStartWarnings(args: {
  heat: Pick<MusicHeatInfo, "thermalStatus" | "charging" | "cool">;
  device: string;
  power: string;
  seconds: number;
}): { hotStart: boolean; chargingLongBurst: boolean } {
  return {
    hotStart: args.heat.thermalStatus >= 2,
    chargingLongBurst:
      args.device !== "cpu" &&
      args.power === "burst" &&
      args.seconds >= LONG_SONG_CHARGING_BURST_SECONDS &&
      args.heat.charging,
  };
}

function formatHeatNowText(info: MusicHeatInfo): string {
  const charging = info.charging ? t("music.heat.charging") : "";
  if (info.batteryC !== null && Number.isFinite(info.batteryC)) {
    return t("music.heat.now", {
      thermal: info.thermalLabel,
      battery: info.batteryC.toFixed(1),
      charging,
    });
  }
  return t("music.heat.nowNoBattery", {
    thermal: info.thermalLabel,
    charging,
  });
}

function formatRestoreStatus(
  base: string,
  err: string | null,
  kind?: import("./chat-suspender").ChatRestoreErrorKind | null,
): string {
  if (!err) return base;
  if (kind === "no_room") return t("music.status.restoreNoRoom", { status: base });
  if (kind === "restore_refused") return t("music.status.restoreRefused", { status: base });
  return t("music.status.restoreWarning", { status: base, reason: err });
}

function formatClockSeconds(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

function formatEndedByLine(
  endedBy: import("./engine").MusicEndedBy,
  limitSeconds?: number | null,
  lengthMode?: import("./types").MusicLengthMode,
): string {
  if (endedBy === "model") return t("music.endedBy.model");
  if (endedBy === "score") return t("music.endedBy.score");
  const base = t("music.endedBy.limit", { limit: Math.round(limitSeconds ?? 0) });
  return lengthMode === "auto" ? `${base} ${t("music.endedBy.limitAutoHint")}` : base;
}

function formatCompletionSummary(params: {
  deviceUsed: "npu" | "cpu";
  truncated?: boolean;
  endedBy?: import("./engine").MusicEndedBy | null;
  limitSeconds?: number | null;
  lengthMode?: import("./types").MusicLengthMode;
  restedSeconds?: number;
  fadedSeconds?: number;
  timingSummary?: string;
}): string {
  const parts: string[] = [t("music.status.completed", { device: formatMusicDevice(params.deviceUsed) })];
  if (params.endedBy === "model" || params.endedBy === "score" || params.endedBy === "limit") {
    parts.push(formatEndedByLine(params.endedBy, params.limitSeconds, params.lengthMode));
  } else if (params.truncated === true) {
    const fade = params.fadedSeconds ?? 0;
    parts.push(
      fade > 0
        ? t("music.status.cutAtCapFade", { seconds: Math.round(fade) })
        : t("music.status.cutAtCap"),
    );
  } else if (params.truncated === false) {
    parts.push(t("music.status.endedItself"));
  }
  const rested = params.restedSeconds ?? 0;
  if (rested >= 1) {
    parts.push(t("music.status.heatRested", { seconds: Math.round(rested) }));
  }
  const base = parts.join(" ");
  const timing = params.timingSummary?.trim();
  return timing ? `${base}\n${timing}` : base;
}

const SAMPLING_RESET_PATCH: Partial<MusicSettings> = {
  lmSeed: null,
  abcTemp: null,
  abcTopP: null,
  abcTopK: null,
  abcRepPenalty: null,
  abcPenaltyWindow: null,
  semTemp: null,
  semTopP: null,
  semTopK: null,
  semRepPenalty: null,
  semPenaltyWindow: null,
};

function formatMemoryEstimate(est: MusicMemoryEstimateResult, device: MusicSettings["device"]): string {
  if (!est.ok) return est.errorMessage ?? t("music.memory.invalidSong");
  if (device === "cpu") {
    return t("music.memory.cpuOnly", { maxSeq: est.maxSeq, desc: est.description });
  }
  if (est.fits) {
    return est.sessions === 2
      ? t("music.memory.fitsTwo", { maxSeq: est.maxSeq, desc: est.description, splitLayer: est.splitLayer })
      : t("music.memory.fitsOne", {
          maxSeq: est.maxSeq,
          desc: est.description,
          headroom: est.headroomMb ?? 0,
        });
  }
  return est.longestFittingSeconds > 0
    ? t("music.memory.doesNotFit", {
        maxSeq: est.maxSeq,
        desc: est.description,
        longest: est.longestFittingSeconds,
      })
    : t("music.memory.doesNotFitZero", { maxSeq: est.maxSeq, desc: est.description });
}

function formatPreflight(pf: MusicPreflightResult): string {
  if (pf.findings.length === 0) return t("music.preflight.ok");
  return pf.findings
    .map((f) => {
      if (f.severity === "ERROR") return t("music.preflight.prefixError", { msg: f.message });
      if (f.severity === "WARNING") return t("music.preflight.prefixWarning", { msg: f.message });
      return t("music.preflight.prefixInfo", { msg: f.message });
    })
    .join("\n");
}

function formatProgressWithHeat(state: MusicEngineState): string {
  const base = formatMusicProgress(state);
  if (!state.heat) return base;
  const heatLine = t("music.status.heatResting", { heat: state.heat });
  return base ? `${base}\n${heatLine}` : heatLine;
}

export type MusicStatusTone = "idle" | "running" | "success" | "warning" | "danger";

const EMPTY_QUEUE: MusicQueueState = {
  items: [],
  held: false,
  hostWait: null,
  note: null,
  thermalStatus: 0,
  batteryC: null,
  cool: true,
};

let queueToken: ChatSuspendToken | null = null;
/** The queue's claim on the NPU: from before the chat is put away until it is back, over all songs in a row. */
let queueNpuJobId: string | null = null;
/** The queue puts the chat away itself. If that fails, its own release must not start the next try at once, without end. */
let queueSuspending = false;
/** While the queue restores the chat itself, release events must never trigger another admit try. */
let queueRestoring = false;
/** Exponential backoff state for repeated identical queue refusals (brief 092 item 3). */
let lastQueueRefusalReason: string | null = null;
let queueRefusalCount = 0;
let queueNextRetryAt = 0;

/** Automatic retry schedule while stop confirmation is pending (brief 097 N1). */
const STOP_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];
let stopRetryTimer: ReturnType<typeof setTimeout> | null = null;
let stopRetryAttempt = 0;

function clearStopRetryTimer(): void {
  if (stopRetryTimer !== null) {
    clearTimeout(stopRetryTimer);
    stopRetryTimer = null;
  }
  stopRetryAttempt = 0;
}

function scheduleStopRetry(): void {
  if (stopRetryTimer !== null) return;
  if (!controller.hasPendingStop) return;
  const delay = STOP_RETRY_DELAYS_MS[Math.min(stopRetryAttempt, STOP_RETRY_DELAYS_MS.length - 1)]!;
  stopRetryAttempt += 1;
  stopRetryTimer = setTimeout(() => {
    stopRetryTimer = null;
    if (!controller.hasPendingStop) return;
    void useMusicAddonStore.getState().retryStopAndRelease({ singleCheck: true, sendCancel: false });
  }, delay);
  stopRetryTimer.unref?.();
}

function stopUnconfirmedPatch(): {
  stopUnconfirmed: true;
  statusTone: "warning";
  statusText: string;
} {
  scheduleStopRetry();
  return {
    stopUnconfirmed: true,
    statusTone: "warning",
    statusText: t("music.status.stopUnconfirmed"),
  };
}

function resetQueueRefusalBackoff(): void {
  lastQueueRefusalReason = null;
  queueRefusalCount = 0;
  queueNextRetryAt = 0;
}

function recordQueueRefusal(reason: string | null): void {
  const key = (reason ?? "queued song did not start").trim() || "queued song did not start";
  if (lastQueueRefusalReason === key) {
    queueRefusalCount += 1;
  } else {
    lastQueueRefusalReason = key;
    queueRefusalCount = 1;
  }
  const delayMs = Math.min(5 * 60_000, 10_000 * Math.pow(2, queueRefusalCount - 1));
  queueNextRetryAt = Date.now() + delayMs;
}

function releaseQueueNpu(): void {
  if (queueNpuJobId === null) return;
  const jobId = queueNpuJobId;
  queueNpuJobId = null;
  releaseNpuOwner("music", jobId);
}

/** Why a song did not start, when the chat could not be put away or something else uses the NPU. */
const notStartedText = (o: Extract<MusicRunOutcome, { kind: "suspend_failed" }>) => ({
  statusTone: o.npuTaken ? "warning" as const : "danger" as const,
  statusText: o.npuTaken ? o.error : t("music.status.suspendFailed", { reason: o.error }),
});
let queueJobId: string | null = null;
/** Tracks whether the current queued job has been observed running, so idle before start is not treated as a crash. */
let queueJobSawRunningId: string | null = null;
let pendingFinishedQueueJobId: string | null = null;
let queueActionChain: Promise<unknown> = Promise.resolve();
const pendingQueuedMeta = new Map<string, MusicQueuedItem>();
let screenDimmed = false;
let lastScreenTouchAt = 0;
let musicPageFocused = false;
let appForeground = true;

function enqueueQueueAction<T>(fn: () => Promise<T>): Promise<T> {
  const next = queueActionChain.then(fn, fn);
  queueActionChain = next.catch(() => undefined);
  return next;
}

/** Test helper: simulates losing in-memory queued metadata across an app restart. */
export function clearPendingQueuedMetaForTests(): void {
  pendingQueuedMeta.clear();
}

function isCheckQueueResult(val: unknown): val is MusicCheckQueueResult {
  return typeof val === "object" && val !== null && "started" in val;
}

async function restoreQueueChatUnlocked(
  reasonNote: string | null,
  baseStatus?: string,
): Promise<void> {
  const tokenToRestore = queueToken;
  queueToken = null;
  queueJobId = null;
  queueJobSawRunningId = null;
  const native = deps.engine as { setAdmitReason?: (r: string | null) => Promise<void> };
  await native.setAdmitReason?.("waiting for the chat model").catch(() => undefined);
  let restoreError: string | null = null;
  let restoreErrorKind: import("./chat-suspender").ChatRestoreErrorKind | null = null;
  queueRestoring = true;
  try {
    if (tokenToRestore) {
      try {
        await deps.suspender.restore(tokenToRestore);
        deps.logger({ level: "info", event: "music.chat_restored", fields: { source: "queue" } });
      } catch (err) {
        restoreError = sanitizeMusicMessage(err instanceof Error ? err.message : String(err));
        restoreErrorKind = err instanceof ChatRestoreError ? err.kind : null;
        deps.logger({
          level: "error",
          event: "music.chat_restore_failed",
          fields: { source: "queue", detail: restoreError },
        });
      }
    }
    releaseQueueNpu();
  } finally {
    queueRestoring = false;
  }
  if (restoreErrorKind === "no_room") {
    // Keep the active-song marker on disk so the next chat load retries restoring (brief 086 Q2).
    allowMusicRecoveryRetry();
  } else {
    await clearActiveSongMarker().catch(() => undefined);
  }
  const [unfinishedSongs, queue] = await Promise.all([
    deps.engine.listUnfinished?.().catch(() => []) ?? Promise.resolve([]),
    deps.engine.getQueueState?.().catch(() => EMPTY_QUEUE) ?? Promise.resolve(EMPTY_QUEUE),
  ]);
  const note = reasonNote ?? queue.note;
  useMusicAddonStore.setState((prev) => {
    const unsaved = prev.unsavedSongs;
    if (restoreError) {
      const base = note
        ? t("music.queue.startRefused", { reason: note })
        : baseStatus ?? (prev.statusTone === "success" ? t("music.status.idle") : prev.statusText);
      return {
        unfinishedSongs,
        queue: note && !queue.note ? { ...queue, note } : queue,
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: "warning" as const,
        statusText: formatRestoreStatus(base, restoreError, restoreErrorKind),
      };
    }
    if (unsaved.length > 0) {
      return {
        unfinishedSongs,
        queue: note && !queue.note ? { ...queue, note } : queue,
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: "warning" as const,
        statusText: t("music.songs.unsavedWarning", {
          count: unsaved.length,
          reason: unsaved[0].saveError,
        }),
      };
    }
    return {
      unfinishedSongs,
      queue: note && !queue.note ? { ...queue, note } : queue,
      isRunning: false,
      isPausable: false,
      progressText: "",
      ...(note
        ? {
            statusText: t("music.queue.startRefused", { reason: note }),
            statusTone: "warning" as const,
          }
        : baseStatus
          ? { statusText: baseStatus, statusTone: "idle" as const }
          : { statusText: prev.statusText, statusTone: prev.statusTone }),
    };
  });
}

async function pollQueuedJobCompletion(options?: { alreadyLocked?: boolean }): Promise<boolean> {
  const activeJobId = queueJobId;
  if (queueToken === null || activeJobId === null || pendingFinishedQueueJobId === activeJobId) {
    return false;
  }
  let st: MusicEngineState;
  try {
    st = await deps.engine.state(activeJobId);
  } catch {
    return false;
  }
  const runFinished = async (terminalState: MusicEngineState): Promise<void> => {
    if (options?.alreadyLocked) {
      try {
        await finishQueuedJob(terminalState);
      } catch (err) {
        pendingFinishedQueueJobId = null;
        await restoreQueueChatUnlocked(sanitizeMusicMessage(err instanceof Error ? err.message : String(err)));
      }
      return;
    }
    await handleQueuedJobFinished(terminalState);
  };
  if (
    st.jobId === activeJobId &&
    (st.status === "completed" ||
      st.status === "cancelled" ||
      st.status === "failed" ||
      st.status === "paused")
  ) {
    if (pendingFinishedQueueJobId === activeJobId) return false;
    pendingFinishedQueueJobId = activeJobId;
    await runFinished(st);
    return true;
  }
    if (st.status === "running" || st.status === "cancelling") {
      queueJobSawRunningId = activeJobId;
    }
  if (st.status === "idle" && queueJobSawRunningId === activeJobId && (!st.jobId || st.jobId === activeJobId)) {
    // Dropped terminal event where a previously running job returned to idle: check result before marking failed.
    const maybeResult = await deps.engine.result(activeJobId).catch(() => null);
    if (pendingFinishedQueueJobId === activeJobId) return false;
    pendingFinishedQueueJobId = activeJobId;
    await runFinished({
      ...st,
      jobId: activeJobId,
      status: maybeResult ? "completed" : "failed",
      error: maybeResult ? null : { code: "engine_failed", detail: "queued song stopped unexpectedly" },
    });
    return true;
  }
  return false;
}

async function admitQueueIfReadyUnlocked(
  get: () => MusicStoreState,
  nowId?: string,
): Promise<{ admitted: boolean; reason?: string; note?: string }> {
  await pollQueuedJobCompletion({ alreadyLocked: true });
  const queue = (await deps.engine.getQueueState?.().catch(() => EMPTY_QUEUE)) ?? EMPTY_QUEUE;
  useMusicAddonStore.setState({ queue });
  const native = deps.engine as { setAdmitReason?: (r: string | null) => Promise<void> };
  if (!nowId && Date.now() < queueNextRetryAt) {
    return {
      admitted: false,
      reason: "backoff",
      note: lastQueueRefusalReason ?? undefined,
    };
  }
  // Before the chat is asked: it is put away for the picture too, and that is not an answer being written.
  if (getNpuOwner()?.kind === "image") {
    await native.setAdmitReason?.("waiting for an image to finish").catch(() => undefined);
    if (nowId) useMusicAddonStore.setState({ statusText: t("music.error.imageRunning"), statusTone: "warning" });
    return { admitted: false, reason: "image_running" };
  }
  if (currentEngineOwner() !== null || deps.suspender.isBusy?.()) {
    await native.setAdmitReason?.("waiting for the current chat answer to finish").catch(() => undefined);
    return { admitted: false, reason: "chat_busy" };
  }
  if (get().isRunning || controller.currentJobId !== null) {
    return { admitted: false, reason: "running" };
  }
  const ready = queue.items.length > 0 && (Boolean(nowId) || (!queue.held && queue.cool));
  if (!ready) {
    if (queueToken !== null && queueJobId === null && pendingFinishedQueueJobId === null) {
      await restoreQueueChatUnlocked(null);
    }
    return {
      admitted: false,
      reason: queue.items.length === 0 ? "empty" : queue.held ? "held" : "cooling",
    };
  }
  const targetItem = nowId ? queue.items.find((q) => q.id === nowId) : queue.items[0];
  if (!targetItem) {
    const msg = t("music.queue.missingItem");
    useMusicAddonStore.setState({ statusText: msg, statusTone: "warning" });
    return { admitted: false, reason: "not_found", note: msg };
  }
  const targetId = targetItem.id;
  if (queueToken === null) {
    const claim = acquireNpuOwner("music", `queue:${targetId}`);
    if (!claim.ok) return { admitted: false, reason: claim.owner.kind === "image" ? "image_running" : "running" };
    queueNpuJobId = claim.claim.jobId;
    queueSuspending = true;
    try {
      queueToken = await deps.suspender.suspend({
        jobId: targetId,
        device: get().config.settings.device,
      });
    } catch {
      releaseQueueNpu();
      return { admitted: false, reason: "suspend_failed" };
    } finally {
      queueSuspending = false;
    }
    await saveActiveSongMarker({
      jobId: targetId,
      suspendToken: queueToken,
      startedAt: Date.now(),
      stage: "running",
      outputDirsBeforeStart: null,
    }).catch(() => undefined);
  }
  pendingQueuedMeta.set(targetId, targetItem);
  queueJobId = targetId;
  queueJobSawRunningId = null;
  let started = true;
  let refusedNote: string | null = null;
  let actualJobId = targetId;
  try {
    const checkRes = await deps.engine.checkQueue?.(nowId ?? null);
    if (isCheckQueueResult(checkRes)) {
      started = checkRes.started;
      if (checkRes.started) {
        actualJobId = checkRes.jobId ?? targetId;
      } else {
        refusedNote = checkRes.note ?? "queued song did not start";
      }
    }
  } catch (err) {
    started = false;
    refusedNote = err instanceof Error ? err.message : "queued song did not start";
  }
  if (!started) {
    pendingQueuedMeta.delete(targetId);
    recordQueueRefusal(refusedNote);
    await restoreQueueChatUnlocked(refusedNote);
    return { admitted: false, reason: "start_refused", note: refusedNote ?? undefined };
  }
  resetQueueRefusalBackoff();
  if (actualJobId !== targetId) {
    const actualItem = queue.items.find((q) => q.id === actualJobId) ?? targetItem;
    pendingQueuedMeta.set(actualJobId, actualItem);
    pendingQueuedMeta.delete(targetId);
    queueJobId = actualJobId;
  }
  const updatedQueue = (await deps.engine.getQueueState?.().catch(() => EMPTY_QUEUE)) ?? EMPTY_QUEUE;
  useMusicAddonStore.setState({ queue: updatedQueue });
  return { admitted: true };
}

async function handleQueuedJobFinished(engineState: MusicEngineState): Promise<void> {
  return enqueueQueueAction(() => finishQueuedJob(engineState).catch(async (err) => {
    // Whatever went wrong while the song was stored: the chat comes back and the NPU is free.
    pendingFinishedQueueJobId = null;
    await restoreQueueChatUnlocked(sanitizeMusicMessage(err instanceof Error ? err.message : String(err)));
  }));
}

async function finishQueuedJob(engineState: MusicEngineState): Promise<void> {
  {
    const finishedJobId = engineState.jobId;
    if (!finishedJobId) {
      pendingFinishedQueueJobId = null;
      return;
    }

    const meta = pendingQueuedMeta.get(finishedJobId) ?? null;
    pendingQueuedMeta.delete(finishedJobId);

    if (engineState.status === "completed") {
      let resultReadFailed = false;
      const res = await deps.engine.result(finishedJobId).catch(() => {
        resultReadFailed = true;
        return null;
      });
      if (!res) {
        const storedKeepChoice = await loadJobKeepTextsChoice(finishedJobId);
        const createdAt = Date.now();
        const errMsg = t("music.songs.resultReadFailed");
        const entry: PendingUnsavedSong = {
          jobId: finishedJobId,
          libraryId: finishedJobId,
          filePath: "",
          format: "mp3",
          durationSeconds: meta?.seconds ?? 0,
          sizeBytes: 0,
          deviceUsed: engineState.deviceUsed ?? "npu",
          faults: [],
          createdAt,
          modelId:
            meta && (meta.modelId === "yue2-3b-q5_k_m" || meta.modelId === "yue2-3b-q6_k" || meta.modelId === "yue2-3b-q8_0")
              ? meta.modelId
              : "yue2-3b-q5_k_m",
          seed: 0,
          steps: 32,
          score: meta && (meta.score === "off" || meta.score === "melody" || meta.score === "full") ? meta.score : "full",
          guidance: null,
          styleBytes: 0,
          lyricsBytes: 0,
          abcBytes: 0,
          keepSongTexts: storedKeepChoice !== false,
          scrubOnDisk: storedKeepChoice === false,
          saveError: errMsg,
          resultMissing: true,
        };
        const { nextUnsaved, persisted } = await recordUnsavedSongEntry(entry);
        const [songs, queue] = await Promise.all([
          deps.songStore.list().catch(() => useMusicAddonStore.getState().songs),
          deps.engine.getQueueState?.().catch(() => EMPTY_QUEUE) ?? Promise.resolve(EMPTY_QUEUE),
        ]);
        const warningText = formatUnsavedWarning(nextUnsaved.length, errMsg, persisted);
        useMusicAddonStore.setState({
          songs,
          queue,
          unsavedSongs: nextUnsaved,
          statusText: warningText,
          statusTone: "warning",
        });
        pendingFinishedQueueJobId = null;
        void resultReadFailed;
        await restoreQueueChatUnlocked(null, warningText);
        return;
      }
      {
        const createdAt = Date.now();
        let textsReadFailed = false;
        let savedTexts: MusicSongTexts | null = null;
        try {
          savedTexts = await deps.songTextStore.get(finishedJobId);
        } catch {
          textsReadFailed = true;
        }
        const storedKeepChoice = await loadJobKeepTextsChoice(finishedJobId);
        const scrubOnDisk = storedKeepChoice === false;
        const keepSongTexts = storedKeepChoice !== false && !textsReadFailed;
        const resolvedMeta = await resolveCompletedSongMeta(
          deps.engine,
          res.libraryId ?? finishedJobId,
          meta,
          savedTexts,
        );
        const persisted = await persistCompletedSongRecord(
          {
            songStore: deps.songStore,
            songTextStore: deps.songTextStore,
            engine: deps.engine,
            logger: deps.logger,
          },
          {
            jobId: finishedJobId,
            result: res,
            createdAt,
            modelId: resolvedMeta.modelId,
            seed: resolvedMeta.seed,
            steps: resolvedMeta.steps,
            score: resolvedMeta.score,
            guidance: resolvedMeta.guidance,
            styleBytes: resolvedMeta.styleBytes,
            lyricsBytes: resolvedMeta.lyricsBytes,
            abcBytes: resolvedMeta.abcBytes,
            keepSongTexts,
            scrubOnDisk,
            texts: savedTexts,
          },
        );
        if (persisted.saveError) {
          const entry: PendingUnsavedSong = {
            jobId: finishedJobId,
            libraryId: res.libraryId ?? null,
            filePath: res.filePath,
            format: res.format,
            durationSeconds: res.durationSeconds,
            sizeBytes: res.sizeBytes,
            deviceUsed: res.deviceUsed,
            faults: res.faults,
            createdAt,
            modelId: resolvedMeta.modelId,
            seed: resolvedMeta.seed,
            steps: resolvedMeta.steps,
            score: resolvedMeta.score,
            guidance: resolvedMeta.guidance,
            styleBytes: resolvedMeta.styleBytes,
            lyricsBytes: resolvedMeta.lyricsBytes,
            abcBytes: resolvedMeta.abcBytes,
            keepSongTexts,
            scrubOnDisk,
            saveError: persisted.saveError,
          };
          const { nextUnsaved, persisted: listSaved } = await recordUnsavedSongEntry(entry);
          useMusicAddonStore.setState({
            unsavedSongs: nextUnsaved,
            statusText: formatUnsavedWarning(nextUnsaved.length, entry.saveError, listSaved),
            statusTone: "warning",
          });
        } else {
          await deleteJobKeepTextsChoice(finishedJobId);
        }
      }
      const [songs, queue] = await Promise.all([
        deps.songStore.list().catch(() => useMusicAddonStore.getState().songs),
        deps.engine.getQueueState?.().catch(() => EMPTY_QUEUE) ?? Promise.resolve(EMPTY_QUEUE),
      ]);
      useMusicAddonStore.setState({ songs, queue });

      if (queueToken !== null && queue.items.length > 0 && !queue.held && queue.cool) {
        const nextItem = queue.items[0];
        const nextJobId = nextItem.id;
        pendingQueuedMeta.set(nextJobId, nextItem);
        queueJobId = nextJobId;
        queueJobSawRunningId = null;
        pendingFinishedQueueJobId = null;
        await saveActiveSongMarker({
          jobId: nextJobId,
          suspendToken: queueToken,
          startedAt: Date.now(),
          stage: "running",
          outputDirsBeforeStart: null,
        }).catch(() => undefined);
        let refusedNote: string | null = null;
        let started = true;
        try {
          const checkRes = await deps.engine.checkQueue?.(null);
          if (isCheckQueueResult(checkRes)) {
            started = checkRes.started;
            if (checkRes.started) {
              const actualId = checkRes.jobId ?? nextJobId;
              if (actualId !== nextJobId) {
                pendingQueuedMeta.set(actualId, nextItem);
                pendingQueuedMeta.delete(nextJobId);
                queueJobId = actualId;
              }
            } else {
              refusedNote = checkRes.note ?? "queued song did not start";
            }
          }
        } catch (err) {
          started = false;
          refusedNote = err instanceof Error ? err.message : "queued song did not start";
        }
        if (started) {
          const updatedQueue = (await deps.engine.getQueueState?.().catch(() => queue)) ?? queue;
          useMusicAddonStore.setState({ queue: updatedQueue });
          return;
        }
        pendingQueuedMeta.delete(nextJobId);
        await restoreQueueChatUnlocked(refusedNote);
        return;
      }
    }

    pendingFinishedQueueJobId = null;
    const endBase =
      engineState.status === "completed"
        ? t("music.status.completed", { device: formatMusicDevice(engineState.deviceUsed ?? "npu") })
        : engineState.status === "paused"
          ? t("music.status.paused")
          : engineState.status === "cancelled"
            ? t("music.status.cancelled")
            : t("music.status.idle");
    await restoreQueueChatUnlocked(null, endBase);
  }
}

export interface MusicStoreState {
  loaded: boolean;
  config: MusicAddonConfig;
  draft: MusicDraft;
  numericDrafts: MusicNumericDrafts;
  fieldErrors: Record<string, string>;
  revealNodeIds: string[];
  engineState: MusicEngineState;
  models: MusicModelsSnapshot;
  songs: MusicSongRecord[];
  unsavedSongs: PendingUnsavedSong[];
  unfinishedSongs: MusicUnfinishedSong[];
  queue: MusicQueueState;
  /** A picture is being made, so songs in the queue wait. */
  waitingForImage: boolean;
  fixInfoBySongId: Record<string, MusicFixAvailability>;
  isPausable: boolean;
  playback: MusicPlaybackState;
  statusText: string;
  statusTone: MusicStatusTone;
  progressText: string;
  durationSource: "manual" | "score";
  durationBoundAbc: string | null;
  lastScoreNominalSeconds: number | null;
  lastScoreCapSeconds: number | null;
  durationStatusText: string;
  autoLengthText: string;
  memoryEstimateText: string;
  preflightText: string;
  heatNow: MusicHeatInfo | null;
  heatStatusText: string;
  scoreSourceText: string;
  abcInLyricsDetected: boolean;
  previousAbc: string | null;
  lastTranscribedScore: string | null;
  discardLastTranscribedScore: () => Promise<void>;
  lastRestedSeconds: number;
  modelsStatusText: string;
  songsStatusText: string;
  isFakeEngine: boolean;
  isFakePlayer: boolean;
  engineAvailable: boolean;
  isRunning: boolean;
  isHashing: boolean;

  hydrate: () => Promise<void>;
  setEnabled: (enabled: boolean) => Promise<void>;
  updateSetting: <K extends keyof MusicSettings>(key: K, value: MusicSettings[K]) => Promise<void>;
  updateField: (key: string, value: unknown) => void;
  clearRevealForPanel: (panelId: string) => void;
  resetSamplingDefaults: () => Promise<void>;
  useScoreLength: () => Promise<void>;
  refreshAutoLengthEstimate: () => Promise<void>;
  estimateMemory: () => Promise<void>;
  checkSong: () => Promise<MusicPreflightResult | null>;
  refreshHeat: () => Promise<MusicHeatInfo>;
  refreshScoreSource: () => Promise<void>;
  moveAbcFromLyricsToScore: () => Promise<void>;
  restorePreviousAbc: () => void;
  runSpeedTest: () => Promise<MusicRunOutcome>;
  transcribeRecording: () => Promise<string | null>;
  transcribeSong: (song: MusicSongRecord) => Promise<string | null>;
  validateAbc: (text: string, opts: MusicAbcConvertOptions) => Promise<MusicAbcValidateResult>;
  convertAbc: (text: string, opts: MusicAbcConvertOptions) => Promise<MusicAbcConvertResult>;
  applyConvertedAbc: (abc: string, suggestedCot?: string | null) => Promise<void>;
  updateRestingDim: (resting: boolean, nowMs?: number) => Promise<void>;
  noteScreenTouch: (nowMs?: number) => Promise<void>;
  setMusicPageFocused: (focused: boolean, nowMs?: number) => Promise<void>;
  setAppForeground: (foreground: boolean, nowMs?: number) => Promise<void>;
  restoreDefaults: () => Promise<void>;
  generate: () => Promise<MusicRunOutcome>;
  pause: () => Promise<void>;
  cancel: () => Promise<void>;
  refreshUnfinished: () => Promise<void>;
  resumeUnfinished: (libraryId: string) => Promise<MusicRunOutcome>;
  deleteUnfinished: (libraryId: string) => Promise<void>;
  loadFixInfo: (song: MusicSongRecord) => Promise<MusicFixAvailability>;
  fixSong: (song: MusicSongRecord, newEnding: boolean) => Promise<MusicRunOutcome>;
  refreshQueue: () => Promise<MusicQueueState>;
  addToQueue: () => Promise<boolean>;
  queueFix: (song: MusicSongRecord, newEnding: boolean) => Promise<boolean>;
  removeFromQueue: (id: string) => Promise<void>;
  holdQueue: (hold: boolean) => Promise<void>;
  startQueuedNow: (id: string) => Promise<{ admitted: boolean; reason?: string; note?: string }>;
  admitQueueIfReady: (nowId?: string) => Promise<{ admitted: boolean; reason?: string; note?: string }>;
  refreshModels: () => Promise<void>;
  downloadModel: (modelId: MusicModelId) => Promise<void>;
  resumeModel: (modelId: MusicModelId) => Promise<void>;
  verifyModel: (modelId: MusicModelId) => Promise<void>;
  importModel: () => Promise<void>;
  cancelModelTransfer: () => Promise<void>;
  deleteModel: (modelId: MusicModelId) => Promise<void>;
  refreshSongs: () => Promise<void>;
  playSong: (song: MusicSongRecord) => Promise<void>;
  pausePlayback: () => Promise<void>;
  seekPlayback: (positionSeconds: number) => Promise<void>;
  stopPlayback: () => Promise<void>;
  renameSong: (id: string, title: string) => Promise<boolean>;
  openSongAgain: (song: MusicSongRecord) => Promise<boolean>;
  loadSongDetails: (song: MusicSongRecord) => Promise<MusicSongDetailsResult>;
  loadSongLyrics: (song: MusicSongRecord) => Promise<{ ok: boolean; lyrics: string | null; textsMissing: boolean; notice: string }>;
  loadSongScore: (song: MusicSongRecord) => Promise<{ ok: boolean; abc: string | null; inputAbc: string | null; textsMissing: boolean; notice: string }>;
  copySongText: (title: string, text: string) => Promise<boolean>;
  shareSongText: (title: string, text: string) => Promise<void>;
  copyMelodyOnly: (abc: string) => Promise<MusicStripChordsResult>;
  playScoreMelody: (song: MusicSongRecord, abc: string) => Promise<MusicMelodyMidiResult>;
  compareScoreWithPasted: (inputAbc: string, outputAbc: string) => Promise<MusicScoreCompareResult>;
  useSongLyricsInCreate: (lyrics: string) => void;
  useSongScoreInCreate: (abc: string) => void;
  loadSongTags: (song: MusicSongRecord) => Promise<MusicSongTagsResult>;
  saveSongTags: (song: MusicSongRecord, tags: MusicSongTags) => Promise<MusicRetagResult>;
  shareSong: (song: MusicSongRecord) => Promise<void>;
  saveSong: (song: MusicSongRecord) => Promise<void>;
  deleteSong: (id: string) => Promise<void>;
  retryUnsavedSongs: () => Promise<void>;
  stopUnconfirmed: boolean;
  retryStopAndRelease: (opts?: { sendCancel?: boolean; singleCheck?: boolean }) => Promise<boolean>;
  deleteAllSongTexts: () => Promise<number>;
}

const IDLE_ENGINE: MusicEngineState = {
  status: "idle",
  jobId: null,
  progress: null,
  deviceUsed: null,
  error: null,
  startedAt: null,
  finishedAt: null,
};

const EMPTY_MODELS: MusicModelsSnapshot = {
  models: MUSIC_MODELS.map((asset) => ({
    asset,
    status: "not_installed",
    bytesDownloaded: 0,
    verified: false,
    resumable: false,
    filePath: null,
    error: null,
  })),
  freeBytes: null,
  activeTransferId: null,
};

const IDLE_PLAYBACK: MusicPlaybackState = {
  songId: null,
  playing: false,
  positionSeconds: 0,
  durationSeconds: 0,
};

function attachSubscriptions(): void {
  unsubEngine?.();
  unsubModels?.();
  unsubPlayer?.();
  unsubOwnerRelease?.();
  unsubNpuOwner?.();
  unsubEngine = deps.engine.subscribe
    ? deps.engine.subscribe((engineState) => {
        if (engineState.admitRequested) {
          void useMusicAddonStore.getState().admitQueueIfReady();
          return;
        }
        const running = engineState.status === "running" || engineState.status === "cancelling";
        const progressWithHeat = running ? formatProgressWithHeat(engineState) : "";
        useMusicAddonStore.setState((prev) => ({
          engineState,
          isRunning: running,
          isPausable: running && Boolean(engineState.pausable) && !engineState.paused,
          progressText: running ? progressWithHeat : prev.progressText,
          statusText: running
            ? progressWithHeat || t("music.status.starting")
            : prev.statusText,
          statusTone: running ? "running" : prev.statusTone,
        }));
        void useMusicAddonStore.getState().updateRestingDim(running && Boolean(engineState.heat));
        if (controller.hasPendingStop && engineState.jobId === controller.pendingStopJobId) {
          void useMusicAddonStore.getState().retryStopAndRelease({ singleCheck: true, sendCancel: false });
        }
        if (running && queueJobId !== null && engineState.jobId === queueJobId) {
          queueJobSawRunningId = queueJobId;
        }
        if (
          queueToken !== null &&
          queueJobId !== null &&
          engineState.jobId === queueJobId &&
          pendingFinishedQueueJobId !== engineState.jobId &&
          (engineState.status === "completed" ||
            engineState.status === "cancelled" ||
            engineState.status === "failed" ||
            engineState.status === "paused")
        ) {
          pendingFinishedQueueJobId = engineState.jobId;
          void handleQueuedJobFinished(engineState);
        }
      })
    : null;
  unsubModels = deps.engine.subscribeModels
    ? deps.engine.subscribeModels((models) => {
        const transferText = handleTransferSnapshot(models);
        useMusicAddonStore.setState((prev) => ({
          models,
          ...(transferText !== null ? { modelsStatusText: transferText } : {}),
          ...clearMissingStatusIfReady(prev, models.models),
        }));
      })
    : null;
  unsubPlayer = deps.player.subscribe((playback) => {
    useMusicAddonStore.setState({ playback });
  });
  unsubNpuOwner = onNpuOwnerChange((owner, before) => {
    useMusicAddonStore.setState({ waitingForImage: owner?.kind === "image" });
    // The engine holds the queue when a song is paused, and the phone may be hot after one: the page must know.
    if (owner === null && before?.kind === "music") void useMusicAddonStore.getState().refreshQueue();
    const s = useMusicAddonStore.getState();
    if (owner === null && before?.kind === "image" && s.queue.items.length > 0 && !s.queue.held) void s.admitQueueIfReady();
  });
  unsubOwnerRelease = onEngineReleased(() => {
    if (queueSuspending || queueRestoring) return;
    const s = useMusicAddonStore.getState();
    if (!s.isRunning && controller.currentJobId === null && s.queue.items.length > 0 && !s.queue.held) {
      void s.admitQueueIfReady();
    }
  });
}

async function persistConfig(config: MusicAddonConfig): Promise<void> {
  await setConfig(MUSIC_ADDON_CONFIG_KEY, JSON.stringify(config));
}

async function saveMusicConfigOrWarn(
  nextConfig: MusicAddonConfig,
  set: (partial: Partial<MusicStoreState>) => void,
  failureKey: StringId = "music.status.settingsNotSaved",
): Promise<boolean> {
  try {
    await persistConfig(nextConfig);
    return true;
  } catch {
    set({
      statusText: t(failureKey),
      statusTone: "warning",
    });
    return false;
  }
}

export function configureMusicDependencies(overrides: Partial<MusicDependencies>): void {
  deps = { ...deps, ...overrides };
  controller = makeController(deps);
  const available = deps.engine.isFake || createDefaultMusicEngine().available;
  useMusicAddonStore.setState({
    isFakeEngine: deps.engine.isFake || deps.suspender.isFake,
    isFakePlayer: deps.player.isFake,
    engineAvailable: available,
  });
  attachSubscriptions();
}

/**
 * Shared entry point called before EVERY chat model load (`loadSelectedModel`, `prepareEngine`,
 * `activate`). Uses the currently configured suspender so tests can exercise the real restore path.
 */
export function runMusicRecoveryBeforeChatLoad(params: {
  wantedModelId: string | null;
  resolveWantedCompute?: (modelId: string) => Promise<string | null>;
  isAlreadyLoaded?: () => boolean;
  claim?: EngineClaim;
  onOutcome?: (outcome: MusicRecoveryOutcome) => void;
}): Promise<boolean> {
  const isAlreadyLoaded =
    params.isAlreadyLoaded ??
    (() => {
      try {
        return (require("../llm/llm-engine") as typeof import("../llm/llm-engine")).isLoaded();
      } catch {
        return false;
      }
    });
  return maybeRestoreSavedChatBeforeLoad({
    wantedModelId: params.wantedModelId,
    resolveWantedCompute: params.resolveWantedCompute,
    isAlreadyLoaded,
    claim: params.claim,
    onOutcome: params.onOutcome,
    restore: (token, claim) => deps.suspender.restore(token, claim ? { claim } : undefined),
  });
}

export function resetMusicDependenciesForTests(): void {
  lastMissingStatusText = null;
  deps = {
    engine: new FakeMusicEngine({ installedModels: [] }),
    suspender: new FakeChatEngineSuspender({ hadLoadedModel: false }),
    songStore: sqliteMusicSongStore,
    songTextStore: new InMemoryMusicSongTextStore(),
    player: new FakeMusicAudioPlayer(),
    sharer: new FakeMusicSharer(),
    filePicker: new FakeMusicFilePicker(),
    logger: defaultMusicEventLogger,
  };
  lastMusicDiag = { lastStage: null, lastErrorCode: null, deviceUsed: null, chatRestored: null };
  controller = makeController(deps);
  unsubEngine?.();
  unsubModels?.();
  unsubPlayer?.();
  unsubOwnerRelease?.();
  unsubNpuOwner?.();
  unsubNpuOwner = null;
  unsubEngine = null;
  unsubModels = null;
  unsubPlayer = null;
  unsubOwnerRelease = null;
  hydratePromise = null;
  pendingTransfer = null;
  queueToken = null;
  releaseQueueNpu();
  queueSuspending = false;
  queueRestoring = false;
  clearStopRetryTimer();
  resetQueueRefusalBackoff();
  queueJobId = null;
  queueJobSawRunningId = null;
  pendingFinishedQueueJobId = null;
  queueActionChain = Promise.resolve();
  pendingQueuedMeta.clear();
  screenDimmed = false;
  lastScreenTouchAt = 0;
  musicPageFocused = false;
  appForeground = true;
  resetMusicRecoveryForTests();
  previousScoreSnapshot = null;
  unsavedSongsReadFailed = false;
  unsavedSongsDirty = false;
  jobTextPrefsChain = Promise.resolve();
  unsavedSongsChain = Promise.resolve();
  useMusicAddonStore.setState({
    loaded: false,
    config: { enabled: false, settings: { ...DEFAULT_MUSIC_SETTINGS } },
    draft: { ...EMPTY_MUSIC_DRAFT },
    numericDrafts: {},
    fieldErrors: {},
    revealNodeIds: [],
    engineState: IDLE_ENGINE,
    models: EMPTY_MODELS,
    songs: [],
    unsavedSongs: [],
    stopUnconfirmed: false,
    unfinishedSongs: [],
    queue: EMPTY_QUEUE,
    waitingForImage: false,
    fixInfoBySongId: {},
    isPausable: false,
    playback: IDLE_PLAYBACK,
    statusText: t("music.status.idle"),
    statusTone: "idle",
    progressText: "",
    durationSource: "manual",
    durationBoundAbc: null,
    lastScoreNominalSeconds: null,
    lastScoreCapSeconds: null,
    durationStatusText: "",
    autoLengthText: "",
    memoryEstimateText: "",
    preflightText: "",
    heatNow: null,
    heatStatusText: "",
    scoreSourceText: "",
    abcInLyricsDetected: false,
    previousAbc: null,
    lastTranscribedScore: null,
    lastRestedSeconds: 0,
    modelsStatusText: "",
    songsStatusText: "",
    isFakeEngine: true,
    isFakePlayer: true,
    engineAvailable: true,
    isRunning: false,
    isHashing: false,
  });
}

const LAST_TRANSCRIBED_TEXT_ID = "__last_transcribed__";

interface PreviousScoreSnapshot {
  prevAbc: string;
  prevLyrics: string;
  prevScoreMode: MusicScoreMode;
  movedAbc: string;
  movedLyrics: string;
}

let previousScoreSnapshot: PreviousScoreSnapshot | null = null;

function resolveScoreModeForAbc(
  abc: string,
  suggestedCot: string | null | undefined,
  current: MusicScoreMode,
): MusicScoreMode {
  if (suggestedCot === "full" || suggestedCot === "melody") return suggestedCot;
  if (current !== "off" && suggestedCot !== "off") return current;
  return /"[A-G][^"]*"/.test(abc) ? "full" : "melody";
}

async function runTranscription(
  uri: string,
  get: () => MusicStoreState,
  set: (partial: Partial<MusicStoreState>) => void,
): Promise<string | null> {
  const { config, numericDrafts, engineAvailable, models } = get();
  if (!engineAvailable || !deps.engine.transcribe) {
    void get().updateRestingDim(false);
    set({ statusText: t("music.addons.engineMissing"), statusTone: "warning" });
    return null;
  }
  const resolved = resolveNumericDrafts(config.settings, numericDrafts, ["cpuThreads"]);
  if (resolved.errors.length > 0) {
    void get().updateRestingDim(false);
    const prev = get();
    set({
      fieldErrors: {
        ...prev.fieldErrors,
        ...Object.fromEntries(resolved.errors.map((e) => [e.field, formatValidationError(e)])),
      },
      revealNodeIds: mergeRevealNodeIds(prev.revealNodeIds, nodeIdsForValidationErrors(resolved.errors)),
      statusText: t("music.status.invalid"),
      statusTone: "warning",
    });
    return null;
  }
  if (!areTranscriberModelsInstalled(models.models)) {
    void get().updateRestingDim(false);
    set({ statusText: t("music.status.transcribeMissingModels"), statusTone: "warning" });
    return null;
  }
  const nextErrors = { ...get().fieldErrors };
  delete nextErrors.cpuThreads;
  set({
    fieldErrors: nextErrors,
    isRunning: true,
    statusText: t("music.status.suspending"),
    statusTone: "running",
    progressText: t("music.status.suspending"),
  });
  try {
    const outcome = await controller.runManagedJob(
      { ...resolved.settings, device: "cpu" },
      (jobId) => deps.engine.transcribe!(uri, jobId, resolved.settings.cpuThreads),
      { skipSaveRecord: true },
    );
    void get().updateRestingDim(false);
    if (outcome.kind === "completed") {
      if (outcome.transcriptionScore) {
        const base = t("music.status.transcribeDone");
        await deps.songTextStore
          .save(LAST_TRANSCRIBED_TEXT_ID, { style: "", lyrics: "", abc: outcome.transcriptionScore })
          .catch(() => {});
        set({
          isRunning: false,
          isPausable: false,
          progressText: "",
          lastTranscribedScore: outcome.transcriptionScore,
          statusTone: outcome.restoreError ? "warning" : "success",
          statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
        });
        return outcome.transcriptionScore;
      }
      const base = t("music.status.transcribeNoScore");
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: "warning",
        statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
      });
      return null;
    }
    if (outcome.kind === "paused") {
      const base = t("music.status.paused");
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "idle",
        statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
      });
      return null;
    }
    if (outcome.kind === "cancelled") {
      const base = t("music.status.cancelled");
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "idle",
        statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
      });
      return null;
    }
    if (outcome.kind === "suspend_cancelled") {
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: "idle",
        statusText: t("music.status.hashCancelled"),
      });
      return null;
    }
    if (outcome.kind === "suspend_failed") {
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        ...notStartedText(outcome),
      });
      return null;
    }
    if (outcome.kind === "busy") {
      set({
        statusText: t("music.status.busy"),
        statusTone: "warning",
      });
      return null;
    }
    if (outcome.kind === "failed") {
      const base = formatEngineError(outcome.error);
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        ...(outcome.stopUnconfirmed
          ? stopUnconfirmedPatch()
          : {
              statusTone: "danger" as const,
              statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
            }),
      });
      return null;
    }
    set({ isRunning: false, isPausable: false, progressText: "" });
    return null;
  } finally {
    void deleteCachedPickedAudio(uri);
  }
}

export const useMusicAddonStore = create<MusicStoreState>((set, get) => ({
  loaded: false,
  config: { ...DEFAULT_MUSIC_ADDON_CONFIG, settings: { ...DEFAULT_MUSIC_SETTINGS } },
  draft: { ...EMPTY_MUSIC_DRAFT },
  numericDrafts: {},
  fieldErrors: {},
  revealNodeIds: [],
  engineState: IDLE_ENGINE,
  models: EMPTY_MODELS,
  songs: [],
  unsavedSongs: [],
  stopUnconfirmed: false,
  unfinishedSongs: [],
  queue: EMPTY_QUEUE,
  waitingForImage: false,
  fixInfoBySongId: {},
  isPausable: false,
  playback: IDLE_PLAYBACK,
  statusText: t("music.status.idle"),
  statusTone: "idle",
  progressText: "",
  durationSource: "manual",
  durationBoundAbc: null,
  lastScoreNominalSeconds: null,
  lastScoreCapSeconds: null,
  durationStatusText: "",
  autoLengthText: "",
  memoryEstimateText: "",
  preflightText: "",
  heatNow: null,
  heatStatusText: "",
  scoreSourceText: "",
  abcInLyricsDetected: false,
  previousAbc: null,
  lastTranscribedScore: null,
  lastRestedSeconds: 0,
  modelsStatusText: "",
  songsStatusText: "",
  isFakeEngine: deps.engine.isFake || deps.suspender.isFake,
  isFakePlayer: deps.player.isFake,
  engineAvailable: initialEngine.available,
  isRunning: false,
  isHashing: false,

  hydrate: () => {
    if (hydratePromise) return hydratePromise;
    const run = (async () => {
      attachSubscriptions();
      const raw = await getConfig(MUSIC_ADDON_CONFIG_KEY);
      const config = parseMusicAddonConfig(raw);
      const [models, freeBytes, songs, unfinishedSongs, queue, unsavedSongs, savedTranscribed] = await Promise.all([
        deps.engine.models.list().catch(() => EMPTY_MODELS.models),
        deps.engine.models.freeBytes().catch(() => null),
        deps.songStore.list().catch(() => []),
        deps.engine.listUnfinished?.().catch(() => []) ?? Promise.resolve([]),
        deps.engine.getQueueState?.().catch(() => EMPTY_QUEUE) ?? Promise.resolve(EMPTY_QUEUE),
        loadUnsavedSongs(),
        deps.songTextStore.get(LAST_TRANSCRIBED_TEXT_ID).catch(() => null),
      ]);
      const available = deps.engine.isFake || createDefaultMusicEngine().available;
      const ready = isRequiredModelSetInstalled(models, config.settings.model);

      let statusText = !available
        ? t("music.addons.engineMissing")
        : ready
          ? t("music.status.idle")
          : formatMissingModelsStatus(models, config.settings.model);
      lastMissingStatusText = available && !ready ? statusText : null;
      let statusTone: MusicStatusTone = !available ? "warning" : ready ? "idle" : "warning";

      // Unified boot recovery: shares the single recovery flag/promise with loadSelectedModel().
      if (!controller.currentJobId && !get().isRunning) {
        let activeModelId: string | null = null;
        try {
          const reg = require("../models/model-registry") as typeof import("../models/model-registry");
          activeModelId = (await reg.getActiveModel().catch(() => null))?.id ?? null;
        } catch {
          activeModelId = null;
        }
        await runMusicRecoveryBeforeChatLoad({
          wantedModelId: activeModelId,
          resolveWantedCompute: async (modelId) => {
            try {
              const { bigMoeNative } = require("../native/bigmoe") as typeof import("../native/bigmoe");
              const { currentCompute } = require("../bigmoe/settings") as typeof import("../bigmoe/settings");
              const probe = (await bigMoeNative()?.probe().catch(() => null)) ?? null;
              return (await currentCompute(modelId, probe))?.compute ?? null;
            } catch {
              return null;
            }
          },
          onOutcome: (outcome) => {
            if (outcome === "restored") {
              statusText = t("music.status.appEndedRestored");
              statusTone = "warning";
            } else if (outcome === "no_room") {
              statusText = t("music.status.appEndedNoRoom");
              statusTone = "warning";
            } else if (outcome === "fallback") {
              statusText = t("music.status.appEndedFallback");
              statusTone = "warning";
            } else if (outcome === "no_chat") {
              statusText = t("music.status.appEndedNoChat");
              statusTone = "warning";
            }
          },
        });
      }

      set({
        loaded: true,
        config,
        numericDrafts: {},
        revealNodeIds: [],
        models: { models, freeBytes, activeTransferId: null },
        songs,
        unsavedSongs,
        unfinishedSongs,
        queue,
        lastTranscribedScore: savedTranscribed?.abc.trim() ? savedTranscribed.abc : null,
        isFakeEngine: deps.engine.isFake || deps.suspender.isFake,
        isFakePlayer: deps.player.isFake,
        engineAvailable: available,
        // Do not overwrite live song status/tone if a song is running while hydrate finishes.
        ...(controller.currentJobId || get().isRunning ? {} : { statusText, statusTone }),
      });
      void get().refreshHeat();
      void get().refreshScoreSource();
      void flushDirtyUnsavedSongs();
    })();
    let tracked!: Promise<void>;
    tracked = run.finally(() => {
      if (hydratePromise === tracked) hydratePromise = null;
    });
    hydratePromise = tracked;
    return tracked;
  },

  setEnabled: async (enabled) => {
    if (enabled && !get().engineAvailable) {
      set({ statusText: t("music.addons.engineMissing"), statusTone: "warning" });
      return;
    }
    const next: MusicAddonConfig = { ...get().config, enabled };
    set({ config: next });
    try {
      await persistConfig(next);
    } catch (err) {
      set({ config: { ...next, enabled: !enabled } });
      throw err;
    }
  },

  updateSetting: async (key, value) => {
    const prevState = get();
    const prev = prevState.config;
    const settings = parseMusicSettings({ ...prev.settings, [key]: value });
    const next: MusicAddonConfig = { ...prev, settings };
    const fieldErrors = { ...prevState.fieldErrors };
    delete fieldErrors[key];
    const numericDrafts = { ...prevState.numericDrafts };
    if (isMusicNumericSettingKey(key)) {
      delete numericDrafts[key];
    }
    const statusPatch = key === "model" ? modelChoiceStatusPatch(prevState, settings.model) : {};
    set({ config: next, numericDrafts, fieldErrors, ...statusPatch });
    await saveMusicConfigOrWarn(next, set);
    if (key === "score") {
      void get().refreshScoreSource();
    }
    if (key === "dimWhileResting" && !settings.dimWhileResting) {
      void get().updateRestingDim(false);
    }
  },

  updateField: (key, value) => {
    if (key === "style" || key === "lyrics" || key === "abc") {
      const prevState = get();
      const nextVal = String(value ?? "");
      const fieldErrors = { ...prevState.fieldErrors };
      delete fieldErrors[key];
      const nextDraft = { ...prevState.draft, [key]: nextVal };
      if (key === "abc" && prevState.durationSource === "score" && nextVal.trim() !== (prevState.durationBoundAbc ?? "")) {
        const secondsCheck = resolveNumericDrafts(prevState.config.settings, prevState.numericDrafts, ["seconds"]);
        set({
          draft: nextDraft,
          fieldErrors,
          durationStatusText:
            secondsCheck.errors.length === 0
              ? t("music.duration.stale", { seconds: secondsCheck.settings.seconds })
              : "",
        });
        void get().refreshScoreSource();
        return;
      }
      set({ draft: nextDraft, fieldErrors });
      if (key === "abc" || key === "lyrics") {
        void get().refreshScoreSource();
      }
      return;
    }
    if (isMusicNumericSettingKey(key)) {
      const prevState = get();
      const draftVal: string | number =
        value === null || value === undefined ? "" : typeof value === "number" ? value : String(value);
      const numericDrafts: MusicNumericDrafts = { ...prevState.numericDrafts, [key]: draftVal };
      const fieldErrors = { ...prevState.fieldErrors };
      delete fieldErrors[key];
      const parsed = parseNumericDraftValue(key, draftVal);
      if (!parsed.ok) {
        const durationPatch: Partial<MusicStoreState> =
          key === "seconds"
            ? { durationSource: "manual", durationBoundAbc: null, durationStatusText: "" }
            : {};
        set({ numericDrafts, fieldErrors, ...durationPatch });
        return;
      }
      const nextSettings: MusicSettings = {
        ...prevState.config.settings,
        [key]: parsed.value,
      } as MusicSettings;
      const nextConfig: MusicAddonConfig = { ...prevState.config, settings: nextSettings };
      const durationPatch: Partial<MusicStoreState> =
        key === "seconds"
          ? {
              durationSource: "manual",
              durationBoundAbc: null,
              durationStatusText:
                prevState.lastScoreNominalSeconds !== null && nextSettings.seconds + 1e-6 < prevState.lastScoreNominalSeconds
                  ? t("music.duration.truncated", {
                      seconds: Math.round(nextSettings.seconds),
                      nominal: prevState.lastScoreNominalSeconds.toFixed(1),
                      cap: prevState.lastScoreCapSeconds ?? Math.round(nextSettings.seconds),
                    })
                  : t("music.duration.manual", { seconds: nextSettings.seconds }),
            }
          : {};
      set({ config: nextConfig, numericDrafts, fieldErrors, ...durationPatch });
      void saveMusicConfigOrWarn(nextConfig, set);
      return;
    }
    const prevState = get();
    const rawSettings = { ...prevState.config.settings, [key]: value };
    if (key === "adherenceMode" && value === "score_fidelity" && prevState.draft.abc.trim().length > 0) {
      rawSettings.endWithScore = true;
    }
    const nextSettings = parseMusicSettings(rawSettings);
    const nextConfig: MusicAddonConfig = { ...prevState.config, settings: nextSettings };
    const fieldErrors = { ...prevState.fieldErrors };
    delete fieldErrors[key];
    const statusPatch = key === "model" ? modelChoiceStatusPatch(prevState, nextSettings.model) : {};
    set({ config: nextConfig, fieldErrors, ...statusPatch });
    void saveMusicConfigOrWarn(nextConfig, set);
    if (key === "adherenceMode" && value === "score_fidelity" && prevState.draft.abc.trim().length > 0) {
      void get().useScoreLength();
    }
  },

  clearRevealForPanel: (panelId) => {
    const fields = PANEL_FIELDS[panelId];
    if (!fields) return;
    const drop = new Set(fields.map((f) => FIELD_NODE_IDS[f]).filter((id): id is string => Boolean(id)));
    const prev = get().revealNodeIds;
    if (prev.length === 0) return;
    const next = prev.filter((id) => !drop.has(id));
    if (next.length !== prev.length) {
      set({ revealNodeIds: next });
    }
  },

  resetSamplingDefaults: async () => {
    const prevState = get();
    const nextSettings: MusicSettings = { ...prevState.config.settings, ...SAMPLING_RESET_PATCH };
    const nextConfig: MusicAddonConfig = { ...prevState.config, settings: nextSettings };
    const fieldErrors = { ...prevState.fieldErrors };
    const numericDrafts = { ...prevState.numericDrafts };
    const dropNodeIds = new Set<string>();
    for (const key of Object.keys(SAMPLING_RESET_PATCH)) {
      delete fieldErrors[key];
      if (isMusicNumericSettingKey(key)) {
        delete numericDrafts[key];
        const id = FIELD_NODE_IDS[key];
        if (id) dropNodeIds.add(id);
      }
    }
    const revealNodeIds = prevState.revealNodeIds.filter((id) => !dropNodeIds.has(id));
    set({
      config: nextConfig,
      numericDrafts,
      fieldErrors,
      revealNodeIds,
    });
    const saved = await saveMusicConfigOrWarn(nextConfig, set, "music.status.samplingResetNotSaved");
    if (saved) {
      set({
        statusText: t("music.status.samplingReset"),
        statusTone: "success",
      });
    }
  },

  useScoreLength: async () => {
    const { draft } = get();
    const abc = draft.abc.trim();
    if (!abc) {
      set({ durationStatusText: t("music.duration.missingAbc") });
      return;
    }
    if (!deps.engine.measureScoreDuration) {
      set({ durationStatusText: t("music.duration.invalidAbc", { reason: t("music.addons.engineMissing") }) });
      return;
    }
    const res = await deps.engine.measureScoreDuration(abc);
    const latest = get();
    if (latest.draft.abc.trim() !== abc) {
      return;
    }
    if (!res.ok || res.suggestedCapSeconds === null) {
      set({
        durationStatusText: t("music.duration.invalidAbc", {
          reason: res.errorMessage ?? res.infoMessage,
        }),
      });
      return;
    }
    const nextSettings: MusicSettings = {
      ...latest.config.settings,
      lengthMode: "fixed",
      seconds: res.suggestedCapSeconds,
    };
    const nextConfig: MusicAddonConfig = { ...latest.config, settings: nextSettings };
    const numericDrafts = { ...latest.numericDrafts };
    delete numericDrafts.seconds;
    const fieldErrors = { ...latest.fieldErrors };
    delete fieldErrors.seconds;
    const normSuffix = res.normalizedNote ? ` (${res.normalizedNote})` : "";
    set({
      config: nextConfig,
      numericDrafts,
      fieldErrors,
      durationSource: "score",
      durationBoundAbc: abc,
      lastScoreNominalSeconds: res.nominalSeconds,
      lastScoreCapSeconds: res.suggestedCapSeconds,
      durationStatusText: `${t("music.duration.fromScore", { info: res.infoMessage })}${normSuffix}`,
    });
    await saveMusicConfigOrWarn(nextConfig, set);
  },

  refreshAutoLengthEstimate: async () => {
    const { config, numericDrafts, draft } = get();
    if (config.settings.lengthMode !== "auto" || !deps.engine.estimateAutoLength) {
      set({ autoLengthText: "" });
      return;
    }
    if (!draft.style.trim() && !draft.lyrics.trim() && !draft.abc.trim()) {
      set({ autoLengthText: "" });
      return;
    }
    const resolved = resolveNumericDrafts(config.settings, numericDrafts);
    const reqKey = JSON.stringify({
      model: resolved.settings.model,
      score: resolved.settings.score,
      device: resolved.settings.device,
      npuSessions: resolved.settings.npuSessions,
      adherenceMode: resolved.settings.adherenceMode,
      style: draft.style,
      lyrics: draft.lyrics,
      abc: draft.abc,
    });
    const req = buildMusicJobRequest("auto-est", resolved.settings, draft, resolved.settings.seed ?? 0);
    const est = await deps.engine.estimateAutoLength(req).catch(() => null);
    const latest = get();
    const latestResolved = resolveNumericDrafts(latest.config.settings, latest.numericDrafts);
    const latestKey = JSON.stringify({
      model: latestResolved.settings.model,
      score: latestResolved.settings.score,
      device: latestResolved.settings.device,
      npuSessions: latestResolved.settings.npuSessions,
      adherenceMode: latestResolved.settings.adherenceMode,
      style: latest.draft.style,
      lyrics: latest.draft.lyrics,
      abc: latest.draft.abc,
    });
    if (latestKey !== reqKey || latest.config.settings.lengthMode !== "auto") return;
    if (!est || !est.ok || est.likelySeconds <= 0) {
      set({ autoLengthText: "" });
      return;
    }
    const duration = formatClockSeconds(est.likelySeconds);
    const reason = est.reason || "";
    const text = !est.fits
      ? t("music.length.estimateNoFit", { duration, reason })
      : est.limitedByMemory
        ? t("music.length.estimateMemoryLimited", { duration, reason })
        : est.fromScore
          ? t("music.length.estimateFromScore", { duration, reason })
          : t("music.length.estimate", { duration, reason });
    set({ autoLengthText: text });
  },

  estimateMemory: async () => {
    const { config, numericDrafts, draft } = get();
    const resolved = resolveNumericDrafts(config.settings, numericDrafts);
    if (resolved.errors.length > 0) {
      const prev = get();
      set({
        fieldErrors: {
          ...prev.fieldErrors,
          ...Object.fromEntries(resolved.errors.map((e) => [e.field, formatValidationError(e)])),
        },
        revealNodeIds: mergeRevealNodeIds(prev.revealNodeIds, nodeIdsForValidationErrors(resolved.errors)),
        statusText: t("music.status.invalid"),
        statusTone: "warning",
      });
      return;
    }
    if (!deps.engine.estimateMemory) {
      set({ memoryEstimateText: t("music.addons.engineMissing") });
      return;
    }
    const reqKey = JSON.stringify({
      settings: resolved.settings,
      numericDrafts,
      style: draft.style,
      lyrics: draft.lyrics,
      abc: draft.abc,
    });
    const req = buildMusicJobRequest("estimate", resolved.settings, draft, resolved.settings.seed ?? 0);
    const est = await deps.engine.estimateMemory(req);
    const latest = get();
    const latestResolved = resolveNumericDrafts(latest.config.settings, latest.numericDrafts);
    const latestKey = JSON.stringify({
      settings: latestResolved.settings,
      numericDrafts: latest.numericDrafts,
      style: latest.draft.style,
      lyrics: latest.draft.lyrics,
      abc: latest.draft.abc,
    });
    if (latestKey !== reqKey) {
      return;
    }
    set({ memoryEstimateText: formatMemoryEstimate(est, latestResolved.settings.device) });
  },

  checkSong: async () => {
    const { config, numericDrafts, draft } = get();
    const resolved = resolveNumericDrafts(config.settings, numericDrafts);
    if (resolved.errors.length > 0) {
      const prev = get();
      set({
        fieldErrors: {
          ...prev.fieldErrors,
          ...Object.fromEntries(resolved.errors.map((e) => [e.field, formatValidationError(e)])),
        },
        revealNodeIds: mergeRevealNodeIds(prev.revealNodeIds, nodeIdsForValidationErrors(resolved.errors)),
        statusText: t("music.status.invalid"),
        statusTone: "warning",
      });
      return null;
    }
    if (!deps.engine.preflightCheck) {
      set({ preflightText: t("music.preflight.ok") });
      return null;
    }
    const reqKey = JSON.stringify({
      settings: resolved.settings,
      numericDrafts,
      style: draft.style,
      lyrics: draft.lyrics,
      abc: draft.abc,
    });
    const req = buildMusicJobRequest("preflight", resolved.settings, draft, resolved.settings.seed ?? 0);
    const pf = await deps.engine.preflightCheck(req);
    const latest = get();
    const latestResolved = resolveNumericDrafts(latest.config.settings, latest.numericDrafts);
    const latestKey = JSON.stringify({
      settings: latestResolved.settings,
      numericDrafts: latest.numericDrafts,
      style: latest.draft.style,
      lyrics: latest.draft.lyrics,
      abc: latest.draft.abc,
    });
    if (latestKey !== reqKey) {
      return null;
    }
    set({
      preflightText: formatPreflight(pf),
      ...(pf.scoreNominalSeconds !== null
        ? {
            lastScoreNominalSeconds: pf.scoreNominalSeconds,
            lastScoreCapSeconds: pf.scoreSuggestedCapSeconds,
          }
        : {}),
    });
    return pf;
  },

  refreshHeat: async () => {
    const fallback: MusicHeatInfo = {
      thermalStatus: 0,
      thermalLabel: "no heat",
      batteryC: null,
      charging: false,
      cool: true,
    };
    const info = deps.engine.getHeatNow
      ? await deps.engine.getHeatNow().catch(() => fallback)
      : fallback;
    set({ heatNow: info, heatStatusText: formatHeatNowText(info) });
    return info;
  },

  refreshScoreSource: async () => {
    const { config, draft } = get();
    if (!deps.engine.describeScoreSource) {
      set({ scoreSourceText: "", abcInLyricsDetected: false });
      return;
    }
    const reqKey = JSON.stringify({ score: config.settings.score, abc: draft.abc, lyrics: draft.lyrics });
    const res = await deps.engine.describeScoreSource(config.settings.score, draft.abc, draft.lyrics).catch(() => null);
    const latest = get();
    const latestKey = JSON.stringify({
      score: latest.config.settings.score,
      abc: latest.draft.abc,
      lyrics: latest.draft.lyrics,
    });
    if (latestKey !== reqKey || !res) return;
    const text = res.detail ? `${res.label}\n${res.detail}` : res.label;
    set({
      scoreSourceText: text,
      abcInLyricsDetected: res.abcInLyricsDetected,
    });
  },

  moveAbcFromLyricsToScore: async () => {
    const { draft, config } = get();
    const pasted = draft.lyrics;
    if (!pasted.trim()) return;
    previousScoreSnapshot = {
      prevAbc: draft.abc,
      prevLyrics: pasted,
      prevScoreMode: config.settings.score,
      movedAbc: pasted,
      movedLyrics: "",
    };
    const nextScore = resolveScoreModeForAbc(pasted, null, config.settings.score);
    const nextConfig: MusicAddonConfig = {
      ...config,
      settings: { ...config.settings, score: nextScore },
    };
    set({
      config: nextConfig,
      draft: { ...draft, abc: pasted, lyrics: "" },
      previousAbc: draft.abc,
      abcInLyricsDetected: false,
      statusText: t("music.scoreSource.moved"),
      statusTone: "success",
    });
    await saveMusicConfigOrWarn(nextConfig, set);
    await get().refreshScoreSource();
  },

  restorePreviousAbc: () => {
    const snap = previousScoreSnapshot;
    const { draft, config } = get();
    if (snap) {
      if (draft.abc !== snap.movedAbc || draft.lyrics !== snap.movedLyrics) {
        previousScoreSnapshot = null;
        set({
          previousAbc: null,
          statusText: t("music.scoreSource.restoreSkippedEdited"),
          statusTone: "idle",
        });
        return;
      }
      previousScoreSnapshot = null;
      const nextConfig: MusicAddonConfig = {
        ...config,
        settings: { ...config.settings, score: snap.prevScoreMode },
      };
      set({
        config: nextConfig,
        draft: { ...draft, abc: snap.prevAbc, lyrics: snap.prevLyrics },
        previousAbc: null,
        statusText: t("music.scoreSource.restored"),
        statusTone: "idle",
      });
      void saveMusicConfigOrWarn(nextConfig, set);
      void get().refreshScoreSource();
      return;
    }
    const prev = get().previousAbc;
    if (prev === null) return;
    set((s) => ({
      draft: { ...s.draft, abc: prev },
      previousAbc: null,
      statusText: t("music.scoreSource.restored"),
      statusTone: "idle",
    }));
    void get().refreshScoreSource();
  },

  runSpeedTest: async () => {
    const { config, numericDrafts, engineAvailable, models } = get();
    if (!engineAvailable) {
      set({ statusText: t("music.addons.engineMissing"), statusTone: "warning" });
      return {
        kind: "failed",
        jobId: "",
        error: { code: "engine_failed", detail: t("music.addons.engineMissing") },
        restoreError: null,
      };
    }
    const resolved = resolveNumericDrafts(config.settings, numericDrafts, ["cpuThreads"]);
    if (resolved.errors.length > 0) {
      const prev = get();
      set({
        fieldErrors: {
          ...prev.fieldErrors,
          ...Object.fromEntries(resolved.errors.map((e) => [e.field, formatValidationError(e)])),
        },
        revealNodeIds: mergeRevealNodeIds(prev.revealNodeIds, nodeIdsForValidationErrors(resolved.errors)),
        statusText: t("music.status.invalid"),
        statusTone: "warning",
      });
      return { kind: "validation_failed", errors: resolved.errors };
    }
    if (!isRequiredModelSetInstalled(models.models, resolved.settings.model)) {
      const missingText = formatMissingModelsStatus(models.models, resolved.settings.model);
      lastMissingStatusText = missingText;
      set({ statusText: missingText, statusTone: "warning" });
      return { kind: "failed", jobId: "", error: { code: "model_missing" }, restoreError: null };
    }
    const nextErrors = { ...get().fieldErrors };
    delete nextErrors.cpuThreads;
    set({
      fieldErrors: nextErrors,
      isRunning: true,
      statusText: t("music.status.suspending"),
      statusTone: "running",
      progressText: t("music.status.suspending"),
    });
    const outcome = await controller.runManagedJob(
      resolved.settings,
      (jobId) =>
        deps.engine.speedTest
          ? deps.engine.speedTest(
              jobId,
              resolved.settings.model,
              resolved.settings.device,
              resolved.settings.power,
              resolved.settings.npuSessions,
              resolved.settings.cpuThreads,
            )
          : Promise.resolve({ ok: false, jobId, error: { code: "engine_failed" as const, detail: t("music.addons.engineMissing") } }),
      { skipSaveRecord: true },
    );
    void get().updateRestingDim(false);
    if (outcome.kind === "completed") {
      const done = t("music.status.speedTestDone", { device: formatMusicDevice(outcome.deviceUsed) });
      const timing = outcome.timingSummary?.trim();
      const base = timing ? `${done}\n${timing}` : done;
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "success",
        statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "paused") {
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "idle",
        statusText: formatRestoreStatus(t("music.status.paused"), outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "cancelled") {
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "idle",
        statusText: formatRestoreStatus(t("music.status.cancelled"), outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "suspend_cancelled") {
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: "idle",
        statusText: t("music.status.hashCancelled"),
      });
    } else if (outcome.kind === "suspend_failed") {
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        ...notStartedText(outcome),
      });
    } else if (outcome.kind === "busy") {
      set({
        statusText: t("music.status.busy"),
        statusTone: "warning",
      });
    } else if (outcome.kind === "failed") {
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        ...(outcome.stopUnconfirmed
          ? stopUnconfirmedPatch()
          : {
              statusTone: "danger" as const,
              statusText: formatRestoreStatus(formatEngineError(outcome.error), outcome.restoreError, outcome.restoreErrorKind),
            }),
      });
    } else {
      set({ isRunning: false, isPausable: false, progressText: "" });
    }
    return outcome;
  },

  transcribeRecording: async () => {
    const { config, numericDrafts, engineAvailable, models } = get();
    if (!engineAvailable || !deps.engine.transcribe) {
      set({ statusText: t("music.addons.engineMissing"), statusTone: "warning" });
      return null;
    }
    const resolved = resolveNumericDrafts(config.settings, numericDrafts, ["cpuThreads"]);
    if (resolved.errors.length > 0) {
      const prev = get();
      set({
        fieldErrors: {
          ...prev.fieldErrors,
          ...Object.fromEntries(resolved.errors.map((e) => [e.field, formatValidationError(e)])),
        },
        revealNodeIds: mergeRevealNodeIds(prev.revealNodeIds, nodeIdsForValidationErrors(resolved.errors)),
        statusText: t("music.status.invalid"),
        statusTone: "warning",
      });
      return null;
    }
    if (!areTranscriberModelsInstalled(models.models)) {
      set({ statusText: t("music.status.transcribeMissingModels"), statusTone: "warning" });
      return null;
    }
    const picked = await deps.filePicker.pickAudioFile?.();
    if (!picked) return null;
    return runTranscription(picked.uri, get, set);
  },

  discardLastTranscribedScore: async () => {
    await deps.songTextStore.remove(LAST_TRANSCRIBED_TEXT_ID).catch(() => {});
    set({ lastTranscribedScore: null });
  },

  transcribeSong: async (song) => {
    return runTranscription(song.filePath, get, set);
  },

  validateAbc: async (text, opts) => {
    if (!deps.engine.validateAbc) {
      return {
        dialect: "UNKNOWN",
        nativeValid: false,
        summary: t("music.addons.engineMissing"),
        warnings: [],
      };
    }
    return deps.engine.validateAbc(text, opts.arrangement, opts.policy, opts.outro);
  },

  convertAbc: async (text, opts) => {
    if (!deps.engine.convertAbc) {
      return {
        ok: false,
        dialect: "UNKNOWN",
        convertedAbc: null,
        nativeValidationPassed: false,
        lossless: false,
        isAlreadyNative: false,
        suggestedCot: null,
        summary: t("music.addons.engineMissing"),
        warnings: [],
      };
    }
    return deps.engine.convertAbc(text, opts.arrangement, opts.policy, opts.outro);
  },

  applyConvertedAbc: async (abc, suggestedCot) => {
    const { config, draft } = get();
    const previousAbc = draft.abc.trim().length > 0 ? draft.abc : null;
    const nextScore = resolveScoreModeForAbc(abc, suggestedCot, config.settings.score);
    const scoreChanged = nextScore !== config.settings.score;
    previousScoreSnapshot = null;
    const nextConfig: MusicAddonConfig = {
      ...config,
      settings: { ...config.settings, score: nextScore },
    };
    set({
      config: nextConfig,
      draft: { ...draft, abc },
      previousAbc,
      statusText: scoreChanged
        ? t("music.converter.appliedWithScore", { mode: nextScore })
        : t("music.converter.applied"),
      statusTone: "success",
    });
    await saveMusicConfigOrWarn(nextConfig, set);
    await get().refreshScoreSource();
  },

  updateRestingDim: async (resting, nowMs = Date.now()) => {
    const allowed =
      resting &&
      musicPageFocused &&
      appForeground &&
      get().config.settings.dimWhileResting;
    if (!allowed) {
      if (screenDimmed) {
        screenDimmed = false;
        await deps.engine.setRestingDim?.(false).catch(() => undefined);
      }
      return;
    }
    if (lastScreenTouchAt === 0) {
      lastScreenTouchAt = nowMs;
      return;
    }
    const shouldDim = nowMs - lastScreenTouchAt >= RESTING_DIM_DELAY_MS;
    if (shouldDim === screenDimmed) return;
    screenDimmed = shouldDim;
    await deps.engine.setRestingDim?.(shouldDim).catch(() => undefined);
  },

  noteScreenTouch: async (nowMs = Date.now()) => {
    lastScreenTouchAt = nowMs;
    if (screenDimmed) {
      screenDimmed = false;
      await deps.engine.setRestingDim?.(false).catch(() => undefined);
    }
  },

  setMusicPageFocused: async (focused, nowMs = Date.now()) => {
    musicPageFocused = focused;
    if (focused) {
      lastScreenTouchAt = nowMs;
      return;
    }
    if (screenDimmed) {
      screenDimmed = false;
      await deps.engine.setRestingDim?.(false).catch(() => undefined);
    }
  },

  setAppForeground: async (foreground, nowMs = Date.now()) => {
    appForeground = foreground;
    if (foreground) {
      lastScreenTouchAt = nowMs;
      if (get().stopUnconfirmed || controller.hasPendingStop) {
        void get().retryStopAndRelease({ singleCheck: true, sendCancel: false });
      }
      await pollQueuedJobCompletion();
      return;
    }
    if (screenDimmed) {
      screenDimmed = false;
      await deps.engine.setRestingDim?.(false).catch(() => undefined);
    }
  },

  restoreDefaults: async () => {
    const prevState = get();
    const prev = prevState.config;
    const next: MusicAddonConfig = { ...prev, settings: { ...DEFAULT_MUSIC_SETTINGS } };
    const ready = !prevState.engineAvailable || isRequiredModelSetInstalled(prevState.models.models, next.settings.model);
    let statusText = t("music.status.defaultsRestored");
    let statusTone: MusicStatusTone = "success";
    if (!prevState.isRunning && prevState.engineAvailable && !ready) {
      statusText = formatMissingModelsStatus(prevState.models.models, next.settings.model);
      statusTone = "warning";
      lastMissingStatusText = statusText;
    } else {
      lastMissingStatusText = null;
    }
    set({
      config: next,
      numericDrafts: {},
      fieldErrors: {},
      revealNodeIds: [],
      durationSource: "manual",
      durationBoundAbc: null,
      lastScoreNominalSeconds: null,
      lastScoreCapSeconds: null,
      durationStatusText: "",
      memoryEstimateText: "",
      preflightText: "",
      lastRestedSeconds: 0,
    });
    const saved = await saveMusicConfigOrWarn(next, set, "music.status.defaultsRestoredNotSaved");
    if (saved) {
      set({ statusText, statusTone });
    }
  },

  generate: async () => {
    const { config, numericDrafts, draft, engineAvailable, models } = get();
    if (!engineAvailable) {
      set({
        statusText: t("music.addons.engineMissing"),
        statusTone: "warning",
      });
      return {
        kind: "failed",
        jobId: "",
        error: { code: "engine_failed", detail: t("music.addons.engineMissing") },
        restoreError: null,
      };
    }

    const resolved = resolveNumericDrafts(config.settings, numericDrafts);
    const badNumeric = new Set<MusicFieldErrorKey>(resolved.errors.map((e) => e.field));
    const validation: MusicValidationError[] = [
      ...resolved.errors,
      ...validateMusicInput(resolved.settings, draft).filter((e) => !badNumeric.has(e.field)),
    ];
    if (validation.length > 0) {
      const fieldErrors = Object.fromEntries(
        validation.map((e) => [e.field, formatValidationError(e)]),
      );
      set({
        fieldErrors,
        revealNodeIds: mergeRevealNodeIds(get().revealNodeIds, nodeIdsForValidationErrors(validation)),
        statusText: t("music.status.invalid"),
        statusTone: "warning",
      });
      return { kind: "validation_failed", errors: validation };
    }

    if (!isRequiredModelSetInstalled(models.models, resolved.settings.model)) {
      const missingText = formatMissingModelsStatus(models.models, resolved.settings.model);
      lastMissingStatusText = missingText;
      set({
        statusText: missingText,
        statusTone: "warning",
      });
      return {
        kind: "failed",
        jobId: "",
        error: { code: "model_missing" },
        restoreError: null,
      };
    }

    let effectiveSettings = resolved.settings;
    if (deps.engine.preflightCheck) {
      const pf = await get().checkSong();
      if (!pf) {
        return { kind: "validation_failed", errors: [] };
      }
      if (!pf.ok) {
        set({
          statusText: t("music.preflight.blocked"),
          statusTone: "warning",
        });
        return { kind: "validation_failed", errors: [] };
      }
      if (effectiveSettings.adherenceMode === "score_fidelity" && draft.abc.trim().length > 0) {
        effectiveSettings = {
          ...effectiveSettings,
          endWithScore: true,
          ...(pf.scoreSuggestedCapSeconds ? { seconds: pf.scoreSuggestedCapSeconds } : {}),
        };
      }
    }

    set({
      fieldErrors: {},
      isRunning: true,
      lastRestedSeconds: 0,
      statusText: t("music.status.suspending"),
      statusTone: "running",
      progressText: t("music.status.suspending"),
    });

    const beforeUnfinishedIds = new Set(
      ((await deps.engine.listUnfinished?.().catch(() => [])) ?? []).map((u) => u.id),
    );
    const outcome = await controller.run(effectiveSettings, draft);
    void get().updateRestingDim(false);

    const formatRestoreStatus = (base: string, err: string | null, kind?: import("./chat-suspender").ChatRestoreErrorKind | null): string => {
      if (!err) return base;
      if (kind === "no_room") return t("music.status.restoreNoRoom", { status: base });
      if (kind === "restore_refused") return t("music.status.restoreRefused", { status: base });
      return t("music.status.restoreWarning", { status: base, reason: err });
    };

    if (outcome.kind === "completed") {
      const songs = await deps.songStore.list().catch(() => get().songs);
      const unsavedRecord = await recordUnsavedFromCompletedOutcome(outcome);
      const rested = outcome.restedSeconds ?? 0;
      const completedBase = formatCompletionSummary({
        deviceUsed: outcome.deviceUsed,
        truncated: outcome.truncated,
        endedBy: outcome.endedBy ?? null,
        limitSeconds: outcome.limitSeconds ?? null,
        lengthMode: effectiveSettings.lengthMode,
        restedSeconds: rested,
        fadedSeconds: outcome.fadedSeconds,
        timingSummary: outcome.timingSummary,
      });
      const base = unsavedRecord
        ? unsavedRecord.warning
        : outcome.saveError
          ? t("music.status.songSaveFailed", { status: completedBase, reason: outcome.saveError })
          : completedBase;
      void get().updateRestingDim(false);
      set({
        isRunning: false,
        isHashing: false,
        songs,
        ...(unsavedRecord ? { unsavedSongs: unsavedRecord.nextUnsaved } : {}),
        lastRestedSeconds: rested,
        progressText: "",
        statusTone: outcome.restoreError || outcome.saveError ? "warning" : "success",
        statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "paused") {
      const unfinishedSongs = (await deps.engine.listUnfinished?.().catch(() => [])) ?? [];
      const base = t("music.status.paused");
      set({
        isRunning: false,
        isPausable: false,
        isHashing: false,
        unfinishedSongs,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "idle",
        statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "cancelled") {
      const unfinishedSongs = (await deps.engine.listUnfinished?.().catch(() => [])) ?? [];
      const keptUnfinished = unfinishedSongs.some(
        (u) => u.id === outcome.jobId || !beforeUnfinishedIds.has(u.id),
      );
      const base = keptUnfinished
        ? t("music.status.cancelledKeptUnfinished")
        : t("music.status.cancelled");
      set({
        isRunning: false,
        isHashing: false,
        unfinishedSongs,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "idle",
        statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "suspend_cancelled") {
      set({
        isRunning: false,
        isHashing: false,
        progressText: "",
        statusTone: "idle",
        statusText: t("music.status.hashCancelled"),
      });
    } else if (outcome.kind === "suspend_failed") {
      set({
        isRunning: false,
        isHashing: false,
        progressText: "",
        ...notStartedText(outcome),
      });
    } else if (outcome.kind === "busy") {
      set({
        statusText: t("music.status.busy"),
        statusTone: "warning",
      });
    } else if (outcome.kind === "failed") {
      const base = t("music.status.failed", { reason: formatEngineError(outcome.error, draft) });
      set({
        isRunning: false,
        isHashing: false,
        progressText: "",
        ...(outcome.stopUnconfirmed
          ? stopUnconfirmedPatch()
          : {
              statusTone: "danger" as const,
              statusText: formatRestoreStatus(base, outcome.restoreError, outcome.restoreErrorKind),
            }),
      });
    }

    if (
      outcome.kind !== "busy" &&
      outcome.kind !== "validation_failed" &&
      outcome.kind !== "paused" &&
      !(outcome.kind === "failed" && outcome.stopUnconfirmed) &&
      get().queue.items.length > 0 &&
      !get().queue.held
    ) {
      void get().admitQueueIfReady();
    }

    return outcome;
  },

  pause: async () => {
    if (controller.currentJobId !== null) {
      set({ statusText: t("music.status.cancelling"), statusTone: "running", isPausable: false });
      await controller.pause();
      return;
    }
    if (queueJobId !== null) {
      const targetId = queueJobId;
      set({ statusText: t("music.status.cancelling"), statusTone: "running", isPausable: false });
      if (deps.engine.pause) {
        await deps.engine.pause(targetId);
      } else {
        await deps.engine.cancel(targetId);
      }
    }
  },

  refreshUnfinished: async () => {
    const unfinishedSongs = (await deps.engine.listUnfinished?.().catch(() => [])) ?? [];
    set({ unfinishedSongs });
  },

  resumeUnfinished: async (libraryId) => {
    const { config } = get();
    set({
      fieldErrors: {},
      isRunning: true,
      statusText: t("music.status.suspending"),
      statusTone: "running",
      progressText: t("music.status.suspending"),
    });
    const outcome = await controller.runManagedJob(
      config.settings,
      (jobId) =>
        deps.engine.resume
          ? deps.engine.resume(libraryId, jobId, config.settings.heat)
          : Promise.resolve({ ok: false, jobId, error: { code: "engine_failed" as const, detail: t("music.addons.engineMissing") } }),
      { isResume: true, sourceLibraryId: libraryId },
    );
    void get().updateRestingDim(false);
    const unfinishedSongs = (await deps.engine.listUnfinished?.().catch(() => [])) ?? [];
    const formatRestore = (base: string, err: string | null, kind?: import("./chat-suspender").ChatRestoreErrorKind | null): string => {
      if (!err) return base;
      if (kind === "no_room") return t("music.status.restoreNoRoom", { status: base });
      if (kind === "restore_refused") return t("music.status.restoreRefused", { status: base });
      return t("music.status.restoreWarning", { status: base, reason: err });
    };
    if (outcome.kind === "completed") {
      const songs = await deps.songStore.list().catch(() => get().songs);
      const unsavedRecord = await recordUnsavedFromCompletedOutcome(outcome);
      const base = unsavedRecord
        ? unsavedRecord.warning
        : t("music.status.completed", { device: formatMusicDevice(outcome.deviceUsed) });
      set({
        isRunning: false,
        isPausable: false,
        songs,
        ...(unsavedRecord ? { unsavedSongs: unsavedRecord.nextUnsaved } : {}),
        unfinishedSongs,
        progressText: "",
        statusTone: outcome.restoreError || unsavedRecord ? "warning" : "success",
        statusText: formatRestore(base, outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "paused") {
      set({
        isRunning: false,
        isPausable: false,
        unfinishedSongs,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "idle",
        statusText: formatRestore(t("music.status.paused"), outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "cancelled") {
      set({
        isRunning: false,
        isPausable: false,
        unfinishedSongs,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "idle",
        statusText: formatRestore(t("music.status.cancelled"), outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "failed") {
      set({
        isRunning: false,
        isPausable: false,
        unfinishedSongs,
        progressText: "",
        ...(outcome.stopUnconfirmed
          ? stopUnconfirmedPatch()
          : {
              statusTone: outcome.error.code === "nothing_to_fix" ? ("success" as const) : ("danger" as const),
              statusText: formatRestore(formatEngineError(outcome.error), outcome.restoreError, outcome.restoreErrorKind),
            }),
      });
    } else if (outcome.kind === "suspend_failed") {
      set({ isRunning: false, isPausable: false, unfinishedSongs, progressText: "", ...notStartedText(outcome) });
    } else {
      set({ isRunning: false, isPausable: false, unfinishedSongs, progressText: "" });
    }
    if (
      outcome.kind !== "busy" &&
      outcome.kind !== "paused" &&
      !(outcome.kind === "failed" && outcome.stopUnconfirmed) &&
      get().queue.items.length > 0 &&
      !get().queue.held
    ) {
      void get().admitQueueIfReady();
    }
    return outcome;
  },

  deleteUnfinished: async (libraryId) => {
    await deps.engine.deleteUnfinished?.(libraryId).catch(() => false);
    const unfinishedSongs = (await deps.engine.listUnfinished?.().catch(() => [])) ?? [];
    set({ unfinishedSongs });
  },

  loadFixInfo: async (song) => {
    const libraryId = extractSongLibraryId(song);
    const info: MusicFixAvailability = deps.engine.checkFix
      ? await deps.engine.checkFix(libraryId).catch(() => ({
          canFix: false,
          fixReason: t("music.songs.textsMissing"),
          canNewEnding: false,
          newEndingReason: t("music.songs.textsMissing"),
          faults: [],
        }))
      : {
          canFix: false,
          fixReason: t("music.addons.engineMissing"),
          canNewEnding: false,
          newEndingReason: t("music.addons.engineMissing"),
          faults: [],
        };
    set((s) => ({
      fixInfoBySongId: { ...s.fixInfoBySongId, [song.id]: info },
    }));
    return info;
  },

  fixSong: async (song, newEnding) => {
    const { config, numericDrafts } = get();
    const resolved = resolveNumericDrafts(config.settings, numericDrafts, ["cpuThreads"]);
    if (resolved.errors.length > 0) {
      const prev = get();
      set({
        fieldErrors: {
          ...prev.fieldErrors,
          ...Object.fromEntries(resolved.errors.map((e) => [e.field, formatValidationError(e)])),
        },
        revealNodeIds: mergeRevealNodeIds(prev.revealNodeIds, nodeIdsForValidationErrors(resolved.errors)),
        statusText: t("music.status.invalid"),
        statusTone: "warning",
      });
      return { kind: "validation_failed", errors: resolved.errors };
    }
    const libraryId = extractSongLibraryId(song);
    const nextErrors = { ...get().fieldErrors };
    delete nextErrors.cpuThreads;
    set({
      fieldErrors: nextErrors,
      isRunning: true,
      statusText: t("music.songs.fixStarted"),
      statusTone: "running",
      progressText: t("music.songs.fixStarted"),
    });
    const outcome = await controller.runManagedJob(
      resolved.settings,
      (jobId) =>
        deps.engine.startFix
          ? deps.engine.startFix(
              libraryId,
              newEnding,
              jobId,
              resolved.settings.heat,
              resolved.settings.npuSessions,
              resolved.settings.power,
              resolved.settings.device,
              resolved.settings.cpuThreads,
            )
          : Promise.resolve({ ok: false, jobId, error: { code: "engine_failed" as const, detail: t("music.addons.engineMissing") } }),
      {
        sourceLibraryId: libraryId,
        recordMeta: {
          modelId: song.modelId,
          seed: song.seed,
          steps: song.steps,
          score: song.score,
          guidance: song.guidance,
          styleBytes: song.styleBytes,
          lyricsBytes: song.lyricsBytes,
          abcBytes: song.abcBytes,
        },
      },
    );
    void get().updateRestingDim(false);
    const formatRestore = (base: string, err: string | null, kind?: import("./chat-suspender").ChatRestoreErrorKind | null): string => {
      if (!err) return base;
      if (kind === "no_room") return t("music.status.restoreNoRoom", { status: base });
      if (kind === "restore_refused") return t("music.status.restoreRefused", { status: base });
      return t("music.status.restoreWarning", { status: base, reason: err });
    };
    if (outcome.kind === "completed") {
      const songs = await deps.songStore.list().catch(() => get().songs);
      const unsavedRecord = await recordUnsavedFromCompletedOutcome(outcome);
      const base = unsavedRecord
        ? unsavedRecord.warning
        : t("music.status.completed", { device: formatMusicDevice(outcome.deviceUsed) });
      set({
        isRunning: false,
        isPausable: false,
        songs,
        ...(unsavedRecord ? { unsavedSongs: unsavedRecord.nextUnsaved } : {}),
        progressText: "",
        statusTone: outcome.restoreError || unsavedRecord ? "warning" : "success",
        statusText: formatRestore(base, outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "paused") {
      const unfinishedSongs = (await deps.engine.listUnfinished?.().catch(() => [])) ?? [];
      set({
        isRunning: false,
        isPausable: false,
        unfinishedSongs,
        progressText: "",
        statusTone: outcome.restoreError ? "warning" : "idle",
        statusText: formatRestore(t("music.status.paused"), outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "failed" && outcome.error.code === "nothing_to_fix") {
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        statusTone: "success",
        statusText: formatRestore(t("music.songs.fixNothing"), outcome.restoreError, outcome.restoreErrorKind),
      });
    } else if (outcome.kind === "failed") {
      set({
        isRunning: false,
        isPausable: false,
        progressText: "",
        ...(outcome.stopUnconfirmed
          ? stopUnconfirmedPatch()
          : {
              statusTone: "danger" as const,
              statusText: formatRestore(formatEngineError(outcome.error), outcome.restoreError, outcome.restoreErrorKind),
            }),
      });
    } else if (outcome.kind === "suspend_failed") {
      set({ isRunning: false, isPausable: false, progressText: "", ...notStartedText(outcome) });
    } else {
      set({ isRunning: false, isPausable: false, progressText: "" });
    }
    if (
      outcome.kind !== "busy" &&
      outcome.kind !== "paused" &&
      !(outcome.kind === "failed" && outcome.stopUnconfirmed) &&
      get().queue.items.length > 0 &&
      !get().queue.held
    ) {
      void get().admitQueueIfReady();
    }
    return outcome;
  },

  cancel: async () => {
    if (get().isHashing) {
      set({ statusText: t("music.status.cancelling"), statusTone: "running" });
      deps.suspender.cancelHash?.();
      if (controller.currentJobId !== null) {
        await controller.cancel();
      }
      return;
    }
    if (controller.currentJobId !== null) {
      set({ statusText: t("music.status.cancelling"), statusTone: "running" });
      await controller.cancel();
      return;
    }
    if (queueJobId !== null) {
      const targetId = queueJobId;
      set({ statusText: t("music.status.cancelling"), statusTone: "running" });
      await deps.engine.cancel(targetId);
    }
  },

  refreshModels: async () => {
    const [models, freeBytes] = await Promise.all([
      deps.engine.models.list(),
      deps.engine.models.freeBytes(),
    ]);
    set((s) => ({
      models: { ...s.models, models, freeBytes },
      ...clearMissingStatusIfReady(s, models),
    }));
  },

  downloadModel: async (modelId) => {
    const prevInstalledIds = new Set(
      get().models.models.filter((m) => m.status === "installed").map((m) => m.asset.id),
    );
    pendingTransfer = { kind: "download", modelId, prevInstalledIds, seenActive: false, cancelled: false };
    set((s) => ({
      models: { ...s.models, lastTransfer: null },
      modelsStatusText: t("music.models.downloadStarted", { model: modelId }),
    }));
    const res = await deps.engine.models.download(modelId);
    if (!res.ok) {
      pendingTransfer = null;
      await get().refreshModels();
      set({ modelsStatusText: t("music.models.downloadFailed", { reason: formatEngineError(res.error) }) });
      return;
    }
    await get().refreshModels();
    const snap = get().models;
    if (pendingTransfer && !isTransferActive(snap) && deps.engine.isFake && !deps.engine.subscribeModels) {
      const done = formatTransferFinished(pendingTransfer, snap);
      pendingTransfer = null;
      if (done) set({ modelsStatusText: done });
    } else if (pendingTransfer && !isTransferActive(snap) && snap.lastTransfer?.finished) {
      const done = formatTransferFinished(pendingTransfer, snap);
      pendingTransfer = null;
      if (done) set({ modelsStatusText: done });
    }
  },

  resumeModel: async (modelId) => {
    const prevInstalledIds = new Set(
      get().models.models.filter((m) => m.status === "installed").map((m) => m.asset.id),
    );
    pendingTransfer = { kind: "download", modelId, prevInstalledIds, seenActive: false, cancelled: false };
    set((s) => ({
      models: { ...s.models, lastTransfer: null },
      modelsStatusText: t("music.models.downloadStarted", { model: modelId }),
    }));
    const res = await deps.engine.models.resume(modelId);
    if (!res.ok) {
      pendingTransfer = null;
      await get().refreshModels();
      set({ modelsStatusText: t("music.models.downloadFailed", { reason: formatEngineError(res.error) }) });
      return;
    }
    await get().refreshModels();
    const snap = get().models;
    if (pendingTransfer && !isTransferActive(snap) && deps.engine.isFake && !deps.engine.subscribeModels) {
      const done = formatTransferFinished(pendingTransfer, snap);
      pendingTransfer = null;
      if (done) set({ modelsStatusText: done });
    } else if (pendingTransfer && !isTransferActive(snap) && snap.lastTransfer?.finished) {
      const done = formatTransferFinished(pendingTransfer, snap);
      pendingTransfer = null;
      if (done) set({ modelsStatusText: done });
    }
  },

  verifyModel: async (modelId) => {
    const prevInstalledIds = new Set(
      get().models.models.filter((m) => m.status === "installed").map((m) => m.asset.id),
    );
    pendingTransfer = { kind: "verify", modelId, prevInstalledIds, seenActive: false, cancelled: false };
    set((s) => ({
      models: { ...s.models, lastTransfer: null },
      modelsStatusText: t("music.models.verifyStarted", { model: modelId }),
    }));
    const res = await deps.engine.models.verify(modelId);
    if (!res.ok) {
      pendingTransfer = null;
      await get().refreshModels();
      set({ modelsStatusText: t("music.models.verifyFailed", { reason: formatEngineError(res.error) }) });
      return;
    }
    await get().refreshModels();
    const snap = get().models;
    if (pendingTransfer && !isTransferActive(snap) && deps.engine.isFake && !deps.engine.subscribeModels) {
      const done = formatTransferFinished(pendingTransfer, snap);
      pendingTransfer = null;
      if (done) set({ modelsStatusText: done });
    } else if (pendingTransfer && !isTransferActive(snap) && snap.lastTransfer?.finished) {
      const done = formatTransferFinished(pendingTransfer, snap);
      pendingTransfer = null;
      if (done) set({ modelsStatusText: done });
    }
  },

  importModel: async () => {
    const picked = await deps.filePicker.pickModelFile();
    if (!picked) return;
    const prevInstalledIds = new Set(
      get().models.models.filter((m) => m.status === "installed").map((m) => m.asset.id),
    );
    pendingTransfer = { kind: "import", modelId: null, prevInstalledIds, seenActive: false, cancelled: false };
    set((s) => ({
      models: { ...s.models, lastTransfer: null },
      modelsStatusText: t("music.models.importStarted"),
    }));
    const res = await deps.engine.models.importFile(picked.uri);
    if (!res.ok) {
      pendingTransfer = null;
      await get().refreshModels();
      set({ modelsStatusText: t("music.models.importFailed", { reason: formatEngineError(res.error) }) });
      return;
    }
    if (pendingTransfer && res.modelId) pendingTransfer.modelId = res.modelId;
    await get().refreshModels();
    const snap = get().models;
    if (pendingTransfer && !isTransferActive(snap) && deps.engine.isFake && !deps.engine.subscribeModels) {
      const done = formatTransferFinished(pendingTransfer, snap);
      pendingTransfer = null;
      if (done) set({ modelsStatusText: done });
    } else if (pendingTransfer && !isTransferActive(snap) && snap.lastTransfer?.finished) {
      const done = formatTransferFinished(pendingTransfer, snap);
      pendingTransfer = null;
      if (done) set({ modelsStatusText: done });
    }
  },

  cancelModelTransfer: async () => {
    if (pendingTransfer) pendingTransfer.cancelled = true;
    await deps.engine.models.cancelTransfer();
    await get().refreshModels();
    if (pendingTransfer && !isTransferActive(get().models)) {
      pendingTransfer = null;
      set({ modelsStatusText: t("music.models.transferCancelled") });
    }
  },

  deleteModel: async (modelId) => {
    const res = await deps.engine.models.delete(modelId);
    await get().refreshModels();
    set({
      modelsStatusText: res.ok
        ? t("music.models.deleteDone", { model: modelId })
        : t("music.models.deleteFailed", { reason: formatEngineError(res.error) }),
    });
  },

  refreshSongs: async () => {
    const songs = await deps.songStore.list();
    set({ songs });
  },

  playSong: async (song) => {
    try {
      await deps.player.play(song);
    } catch (err) {
      set({
        songsStatusText: err instanceof Error ? err.message : t("music.songs.playerUnavailable"),
      });
    }
  },

  pausePlayback: async () => {
    await deps.player.pause();
  },

  seekPlayback: async (positionSeconds) => {
    await deps.player.seek(positionSeconds);
  },

  stopPlayback: async () => {
    await deps.player.stop();
  },

  renameSong: async (id, title) => {
    const updated = await deps.songStore.rename(id, title);
    if (!updated) {
      set({ songsStatusText: t("music.songs.renameInvalid") });
      return false;
    }
    const songs = await deps.songStore.list();
    set({ songs, songsStatusText: "" });
    return true;
  },

  openSongAgain: async (song) => {
    const [texts, meta] = await Promise.all([
      deps.songTextStore.get(song.id).catch(() => null),
      deps.engine.getSongRecordMeta?.(extractSongLibraryId(song)).catch(() => null) ?? Promise.resolve(null),
    ]);
    const prev = get().config;
    const restoredLengthMode =
      meta?.ok && typeof meta.automaticLength === "boolean"
        ? meta.automaticLength
          ? "auto"
          : "fixed"
        : prev.settings.lengthMode;
    const settings = parseMusicSettings({
      ...prev.settings,
      model: song.modelId,
      score: song.score,
      lengthMode: restoredLengthMode,
      seed: song.seed,
      steps: song.steps,
      guidance: song.guidance,
      format: song.format,
    });
    const nextConfig: MusicAddonConfig = { ...prev, settings };
    const draft: MusicDraft = texts
      ? { style: texts.style, lyrics: texts.lyrics, abc: texts.abc }
      : { ...EMPTY_MUSIC_DRAFT };
    const numericDrafts = { ...get().numericDrafts };
    delete numericDrafts.seed;
    delete numericDrafts.steps;
    delete numericDrafts.guidance;
    const fieldErrors = { ...get().fieldErrors };
    delete fieldErrors.seed;
    delete fieldErrors.steps;
    delete fieldErrors.guidance;
    set({
      config: nextConfig,
      draft,
      numericDrafts,
      fieldErrors,
      statusText: texts ? t("music.songs.openAgainDone") : t("music.songs.openAgainNoTexts"),
      statusTone: texts ? "success" : "warning",
    });
    await saveMusicConfigOrWarn(nextConfig, set);
    return texts !== null;
  },

  loadSongDetails: async (song) => {
    const libraryId = extractSongLibraryId(song);
    const texts = await deps.songTextStore.get(song.id).catch(() => null);
    if (deps.engine.getSongDetails && !deps.engine.isFake) {
      const nativeDetails = await deps.engine.getSongDetails(libraryId);
      if (nativeDetails.ok) {
        if (nativeDetails.textsMissing && !texts) {
          const note = t("music.songs.textsMissing");
          return {
            ...nativeDetails,
            text: nativeDetails.text ? `${nativeDetails.text}\n\n${note}` : note,
          };
        }
        return nativeDetails;
      }
    }
    const items: Array<{ label: string; value: string }> = [
      { label: "Title", value: song.title },
      { label: "Format", value: song.format },
      { label: "Length", value: formatDuration(song.durationSeconds) },
      { label: "Model", value: song.modelId },
      { label: "Ran on", value: formatMusicDevice(song.deviceUsed) },
      { label: "Flow steps", value: song.steps > 0 ? String(song.steps) : t("music.songs.seedUnknown") },
      { label: "Seed", value: song.seed >= 0 ? String(song.seed) : t("music.songs.seedUnknown") },
      { label: "Mode", value: song.score },
    ];
    if (song.guidance !== null) items.push({ label: "Guidance", value: String(song.guidance) });
    if (song.faultCount > 0) items.push({ label: "Problems found", value: String(song.faultCount) });
    const recordMeta = await deps.engine.getSongRecordMeta?.(libraryId).catch(() => null);
    if (recordMeta?.ok && (recordMeta.endedBy === "model" || recordMeta.endedBy === "score" || recordMeta.endedBy === "limit")) {
      items.push({
        label: t("music.endedBy.label"),
        value: formatEndedByLine(recordMeta.endedBy, null, recordMeta.automaticLength ? "auto" : "fixed"),
      });
    }
    if (texts) {
      if (texts.style.trim()) items.push({ label: "Style (prompt)", value: texts.style.trim() });
      if (texts.lyrics.trim()) items.push({ label: "Lyrics", value: texts.lyrics.trim() });
      if (texts.abc.trim()) items.push({ label: "Score (ABC)", value: texts.abc.trim() });
    }
    const text = items
      .map((item) => (item.value.includes("\n") || item.value.length > 60 ? `\n${item.label}:\n${item.value}\n` : `${item.label}: ${item.value}`))
      .join("\n")
      .trim();
    const textsMissing = texts === null;
    return {
      ok: true,
      text: textsMissing ? `${text}\n\n${t("music.songs.textsMissing")}` : text,
      items,
      hasScore: Boolean(texts?.abc.trim()),
      hasLyrics: Boolean(texts?.lyrics.trim()),
      textsMissing,
      errorMessage: null,
    };
  },

  loadSongLyrics: async (song) => {
    const texts = await deps.songTextStore.get(song.id).catch(() => null);
    if (!texts) {
      return { ok: true, lyrics: null, textsMissing: true, notice: t("music.songs.textsMissing") };
    }
    if (!texts.lyrics.trim()) {
      return { ok: true, lyrics: null, textsMissing: false, notice: t("music.songs.noLyrics") };
    }
    return { ok: true, lyrics: texts.lyrics, textsMissing: false, notice: "" };
  },

  loadSongScore: async (song) => {
    const libraryId = extractSongLibraryId(song);
    const texts = await deps.songTextStore.get(song.id).catch(() => null);
    const inputAbc = texts?.abc.trim() ? texts.abc : null;
    if (deps.engine.getSongScore && !deps.engine.isFake) {
      const res = await deps.engine.getSongScore(libraryId);
      if (res.ok && res.abc) {
        const resolvedInput = res.inputAbc ?? inputAbc;
        const canCompare =
          res.hasOutputScore !== false && Boolean(resolvedInput && resolvedInput !== res.abc);
        return {
          ok: true,
          abc: res.abc,
          inputAbc: canCompare ? resolvedInput : null,
          textsMissing: false,
          notice: "",
        };
      }
      if (res.ok && !res.abc && !inputAbc) {
        return {
          ok: true,
          abc: null,
          inputAbc: null,
          textsMissing: res.textsMissing,
          notice: res.textsMissing ? t("music.songs.textsMissing") : t("music.songs.noScore"),
        };
      }
    }
    if (!texts) {
      return { ok: true, abc: null, inputAbc: null, textsMissing: true, notice: t("music.songs.textsMissing") };
    }
    if (!inputAbc) {
      return { ok: true, abc: null, inputAbc: null, textsMissing: false, notice: t("music.songs.noScore") };
    }
    return { ok: true, abc: inputAbc, inputAbc, textsMissing: false, notice: "" };
  },

  copySongText: async (title, text) => {
    const ok = (await deps.sharer.copyText?.(title, text)) ?? false;
    set({
      songsStatusText: ok ? t("music.songs.copied", { title }) : t("music.songs.copyFailed"),
    });
    return ok;
  },

  shareSongText: async (title, text) => {
    const res = await deps.sharer.shareText?.(title, text);
    if (res && !res.ok && res.reason === "failed") {
      set({ songsStatusText: t("music.songs.shareFailed") });
    }
  },

  copyMelodyOnly: async (abc) => {
    if (!deps.engine.stripChords) {
      set({ songsStatusText: t("music.songs.melodyStripFailed", { reason: t("music.addons.engineMissing") }) });
      return { ok: false, abc: null, errorMessage: t("music.addons.engineMissing") };
    }
    const res = await deps.engine.stripChords(abc);
    if (!res.ok || !res.abc) {
      const reason = res.errorMessage ?? t("music.error.engineFailed");
      set({ songsStatusText: t("music.songs.melodyStripFailed", { reason }) });
      return res;
    }
    const copied = (await deps.sharer.copyText?.(t("music.songs.score"), res.abc)) ?? false;
    if (!copied) {
      const errMsg = t("music.songs.copyFailed");
      set({ songsStatusText: errMsg });
      return { ok: false, abc: res.abc, errorMessage: errMsg };
    }
    set({ songsStatusText: t("music.songs.melodyCopied") });
    return res;
  },

  playScoreMelody: async (song, abc) => {
    if (!deps.engine.renderMelodyMidi) {
      set({ songsStatusText: t("music.songs.playMelodyFailed", { reason: t("music.addons.engineMissing") }) });
      return { ok: false, filePath: null, errorMessage: t("music.addons.engineMissing") };
    }
    const res = await deps.engine.renderMelodyMidi(abc);
    if (!res.ok || !res.filePath) {
      const reason = res.errorMessage ?? t("music.error.engineFailed");
      set({ songsStatusText: t("music.songs.playMelodyFailed", { reason }) });
      return res;
    }
    try {
      await deps.player.play({ ...song, id: `melody:${song.id}`, filePath: res.filePath });
    } catch (err) {
      const reason = err instanceof Error ? err.message : t("music.songs.playerUnavailable");
      set({ songsStatusText: t("music.songs.playMelodyFailed", { reason }) });
      return { ok: false, filePath: null, errorMessage: reason };
    }
    return res;
  },

  compareScoreWithPasted: async (inputAbc, outputAbc) => {
    if (!inputAbc.trim()) {
      return { ok: false, match: false, summary: "", errorMessage: t("music.songs.compareUnavailable") };
    }
    if (!deps.engine.compareScores) {
      return { ok: false, match: false, summary: "", errorMessage: t("music.addons.engineMissing") };
    }
    return deps.engine.compareScores(inputAbc, outputAbc);
  },

  useSongLyricsInCreate: (lyrics) => {
    set((s) => {
      const fieldErrors = { ...s.fieldErrors };
      delete fieldErrors.lyrics;
      return {
        draft: { ...s.draft, lyrics },
        fieldErrors,
        statusText: t("music.songs.lyricsLoaded"),
        statusTone: "success",
      };
    });
  },

  useSongScoreInCreate: (abc) => {
    const s = get();
    const fieldErrors = { ...s.fieldErrors };
    delete fieldErrors.abc;
    const nextScore = resolveScoreModeForAbc(abc, null, s.config.settings.score);
    const scoreChanged = nextScore !== s.config.settings.score;
    const nextConfig: MusicAddonConfig = scoreChanged
      ? { ...s.config, settings: { ...s.config.settings, score: nextScore } }
      : s.config;
    set({
      config: nextConfig,
      draft: { ...s.draft, abc },
      fieldErrors,
      statusText: scoreChanged
        ? t("music.songs.scoreLoadedWithMode", { mode: nextScore })
        : t("music.songs.scoreLoaded"),
      statusTone: "success",
    });
    if (scoreChanged) {
      void saveMusicConfigOrWarn(nextConfig, set);
    }
    void get().refreshScoreSource();
  },

  loadSongTags: async (song) => {
    const libraryId = extractSongLibraryId(song);
    if (deps.engine.getSongTags) {
      try {
        const res = await deps.engine.getSongTags(libraryId);
        if (res.ok && res.tags) {
          return { ok: true, tags: { ...res.tags, title: song.title }, errorMessage: null };
        }
        const reason = res.errorMessage ?? t("music.error.engineFailed");
        set({ songsStatusText: t("music.songs.tagsLoadFailed", { reason }) });
        return { ok: false, tags: null, errorMessage: reason };
      } catch (err) {
        const reason = sanitizeMusicMessage(err instanceof Error ? err.message : String(err));
        set({ songsStatusText: t("music.songs.tagsLoadFailed", { reason }) });
        return { ok: false, tags: null, errorMessage: reason };
      }
    }
    return {
      ok: true,
      tags: {
        title: song.title,
        artist: "",
        album: "",
        albumArtist: "",
        track: "",
        disc: "",
        year: "",
        genre: "",
        composer: "",
        comment: "",
        custom: [],
      },
      errorMessage: null,
    };
  },

  saveSongTags: async (song, tags) => {
    const validationErr = validateCustomSongTags(tags);
    if (validationErr) {
      set({ songsStatusText: t("music.songs.tagsSaveFailed", { reason: validationErr }) });
      return { ok: false, title: null, errorMessage: validationErr };
    }
    const cleanTitle = normalizeSongTitle(tags.title);
    if (!cleanTitle) {
      const msg = t("music.songs.renameInvalid");
      set({ songsStatusText: t("music.songs.tagsSaveFailed", { reason: msg }) });
      return { ok: false, title: null, errorMessage: msg };
    }
    const cleanTags: MusicSongTags = {
      title: cleanTitle,
      artist: tags.artist.trim(),
      album: tags.album.trim(),
      albumArtist: tags.albumArtist.trim(),
      track: tags.track.trim(),
      disc: tags.disc.trim(),
      year: tags.year.trim(),
      genre: tags.genre.trim(),
      composer: tags.composer.trim(),
      comment: tags.comment.trim(),
      custom: tags.custom
        .map((c) => ({ key: c.key.trim(), value: c.value }))
        .filter((c) => c.key.length > 0),
    };
    const libraryId = extractSongLibraryId(song);
    if (deps.engine.retagSong) {
      const res = await deps.engine.retagSong(libraryId, cleanTags);
      if (!res.ok) {
        const reason = res.errorMessage ?? t("music.error.engineFailed");
        set({ songsStatusText: t("music.songs.tagsSaveFailed", { reason }) });
        return res;
      }
    }
    const renamed = await deps.songStore.rename(song.id, cleanTitle).catch(() => null);
    if (!renamed) {
      const msg = t("music.songs.tagsSavedListFailed");
      set({ songsStatusText: msg });
      return { ok: false, title: null, errorMessage: msg };
    }
    const songs = await deps.songStore.list();
    set({ songs, songsStatusText: t("music.songs.tagsSaved") });
    return { ok: true, title: renamed.title, errorMessage: null };
  },

  shareSong: async (song) => {
    const res = await deps.sharer.share(song);
    set({
      songsStatusText: res.ok
        ? t("music.songs.shareOk")
        : res.reason === "unavailable"
          ? t("music.songs.shareUnavailable")
          : res.reason === "failed"
            ? t("music.songs.shareFailed")
            : "",
    });
  },

  saveSong: async (song) => {
    const res = await deps.sharer.save(song);
    set({
      songsStatusText: res.ok
        ? t("music.songs.saveOk")
        : res.reason === "failed"
          ? t("music.songs.saveFailed")
          : "",
    });
  },

  deleteSong: async (id) => {
    if (get().playback.songId === id) {
      await deps.player.stop();
    }
    const song = get().songs.find((s) => s.id === id) ?? null;
    const libraryId = song ? extractSongLibraryId(song) : id;
    await deps.engine.deleteSong?.(libraryId).catch(() => false);
    await deps.songStore.remove(id);
    await deps.songTextStore.remove(id).catch(() => false);
    const songs = await deps.songStore.list();
    set({ songs, songsStatusText: "" });
  },

  refreshQueue: async () => {
    await pollQueuedJobCompletion();
    const queue = (await deps.engine.getQueueState?.().catch(() => EMPTY_QUEUE)) ?? EMPTY_QUEUE;
    set({ queue });
    return queue;
  },

  retryStopAndRelease: async (opts) => {
    const res = await controller.retryStopAndRelease(opts);
    if (!res.stopped) {
      set(stopUnconfirmedPatch());
      return false;
    }
    clearStopRetryTimer();
    set({
      stopUnconfirmed: false,
      isRunning: false,
      isPausable: false,
      progressText: "",
      statusTone: res.restoreError ? "warning" : "idle",
      statusText: formatRestoreStatus(t("music.status.idle"), res.restoreError, res.restoreErrorKind),
    });
    if (get().queue.items.length > 0 && !get().queue.held) {
      void get().admitQueueIfReady();
    }
    return true;
  },

  addToQueue: async () => {
    const { config, numericDrafts, draft } = get();
    const resolved = resolveNumericDrafts(config.settings, numericDrafts);
    const badNumeric = new Set<MusicFieldErrorKey>(resolved.errors.map((e) => e.field));
    const validation: MusicValidationError[] = [
      ...resolved.errors,
      ...validateMusicInput(resolved.settings, draft).filter((e) => !badNumeric.has(e.field)),
    ];
    if (validation.length > 0) {
      const fieldErrors = Object.fromEntries(
        validation.map((e) => [e.field, formatValidationError(e)]),
      );
      set({
        fieldErrors,
        revealNodeIds: mergeRevealNodeIds(get().revealNodeIds, nodeIdsForValidationErrors(validation)),
        statusText: t("music.status.invalid"),
        statusTone: "warning",
      });
      return false;
    }
    if (!deps.engine.enqueue) {
      set({ statusText: t("music.queue.addFailed", { reason: t("music.addons.engineMissing") }), statusTone: "warning" });
      return false;
    }
    const req = buildMusicJobRequest(`q-${Date.now()}`, resolved.settings, draft);
    const res = await deps.engine.enqueue(req);
    if (!res.ok) {
      set({ statusText: t("music.queue.addFailed", { reason: res.errorMessage ?? t("music.error.engineFailed") }), statusTone: "warning" });
      return false;
    }
    if (res.id) {
      await saveJobKeepTextsChoice(res.id, resolved.settings.keepSongTexts);
      if (resolved.settings.keepSongTexts) {
        await deps.songTextStore
          .save(res.id, {
            style: req.style,
            lyrics: req.lyrics,
            abc: req.abc ?? "",
          })
          .catch(() => undefined);
      }
    }
    const queue = await get().refreshQueue();
    set({ statusText: t("music.queue.added"), statusTone: "success" });
    if (!queue.held && queue.cool && !get().isRunning && controller.currentJobId === null) {
      void get().admitQueueIfReady();
    }
    return true;
  },

  queueFix: async (song, newEnding) => {
    const { config, numericDrafts } = get();
    const resolved = resolveNumericDrafts(config.settings, numericDrafts, ["cpuThreads"]);
    if (resolved.errors.length > 0) {
      const prev = get();
      set({
        fieldErrors: {
          ...prev.fieldErrors,
          ...Object.fromEntries(resolved.errors.map((e) => [e.field, formatValidationError(e)])),
        },
        revealNodeIds: mergeRevealNodeIds(prev.revealNodeIds, nodeIdsForValidationErrors(resolved.errors)),
        statusText: t("music.status.invalid"),
        statusTone: "warning",
      });
      return false;
    }
    if (!deps.engine.enqueueFix) {
      set({ statusText: t("music.queue.addFailed", { reason: t("music.addons.engineMissing") }), statusTone: "warning" });
      return false;
    }
    const libraryId = extractSongLibraryId(song);
    const res = await deps.engine.enqueueFix(
      libraryId,
      newEnding,
      resolved.settings.heat,
      resolved.settings.npuSessions,
      resolved.settings.power,
      resolved.settings.device,
      resolved.settings.cpuThreads,
    );
    if (!res.ok) {
      set({ statusText: t("music.queue.addFailed", { reason: res.errorMessage ?? t("music.error.engineFailed") }), statusTone: "warning" });
      return false;
    }
    if (res.id) {
      await saveJobKeepTextsChoice(res.id, config.settings.keepSongTexts);
      if (config.settings.keepSongTexts) {
        const parentTexts = await deps.songTextStore.get(song.id).catch(() => null);
        if (parentTexts) {
          await deps.songTextStore.save(res.id, parentTexts).catch(() => undefined);
        }
      }
    }
    const queue = await get().refreshQueue();
    set({
      statusText: newEnding ? t("music.queue.newEndingQueued") : t("music.queue.fixQueued"),
      statusTone: "success",
    });
    if (!queue.held && queue.cool && !get().isRunning && controller.currentJobId === null) {
      void get().admitQueueIfReady();
    }
    return true;
  },

  removeFromQueue: async (id) => {
    let ok = false;
    let reason: string | null = null;
    try {
      if (deps.engine.removeQueuedDetailed) {
        const res = await deps.engine.removeQueuedDetailed(id);
        ok = res.ok;
        reason = res.reason ?? null;
      } else if (deps.engine.removeQueued) {
        ok = await deps.engine.removeQueued(id);
      }
    } catch {
      ok = false;
      reason = "failed";
    }
    if (!ok) {
      const alreadyStarted = reason === "already_started" || (queueJobId === id && get().isRunning);
      set({
        statusText: alreadyStarted
          ? t("music.queue.removeAlreadyStarted")
          : t("music.queue.removeFailed"),
        statusTone: "warning",
      });
      await get().refreshQueue();
      return;
    }
    pendingQueuedMeta.delete(id);
    await deps.songTextStore.remove(id).catch(() => false);
    await deleteJobKeepTextsChoice(id);
    await get().refreshQueue();
  },

  holdQueue: async (hold) => {
    if (!hold) resetQueueRefusalBackoff();
    await enqueueQueueAction(async () => {
      await pollQueuedJobCompletion({ alreadyLocked: true });
      await deps.engine.holdQueue?.(hold).catch(() => undefined);
      const queue = (await deps.engine.getQueueState?.().catch(() => EMPTY_QUEUE)) ?? EMPTY_QUEUE;
      set({ queue });
      if (
        hold &&
        queueToken !== null &&
        queueJobId === null &&
        pendingFinishedQueueJobId === null &&
        !get().isRunning
      ) {
        await restoreQueueChatUnlocked(null, t("music.status.idle"));
      } else if (!hold && queue.items.length > 0 && queue.cool && !get().isRunning) {
        await admitQueueIfReadyUnlocked(get);
      }
    });
  },

  startQueuedNow: async (id) => get().admitQueueIfReady(id),

  admitQueueIfReady: (nowId) => enqueueQueueAction(() => admitQueueIfReadyUnlocked(get, nowId)),

  retryUnsavedSongs: async () => {
    const current = get().unsavedSongs;
    if (current.length === 0) return;
    const remaining: PendingUnsavedSong[] = [];
    for (const entry of current) {
      let jobResult: MusicJobResult | null = null;
      if (entry.resultMissing || !entry.filePath) {
        jobResult = await deps.engine.result(entry.jobId).catch(() => null);
        if (!jobResult) {
          remaining.push({ ...entry, saveError: t("music.songs.resultReadFailed") });
          continue;
        }
      } else {
        jobResult = {
          jobId: entry.jobId,
          libraryId: entry.libraryId,
          filePath: entry.filePath,
          format: entry.format,
          durationSeconds: entry.durationSeconds,
          sizeBytes: entry.sizeBytes,
          deviceUsed: entry.deviceUsed,
          faults: entry.faults,
        };
      }
      let texts: MusicSongTexts | null = null;
      let textsReadFailed = false;
      if (entry.keepSongTexts) {
        try {
          texts = await deps.songTextStore.get(entry.jobId);
        } catch {
          textsReadFailed = true;
        }
      }
      const resolvedMeta = entry.resultMissing
        ? await resolveCompletedSongMeta(
            deps.engine,
            jobResult.libraryId ?? entry.jobId,
            null,
            texts,
          )
        : entry;
      const persisted = await persistCompletedSongRecord(
        {
          songStore: deps.songStore,
          songTextStore: deps.songTextStore,
          engine: deps.engine,
          logger: deps.logger,
        },
        {
          jobId: entry.jobId,
          result: jobResult,
          createdAt: entry.createdAt,
          modelId: resolvedMeta.modelId,
          seed: resolvedMeta.seed,
          steps: resolvedMeta.steps,
          score: resolvedMeta.score,
          guidance: resolvedMeta.guidance,
          styleBytes: resolvedMeta.styleBytes,
          lyricsBytes: resolvedMeta.lyricsBytes,
          abcBytes: resolvedMeta.abcBytes,
          keepSongTexts: entry.keepSongTexts && !textsReadFailed,
          scrubOnDisk: entry.scrubOnDisk,
          texts,
        },
      );
      if (persisted.saveError) {
        remaining.push({
          ...entry,
          libraryId: jobResult.libraryId ?? entry.libraryId,
          filePath: jobResult.filePath,
          format: jobResult.format,
          durationSeconds: jobResult.durationSeconds,
          sizeBytes: jobResult.sizeBytes,
          deviceUsed: jobResult.deviceUsed,
          faults: jobResult.faults,
          resultMissing: false,
          saveError: persisted.saveError,
        });
      } else {
        await deleteJobKeepTextsChoice(entry.jobId);
      }
    }
    const listSaved = await saveUnsavedSongs(remaining);
    const songs = await deps.songStore.list().catch(() => get().songs);
    set({
      songs,
      unsavedSongs: remaining,
      ...(remaining.length === 0
        ? {
            statusText: listSaved
              ? t("music.songs.unsavedRetryDone")
              : `${t("music.songs.unsavedRetryDone")} ${t("music.songs.unsavedNotPersisted")}`,
            statusTone: listSaved ? ("success" as const) : ("warning" as const),
          }
        : {
            statusText: formatUnsavedWarning(remaining.length, remaining[0].saveError, listSaved),
            statusTone: "warning" as const,
          }),
    });
  },

  deleteAllSongTexts: async () => {
    const removed = await deps.songTextStore.clearAll();
    await deps.engine.scrubAllSongTexts?.().catch(() => 0);
    const [unfinishedSongs, queue] = await Promise.all([
      deps.engine.listUnfinished?.().catch(() => []) ?? Promise.resolve([]),
      deps.engine.getQueueState?.().catch(() => EMPTY_QUEUE) ?? Promise.resolve(EMPTY_QUEUE),
    ]);
    set({
      unfinishedSongs,
      queue,
      statusText: t("music.status.textsDeleted", { count: removed }),
      statusTone: "success",
    });
    return removed;
  },
}));
