// Coordinates a song generation around chat engine suspend/restore (brief 042 §5).
// Order: validate -> suspend chat -> start engine -> wait for terminal state -> fetch result -> ALWAYS restore chat.

import { AppState } from "react-native";
import {
  ChatRestoreError,
  HashCancelledError,
  type ChatEngineSuspender,
  type ChatRestoreErrorKind,
  type ChatSuspendToken,
} from "./chat-suspender";
import type { ModelHashProgress } from "../bigmoe/model-hash";
import { acquireNpuOwner, releaseNpuOwner } from "../engine-modules/npu-guard";
import { t } from "../strings";
import type { MusicEngine, MusicEngineError, MusicEngineState, MusicJobResult } from "./engine";
import {
  noopMusicLogger,
  safeMusicJobSummary,
  sanitizeMusicLogFields,
  sanitizeMusicMessage,
  summarizeMusicContent,
  type MusicLogger,
} from "./privacy";
import { defaultSongTitle, extractSongLibraryId, type MusicSongStore } from "./songs";
import type { MusicSongTextStore } from "./song-texts";
import {
  buildMusicJobRequest,
  MUSIC_BACKBONE_IDS,
  validateMusicInput,
  type MusicBackboneId,
  type MusicDraft,
  type MusicScoreMode,
  type MusicSettings,
  type MusicSongRecord,
  type MusicSongTexts,
  type MusicValidationError,
} from "./types";

export interface PersistSongInput {
  jobId: string;
  result: MusicJobResult;
  createdAt: number;
  modelId: MusicBackboneId;
  seed: number;
  steps: number;
  score: MusicScoreMode;
  guidance: number | null;
  styleBytes: number;
  lyricsBytes: number;
  abcBytes: number;
  /** When `true` and `texts` is provided, save into `songTextStore`. When `false`, scrub disk unless `scrubOnDisk` is explicitly set. */
  keepSongTexts: boolean;
  /** Explicit override for disk text scrubbing. When `false`, never scrub even if `texts` could not be read/saved. */
  scrubOnDisk?: boolean;
  texts?: MusicSongTexts | null;
  /** Draft used only to redact any error messages logged/returned. */
  redactDraft?: MusicDraft;
}

export interface PersistSongDeps {
  songStore: MusicSongStore;
  songTextStore?: MusicSongTextStore;
  engine: Pick<MusicEngine, "scrubSongTexts">;
  logger?: MusicLogger;
}

/**
 * Shared song-record persistence for Create, Fix/Resume, and Queued songs (Brief 079 D2.4).
 * Always names songs with the phone's local date/time (`defaultSongTitle(createdAt)`).
 */
export async function persistCompletedSongRecord(
  deps: PersistSongDeps,
  input: PersistSongInput,
): Promise<{ song: MusicSongRecord; saveError: string | null }> {
  const logger = deps.logger ?? noopMusicLogger;
  const song: MusicSongRecord = {
    id: input.jobId,
    title: defaultSongTitle(input.createdAt),
    filePath: input.result.filePath,
    format: input.result.format,
    durationSeconds: input.result.durationSeconds,
    sizeBytes: input.result.sizeBytes,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    deviceUsed: input.result.deviceUsed,
    modelId: input.modelId,
    seed: input.seed,
    steps: input.steps,
    score: input.score,
    guidance: input.guidance,
    faultCount: input.result.faults.length,
    styleBytes: input.styleBytes,
    lyricsBytes: input.lyricsBytes,
    abcBytes: input.abcBytes,
  };
  let saveError: string | null = null;
  try {
    await deps.songStore.save(song);
  } catch (saveErr) {
    saveError = sanitizeMusicMessage(
      saveErr instanceof Error ? saveErr.message : String(saveErr),
      input.redactDraft,
    );
    logger({
      level: "error",
      event: "music.song_save_failed",
      fields: sanitizeMusicLogFields({ jobId: input.jobId, detail: saveError }, input.redactDraft),
    });
  }
  const shouldScrubOnDisk = input.scrubOnDisk ?? !input.keepSongTexts;
  if (!saveError && input.keepSongTexts && input.texts && deps.songTextStore) {
    try {
      await deps.songTextStore.save(input.jobId, input.texts);
    } catch (textErr) {
      logger({
        level: "warn",
        event: "music.song_texts_save_failed",
        fields: sanitizeMusicLogFields(
          {
            jobId: input.jobId,
            detail: textErr instanceof Error ? textErr.message : String(textErr),
          },
          input.redactDraft,
        ),
      });
    }
  } else if (shouldScrubOnDisk) {
    const libraryId = input.result.libraryId ?? extractSongLibraryId(song);
    await deps.engine.scrubSongTexts?.(libraryId).catch(() => false);
  }
  return { song, saveError };
}

export interface MusicUnsavedMeta {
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
}

