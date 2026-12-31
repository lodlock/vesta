// Suspend/restore the active chat engine around YuE2 music generation (brief 044 §A).
// - RealChatEngineSuspender talks to BigMoeBackend (and handles other local/cloud engines).
// - FakeChatEngineSuspender stays for unit and UI tests.

import type { BigMoeRestoreOutcome, BigMoeSuspendOutcome, SavedBigMoeChat } from "../llm/backends/bigmoe-backend";
import type { ModelHashProgress } from "../bigmoe/model-hash";
import { acquireEngine, claimIsLive, currentEngineOwner, releaseEngine, type EngineClaim } from "../llm/engine-owner";
import type { RestReason } from "../low-memory/state";
import { t } from "../strings";

export interface MusicSuspendReason {
  jobId: string;
  device: "npu" | "auto" | "cpu";
  onHashProgress?: (progress: ModelHashProgress) => void;
  isCancelled?: () => boolean;
}

export class HashCancelledError extends Error {
  constructor(message = "Model hash cancelled.") {
    super(message);
    this.name = "HashCancelledError";
  }
}

export type ChatSuspendMode = "fake" | "bigmoe_suspended" | "unloaded" | "none";

export interface ChatSuspendToken {
  readonly id: string;
  readonly suspendedAt: number;
  readonly hadLoadedModel: boolean;
  readonly mode?: ChatSuspendMode;
  readonly saved?: SavedBigMoeChat;
  readonly reason?: string;
}

export type ChatRestoreErrorKind = "no_room" | "restore_refused" | "load_failed";

export class ChatRestoreError extends Error {
  constructor(
    readonly kind: ChatRestoreErrorKind,
    message: string,
    readonly fileKept: boolean,
  ) {
    super(message);
    this.name = "ChatRestoreError";
  }
}

export interface ChatEngineSuspender {
  readonly isFake: boolean;
  suspend(reason: MusicSuspendReason): Promise<ChatSuspendToken>;
  restore(token: ChatSuspendToken, opts?: { claim?: EngineClaim }): Promise<void>;
  isBusy?(): boolean;
  cancelHash?(): void;
}

export interface FakeSuspenderOptions {
  hadLoadedModel?: boolean;
  failSuspendWith?: Error | null;
  failRestoreWith?: Error | null;
}

/** In-memory fake that records the exact suspend/restore order for tests. */
export class FakeChatEngineSuspender implements ChatEngineSuspender {
  readonly isFake = true;
  readonly events: string[] = [];
  private nextId = 1;
  private suspendedToken: ChatSuspendToken | null = null;
  private readonly options: FakeSuspenderOptions;

  constructor(options: FakeSuspenderOptions = {}) {
    this.options = options;
  }

  get isSuspended(): boolean {
    return this.suspendedToken !== null;
  }

  async suspend(reason: MusicSuspendReason): Promise<ChatSuspendToken> {
    this.events.push(`suspend:${reason.jobId}`);
    if (this.options.failSuspendWith) {
      throw this.options.failSuspendWith;
    }
    const token: ChatSuspendToken = {
      id: `fake-suspend-${this.nextId++}`,
      suspendedAt: Date.now(),
      hadLoadedModel: this.options.hadLoadedModel ?? false,
      mode: "fake",
    };
    this.suspendedToken = token;
    return token;
  }

  async restore(token: ChatSuspendToken): Promise<void> {
    this.events.push(`restore:${token.id}`);
    if (this.options.failRestoreWith) {
      throw this.options.failRestoreWith;
    }
    if (this.suspendedToken?.id === token.id) {
      this.suspendedToken = null;
    }
  }
}

/** Ports for RealChatEngineSuspender so tests can exercise every branch without native devices. */
export interface RealSuspenderPorts {
  hasBigMoeSession(): boolean;
  suspendBigMoe(
    checkpointName: string,
    opts?: { onHashProgress?: (progress: ModelHashProgress) => void; isCancelled?: () => boolean },
  ): Promise<BigMoeSuspendOutcome>;
  cancelBigMoeHash?(): void;
  restoreBigMoe(saved: SavedBigMoeChat): Promise<BigMoeRestoreOutcome>;
  hasOtherLocalModel(): boolean;
  unloadOtherLocalModel(claim?: EngineClaim): Promise<boolean>;
  getModelResting?(): RestReason | null;
  setModelResting?(reason: RestReason | null): void;
  updateModelStatus?(): void;
  unloadEmbeddingModel?(): Promise<void>;
  setAdmitReason?(reason: string | null): Promise<void>;
  acquire?(): { acquired: true; claim: EngineClaim } | { acquired: false; reason: string };
  release?(claim: EngineClaim): void;
  isBusy?(): boolean;
  isModelLoading?(): boolean;
  now?: () => number;
}

/** Safe checkpoint filename matching Bestagon's `resolve_state_name` rule. */
export function checkpointNameForJob(jobId: string): string {
  const safe = jobId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "song";
  return `music-${safe}.bckp`;
}

