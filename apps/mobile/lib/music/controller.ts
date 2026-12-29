// Coordinates a song generation around chat engine suspend/restore (brief 042 §5).
// Order: validate -> suspend chat -> start engine -> wait for terminal state -> fetch result -> ALWAYS restore chat.

import {
  ChatRestoreError,
  HashCancelledError,
  type ChatEngineSuspender,
  type ChatRestoreErrorKind,
  type ChatSuspendToken,
} from "./chat-suspender";
import type { ModelHashProgress } from "../bigmoe/model-hash";
import type { MusicEngine, MusicEngineError, MusicEngineState } from "./engine";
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
  validateMusicInput,
  type MusicDraft,
  type MusicSettings,
  type MusicSongRecord,
  type MusicValidationError,
} from "./types";

export type MusicRunOutcome =
  | {
      kind: "completed";
      jobId: string;
      song: MusicSongRecord;
      deviceUsed: "npu" | "cpu";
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
    }
  | {
      kind: "suspend_cancelled";
      jobId: string;
    }
  | {
      kind: "failed";
      jobId: string;
      error: MusicEngineError;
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
  /** Optional persistence hook so an OS kill during a song can restore the chat on next launch. */
  onSongStart?: (jobId: string, token: ChatSuspendToken, startedAt: number) => Promise<void>;
  onSongSettled?: (jobId: string) => Promise<void>;
  onHashProgress?: (progress: ModelHashProgress) => void;
  onHashDone?: () => void;
}

const TERMINAL: ReadonlySet<MusicEngineState["status"]> = new Set([
  "completed",
  "cancelled",
  "failed",
]);

function waitForTerminalState(
  engine: MusicEngine,
  jobId: string,
  pollIntervalMs: number,
): Promise<MusicEngineState> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsub: (() => void) | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const finish = (state: MusicEngineState) => {
      if (settled) return;
      settled = true;
      unsub?.();
      if (timer) clearInterval(timer);
      resolve(state);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      unsub?.();
      if (timer) clearInterval(timer);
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
      engine.state(jobId).then(inspect).catch(fail);
    };
    poll();
    if (!settled && !engine.subscribe) {
      timer = setInterval(poll, pollIntervalMs);
    }
  });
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
  private readonly onSongStart?: MusicControllerDeps["onSongStart"];
  private readonly onSongSettled?: MusicControllerDeps["onSongSettled"];
  private readonly onHashProgress?: MusicControllerDeps["onHashProgress"];
  private readonly onHashDone?: MusicControllerDeps["onHashDone"];
  private activeJobId: string | null = null;
  private cancelRequested = false;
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
    this.onSongStart = deps.onSongStart;
    this.onSongSettled = deps.onSongSettled;
    this.onHashProgress = deps.onHashProgress;
    this.onHashDone = deps.onHashDone;
  }

  get currentJobId(): string | null {
    return this.activeJobId;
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
    this.activeJobId = jobId;
    this.cancelRequested = false;

    this.logger({
      level: "info",
      event: "music.job_requested",
      fields: safeMusicJobSummary(request),
    });

    let token: ChatSuspendToken | null = null;
    let restoreError: string | null = null;
    let restoreErrorKind: ChatRestoreErrorKind | null = null;
    let outcome: MusicRunOutcome | null = null;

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
        await this.onSongStart?.(jobId, token, this.now()).catch(() => undefined);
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

      if (this.cancelRequested) {
        await this.engine.cancel(jobId).catch(() => undefined);
      }

      const finalState = await waitForTerminalState(this.engine, jobId, this.pollIntervalMs);

      if (finalState.status === "cancelled") {
        // v1 does not offer unfinished songs: remove job files and checkpoints right away.
        await this.engine.cleanupCancelledJob?.(jobId).catch(() => false);
        this.logger({
          level: "info",
          event: "music.job_cancelled",
          fields: { jobId },
        });
        outcome = { kind: "cancelled", jobId, restoreError: null };
        return outcome;
      }

      if (finalState.status === "failed") {
        // v1 does not offer unfinished/failed songs: remove job files and checkpoints right away.
        await this.engine.cleanupCancelledJob?.(jobId).catch(() => false);
        const safeErr: MusicEngineError = {
          code: finalState.error?.code ?? "engine_failed",
          detail: finalState.error?.detail ? sanitizeMusicMessage(finalState.error.detail, draft) : undefined,
        };
        this.logger({
          level: "error",
          event: "music.job_failed",
          fields: sanitizeMusicLogFields({ jobId, code: safeErr.code, detail: safeErr.detail ?? null }, draft),
        });
        outcome = { kind: "failed", jobId, error: safeErr, restoreError: null };
        return outcome;
      }

      const result = await this.engine.result(jobId);
      if (!result) {
        outcome = { kind: "failed", jobId, error: { code: "engine_failed" }, restoreError: null };
        return outcome;
      }

      // Guard against silent NPU -> CPU fallback even if an engine implementation misbehaves.
      if (settings.device === "npu" && result.deviceUsed !== "npu") {
        await this.engine.cleanupCancelledJob?.(result.libraryId ?? jobId).catch(() => false);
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
      const song: MusicSongRecord = {
        id: jobId,
        title: defaultSongTitle(createdAt),
        filePath: result.filePath,
        format: result.format,
        durationSeconds: result.durationSeconds,
        sizeBytes: result.sizeBytes,
        createdAt,
        updatedAt: createdAt,
        deviceUsed: result.deviceUsed,
        modelId: settings.model,
        seed: request.seed,
        steps: settings.steps,
        score: settings.score,
        guidance: settings.guidance,
        faultCount: result.faults.length,
        styleBytes: content.styleBytes,
        lyricsBytes: content.lyricsBytes,
        abcBytes: content.abcBytes,
      };
      await this.songStore.save(song);
      if (settings.keepSongTexts && this.songTextStore) {
        try {
          await this.songTextStore.save(jobId, {
            style: request.style,
            lyrics: request.lyrics,
            abc: request.abc ?? "",
          });
        } catch (textErr) {
          this.logger({
            level: "warn",
            event: "music.song_texts_save_failed",
            fields: sanitizeMusicLogFields(
              { jobId, detail: textErr instanceof Error ? textErr.message : String(textErr) },
              draft,
            ),
          });
        }
      } else {
        // User opted out of keeping song texts: remove replay/job/info files and embedded tags on disk.
        const libraryId = result.libraryId ?? extractSongLibraryId(song);
        await this.engine.scrubSongTexts?.(libraryId).catch(() => false);
      }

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
        },
      });
      outcome = { kind: "completed", jobId, song, deviceUsed: result.deviceUsed, restoreError: null };
      return outcome;
    } catch (err) {
      await this.engine.cleanupCancelledJob?.(jobId).catch(() => false);
      const detail = sanitizeMusicMessage(err instanceof Error ? err.message : String(err), draft);
      this.logger({
        level: "error",
        event: "music.job_exception",
        fields: { jobId, detail },
      });
      outcome = { kind: "failed", jobId, error: { code: "engine_failed", detail }, restoreError: null };
      return outcome;
    } finally {
      if (token) {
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
        if (restoreErrorKind !== "no_room") {
          await this.onSongSettled?.(jobId).catch(() => undefined);
        }
      }
      this.activeJobId = null;
      this.cancelRequested = false;
      if (outcome && outcome.kind !== "suspend_failed" && outcome.kind !== "suspend_cancelled") {
        outcome.restoreError = restoreError;
        if (restoreErrorKind !== null) {
          outcome.restoreErrorKind = restoreErrorKind;
        }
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