export type MusicRunOutcome =
  | {
      kind: "completed";
      jobId: string;
      song: MusicSongRecord;
      deviceUsed: "npu" | "cpu";
      truncated?: boolean;
      endedBy?: import("./engine").MusicEndedBy | null;
      limitSeconds?: number | null;
      restedSeconds?: number;
      fadedSeconds?: number;
      scoreGenerated?: boolean;
      timingSummary?: string;
      transcriptionScore?: string | null;
      saveError?: string | null;
      unsavedMeta?: MusicUnsavedMeta;
      restoreError: string | null;
      restoreErrorKind?: ChatRestoreErrorKind | null;
    }
  | {
      kind: "cancelled";
      jobId: string;
      restoreError: string | null;
      restoreErrorKind?: ChatRestoreErrorKind | null;
    }
  | {
      kind: "paused";
      jobId: string;
      restoreError: string | null;
      restoreErrorKind?: ChatRestoreErrorKind | null;
    }
  | {
      kind: "validation_failed";
      errors: MusicValidationError[];
    }
  | {
      kind: "busy";
    }
  | {
      kind: "suspend_failed";
      jobId: string;
      error: string;
      /** Something else uses the NPU, and `error` is the whole sentence: the chat was not touched. */
      npuTaken?: boolean;
    }
  | {
      kind: "suspend_cancelled";
      jobId: string;
    }
  | {
      kind: "failed";
      jobId: string;
      error: MusicEngineError;
      stopUnconfirmed?: boolean;
      restoreError: string | null;
      restoreErrorKind?: ChatRestoreErrorKind | null;
    };

export interface MusicControllerDeps {
  engine: MusicEngine;
  suspender: ChatEngineSuspender;
  songStore: MusicSongStore;
  /** Optional separate on-device-only store for style, lyrics, and ABC. */
  songTextStore?: MusicSongTextStore;
  logger?: MusicLogger;
  nextJobId?: () => string;
  now?: () => number;
  pollIntervalMs?: number;
  /** Slow safety poll interval (ms) used even when `engine.subscribe` exists. Default: 2000. */
  fallbackPollIntervalMs?: number;
  /** Consecutive `engine.state()` rejections tolerated before aborting. Default: 5. */
  maxConsecutivePollFailures?: number;
  /** Maximum time (ms) to wait while confirming the engine stopped after an error/cancel. Default: 5000. */
  stopConfirmTimeoutMs?: number;
  /** Optional persistence hook so an OS kill during a song can restore the chat on next launch. */
  onSongStart?: (
    jobId: string,
    token: ChatSuspendToken,
    startedAt: number,
    outputDirsBeforeStart?: string[] | null,
  ) => Promise<void>;
  /** Updates the persisted marker to `"finished"` as soon as the engine reports success (before DB save). */
  onSongFinished?: (jobId: string, token: ChatSuspendToken, startedAt: number) => Promise<void>;
  onSongSettled?: (jobId: string) => Promise<void>;
  /** Called in one place whenever restoring the chat after any song fails with `no_room`. */
  onRestoreNoRoom?: () => void;
  onHashProgress?: (progress: ModelHashProgress) => void;
  onHashDone?: () => void;
}

const TERMINAL: ReadonlySet<MusicEngineState["status"]> = new Set([
  "paused",
  "completed",
  "cancelled",
  "failed",
]);

const DEFAULT_FALLBACK_POLL_INTERVAL_MS = 2000;
const DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES = 5;

function waitForTerminalState(
  engine: MusicEngine,
  jobId: string,
  pollIntervalMs: number,
  fallbackPollIntervalMs: number,
  maxConsecutiveFailures: number,
): Promise<MusicEngineState> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let inFlight = false;
    let consecutiveFailures = 0;
    let unsub: (() => void) | undefined;
    let appStateSub: { remove?: () => void } | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      unsub?.();
      appStateSub?.remove?.();
      if (timer) clearInterval(timer);
    };

    const finish = (state: MusicEngineState) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(state);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const inspect = (state: MusicEngineState) => {
      if (state.jobId === jobId && TERMINAL.has(state.status)) {
        finish(state);
      }
    };

    if (engine.subscribe) {
      unsub = engine.subscribe(inspect);
    }

    const poll = () => {
      if (settled || inFlight) return;
      inFlight = true;
      engine
        .state(jobId)
        .then((st) => {
          inFlight = false;
          consecutiveFailures = 0;
          inspect(st);
        })
        .catch((err) => {
          inFlight = false;
          consecutiveFailures += 1;
          if (consecutiveFailures >= maxConsecutiveFailures) {
            fail(err);
          }
        });
    };

    if (typeof AppState?.addEventListener === "function") {
      try {
        appStateSub = AppState.addEventListener("change", (next) => {
          if (next === "active") poll();
        });
      } catch {
        // Ignore in headless environments without AppState support.
      }
    }

    poll();
    if (!settled) {
      const interval = engine.subscribe ? fallbackPollIntervalMs : pollIntervalMs;
      timer = setInterval(poll, Math.max(10, interval));
    }
  });
}

export interface CompletedSongMetaInput {
  modelId?: MusicBackboneId | string | null;
  seed?: number | null;
  steps?: number | null;
  score?: MusicScoreMode | string | null;
  guidance?: number | null;
  styleBytes?: number | null;
  lyricsBytes?: number | null;
  abcBytes?: number | null;
}

/**
 * Resolves metadata for a finished Fix/Continue/Queued song strictly from the song's own record
 * or parent metadata (brief 086 Q7). Unknown values stay unknown (`seed: -1`, `steps: 0`,
 * `guidance: null`) and never fall back to today's live Create settings.
 */