export function createDefaultRealSuspenderPorts(): RealSuspenderPorts {
  return {
    hasBigMoeSession: () => {
      const { bigMoeBackend } = require("../llm/backends/bigmoe-instance") as typeof import("../llm/backends/bigmoe-instance");
      return bigMoeBackend.hasLoadedSession();
    },
    suspendBigMoe: (name, opts) => {
      const { bigMoeBackend } = require("../llm/backends/bigmoe-instance") as typeof import("../llm/backends/bigmoe-instance");
      return bigMoeBackend.suspendForMusic(name, opts);
    },
    cancelBigMoeHash: () => {
      const { bigMoeBackend } = require("../llm/backends/bigmoe-instance") as typeof import("../llm/backends/bigmoe-instance");
      bigMoeBackend.cancelModelHash();
    },
    restoreBigMoe: (saved) => {
      const { bigMoeBackend } = require("../llm/backends/bigmoe-instance") as typeof import("../llm/backends/bigmoe-instance");
      return bigMoeBackend.restoreFromMusic(saved);
    },
    hasOtherLocalModel: () => {
      const { isLoaded } = require("../llm/llm-engine") as typeof import("../llm/llm-engine");
      return isLoaded();
    },
    unloadOtherLocalModel: async (claim) => {
      const { useModelStore } = require("../store/model-store") as typeof import("../store/model-store");
      return useModelStore.getState().rest("memory", claim);
    },
    getModelResting: () => {
      const { useChatStore } = require("../store/chat-store") as typeof import("../store/chat-store");
      return useChatStore.getState().modelResting;
    },
    setModelResting: (reason) => {
      const { useChatStore } = require("../store/chat-store") as typeof import("../store/chat-store");
      useChatStore.setState({ modelResting: reason });
    },
    updateModelStatus: () => {
      const { useChatStore } = require("../store/chat-store") as typeof import("../store/chat-store");
      useChatStore.getState().updateModelStatus();
    },
    unloadEmbeddingModel: async () => {
      const { unloadEmbeddingModel } = require("../llm/embed-engine") as typeof import("../llm/embed-engine");
      await unloadEmbeddingModel().catch(() => undefined);
    },
    setAdmitReason: async (reason) => {
      const { lodnarbMusicNative } = require("../native/music") as typeof import("../native/music");
      await lodnarbMusicNative()?.setAdmitReason(reason);
    },
    acquire: () => acquireEngine({ surface: "system", state: "loading", reason: "music" }),
    release: (claim) => releaseEngine(claim),
    isBusy: () => currentEngineOwner() !== null,
    isModelLoading: () => {
      const { activationInFlight } = require("../store/model-store") as typeof import("../store/model-store");
      if (activationInFlight() !== null) return true;
      const { modelLoadInFlight, useChatStore } = require("../store/chat-store") as typeof import("../store/chat-store");
      return useChatStore.getState().modelLoading || modelLoadInFlight() !== null;
    },
  };
}

/**
 * Real chat suspender for LODNARB:
 * - Acquires the engine owner lock so user chat turns written during a song are cleanly refused.
 * - BigMoE session: saves checkpoint (unless stopped answer / no token count), ends process.
 * - Other local engine (llama.rn, GenieX): unloads cleanly, no error.
 * - Cloud or nothing loaded: does nothing, no error.
 * - Restore: passes `--state-keep`, verifies NPU before resuming, deletes file on success;
 *   keeps file on low memory; falls back to unload/re-read if restore is refused.
 */
export class RealChatEngineSuspender implements ChatEngineSuspender {
  readonly isFake = false;
  private readonly ports: RealSuspenderPorts;
  private readonly now: () => number;
  private activeClaim: EngineClaim | null = null;

  constructor(ports: RealSuspenderPorts = createDefaultRealSuspenderPorts()) {
    this.ports = ports;
    this.now = ports.now ?? Date.now;
  }

  isBusy(): boolean {
    return Boolean(this.ports.isBusy?.() || this.ports.isModelLoading?.());
  }