export async function resolveCompletedSongMeta(
  engine: Pick<MusicEngine, "getSongRecordMeta">,
  libraryId: string | null | undefined,
  fallbackMeta?: CompletedSongMetaInput | null,
  savedTexts?: MusicSongTexts | null,
): Promise<{
  modelId: MusicBackboneId;
  seed: number;
  steps: number;
  score: MusicScoreMode;
  guidance: number | null;
  styleBytes: number;
  lyricsBytes: number;
  abcBytes: number;
}> {
  const libMeta =
    libraryId && engine.getSongRecordMeta
      ? await engine.getSongRecordMeta(libraryId).catch(() => null)
      : null;
  const rawModel =
    fallbackMeta?.modelId ?? (libMeta?.ok ? libMeta.modelId : null) ?? "yue2-3b-q5_k_m";
  const modelId: MusicBackboneId = MUSIC_BACKBONE_IDS.includes(rawModel as MusicBackboneId)
    ? (rawModel as MusicBackboneId)
    : "yue2-3b-q5_k_m";
  const rawScore = fallbackMeta?.score ?? (libMeta?.ok ? libMeta.score : null);
  const score: MusicScoreMode =
    rawScore === "full" || rawScore === "melody" || rawScore === "off" ? rawScore : "full";
  const seed =
    typeof fallbackMeta?.seed === "number" && fallbackMeta.seed >= 0
      ? fallbackMeta.seed
      : libMeta?.ok && typeof libMeta.seed === "number" && libMeta.seed >= 0
        ? libMeta.seed
        : -1;
  const steps =
    typeof fallbackMeta?.steps === "number" && fallbackMeta.steps > 0
      ? fallbackMeta.steps
      : libMeta?.ok && typeof libMeta.steps === "number" && libMeta.steps > 0
        ? libMeta.steps
        : 0;
  const guidance =
    fallbackMeta && Object.prototype.hasOwnProperty.call(fallbackMeta, "guidance")
      ? (fallbackMeta.guidance ?? null)
      : libMeta?.ok
        ? (libMeta.guidance ?? null)
        : null;
  const styleBytes =
    typeof fallbackMeta?.styleBytes === "number"
      ? fallbackMeta.styleBytes
      : libMeta?.ok && typeof libMeta.styleBytes === "number"
        ? libMeta.styleBytes
        : savedTexts
          ? new TextEncoder().encode(savedTexts.style).length
          : 0;
  const lyricsBytes =
    typeof fallbackMeta?.lyricsBytes === "number"
      ? fallbackMeta.lyricsBytes
      : libMeta?.ok && typeof libMeta.lyricsBytes === "number"
        ? libMeta.lyricsBytes
        : savedTexts
          ? new TextEncoder().encode(savedTexts.lyrics).length
          : 0;
  const abcBytes =
    typeof fallbackMeta?.abcBytes === "number"
      ? fallbackMeta.abcBytes
      : libMeta?.ok && typeof libMeta.abcBytes === "number"
        ? libMeta.abcBytes
        : savedTexts
          ? new TextEncoder().encode(savedTexts.abc).length
          : 0;
  return { modelId, seed, steps, score, guidance, styleBytes, lyricsBytes, abcBytes };
}

/** The claim for one job, or the outcome that says who has the NPU. */
function claimNpu(jobId: string): MusicRunOutcome | null {
  const claim = acquireNpuOwner("music", jobId);
  if (claim.ok) return null;
  const error = t(claim.owner.kind === "image" ? "music.error.imageRunning" : "music.status.busy");
  return { kind: "suspend_failed", jobId, error, npuTaken: true };
}

export class MusicController {
  private readonly engine: MusicEngine;
  private readonly suspender: ChatEngineSuspender;
  private readonly songStore: MusicSongStore;
  private readonly songTextStore?: MusicSongTextStore;
  private readonly logger: MusicLogger;
  private readonly nextJobId: () => string;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly fallbackPollIntervalMs: number;
  private readonly maxConsecutivePollFailures: number;
  private readonly stopConfirmTimeoutMs: number;
  private readonly onSongStart?: MusicControllerDeps["onSongStart"];
  private readonly onSongFinished?: MusicControllerDeps["onSongFinished"];
  private readonly onSongSettled?: MusicControllerDeps["onSongSettled"];
  private readonly onRestoreNoRoom?: MusicControllerDeps["onRestoreNoRoom"];
  private readonly onHashProgress?: MusicControllerDeps["onHashProgress"];
  private readonly onHashDone?: MusicControllerDeps["onHashDone"];
  private activeJobId: string | null = null;
  private cancelRequested = false;
  private pauseRequested = false;
  private pendingStop: { jobId: string; token: ChatSuspendToken; draft?: MusicDraft } | null = null;
  private retryingStop: Promise<{
    stopped: boolean;
    restoreError: string | null;
    restoreErrorKind: ChatRestoreErrorKind | null;
  }> | null = null;
  private seq = 1;

  constructor(deps: MusicControllerDeps) {
    this.engine = deps.engine;
    this.suspender = deps.suspender;
    this.songStore = deps.songStore;
    this.songTextStore = deps.songTextStore;
    this.logger = deps.logger ?? noopMusicLogger;
    this.nextJobId = deps.nextJobId ?? (() => `song-${Date.now()}-${this.seq++}`);
    this.now = deps.now ?? (() => Date.now());
    this.pollIntervalMs = deps.pollIntervalMs ?? 50;
    this.fallbackPollIntervalMs = deps.fallbackPollIntervalMs ?? DEFAULT_FALLBACK_POLL_INTERVAL_MS;
    this.maxConsecutivePollFailures = deps.maxConsecutivePollFailures ?? DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES;
    this.stopConfirmTimeoutMs = deps.stopConfirmTimeoutMs ?? 5000;
    this.onSongStart = deps.onSongStart;
    this.onSongFinished = deps.onSongFinished;
    this.onSongSettled = deps.onSongSettled;
    this.onRestoreNoRoom = deps.onRestoreNoRoom;
    this.onHashProgress = deps.onHashProgress;
    this.onHashDone = deps.onHashDone;
  }

  get currentJobId(): string | null {
    return this.activeJobId;
  }

  get hasPendingStop(): boolean {
    return this.pendingStop !== null;
  }

  get pendingStopJobId(): string | null {
    return this.pendingStop?.jobId ?? null;
  }

  /**
   * One shared stop-confirmation loop for every kind of song (Create, Fix, New ending, Continue,
   * Speed test, Transcription). Retries failed state reads until the deadline; if still unproven,
   * asks `stopEngineProcess()` when offered, and never deletes any file on disk.
   */
  private async confirmEngineStopped(
    jobId: string,
    opts?: { sendCancel?: boolean },
  ): Promise<"stopped" | "completed" | "unconfirmed"> {
    if (opts?.sendCancel !== false) {
      await this.engine.cancel(jobId).catch(() => undefined);
    }
    const deadline = this.now() + Math.max(0, this.stopConfirmTimeoutMs);
    const stepMs = Math.max(5, Math.min(this.pollIntervalMs, 100));
    do {
      try {
        const st = await this.engine.state(jobId);
        if (st.jobId === jobId && TERMINAL.has(st.status)) {
          return st.status === "completed" ? "completed" : "stopped";
        }
        if (st.status === "idle") {
          return "stopped";
        }
      } catch {
        // Transient read failure during stop check: keep retrying until deadline.
      }
      if (this.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, stepMs));
    } while (this.now() < deadline);