  async suspend(reason: MusicSuspendReason): Promise<ChatSuspendToken> {
    if (this.ports.isBusy?.()) {
      throw new Error(t("music.error.chatBusy"));
    }
    if (this.ports.isModelLoading?.()) {
      throw new Error(t("music.error.chatLoading"));
    }
    const acquireFn = this.ports.acquire ?? (() => acquireEngine({ surface: "system", state: "loading", reason: "music" }));
    const taken = acquireFn();
    if (!taken.acquired) {
      throw new Error(taken.reason || t("music.error.chatBusy"));
    }
    this.activeClaim = taken.claim;
    const previousResting = this.ports.getModelResting?.() ?? null;
    let restingApplied = false;
    let modelCleared = false;
    const applyResting = () => {
      if (restingApplied) return;
      this.ports.setModelResting?.("memory");
      restingApplied = true;
    };
    const revertRestingIfSafe = () => {
      if (restingApplied && !modelCleared) {
        this.ports.setModelResting?.(previousResting);
        restingApplied = false;
      }
    };

    try {
      await this.ports.setAdmitReason?.("waiting for the chat model").catch(() => undefined);

      if (this.ports.hasBigMoeSession()) {
        applyResting();
        const name = checkpointNameForJob(reason.jobId);
        const outcome = await this.ports.suspendBigMoe(name, {
          onHashProgress: reason.onHashProgress,
          isCancelled: reason.isCancelled,
        });
        if (outcome.mode === "hash_cancelled") {
          revertRestingIfSafe();
          this.releaseClaim();
          throw new HashCancelledError();
        }
        if (outcome.mode === "busy") {
          revertRestingIfSafe();
          this.releaseClaim();
          throw new Error(outcome.reason || t("music.error.chatBusy"));
        }
        modelCleared = true;
        await this.ports.unloadEmbeddingModel?.().catch(() => undefined);
        await this.ports.setAdmitReason?.(null).catch(() => undefined);
        if (outcome.mode === "suspended") {
          return {
            id: name,
            suspendedAt: this.now(),
            hadLoadedModel: true,
            mode: "bigmoe_suspended",
            saved: outcome.saved,
          };
        }
        return {
          id: `unload-${reason.jobId}`,
          suspendedAt: this.now(),
          hadLoadedModel: outcome.mode === "unloaded",
          mode: outcome.mode === "unloaded" ? "unloaded" : "none",
          reason: outcome.mode === "unloaded" ? outcome.reason : undefined,
        };
      }

      if (this.ports.hasOtherLocalModel()) {
        applyResting();
        const unloaded = await this.ports.unloadOtherLocalModel(this.activeClaim ?? undefined);
        if (!unloaded && this.ports.hasOtherLocalModel()) {
          revertRestingIfSafe();
          throw new Error(t("music.error.suspendFailed"));
        }
        modelCleared = true;
        await this.ports.unloadEmbeddingModel?.().catch(() => undefined);
        await this.ports.setAdmitReason?.(null).catch(() => undefined);
        return {
          id: `unload-${reason.jobId}`,
          suspendedAt: this.now(),
          hadLoadedModel: true,
          mode: "unloaded",
        };
      }

      // Cloud model or nothing loaded: still mark resting & unload embeddings so opening chat never loads a model beside YuE2.
      applyResting();
      await this.ports.unloadEmbeddingModel?.().catch(() => undefined);
      await this.ports.setAdmitReason?.(null).catch(() => undefined);
      return {
        id: `none-${reason.jobId}`,
        suspendedAt: this.now(),
        hadLoadedModel: false,
        mode: "none",
      };
    } catch (err) {
      revertRestingIfSafe();
      await this.ports.setAdmitReason?.("waiting for the chat model").catch(() => undefined);
      this.releaseClaim();
      throw err;
    }
  }

  async restore(token: ChatSuspendToken, opts?: { claim?: EngineClaim }): Promise<void> {
    // When called from a turn's `prepareEngine`, reuse the turn's own live claim rather than
    // trying to take a `"system"` claim (which would fail against the turn itself).
    const externalClaim = opts?.claim && claimIsLive(opts.claim) ? opts.claim : null;
    if (!externalClaim && !this.activeClaim) {
      const acquireFn = this.ports.acquire ?? (() => acquireEngine({ surface: "system", state: "loading", reason: "music" }));
      const taken = acquireFn();
      if (!taken.acquired) {
        throw new ChatRestoreError("load_failed", taken.reason || t("music.error.chatBusy"), token.mode === "bigmoe_suspended");
      }
      this.activeClaim = taken.claim;
    }
    try {
      await this.ports.setAdmitReason?.("waiting for the chat model").catch(() => undefined);

      if (token.mode === "bigmoe_suspended" && token.saved) {
        const res = await this.ports.restoreBigMoe(token.saved);
        if (!res.ok) {
          this.ports.updateModelStatus?.();
          throw new ChatRestoreError(res.kind, res.reason, res.fileKept);
        }
        this.ports.setModelResting?.(null);
        this.ports.updateModelStatus?.();
        return;
      }
      if (token.mode === "none" && !token.hadLoadedModel) {
        this.ports.setModelResting?.(null);
      }
      this.ports.updateModelStatus?.();
      // For "unloaded": leave modelResting="memory" so the next chat message loads and reads history.
    } finally {
      if (!externalClaim) {
        this.releaseClaim();
      }
    }
  }

  cancelHash(): void {
    this.ports.cancelBigMoeHash?.();
  }

  private releaseClaim(): void {
    const claim = this.activeClaim;
    if (!claim) return;
    this.activeClaim = null;
    (this.ports.release ?? releaseEngine)(claim);
  }
}