    if (this.engine.stopEngineProcess) {
      const killed = await this.engine.stopEngineProcess().catch(() => false);
      if (killed) {
        try {
          const st = await this.engine.state(jobId);
          if (st.status === "idle" || (st.jobId === jobId && TERMINAL.has(st.status))) {
            return st.status === "completed" ? "completed" : "stopped";
          }
        } catch {
          return "stopped";
        }
      }
    }
    return "unconfirmed";
  }

  private async restoreChatAndSettle(
    jobId: string,
    token: ChatSuspendToken,
    draft?: MusicDraft,
  ): Promise<{ restoreError: string | null; restoreErrorKind: ChatRestoreErrorKind | null }> {
    let restoreError: string | null = null;
    let restoreErrorKind: ChatRestoreErrorKind | null = null;
    try {
      await this.suspender.restore(token);
      this.logger({
        level: "info",
        event: "music.chat_restored",
        fields: { jobId },
      });
    } catch (err) {
      restoreError = sanitizeMusicMessage(err instanceof Error ? err.message : String(err), draft);
      restoreErrorKind = err instanceof ChatRestoreError ? err.kind : null;
      this.logger({
        level: "error",
        event: "music.chat_restore_failed",
        fields: { jobId, detail: restoreError },
      });
    }
    if (restoreErrorKind === "no_room") {
      this.onRestoreNoRoom?.();
    } else {
      await this.onSongSettled?.(jobId).catch(() => undefined);
    }
    return { restoreError, restoreErrorKind };
  }

  /** Retries confirming that a previously unconfirmed job stopped; releases chat & NPU once proven. */
  async retryStopAndRelease(opts?: {
    sendCancel?: boolean;
    singleCheck?: boolean;
  }): Promise<{
    stopped: boolean;
    restoreError: string | null;
    restoreErrorKind: ChatRestoreErrorKind | null;
  }> {
    if (this.retryingStop) return this.retryingStop;
    const pending = this.pendingStop;
    if (!pending) return { stopped: true, restoreError: null, restoreErrorKind: null };

    const run = async (): Promise<{
      stopped: boolean;
      restoreError: string | null;
      restoreErrorKind: ChatRestoreErrorKind | null;
    }> => {
      let status: "stopped" | "completed" | "unconfirmed" = "unconfirmed";
      if (opts?.singleCheck) {
        if (opts.sendCancel) {
          await this.engine.cancel(pending.jobId).catch(() => undefined);
        }
        try {
          const st = await this.engine.state(pending.jobId);
          if (st.jobId === pending.jobId && TERMINAL.has(st.status)) {
            status = st.status === "completed" ? "completed" : "stopped";
          } else if (st.status === "idle") {
            status = "stopped";
          }
        } catch {
          status = "unconfirmed";
        }
      } else {
        status = await this.confirmEngineStopped(pending.jobId, {
          sendCancel: opts?.sendCancel ?? false,
        });
      }
      if (status === "unconfirmed") {
        return { stopped: false, restoreError: null, restoreErrorKind: null };
      }
      this.pendingStop = null;
      const restored = await this.restoreChatAndSettle(pending.jobId, pending.token, pending.draft);
      releaseNpuOwner("music", pending.jobId);
      return { stopped: true, ...restored };
    };

    const p = run().finally(() => {
      if (this.retryingStop === p) this.retryingStop = null;
    });
    this.retryingStop = p;
    return p;
  }

  async run(settings: MusicSettings, draft: MusicDraft): Promise<MusicRunOutcome> {
    if (this.activeJobId !== null) {
      return { kind: "busy" };
    }

    const errors = validateMusicInput(settings, draft);
    if (errors.length > 0) {
      this.logger({
        level: "warn",
        event: "music.validation_failed",
        fields: sanitizeMusicLogFields({ count: errors.length }, draft),
      });
      return { kind: "validation_failed", errors };
    }

    const jobId = this.nextJobId();
    const request = buildMusicJobRequest(jobId, settings, draft);
    const refused = claimNpu(jobId);
    if (refused) return refused;
    this.activeJobId = jobId;
    this.cancelRequested = false;

    this.logger({
      level: "info",
      event: "music.job_requested",
      fields: safeMusicJobSummary(request),
    });

    let token: ChatSuspendToken | null = null;
    let startedAt = this.now();
    let engineStartAccepted = false;
    let engineConfirmedStopped = false;
    let jobCompleted = false;
    let restoreError: string | null = null;
    let restoreErrorKind: ChatRestoreErrorKind | null = null;
    let outcome: MusicRunOutcome | null = null;

    const listSavedAudioPaths = async (): Promise<string[]> => {
      try {
        return (await this.songStore.list()).map((s) => s.filePath);
      } catch {
        return [];
      }
    };

    const cleanupThisJobIfSafe = async (): Promise<void> => {
      if (!engineStartAccepted || jobCompleted || !engineConfirmedStopped) return;
      const savedAudioPaths = await listSavedAudioPaths();
      await this.engine
        .cleanupCancelledJob?.(jobId, { savedAudioPaths })
        .catch(() => false);
    };

    const cancelAndConfirmStopped = async (): Promise<boolean> => {
      if (!engineStartAccepted) return false;
      const res = await this.confirmEngineStopped(jobId, { sendCancel: true });
      if (res === "completed") {
        jobCompleted = true;
        return false;
      }
      return res === "stopped";
    };

    try {
      try {
        token = await this.suspender.suspend({
          jobId,
          device: settings.device,
          onHashProgress: this.onHashProgress,
          isCancelled: () => this.cancelRequested,
        });
        this.onHashDone?.();
        // Save the marker immediately after suspend so even a cancel followed by no_room keeps it.
        startedAt = this.now();
        await this.onSongStart?.(jobId, token, startedAt, null).catch(() => undefined);
        if (this.cancelRequested) {
          this.logger({
            level: "info",
            event: "music.job_cancelled",
            fields: { jobId, stage: "before_start" },
          });
          outcome = { kind: "cancelled", jobId, restoreError: null };
          return outcome;
        }
        this.logger({
          level: "info",
          event: "music.chat_suspended",
          fields: { jobId, hadLoadedModel: token.hadLoadedModel },
        });
      } catch (err) {
        this.onHashDone?.();
        if (err instanceof HashCancelledError) {
          this.logger({
            level: "info",
            event: "music.hash_cancelled",
            fields: { jobId },
          });
          outcome = { kind: "suspend_cancelled", jobId };
          return outcome;
        }
        const message = sanitizeMusicMessage(err instanceof Error ? err.message : String(err), draft);
        this.logger({
          level: "error",
          event: "music.chat_suspend_failed",
          fields: { jobId, detail: message },
        });
        outcome = { kind: "suspend_failed", jobId, error: message };
        return outcome;
      }

      if (this.cancelRequested) {
        this.logger({
          level: "info",
          event: "music.job_cancelled",
          fields: { jobId, stage: "before_start" },
        });
        outcome = { kind: "cancelled", jobId, restoreError: null };
        return outcome;
      }

      const start = await this.engine.start(request);
      if (!start.ok) {
        const safeErr: MusicEngineError = {
          code: start.error?.code ?? "engine_failed",
          detail: start.error?.detail ? sanitizeMusicMessage(start.error.detail, draft) : undefined,
        };
        this.logger({
          level: "error",
          event: "music.engine_start_refused",
          fields: sanitizeMusicLogFields({ jobId, code: safeErr.code, detail: safeErr.detail ?? null }, draft),
        });
        outcome = { kind: "failed", jobId, error: safeErr, restoreError: null };
        return outcome;
      }
      engineStartAccepted = true;

      if (this.cancelRequested) {
        await this.engine.cancel(jobId).catch(() => undefined);
      }

      const finalState = await waitForTerminalState(
        this.engine,
        jobId,
        this.pollIntervalMs,
        this.fallbackPollIntervalMs,
        this.maxConsecutivePollFailures,
      );
      engineConfirmedStopped = true;

      if (finalState.status === "paused") {
        // Explicitly paused job: keep folder/checkpoints so Continue works after restart.
        // Do NOT call cleanupThisJobIfSafe(); chat is still restored in finally.
        this.logger({
          level: "info",
          event: "music.job_paused",
          fields: { jobId },
        });
        outcome = { kind: "paused", jobId, restoreError: null };
        return outcome;
      }

      if (finalState.status === "cancelled") {
        // v1 does not offer unfinished songs: remove job files and checkpoints right away.
        await cleanupThisJobIfSafe();
        this.logger({
          level: "info",
          event: "music.job_cancelled",
          fields: { jobId },
        });
        outcome = { kind: "cancelled", jobId, restoreError: null };
        return outcome;
      }

      if (finalState.status === "failed") {
        // Never delete failed songs (brief 086 Q9): keep any usable checkpoint under Unfinished.
        const safeErr: MusicEngineError = {
          code: finalState.error?.code ?? "engine_failed",
          detail: finalState.error?.detail ? sanitizeMusicMessage(finalState.error.detail, draft) : undefined,
        };
        this.logger({
          level: "error",
          event: "music.job_failed",
          fields: sanitizeMusicLogFields(
            {
              jobId,
              code: safeErr.code,
              stage: finalState.progress?.stage ?? "failed",
              deviceUsed: finalState.deviceUsed ?? null,
              detail: safeErr.detail ?? null,
            },
            draft,
          ),
        });
        outcome = { kind: "failed", jobId, error: safeErr, restoreError: null };
        return outcome;
      }

      // Mark finished as soon as the engine reports success (BEFORE reading result or saving DB),
      // so a later no_room restore or DB save failure can NEVER delete the finished song.
      jobCompleted = true;
      await this.onSongFinished?.(jobId, token!, startedAt).catch(() => undefined);
      await this.engine.markJobFinished?.(jobId).catch(() => undefined);

      const result = await this.engine.result(jobId);
      if (!result) {
        outcome = { kind: "failed", jobId, error: { code: "engine_failed" }, restoreError: null };
        return outcome;
      }

      // Guard against silent NPU -> CPU fallback even if an engine implementation misbehaves.
      if (settings.device === "npu" && result.deviceUsed !== "npu") {
        // Keep the audio safe (never delete a finished file); refuse to record it as an NPU song.
        const safeErr: MusicEngineError = { code: "unexpected_device_fallback" };
        this.logger({
          level: "error",
          event: "music.unexpected_device_fallback",
          fields: { jobId, requested: settings.device, actual: result.deviceUsed },
        });
        outcome = { kind: "failed", jobId, error: safeErr, restoreError: null };
        return outcome;
      }

      const createdAt = this.now();
      const content = summarizeMusicContent(request);
      const { song, saveError } = await persistCompletedSongRecord(
        {
          songStore: this.songStore,
          songTextStore: this.songTextStore,
          engine: this.engine,
          logger: this.logger,
        },
        {
          jobId,
          result,
          createdAt,
          modelId: settings.model,
          seed: request.seed,
          steps: settings.steps,
          score: settings.score,
          guidance: settings.guidance,
          styleBytes: content.styleBytes,
          lyricsBytes: content.lyricsBytes,
          abcBytes: content.abcBytes,
          keepSongTexts: settings.keepSongTexts,
          texts: {
            style: request.style,
            lyrics: request.lyrics,
            abc: request.abc ?? "",
          },
          redactDraft: draft,
        },
      );

      this.logger({
        level: "info",
        event: "music.job_completed",
        fields: {
          jobId,
          deviceUsed: result.deviceUsed,
          format: result.format,
          durationSeconds: result.durationSeconds,
          sizeBytes: result.sizeBytes,
          faultCount: result.faults.length,
          lengthMode: settings.lengthMode,
          ...(result.limitSeconds ? { limit: result.limitSeconds } : {}),
          ...(result.endedBy ? { endedBy: result.endedBy } : {}),
        },
      });
      outcome = {
        kind: "completed",
        jobId,
        song,
        deviceUsed: result.deviceUsed,
        truncated: result.truncated,
        endedBy: result.endedBy ?? null,
        limitSeconds: result.limitSeconds ?? null,
        restedSeconds: result.restedSeconds,
        fadedSeconds: result.fadedSeconds,
        scoreGenerated: result.scoreGenerated,
        timingSummary: result.timingSummary,
        transcriptionScore: result.transcriptionScore ?? null,
        saveError,
        ...(saveError
          ? {
              unsavedMeta: {
                libraryId: result.libraryId ?? null,
                filePath: result.filePath,
                format: result.format,
                durationSeconds: result.durationSeconds,
                sizeBytes: result.sizeBytes,
                deviceUsed: result.deviceUsed,
                faults: result.faults,
                createdAt,
                modelId: settings.model,
                seed: request.seed,
                steps: settings.steps,
                score: settings.score,
                guidance: settings.guidance,
                styleBytes: content.styleBytes,
                lyricsBytes: content.lyricsBytes,
                abcBytes: content.abcBytes,
                keepSongTexts: settings.keepSongTexts,
                scrubOnDisk: !settings.keepSongTexts,
              },
            }
          : {}),
        restoreError: null,
      };
      return outcome;
    } catch (err) {
      // Never delete if the job never started or already completed.
      // For an unclear mid-run error, cancel and confirm stopped first; if unproven, delete nothing.
      if (engineStartAccepted && !jobCompleted) {
        const stopped = engineConfirmedStopped || (await cancelAndConfirmStopped());
        if (stopped) {
          engineConfirmedStopped = true;
          await cleanupThisJobIfSafe();
        }
      }
      const detail = sanitizeMusicMessage(err instanceof Error ? err.message : String(err), draft);
      this.logger({
        level: "error",
        event: "music.job_exception",
        fields: { jobId, detail },
      });
      outcome = { kind: "failed", jobId, error: { code: "engine_failed", detail }, restoreError: null };
      return outcome;
    } finally {
      const stopUnconfirmed = Boolean(token && engineStartAccepted && !jobCompleted && !engineConfirmedStopped);
      if (stopUnconfirmed && token) {
        // Keep chat suspended, NPU claimed, and song files untouched until stop is proven.
        this.pendingStop = { jobId, token, draft };
        if (outcome && outcome.kind === "failed") {
          outcome.stopUnconfirmed = true;
        }
      } else {
        if (token) {
          const restored = await this.restoreChatAndSettle(jobId, token, draft);
          restoreError = restored.restoreError;
          restoreErrorKind = restored.restoreErrorKind;
        }
        releaseNpuOwner("music", jobId);
      }
      this.activeJobId = null;
      this.cancelRequested = false;
      this.pauseRequested = false;
      if (outcome && outcome.kind !== "suspend_failed" && outcome.kind !== "suspend_cancelled") {
        outcome.restoreError = restoreError;
        if (restoreErrorKind !== null) {
          outcome.restoreErrorKind = restoreErrorKind;
        }
      }
    }
  }

  async pause(): Promise<void> {
    if (!this.activeJobId) return;
    const jobId = this.activeJobId;
    this.pauseRequested = true;
    this.logger({
      level: "info",
      event: "music.pause_requested",
      fields: { jobId },
    });
    if (this.engine.pause) {
      await this.engine.pause(jobId);
    } else {
      await this.engine.cancel(jobId);
    }
  }

  /** Runs a fix, new ending, or resumed unfinished song under the exact same chat suspend/restore guarantee. */
  async runManagedJob(
    settings: MusicSettings,
    startFn: (jobId: string) => Promise<{ ok: boolean; jobId: string; error?: MusicEngineError }>,
    options?: {
      isResume?: boolean;
      keepTexts?: boolean;
      saveEmptyTextNotice?: boolean;
      skipSaveRecord?: boolean;
      sourceLibraryId?: string | null;
      recordMeta?: CompletedSongMetaInput | null;
    },
  ): Promise<MusicRunOutcome> {
    if (this.activeJobId !== null) {
      return { kind: "busy" };
    }
    const jobId = this.nextJobId();
    const refused = claimNpu(jobId);
    if (refused) return refused;
    this.activeJobId = jobId;
    this.cancelRequested = false;
    this.pauseRequested = false;

    let token: ChatSuspendToken | null = null;
    let startedAt = this.now();
    let restoreError: string | null = null;
    let restoreErrorKind: ChatRestoreErrorKind | null = null;
    let outcome: MusicRunOutcome | null = null;
    let jobCompleted = false;
    let engineStartAccepted = false;
    let engineConfirmedStopped = false;

    const cleanupThisJobIfSafe = async () => {
      if (jobCompleted || !engineStartAccepted || options?.isResume) return;
      const savedAudioPaths = await this.songStore
        .list()
        .then((list) => list.map((s) => s.filePath))
        .catch(() => []);
      await this.engine
        .cleanupCancelledJob?.(jobId, { savedAudioPaths })
        .catch(() => false);
    };

    try {
      try {
        token = await this.suspender.suspend({
          jobId,
          device: settings.device,
          onHashProgress: this.onHashProgress,
          isCancelled: () => this.cancelRequested,
        });
        this.onHashDone?.();
        startedAt = this.now();
        await this.onSongStart?.(jobId, token, startedAt, null).catch(() => undefined);
      } catch (err) {
        this.onHashDone?.();
        if (err instanceof HashCancelledError) {
          outcome = { kind: "suspend_cancelled", jobId };
          return outcome;
        }
        const message = sanitizeMusicMessage(err instanceof Error ? err.message : String(err));
        outcome = { kind: "suspend_failed", jobId, error: message };
        return outcome;
      }

      if (this.cancelRequested) {
        outcome = { kind: "cancelled", jobId, restoreError: null };
        return outcome;
      }

      const start = await startFn(jobId);
      if (!start.ok) {
        outcome = {
          kind: "failed",
          jobId,
          error: {
            code: start.error?.code ?? "engine_failed",
            detail: start.error?.detail ? sanitizeMusicMessage(start.error.detail) : undefined,
          },
          restoreError: null,
        };
        return outcome;
      }
      engineStartAccepted = true;

      const finalState = await waitForTerminalState(
        this.engine,
        jobId,
        this.pollIntervalMs,
        this.fallbackPollIntervalMs,
        this.maxConsecutivePollFailures,
      );
      engineConfirmedStopped = true;

      if (finalState.status === "paused") {
        outcome = { kind: "paused", jobId, restoreError: null };
        return outcome;
      }
      if (finalState.status === "cancelled") {
        await cleanupThisJobIfSafe();
        outcome = { kind: "cancelled", jobId, restoreError: null };
        return outcome;
      }
      if (finalState.status === "failed") {
        // Never delete failed songs (brief 086 Q9): keep any usable checkpoint under Unfinished.
        outcome = {
          kind: "failed",
          jobId,
          error: {
            code: finalState.error?.code ?? "engine_failed",
            detail: finalState.error?.detail ? sanitizeMusicMessage(finalState.error.detail) : undefined,
          },
          restoreError: null,
        };
        return outcome;
      }

      jobCompleted = true;
      await this.onSongFinished?.(jobId, token, startedAt).catch(() => undefined);
      await this.engine.markJobFinished?.(jobId).catch(() => undefined);

      const result = await this.engine.result(jobId);
      if (!result) {
        outcome = { kind: "failed", jobId, error: { code: "engine_failed" }, restoreError: null };
        return outcome;
      }
      if (settings.device === "npu" && result.deviceUsed !== "npu") {
        outcome = { kind: "failed", jobId, error: { code: "unexpected_device_fallback" }, restoreError: null };
        return outcome;
      }
      const createdAt = this.now();
      let song: MusicSongRecord;
      let saveError: string | null = null;
      if (options?.skipSaveRecord) {
        song = {
          id: jobId,
          title: "Speed test",
          filePath: result.filePath,
          format: result.format,
          durationSeconds: result.durationSeconds,
          sizeBytes: result.sizeBytes,
          createdAt,
          updatedAt: createdAt,
          deviceUsed: result.deviceUsed,
          modelId: settings.model,
          seed: 0,
          steps: 8,
          score: "full",
          guidance: null,
          faultCount: 0,
          styleBytes: 0,
          lyricsBytes: 0,
          abcBytes: 0,
        };
      } else {
        const meta = await resolveCompletedSongMeta(
          this.engine,
          result.libraryId ?? options?.sourceLibraryId ?? null,
          options?.recordMeta ?? null,
          null,
        );
        const persisted = await persistCompletedSongRecord(
          {
            songStore: this.songStore,
            songTextStore: this.songTextStore,
            engine: this.engine,
            logger: this.logger,
          },
          {
            jobId,
            result,
            createdAt,
            modelId: meta.modelId,
            seed: meta.seed,
            steps: meta.steps,
            score: meta.score,
            guidance: meta.guidance,
            styleBytes: meta.styleBytes,
            lyricsBytes: meta.lyricsBytes,
            abcBytes: meta.abcBytes,
            keepSongTexts: options?.keepTexts ?? settings.keepSongTexts,
            texts: null,
          },
        );
        song = persisted.song;
        saveError = persisted.saveError;
      }
      const keepTexts = options?.keepTexts ?? settings.keepSongTexts;
      outcome = {
        kind: "completed",
        jobId,
        song,
        deviceUsed: result.deviceUsed,
        truncated: result.truncated,
        restedSeconds: result.restedSeconds,
        fadedSeconds: result.fadedSeconds,
        scoreGenerated: result.scoreGenerated,
        timingSummary: result.timingSummary,
        transcriptionScore: result.transcriptionScore ?? null,
        saveError,
        ...(saveError && !options?.skipSaveRecord
          ? {
              unsavedMeta: {
                libraryId: result.libraryId ?? null,
                filePath: result.filePath,
                format: result.format,
                durationSeconds: result.durationSeconds,
                sizeBytes: result.sizeBytes,
                deviceUsed: result.deviceUsed,
                faults: result.faults,
                createdAt,
                modelId: song.modelId,
                seed: song.seed,
                steps: song.steps,
                score: song.score,
                guidance: song.guidance,
                styleBytes: song.styleBytes,
                lyricsBytes: song.lyricsBytes,
                abcBytes: song.abcBytes,
                keepSongTexts: keepTexts,
                scrubOnDisk: !keepTexts,
              },
            }
          : {}),
        restoreError: null,
      };
      return outcome;
    } catch (err) {
      if (engineStartAccepted && !jobCompleted && !engineConfirmedStopped) {
        const stopRes = await this.confirmEngineStopped(jobId, { sendCancel: true });
        if (stopRes === "completed") {
          jobCompleted = true;
        } else if (stopRes === "stopped") {
          engineConfirmedStopped = true;
        }
      }
      const detail = sanitizeMusicMessage(err instanceof Error ? err.message : String(err));
      outcome = { kind: "failed", jobId, error: { code: "engine_failed", detail }, restoreError: null };
      return outcome;
    } finally {
      const stopUnconfirmed = Boolean(token && engineStartAccepted && !jobCompleted && !engineConfirmedStopped);
      if (stopUnconfirmed && token) {
        this.pendingStop = { jobId, token };
        if (outcome && outcome.kind === "failed") {
          outcome.stopUnconfirmed = true;
        }
      } else {
        if (token) {
          const restored = await this.restoreChatAndSettle(jobId, token);
          restoreError = restored.restoreError;
          restoreErrorKind = restored.restoreErrorKind;
        }
        releaseNpuOwner("music", jobId);
      }
      this.activeJobId = null;
      this.cancelRequested = false;
      this.pauseRequested = false;
      if (outcome && outcome.kind !== "suspend_failed" && outcome.kind !== "suspend_cancelled") {
        outcome.restoreError = restoreError;
        if (restoreErrorKind !== null) outcome.restoreErrorKind = restoreErrorKind;
      }
    }
  }

  async cancel(): Promise<void> {
    if (!this.activeJobId) return;
    const jobId = this.activeJobId;
    this.cancelRequested = true;
    this.logger({
      level: "info",
      event: "music.cancel_requested",
      fields: { jobId },
    });
    await this.engine.cancel(jobId);
  }
}
