// The BigMoE lane: expert (MoE) models larger than memory, run by an engine of its own.
//
// Unlike the other lanes the runtime is a separate process that LODNARB talks to over loopback
// HTTP. Two things follow:
//   - the process can end without a word from us. This backend then holds nothing, says so, and
//     the next turn loads the model again.
//   - every request carries the whole conversation. There is no conversation state to reset; the
//     engine recognizes the part of the prompt it has already read.
//
// The NPU reads the prompt and the CPU writes the answer, or the CPU does both. Which of the two
// is the user's choice; see lib/bigmoe/compute.ts.

import {
  cleanupReceipt,
  issueSessionSerial,
  type BackendCleanupReceipt,
  type LoadedSessionIdentity,
} from "../cleanup-receipt";
import { adapterAttemptFailure } from "../attempt-failure";
import { estimateTokens, trimHistoryToFit } from "../context-budget";
import {
  refineOutputLimit, resolveOutputLimit, MIN_OUTPUT_TOKENS, type PromptMeasure, type ThinkingOutcome,
} from "../output-limit";
import { CLOSING_THOUGHT, planThinking, promptAfterThinking, SENTENCE_ROOM, thoughtEnd } from "../thinking-budget";
import { makerSampling } from "../maker-sampling";
import { contextLabel } from "../../context/wanted";
import { ENGINE_ENDED, recordRun } from "../run-record";
import { chosenControls, requestedSampling } from "../sampling";
import type {
  BackendDiagnostics,
  BackendGenerateOptions,
  BackendGenerateResult,
  BackendMessage,
  BackendModelRef,
  ModelBackend,
} from "./types";
import type { FallbackFailureClass } from "../../models/fallback-execution-contract";
import { BigMoeEngine, BigMoeError, type EngineRunFigures, type LoadedEngine, type TokenFigures } from "../../bigmoe/engine";
import { setBigMoeActivity } from "../../bigmoe/activity";
import { bigMoeComputeMode, fewerLayers, layersOnNpu, placesLayers, type BigMoeCompute, type ComputeOffer, type DenseShape } from "../../bigmoe/compute";
import type { CurrentCompute } from "../../bigmoe/settings";
import { agreement, CHECK_NEEDED, CHECK_PLACES, nextWords, type CheckResult } from "../../compute/check";
import { modelParts } from "../../bigmoe/parts";
import {
  computeModelSha256,
  type ModelHashCacheStore,
  type ModelHashProgress,
  type VerifiedModelHash,
} from "../../bigmoe/model-hash";
import { ChatClientError, type ChatDelta, type HttpFetch } from "../../openai-chat/client";
import {
  plainPath,
  subscribeBigMoeHashProgress,
  type BigMoeHashProgressEvent,
  type BigMoeNative,
  type BigMoeProbe,
} from "../../native/bigmoe";
import type { NpuQuestion } from "../../bigmoe/npu-question";
import { gigabytes, settledFreeBytes, wantedBytes } from "../../bigmoe/memory";
import { npuBytes, npuTooLarge } from "../../bigmoe/npu-memory";
import { passing } from "../../bigmoe/npu-refusal";
import type { Speed } from "../../bigmoe/fits";
import { carefulTuning, describeTuning, engineTuning, type EngineTuning, type FastFailure } from "../../bigmoe/tuning";
import { limit } from "../../limits";
import { t } from "../../strings";

const ID = "bigmoe" as const;

/** The engine hands the NPU nothing narrower than this, so a shorter prompt proves nothing. */
export const NPU_MIN_TOKENS = 32;

/** After trimming, this part of the room is used, so that not every turn has to trim again. */
const TRIM_TO = 0.75;

export interface BigMoeBackendPorts {
  native: () => BigMoeNative | null;
  fetch: HttpFetch;
  /** The choice for this model or the default for all, or null when there is neither. */
  savedCompute: (modelId: string, probe: BigMoeProbe | null) => Promise<CurrentCompute>;
  /** The comparison of a mode with model layers on the NPU, kept per phone and app version. */
  npuCheck: {
    load: (modelId: string, compute: BigMoeCompute) => Promise<CheckResult | null>;
    save: (modelId: string, compute: BigMoeCompute, result: Pick<CheckResult, "verdict" | "agreed" | "places">) => Promise<void>;
  };
  /** Null for an expert model. */
  savedShape: (modelId: string) => Promise<DenseShape | null>;
  /** Loads saved user limits before starting/restoring a model on cold launch. */
  loadLimits?: () => Promise<void>;
  /** Read at every engine start, so a change applies from the next one. */
  npuWaitSeconds: () => Promise<number>;
  /** A model may take only what is free. */
  keepApps: () => Promise<boolean>;
  offers: (probe: BigMoeProbe | null) => ComputeOffer[];
  ask: (question: Omit<NpuQuestion, "reload">) => void;
  /** Lets go of what the app holds besides the chat model, which the caller has released. */
  releaseOthers: () => Promise<void>;
  /** What Android can give a new process, or null when it cannot be read. */
  freeBytes: () => Promise<number | null>;
  /** The size of all parts together, or null when it cannot be read. */
  modelBytes: (files: string[]) => Promise<number | null>;
  /** The phone's whole memory, or null when it is not told. */
  totalBytes: () => Promise<number | null>;
  /** What a chat of this many tokens takes. */
  chatBytes: (model: BackendModelRef, tokens: number) => Promise<number>;
  /** Keeps a mark while a load runs, and refuses one that was found unfinished at the start. */
  marked: (model: BackendModelRef, compute: BigMoeCompute, load: () => Promise<void>) => Promise<void>;
  /** The mode cannot be used here, or memory ran out: offers another one. */
  askOther: (question: { modelId: string; modelName: string; compute: BigMoeCompute; reason: string }) => void;
  /** What was seen of this model on this phone, for the card and the next load. Never makes a load fail. */
  worked: {
    /** Automatic starts with it next time. */
    start: (modelId: string, compute: BigMoeCompute) => Promise<void>;
    speed: (modelId: string, compute: BigMoeCompute, speed: Omit<Speed, "at">) => Promise<void>;
    weights: (modelId: string, compute: BigMoeCompute, npuBytes: number) => Promise<void>;
  };
  /** The model runs, but its cache is small, because little memory was free. */
  sayLittle: (modelName: string, free: string) => void;
  /** The model runs, but with the careful options, because the fast ones failed. */
  sayCareful: (modelName: string, why: FastFailure) => void;
  /** Reads the user's choice of context, so that a loaded session can be compared with it. */
  prepareContext: (model: BackendModelRef) => Promise<unknown>;
  /** The user's choice of context, or the size that fits the model and what is free. */
  contextSize: (model: BackendModelRef, freeBytes: number | null, modelBytes: number | null) => Promise<number>;
  /** What this context needs beyond the smallest one, in bytes. */
  contextExtra: (model: BackendModelRef, tokens: number) => Promise<number>;
  /** Verified single-part SHA-256 already recorded at download or import, if any. */
  verifiedModelHash?: (model: BackendModelRef) => Promise<VerifiedModelHash | null>;
  /** Persistent on-disk cache of computed model hashes keyed by model id/path. */
  modelHashCache?: ModelHashCacheStore;
  /** Optional mutex wrapper (llm-engine.withLock) to serialize restore with normal loads. */
  withEngineLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Called under the engine lock after a successful music-recovery restore so `llm-engine` updates path/context. */
  onSessionRestored?: (modelPath: string, contextSize: number) => void;
  /** Optional progress callback while hashing a multi-GB model. */
  onHashProgress?: (progress: ModelHashProgress) => void;
  /** Optional override for subscribing to native single-file hash progress events. */
  subscribeHashProgress?: (listener: (event: BigMoeHashProgressEvent) => void) => () => void;
}

/** Fewer layers than asked for, because the engine refused more. */
export interface Fewer {
  asked: number;
  got: number;
  reason: string;
}

/** From here on an answer says how fast the model is. */
const SPEED_READ_TOKENS = 100;
const SPEED_WRITE_TOKENS = 30;

/** So many numbers of layers are tried in one load. */
const LAYER_TRIES = 4;

/** What one run of the model test saw. */
export interface Trial extends Omit<Speed, "at"> {
  /** What ran, which may be fewer layers than asked for. */
  compute: BigMoeCompute;
  fewer: Fewer | null;
  /** False: fewer layers only because memory was short at that moment. */
  lasting: boolean;
  /** The fast options failed, so this speed is not the usual one. */
  careful: boolean;
}

/** Always the same words, so that the numbers can be compared. */
const TEST_TEXT = `${[
  "Water moves between the sea, the air and the land all the time. The sun warms the surface of the sea, and some of the water becomes vapour.",
  "The vapour rises with the warm air. Higher up it is colder, and the vapour turns into very small drops. Many of these drops together are a cloud.",
  "Wind carries the clouds over the land. When the drops grow large enough, they fall as rain, or as snow where it is cold.",
  "Part of the rain runs over the ground into streams and rivers. Another part sinks into the soil, where plants take it up with their roots.",
  "What sinks deeper collects between stones and sand. This ground water moves slowly, often for many years, until it comes out again at a spring.",
  "Rivers bring the water back to the sea. On the way, lakes and wetlands hold it for a while, and some of it becomes vapour again.",
  "Snow and ice keep water for a longer time. In spring they melt, and the rivers carry more water than in the rest of the year.",
].join(" ")}\n\nExplain this in your own words, step by step, in at least ten sentences.`;
const TEST_ANSWER_TOKENS = 64;

/** Short texts say little about the speed. */
const speedOf = (figures: EngineRunFigures) => definedOnly({
  read: (figures.readTokens ?? 0) >= SPEED_READ_TOKENS ? figures.readPerSecond : undefined,
  write: (figures.writtenTokens ?? 0) >= SPEED_WRITE_TOKENS ? figures.writtenPerSecond : undefined,
});

type EngineStartPurpose = "normal" | "comparison" | "fewer_layers" | "careful_options" | "fallback";

function emitLoadEvent(
  event: "bigmoe_engine_start" | "bigmoe_load",
  outcome: "ok" | "refused" | "failed" | "cancelled",
  durationMs: number,
  fields: Record<string, string | number | boolean | null>,
): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { emit } = require("../../diagnostics/event-log") as typeof import("../../diagnostics/event-log");
    emit({ category: "lifecycle", event, outcome, durationMs: Math.max(0, Math.round(durationMs)), fields });
  } catch {
    // Event logging must never affect model loading.
  }
}

function outcomeOfError(err: unknown): { outcome: "refused" | "failed" | "cancelled"; code: string } {
  if (err instanceof BigMoeError) {
    if (err.code === "cancelled") return { outcome: "cancelled", code: err.code };
    if (err.refusal) return { outcome: "refused", code: err.refusal.reason };
    if (err.code === "npu-unavailable" || err.code === "npu-memory") return { outcome: "refused", code: err.code };
    return { outcome: "failed", code: err.code };
  }
  return { outcome: "failed", code: "load-failed" };
}

function phaseReasonText(code: string): string {
  switch (code) {
    case "memory": return t("bigmoe.phase.reason.memory");
    case "options": return t("bigmoe.phase.reason.options");
    case "engine-ended": return t("bigmoe.phase.reason.engineEnded");
    case "npu-unavailable": return t("bigmoe.phase.reason.npuUnavailable");
    case "npu-memory": return t("bigmoe.phase.reason.npuMemory");
    case "phone_too_small": return t("bigmoe.phase.reason.phoneTooSmall");
    case "not_freed_in_time": return t("bigmoe.phase.reason.notFreed");
    case "critical_level": return t("bigmoe.phase.reason.critical");
    case "set_limit": return t("bigmoe.phase.reason.setLimit");
    case "driver_refused": return t("bigmoe.phase.reason.driver");
    case "memory_unknown": return t("bigmoe.phase.reason.unknownMemory");
    case "buffer_too_large": return t("bigmoe.phase.reason.bufferTooLarge");
    default: return t("bigmoe.phase.reason.loadFailed");
  }
}

interface Session {
  model: BackendModelRef;
  engine: BigMoeEngine;
  loaded: LoadedEngine;
  compute: BigMoeCompute;
  tuning: EngineTuning;
  fellBack: FastFailure | null;
  /** What was asked for, where the engine got fewer layers or fell back. */
  wanted: BigMoeCompute;
  fewer: Fewer | null;
  modeChangeReason: string | null;
  identity: LoadedSessionIdentity;
  turns: number;
  /** This model has been seen thinking since it was loaded. */
  reasons: boolean;
  /** `total_tokens` of the last completed foreground answer, for `expect_tokens` on suspend. */
  lastTotalTokens: number | null;
  /** True when the last turn was stopped before completing (missing from checkpoint file). */
  lastAnswerStopped: boolean;
  /** Cached SHA-256 of the primary model file once computed. */
  modelSha256: string | null;
}

export interface SavedBigMoeChat {
  name: string;
  model: BackendModelRef;
  compute: BigMoeCompute;
  contextSize: number;
  modelSha256: string;
  dspLibSha256: string;
  llamaCommit: string;
  expectedTokens: number;
}

export type BigMoeSuspendOutcome =
  | { mode: "none" }
  | { mode: "busy"; reason: string }
  | { mode: "hash_cancelled"; reason: string }
  | { mode: "suspended"; saved: SavedBigMoeChat }
  | { mode: "unloaded"; reason: string };

export type BigMoeRestoreOutcome =
  | { ok: true; restored: true; nTokens: number }
  | { ok: false; kind: "no_room" | "restore_refused" | "load_failed"; fileKept: boolean; reason: string };

const PINNED_BIGMOE_HASHES = require("../../../plugins/bigmoe-engine-hashes.json") as {
  "libbestagon-bigmoe-server.so": string;
  "libbestagon-bigmoe-htp-v81.so": string;
};

const FAILURE_CLASS: Record<BigMoeError["code"], FallbackFailureClass> = {
  "not-in-build": "backend-unavailable",
  "start-failed": "backend-unavailable",
  "port-in-use": "backend-unavailable",
  "model-refused": "compatibility-refused",
  "load-failed": "native-load-failed",
  "npu-unavailable": "compute-unavailable",
  "npu-memory": "resource-exhausted",
  cancelled: "user-cancelled",
  "engine-ended": "resource-exhausted",
  "context-full": "request-invalid",
  "request-failed": "unknown",
};

interface AnswerRequest {
  messages: BackendMessage[];
  promptTokens: number;
  /** What the template is told about thinking. */
  thinking: object;
  budget?: number;
  maxTokens?: number;
  sampling: object;
}

/**
 * The engine forgets what it read for an answer that is cancelled. So a longer prompt is read by a
 * request of its own first, which ends with its first token and is kept; it costs about a second.
 */
const READ_FIRST_TOKENS = 1024;

export class BigMoeBackend implements ModelBackend {
  readonly id = ID;
  readonly displayName = "BigMoE";

  private session: Session | null = null;
  private readonly computes = new Map<string, BigMoeCompute>();
  /** Rows whose mode nobody chose. */
  private readonly automatic = new Set<string>();
  private readonly dense = new Set<string>();
  /** The load that is running, and whether the user has ended it. */
  private loading: { cancelled: boolean } | null = null;
  /** The model test is running: nothing is asked, and what Automatic starts with is the test's to say. */
  private trying: { exact: boolean; lasting: boolean } | null = null;
  private probeResult: BigMoeProbe | null = null;
  private lastError: string | null = null;
  private lastNpu: string | null = null;
  private lastLog: string[] = [];
  private lastExit: string | null = null;
  private running: { stop: () => void } | null = null;

  constructor(private readonly ports: BigMoeBackendPorts) {}

  /** Only rows registered for this engine. A GGUF never comes here because it could. */
  supports(model: BackendModelRef): boolean {
    return model.backend === ID && model.artifact === "gguf" && this.ports.native() !== null;
  }

  async probe(): Promise<BigMoeProbe | null> {
    this.probeResult ??= (await this.ports.native()?.probe().catch(() => null)) ?? null;
    return this.probeResult;
  }

  /**
   * Reads this model's saved choice before a load compares it. Without a choice it is the NPU, also
   * on a phone that lacks it: the load then says so and asks.
   */
  async prepare(model: BackendModelRef): Promise<void> {
    await this.ports.prepareContext(model);
    if (!model.id) return;
    const { compute, automatic } = await this.ports.savedCompute(model.id, await this.probe());
    // The loaded session stands for the number it was asked for, or every message would load it again.
    const held = this.session?.fewer && this.session.model.id === model.id ? this.session : null;
    this.computes.set(model.id, held && held.wanted === compute ? held.compute : compute ?? "npu_reads");
    if (automatic) this.automatic.add(model.id);
    else this.automatic.delete(model.id);
    if (await this.ports.savedShape(model.id)) this.dense.add(model.id);
  }

  private compute(model: BackendModelRef): BigMoeCompute {
    return (model.id ? this.computes.get(model.id) : undefined) ?? "npu_reads";
  }

  /** The choice the next load of this row will use. */
  setCompute(modelId: string, compute: BigMoeCompute | null): void {
    if (compute) this.computes.set(modelId, compute);
    else this.computes.delete(modelId);
  }

  /** Ends a running load, also while the engine waits for memory. False: none is running. */
  async cancelLoad(): Promise<boolean> {
    if (!this.loading) return false;
    this.loading.cancelled = true;
    await this.ports.native()?.stop();
    return true;
  }

  private notCancelled(): void {
    if (this.loading?.cancelled) throw new BigMoeError("cancelled", t("bigmoe.cancelled"));
  }

  /** The cache is sized from what is free when the engine starts, so that is measured first. */
  private async makeRoom(model: BackendModelRef, native: BigMoeNative, compute: BigMoeCompute) {
    const size = await this.ports.modelBytes(modelParts(model.filePath)).catch(() => null);
    const shape = model.id ? await this.ports.savedShape(model.id) : null;
    const memory = async (tokens: number) => ({
      modelBytes: size ?? shape?.sizeBytes ?? 0, layers: shape?.layers ?? null, sizes: shape?.sizes, freeBytes: null,
      contextBytes: await this.ports.chatBytes(model, tokens).catch(() => 0),
      totalBytes: await this.ports.totalBytes().catch(() => null),
    });
    await this.ports.releaseOthers().catch(() => undefined);
    const free = await settledFreeBytes({ free: this.ports.freeBytes, delay: (ms) => native.delay(ms) });
    // The number of layers was worked out with the smallest context, so Automatic takes no larger one.
    const contextSize = await this.ports.contextSize(model, layersOnNpu(compute) === null ? free : null, size);
    const needed = await memory(contextSize);
    const tooLarge = npuTooLarge(compute, needed);
    if (tooLarge) {
      if (model.id && !this.trying) this.ports.askOther({ modelId: model.id, modelName: model.displayName, compute, reason: tooLarge });
      this.fail(new BigMoeError("npu-unavailable", t("bigmoe.memory.tooLarge", { model: model.displayName, reason: tooLarge })), "load");
    }
    const onNpu = npuBytes(compute, needed);
    // Too little free now is no reason to refuse: Android closes other apps, and the engine waits for it.
    const little = onNpu === null && !shape && free !== null && free < wantedBytes(size);
    return { size, contextSize, free, shape, needed, little };
  }

  loadFingerprint(model: BackendModelRef): string {
    return `compute=${this.compute(model)};contextSize=${contextLabel(model)}`;
  }

  loadedModel(): BackendModelRef | null {
    return this.session?.model ?? null;
  }

  loadedSession(): LoadedSessionIdentity | null {
    return this.session?.identity ?? null;
  }

  loadedCompute(): BigMoeCompute | null {
    return this.session?.compute ?? null;
  }

  loadedFewer(): Fewer | null {
    return this.session?.fewer ?? null;
  }

  /** Tells every token's figures until the engine ends or `signal`. Ends at once without an engine. */
  async watch(onToken: (token: TokenFigures) => void, signal: AbortSignal): Promise<void> {
    await this.session?.engine.watch(onToken, signal);
  }

  /** The speed options of the loaded engine, for Diagnostics and bug reports. */
  tuningLine(): string | null {
    const s = this.session;
    return s && describeTuning(s.tuning, s.loaded.fittedCacheMib, s.fellBack);
  }

  /** What the engine read from the model file. */
  loadedArchitecture(): string | null {
    return this.session?.loaded.architecture ?? null;
  }

  contextSize(): number | null {
    return this.session?.loaded.contextSize ?? null;
  }

  hasLoadedSession(): boolean {
    return this.session !== null;
  }

  /**
   * Saves the active BigMoE chat session to `--state-dir` and ends the server process so the NPU
   * session and buffer are fully released for another engine (e.g. YuE2 music generation).
   *
   * Rules (brief 044):
   * - Stopped answer is missing from the checkpoint: do not suspend, unload so chat is re-read.
   * - Pass `expect_tokens` = `total_tokens` of the last answer; on `other_chat` 409, unload.
   * - Handle `capabilities` returning only `{ busy: true }`.
   * - Pass the server executable's SHA-256 hash as `llama_commit`.
   * - Always end the server process after suspend.
   */
  async suspendForMusic(
    checkpointName: string,
    opts?: { onHashProgress?: (progress: ModelHashProgress) => void; isCancelled?: () => boolean },
  ): Promise<BigMoeSuspendOutcome> {
    const session = this.session;
    if (!session) return { mode: "none" };
    if (this.loading || this.running) return { mode: "busy", reason: "BigMoE is busy" };
    const native = this.ports.native();
    if (!native) {
      this.session = null;
      return { mode: "none" };
    }
    const status = await native.status().catch(() => null);
    if (status && !status.running) {
      this.session = null;
      return { mode: "none" };
    }
    const probe = await this.probe();
    if (!probe?.supportsSuspend) {
      // Packaged engine does not support --state-dir/suspend: unload directly without asking or hashing.
      await this.unload();
      return { mode: "unloaded", reason: "suspend_unsupported" };
    }
    if (session.lastAnswerStopped) {
      await this.unload();
      return { mode: "unloaded", reason: "stopped_answer" };
    }
    if (session.lastTotalTokens === null || session.lastTotalTokens <= 0) {
      await this.unload();
      return { mode: "unloaded", reason: "no_token_count" };
    }
    let caps;
    try {
      caps = await session.engine.suspendCapabilities();
    } catch (err) {
      await this.unload();
      return { mode: "unloaded", reason: err instanceof Error ? err.message : "capabilities_failed" };
    }
    if (caps.busy) return { mode: "busy", reason: "server_busy" };
    if (!caps.loaded) {
      await this.unload();
      return { mode: "none" };
    }
    if (!caps.canFileCheckpoint || caps.stateDirty) {
      await this.unload();
      return { mode: "unloaded", reason: caps.stateDirty ? "state_dirty" : "unsupported" };
    }
    const id = await native.serverIdentity?.().catch(() => null);
    const llamaCommit = id?.serverSha256 ?? PINNED_BIGMOE_HASHES["libbestagon-bigmoe-server.so"];
    const dspLibSha256 = id?.dspLibSha256 ?? PINNED_BIGMOE_HASHES["libbestagon-bigmoe-htp-v81.so"];
    if (opts?.isCancelled?.()) {
      // Cancel arrived before hashing started: do not hash or unload the chat.
      return { mode: "hash_cancelled", reason: "hash_cancelled" };
    }
    let modelSha256: string | null = null;
    try {
      modelSha256 = await this.resolveModelSha256(native, session.model, opts?.onHashProgress, opts?.isCancelled);
    } catch (err) {
      if (this.hashCancelled || opts?.isCancelled?.()) {
        // User cancelled hashing: do NOT unload the chat or make the song.
        return { mode: "hash_cancelled", reason: "hash_cancelled" };
      }
      await this.unload();
      return { mode: "unloaded", reason: err instanceof Error ? err.message : "model_hash_failed" };
    }
    if (!modelSha256) {
      await this.unload();
      return { mode: "unloaded", reason: "model_hash_unavailable" };
    }
    if (opts?.isCancelled?.()) {
      // Cancel arrived while hashing finished: do NOT suspend or unload the chat.
      return { mode: "hash_cancelled", reason: "hash_cancelled" };
    }
    session.modelSha256 = modelSha256;
    let res;
    try {
      res = await session.engine.suspendState({
        name: checkpointName,
        modelSha256,
        dspLibSha256,
        llamaCommit,
        expectTokens: session.lastTotalTokens,
        maxCtxCheckpoints: 2,
      });
    } catch (err) {
      await this.unload();
      return { mode: "unloaded", reason: err instanceof Error ? err.message : "suspend_failed" };
    }
    if (res.busy) return { mode: "busy", reason: res.error ?? "server_busy" };
    if (!res.ok) {
      await this.unload();
      return { mode: "unloaded", reason: res.otherChat ? "other_chat" : (res.error ?? "suspend_refused") };
    }
    const saved: SavedBigMoeChat = {
      name: checkpointName,
      model: session.model,
      compute: session.compute,
      contextSize: session.loaded.contextSize,
      modelSha256,
      dspLibSha256,
      llamaCommit,
      expectedTokens: res.nTokens || session.lastTotalTokens,
    };
    // Rule: always end the server process after suspend so the buffer and NPU session close.
    const receipt = await this.unload();
    if (!receipt.jsStateCleared) {
      return { mode: "unloaded", reason: "stop_failed" };
    }
    return { mode: "suspended", saved };
  }

  private hashCancelled = false;

  /** Cancels an in-flight model hash calculation (JS loop and native read). */
  cancelModelHash(): void {
    this.hashCancelled = true;
    void this.ports.native()?.cancelHash?.().catch(() => {});
  }

  private async resolveModelSha256(
    native: BigMoeNative,
    model: BackendModelRef,
    onProgress?: (progress: ModelHashProgress) => void,
    isCancelled?: () => boolean,
  ): Promise<string | null> {
    if (!native.hashFile && !this.ports.verifiedModelHash) return null;
    this.hashCancelled = false;
    const partPaths = modelParts(plainPath(model.filePath)).map((p) => plainPath(p));
    const cacheKey = model.id ? `id:${model.id}` : `path:${partPaths[0]}`;
    const progressCb = onProgress ?? this.ports.onHashProgress;
    const subscribe = this.ports.subscribeHashProgress ?? subscribeBigMoeHashProgress;
    const unsub = progressCb
      ? subscribe((ev) => {
          const idx = partPaths.findIndex((p) => p === ev.path);
          progressCb({
            partIndex: idx >= 0 ? idx + 1 : 1,
            partCount: partPaths.length,
            bytesDone: ev.bytesDone,
            bytesTotal: ev.bytesTotal,
          });
        })
      : null;
    try {
      return await computeModelSha256({
        cacheKey,
        partPaths,
        statFiles: native.statFiles ? (paths) => native.statFiles!(paths) : undefined,
        hashFile: async (p) => {
          if (!native.hashFile) throw new Error("model_hash_unavailable");
          return native.hashFile(p);
        },
        verified: this.ports.verifiedModelHash ? () => this.ports.verifiedModelHash!(model) : undefined,
        cache: this.ports.modelHashCache,
        onProgress: progressCb,
        isCancelled: () => this.hashCancelled || Boolean(isCancelled?.()),
      });
    } finally {
      unsub?.();
    }
  }

  /**
   * Restores a previously suspended chat after passing `--state-keep <name>` at server startup.
   * Rules (brief 045 §B):
   * - Take the REAL current hashes of the server, library, and model present NOW (never saved.*).
   *   If any differs or cannot be read, do NOT restore — return `restore_refused` so the next turn
   *   loads normally and re-reads history.
   * - Protect `start()` with `ports.marked(...)`, just like `load()` and `trial()`.
   * - Check that the NPU is actually in use BEFORE calling `/api/session/resume`; if there is no
   *   room, stop without deleting the saved file and return `{ kind: "no_room", fileKept: true }`.
   */
  async restoreFromMusic(saved: SavedBigMoeChat): Promise<BigMoeRestoreOutcome> {
    const run = this.ports.withEngineLock ?? ((fn: () => Promise<BigMoeRestoreOutcome>) => fn());
    return run(() => this.restoreFromMusicLocked(saved));
  }

  private async restoreFromMusicLocked(saved: SavedBigMoeChat): Promise<BigMoeRestoreOutcome> {
    if (this.loading || this.running) {
      return { ok: false, kind: "load_failed", fileKept: true, reason: "BigMoE is busy" };
    }
    const native = this.ports.native();
    if (!native) {
      return { ok: false, kind: "restore_refused", fileKept: false, reason: "engine_missing" };
    }
    // 1. Verify current server & NPU library hashes before starting or resuming.
    const currentId = await native.serverIdentity?.().catch(() => null);
    const currentLlamaCommit = currentId?.serverSha256 ?? null;
    const currentDspLibSha256 = currentId?.dspLibSha256 ?? null;
    if (!currentLlamaCommit || !currentDspLibSha256) {
      return { ok: false, kind: "restore_refused", fileKept: false, reason: "server_identity_unavailable" };
    }
    if (currentLlamaCommit !== saved.llamaCommit) {
      return { ok: false, kind: "restore_refused", fileKept: false, reason: "server_hash_changed" };
    }
    if (currentDspLibSha256 !== saved.dspLibSha256) {
      return { ok: false, kind: "restore_refused", fileKept: false, reason: "library_hash_changed" };
    }
    // 2. Verify current model hash across all parts (using cache invalidated by path/size/mtime).
    let currentModelSha256: string | null = null;
    try {
      currentModelSha256 = await this.resolveModelSha256(native, saved.model);
    } catch (err) {
      return { ok: false, kind: "restore_refused", fileKept: false, reason: err instanceof Error ? err.message : "model_hash_failed" };
    }
    if (!currentModelSha256) {
      return { ok: false, kind: "restore_refused", fileKept: false, reason: "model_hash_unavailable" };
    }
    if (currentModelSha256 !== saved.modelSha256) {
      return { ok: false, kind: "restore_refused", fileKept: false, reason: "model_hash_changed" };
    }

    if (this.session) {
      await this.unload();
    }
    // Load user limits and the saved model shape before start() without overwriting saved.compute.
    await this.ports.loadLimits?.();
    if (saved.model.id) {
      const shape = await this.ports.savedShape(saved.model.id).catch(() => null);
      if (shape) this.dense.add(saved.model.id);
      else this.dense.delete(saved.model.id);
      this.computes.set(saved.model.id, saved.compute);
    }
    try {
      await this.ports.marked(saved.model, saved.compute, async () => {
        this.loading = { cancelled: false };
        try {
          await this.start(saved.model, { stateKeep: saved.name });
        } finally {
          this.loading = null;
        }
      });
    } catch (err) {
      const e = err as { kind?: string; code?: string; thrown?: { code?: string }; cause?: { code?: string } };
      const failureKind = e?.kind;
      const code = e?.thrown?.code ?? e?.cause?.code ?? e?.code;
      const reason = err instanceof Error ? err.message : String(err);
      const noRoom =
        failureKind === "resource-exhausted" ||
        failureKind === "compute-unavailable" ||
        code === "npu-memory" ||
        code === "npu-unavailable" ||
        code === "BIGMOE_LOW_MEMORY";
      return { ok: false, kind: noRoom ? "no_room" : "load_failed", fileKept: true, reason };
    }
    const session = this.session;
    if (!session) {
      return { ok: false, kind: "load_failed", fileKept: true, reason: "No session after load" };
    }
    // Verify the NPU is really in use before restoring when the saved session used the NPU.
    if (saved.compute !== "cpu_only") {
      const npuOk = placesLayers(session.compute)
        ? (session.loaded.placement?.npuMib ?? 0) > 0
        : session.loaded.npu?.state !== "refused";
      if (!npuOk) {
        await this.unload();
        return { ok: false, kind: "no_room", fileKept: true, reason: "NPU not active after load" };
      }
    }
    session.modelSha256 = currentModelSha256;
    let res;
    try {
      res = await session.engine.resumeState({
        name: saved.name,
        modelSha256: currentModelSha256,
        dspLibSha256: currentDspLibSha256,
        llamaCommit: currentLlamaCommit,
        maxCtxCheckpoints: 2,
        keep: false,
      });
    } catch (err) {
      await this.unload();
      return { ok: false, kind: "restore_refused", fileKept: false, reason: err instanceof Error ? err.message : "resume_failed" };
    }
    if (!res.ok) {
      // Unload cleanly so the next message loads the chat normally and re-reads everything.
      await this.unload();
      return { ok: false, kind: "restore_refused", fileKept: false, reason: res.error ?? "restore_refused" };
    }
    session.lastTotalTokens = res.nTokens > 0 ? res.nTokens : saved.expectedTokens;
    session.lastAnswerStopped = false;
    this.ports.onSessionRestored?.(saved.model.filePath, session.loaded.contextSize);
    return { ok: true, restored: true, nTokens: session.lastTotalTokens };
  }

  private fail(error: BigMoeError, operation: "load" | "generate"): never {
    this.lastError = error.message;
    throw adapterAttemptFailure(error, { backend: ID, operation }, FAILURE_CLASS[error.code],
      `The BigMoE engine reported "${error.code}".`);
  }

  load(model: BackendModelRef): Promise<void> {
    return this.ports.marked(model, this.compute(model), async () => {
      this.loading = { cancelled: false };
      try {
        await this.start(model);
      } finally {
        this.loading = null;
      }
    });
  }

  /**
   * One run of the model test: a full load, a short fixed text, and the end of the engine. The mark
   * of a load stands until all of it is over. `exact`: no fewer layers after a refusal.
   */
  async trial(model: BackendModelRef, compute: BigMoeCompute, exact: boolean): Promise<Trial> {
    const id = model.id ?? "";
    await this.prepare(model);
    this.computes.set(id, compute);
    const trying = this.trying = { exact, lasting: true };
    let seen: Trial | null = null;
    try {
      await this.ports.marked(model, compute, async () => {
        const loading = this.loading = { cancelled: false };
        let left: string | null = null;
        try {
          await this.start(model);
          const session = this.session!;
          const { figures } = await session.engine.chat({
            model: model.displayName, messages: [{ role: "user", content: TEST_TEXT }], max_tokens: TEST_ANSWER_TOKENS, temperature: 0,
          }, {});
          const speed = speedOf(figures);
          if (Object.keys(speed).length > 0) {
            await this.ports.worked.speed(id, session.compute, speed).catch((err) => console.warn("[bigmoe] speed not kept:", err));
          }
          seen = { ...speed, compute: session.compute, fewer: session.fewer, lasting: trying.lasting, careful: session.fellBack !== null,
            loadMs: session.loaded.startMs + session.loaded.loadMs, contextSize: session.loaded.contextSize };
        } catch (err) {
          throw loading.cancelled ? new BigMoeError("cancelled", t("bigmoe.cancelled")) : err;
        } finally {
          const over = await this.unload();
          if (!over.jsStateCleared) left = t("bigmoe.error.stillRunning");
          this.loading = null;
        }
        if (left) throw new BigMoeError("start-failed", left);
      });
      return seen!;
    } finally {
      this.trying = null;
      this.computes.delete(id);
    }
  }

  private async start(model: BackendModelRef, opts?: { stateKeep?: string | null }): Promise<void> {
    const native = this.ports.native();
    if (!native) this.fail(new BigMoeError("not-in-build", t("bigmoe.offer.noEngine")), "load");
    // One engine at a time. The caller releases first; this is the check that it did.
    if (this.session) this.fail(new BigMoeError("start-failed", t("bigmoe.error.stillRunning")), "load");
    const wanted = this.compute(model);
    const offers = this.ports.offers(await this.probe());
    const offer = offers.find((o) => (o.compute === "cpu_only") === (wanted === "cpu_only"));
    if (offer?.reason) {
      const cpuCould = offers.some((o) => o.compute === "cpu_only" && o.reason === null);
      if (cpuCould && model.id && !this.trying) this.ports.ask({ modelId: model.id, modelName: model.displayName, loadFailed: true });
      this.fail(new BigMoeError("npu-unavailable", offer.reason), "load");
    }

    const { free, size, contextSize, shape, needed, little } = await this.makeRoom(model, native, wanted);

    const loadStartedAt = Date.now();
    let phaseDetail: string | undefined;
    let loadAttempts = 0;
    let emittedLoading = false;
    let inStart = true;
    let comparing = false;
    let modeChangeReason: string | null = null;
    const loadingPhase = (detail?: string) => {
      if (!inStart) return;
      emittedLoading = true;
      if (detail !== undefined) phaseDetail = detail;
      setBigMoeActivity({
        phase: "loading",
        loadSeconds: Math.max(0, Math.round((Date.now() - loadStartedAt) / 1000)),
        ...(phaseDetail ? { detail: phaseDetail } : {}),
      });
    };
    const engine = new BigMoeEngine({
      native,
      fetch: this.ports.fetch,
      onPhase: (next) => {
        if (!inStart) {
          // After start() finishes, forward every engine phase unchanged with no stale load detail.
          setBigMoeActivity(next);
          return;
        }
        if (comparing && (next.phase === "ready" || next.phase === "idle" || next.phase === "starting" || next.phase === "loading")) {
          loadingPhase();
          return;
        }
        if (next.phase === "loading") emittedLoading = true;
        if (emittedLoading && (next.phase === "idle" || next.phase === "starting")) {
          loadingPhase();
          return;
        }
        setBigMoeActivity({
          ...next,
          ...(next.phase === "loading"
            ? { loadSeconds: Math.max(0, Math.round((Date.now() - loadStartedAt) / 1000)) }
            : {}),
          ...(phaseDetail && (next.phase === "loading" || next.phase === "starting") ? { detail: phaseDetail } : {}),
        });
      },
    });
    const coreKhz = this.probeResult?.coreKhz;
    const contextExtraBytes = await this.ports.contextExtra(model, contextSize).catch(() => 0);
    let tuning = carefulTuning({ coreKhz, contextSize });
    let fellBack: FastFailure | null = null;
    let fewer: Fewer | null = null;
    let lastingly = true;
    try {
      const [npuWaitSeconds, keepApps] = await Promise.all([this.ports.npuWaitSeconds(), this.ports.keepApps()]);
      const limitMib = limit("modelMemoryMib");
      const traceLoad = async (compute: BigMoeCompute, purpose: EngineStartPurpose, run: () => Promise<LoadedEngine>): Promise<LoadedEngine> => {
        loadAttempts++;
        const attemptStart = Date.now();
        try {
          const loaded = await run();
          emitLoadEvent("bigmoe_engine_start", "ok", Date.now() - attemptStart, {
            modelId: model.id ?? null,
            wantedMode: wanted,
            modeUsed: compute,
            purpose,
            resultCode: "ok",
            loadMs: loaded.startMs + loaded.loadMs,
          });
          return loaded;
        } catch (err) {
          const { outcome, code } = outcomeOfError(err);
          emitLoadEvent("bigmoe_engine_start", outcome, Date.now() - attemptStart, {
            modelId: model.id ?? null,
            wantedMode: wanted,
            modeUsed: compute,
            purpose,
            resultCode: code,
          });
          throw err;
        }
      };
      const open = async (compute: BigMoeCompute, purpose: EngineStartPurpose = "normal"): Promise<LoadedEngine> => {
        const request = { modelPaths: modelParts(model.filePath).map(plainPath), contextSize, compute, npuWaitSeconds, limitMib, keepApps,
          npuBytes: npuBytes(compute, needed),
          ...(emittedLoading ? { beganAt: loadStartedAt } : {}),
          detail: phaseDetail,
          ...(opts?.stateKeep ? { stateKeep: opts.stateKeep } : {}) };
        this.notCancelled();
        fellBack = null;
        tuning = engineTuning({
          coreKhz, freeBytes: free, modelBytes: size, contextSize, contextExtraBytes, compute,
          dense: !!model.id && this.dense.has(model.id),
        });
        try {
          return await traceLoad(compute, purpose, () => engine.load({ ...request, tuning }));
        } catch (err) {
          if (!tuning.fast || !(err instanceof BigMoeError && err.fastFailure)) throw err;
          // The careful options put just as much on the NPU.
          if (placesLayers(compute) && err.fastFailure === "memory") throw err;
          // Once more, with the same processors and less memory.
          await this.readLog(native);
          await settledFreeBytes({ free: this.ports.freeBytes, delay: (ms) => native.delay(ms) }).catch(() => null);
          tuning = carefulTuning({ coreKhz, contextSize });
          fellBack = err.fastFailure;
          loadingPhase(t("bigmoe.phase.retryingCareful", { reason: phaseReasonText(err.fastFailure) }));
          this.notCancelled();
          return traceLoad(compute, "careful_options", () => engine.load({ ...request, detail: phaseDetail, tuning }));
        }
      };
      const openFitting = async (on: BigMoeCompute, purpose: EngineStartPurpose = "normal"): Promise<LoadedEngine> => {
        const asked = layersOnNpu(on);
        for (let n = asked, tries = 1; ; tries++) {
          const attemptCompute: BigMoeCompute = n === null ? on : `npu_layers:${n}`;
          try {
            return await open(attemptCompute, tries > 1 ? "fewer_layers" : purpose);
          } catch (err) {
            const refusal = err instanceof BigMoeError ? err.refusal : null;
            const next = refusal && shape && n !== null && tries < (this.trying?.exact ? 1 : LAYER_TRIES)
              ? fewerLayers(shape, n, needed.contextBytes, refusal) : null;
            if (next === null) throw err;
            lastingly &&= !passing(refusal!.reason);
            fewer = { asked: asked!, got: next, reason: (err as BigMoeError).message };
            modeChangeReason = (err as BigMoeError).message;
            loadingPhase(t("bigmoe.phase.retryingFewer", { layers: next, reason: phaseReasonText(refusal!.reason) }));
            n = next;
            await this.readLog(native);
            await settledFreeBytes({ free: this.ports.freeBytes, delay: (ms) => native.delay(ms) }).catch(() => null);
          }
        }
      };
      const { loaded, compute: opened, changeReason } = await this.compared(
        engine, model, wanted, openFitting, loadingPhase, (on) => { comparing = on; },
      );
      if (changeReason) modeChangeReason = changeReason;
      const got = fewer as Fewer | null;
      const compute: BigMoeCompute = got ? `npu_layers:${got.got}` : opened;
      this.notCancelled();
      if (got && model.id) this.computes.set(model.id, compute);
      this.lastError = null;
      this.lastExit = null;
      this.lastNpu = loaded.npu ? `${loaded.npu.state}${loaded.npu.line ? `: ${loaded.npu.line}` : ""}` : "not asked for";
      emitLoadEvent("bigmoe_load", "ok", Date.now() - loadStartedAt, {
        modelId: model.id ?? null,
        wantedMode: wanted,
        modeUsed: compute,
        attempts: loadAttempts,
        resultCode: "ok",
      });
      this.session = {
        model,
        engine,
        loaded,
        compute,
        tuning,
        fellBack,
        wanted,
        fewer: got,
        modeChangeReason,
        turns: 0,
        reasons: false,
        lastTotalTokens: null,
        lastAnswerStopped: false,
        modelSha256: null,
        identity: {
          serial: issueSessionSerial(),
          backend: ID,
          modelId: model.id ?? null,
          installationKey: model.installationKey ?? null,
          filePath: model.filePath,
          computeUnit: compute === "cpu_only" ? "cpu" : compute === "npu_only" ? "npu" : "hybrid",
          loadFingerprint: this.loadFingerprint(model),
          loadedAt: Date.now(),
        },
      };
      if (model.id) this.noteLoaded(model.id, compute, loaded, lastingly);
      if (this.trying) this.trying.lasting = lastingly;
      else if (fellBack) this.ports.sayCareful(model.displayName, fellBack);
      else if (little) this.ports.sayLittle(model.displayName, gigabytes(free!));
      await this.readLog(native);
    } catch (err) {
      await this.readLog(native);
      if (this.loading?.cancelled) {
        await engine.stop().catch(() => undefined);
        emitLoadEvent("bigmoe_load", "cancelled", Date.now() - loadStartedAt, {
          modelId: model.id ?? null,
          wantedMode: wanted,
          modeUsed: null,
          attempts: loadAttempts,
          resultCode: "cancelled",
        });
        this.fail(new BigMoeError("cancelled", t("bigmoe.cancelled")), "load");
      }
      const error = err instanceof BigMoeError ? err
        : new BigMoeError("load-failed", err instanceof Error ? err.message : String(err));
      const { outcome, code } = outcomeOfError(error);
      emitLoadEvent("bigmoe_load", outcome, Date.now() - loadStartedAt, {
        modelId: model.id ?? null,
        wantedMode: wanted,
        modeUsed: null,
        attempts: loadAttempts,
        resultCode: code,
      });
      setBigMoeActivity({ phase: "idle" });
      if (this.trying) this.fail(error, "load");
      if ((error.refusal || (error.fastFailure === "memory" && placesLayers(wanted))) && model.id) {
        this.ports.askOther({ modelId: model.id, modelName: model.displayName, compute: wanted, reason: error.message });
      } else if (error.code === "npu-unavailable" && model.id) {
        this.ports.ask({ modelId: model.id, modelName: model.displayName, loadFailed: true, compute: wanted });
      }
      this.fail(error, "load");
    } finally {
      inStart = false;
      comparing = false;
      phaseDetail = undefined;
    }
  }

  private noteLoaded(id: string, compute: BigMoeCompute, loaded: LoadedEngine, lastingly: boolean): void {
    const { worked } = this.ports;
    const failed = (err: unknown) => console.warn("[bigmoe] what worked was not kept:", err);
    worked.speed(id, compute, { loadMs: loaded.startMs + loaded.loadMs, contextSize: loaded.contextSize }).catch(failed);
    // A number that is low only because memory was short today is not the one to begin with.
    if (!this.trying && this.automatic.has(id) && layersOnNpu(compute) !== null && lastingly) worked.start(id, compute).catch(failed);
    if (placesLayers(compute) && loaded.placement) worked.weights(id, compute, loaded.placement.npuMib * 1024 * 1024).catch(failed);
  }

  /**
   * With model layers on the NPU the engine compares nothing itself. So LODNARB does, once: both
   * processors name the next word at the same places of a fixed text. Where nobody chose the mode, a
   * failure leads to "NPU reads, CPU writes", which the engine checks at every load.
   */
  private async compared(
    engine: BigMoeEngine,
    model: BackendModelRef,
    wanted: BigMoeCompute,
    open: (on: BigMoeCompute, purpose?: EngineStartPurpose) => Promise<LoadedEngine>,
    loadingPhase: (detail?: string) => void,
    setComparing: (on: boolean) => void,
  ): Promise<{ loaded: LoadedEngine; compute: BigMoeCompute; changeReason: string | null }> {
    const { id } = model;
    if (!id || !placesLayers(wanted)) return { loaded: await open(wanted, "normal"), compute: wanted, changeReason: null };
    const refuse = (agreed: number, places: number): never => {
      throw new BigMoeError("npu-unavailable", t("bigmoe.error.npu", { reason: t("compute.failed.check", { agreed, places }) }));
    };
    const words = () => nextWords({
      completion: async ({ prompt }) => ({ text: await engine.nextWord(prompt, { keepPhase: true }) }),
      clearCache: async () => undefined, // No chat begins with this text.
    });
    const known = await this.ports.npuCheck.load(id, wanted);
    if (known && known.verdict !== "passed") refuse(known.agreed, known.places);
    if (known) return { loaded: await open(wanted, "normal"), compute: wanted, changeReason: null };

    setComparing(true);
    try {
      loadingPhase(t("bigmoe.phase.comparing"));
      await open("cpu_only", "comparison");
      const expected = await words();
      await engine.stop();
      loadingPhase(t("bigmoe.phase.comparing"));
      // The guard would take memory that is still being given back for a shortage.
      const native = this.ports.native();
      if (native) await settledFreeBytes({ free: this.ports.freeBytes, delay: (ms) => native.delay(ms) }).catch(() => null);
      try {
        const loaded = await open(wanted, "comparison");
        const agreed = agreement(expected, await words());
        const verdict = agreed >= CHECK_NEEDED ? "passed" as const : "failed" as const;
        await this.ports.npuCheck.save(id, wanted, { verdict, agreed, places: CHECK_PLACES });
        if (verdict === "failed") refuse(agreed, CHECK_PLACES);
        return { loaded, compute: wanted, changeReason: null };
      } catch (err) {
        await engine.stop().catch(() => undefined);
        this.notCancelled();
        // Too little memory says nothing about the mode's results.
        if (err instanceof BigMoeError && err.code === "engine-ended" && err.fastFailure !== "memory") {
          await this.ports.npuCheck.save(id, wanted, { verdict: "ended", agreed: 0, places: CHECK_PLACES });
        }
        // A part of the layers is only taken where reading on the NPU is far too slow (../../bigmoe/compute).
        if (this.trying || !this.automatic.has(id) || layersOnNpu(wanted) !== null || (err instanceof BigMoeError && err.refusal)) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        const code = outcomeOfError(err).code;
        setComparing(false);
        loadingPhase(t("bigmoe.phase.fallback", { reason: phaseReasonText(code) }));
        this.computes.set(id, "npu_reads");
        return { loaded: await open("npu_reads", "fallback"), compute: "npu_reads", changeReason: reason };
      }
    } finally {
      setComparing(false);
    }
  }

  private async readLog(native: BigMoeNative): Promise<void> {
    const status = await native.status().catch(() => null);
    if (!status) return;
    this.lastLog = status.log;
    if (status.exit) {
      const { code, signal, requested } = status.exit;
      this.lastExit = `${requested ? "stopped" : "ended by itself"}, code ${code}${signal === null ? "" : `, signal ${signal}`}`;
    }
  }

  /**
   * The session, with a process behind it. Android may end the engine while nothing is asked of
   * it, most of all in the background. Then the same model is loaded again with the same choice.
   */
  private async livingSession(): Promise<Session> {
    const session = this.session;
    if (!session) return this.fail(new BigMoeError("engine-ended", t("bigmoe.error.notRunning")), "generate");
    const native = this.ports.native();
    const status = await native?.status().catch(() => null);
    if (!native || !status || status.running) return session;
    await this.readLog(native);
    this.session = null;
    this.computes.set(session.model.id ?? "", session.compute);
    await this.load(session.model);
    return this.session ?? this.fail(new BigMoeError("engine-ended", t("bigmoe.error.notRunning")), "generate");
  }

  async generate(
    messages: BackendMessage[],
    options: BackendGenerateOptions,
    onToken?: (token: string) => void,
  ): Promise<BackendGenerateResult> {
    const session = await this.livingSession();
    const { engine, model, loaded } = session;
    const started = Date.now();
    const abort = new AbortController();
    let stopped = false;
    this.running = {
      stop: () => {
        stopped = true;
        // Cancelling lets the engine end its own turn and send what it has. Only if it cannot
        // be asked is the connection cut, which ends the turn as well.
        engine.cancel().catch(() => abort.abort());
      },
    };

    const written = answerText(onToken);
    try {
      const name = model.displayName;
      const thinking = typeof options.enableThinking === "boolean"
        ? { chat_template_kwargs: { enable_thinking: options.enableThinking } } : {};
      const fitted = await this.fit(session, messages, options, thinking);
      const { outputLimit, budget } = limits(options, loaded.contextSize, fitted.measure, session.reasons);
      const maker = options.makerSampling ? makerSampling(loaded.architecture, options.enableThinking !== false) : null;
      const kept = options.makerSampling?.except ?? [];
      const sampling = requestedSampling(ID, {
        temperature: options.temperature,
        penaltyRepeat: options.penaltyRepeat,
        ...chosenControls(options),
        ...(maker && Object.fromEntries(Object.entries(maker).filter(([control]) => !kept.includes(control)))),
      });

      let figures: EngineRunFigures = {};
      let finishReason: string | null = "cancelled";
      let cutOff: string | null = null;
      let thought: Omit<ThinkingOutcome, "asked"> | undefined;
      if (!stopped) {
        try {
          const answer = await this.answer(session, {
            messages: fitted.messages,
            promptTokens: fitted.measure.tokens,
            thinking,
            budget,
            maxTokens: outputLimit?.effective ?? options.maxTokens,
            sampling: definedOnly({
              temperature: sampling.temperature,
              repeat_penalty: sampling.penaltyRepeat,
              repeat_last_n: sampling.penaltyLastN,
              top_p: sampling.topP,
              top_k: sampling.topK,
              min_p: sampling.minP,
              seed: sampling.seed,
            }),
          }, written, { signal: abort.signal, stopped: () => stopped });
          ({ figures, finishReason, thought } = answer);
          if (written.hasThoughts()) session.reasons = true;
        } catch (err) {
          // After a stop, a broken stream is the stop. The text so far is the answer.
          if (stopped && err instanceof ChatClientError) {
            written.finish();
          } else if (err instanceof BigMoeError && err.code === "engine-ended" &&
              options.purpose === "foreground" && written.hasAnswer()) {
            // The process vanished under a visible answer. What was written stays, marked as cut
            // off, and nothing is started again before the next message.
            written.finish();
            cutOff = err.message;
            this.session = null;
            const native = this.ports.native();
            if (native) await this.readLog(native);
          } else {
            throw err;
          }
        }
      }
      if (cutOff !== null) finishReason = `${ENGINE_ENDED}${cutOff}`;
      stopped ||= finishReason === "cancelled";

      if (this.session === session) {
        if (stopped || cutOff !== null) {
          session.lastAnswerStopped = true;
          session.lastTotalTokens = null;
        } else if (options.purpose === "foreground") {
          const total = figures.totalTokens
            ?? (figures.promptTokens !== undefined && figures.writtenTokens !== undefined
              ? figures.promptTokens + figures.writtenTokens
              : null);
          session.lastAnswerStopped = false;
          session.lastTotalTokens = total;
        } else {
          // A non-foreground pass (e.g. title generation) overwrote the server's KV cache.
          session.lastTotalTokens = null;
        }
      }

      const cold = session.turns === 0;
      session.turns++;
      this.lastError = cutOff;
      const speed = speedOf(figures);
      if (model.id && Object.keys(speed).length > 0) {
        this.ports.worked.speed(model.id, session.compute, speed).catch((err) => console.warn("[bigmoe] speed not kept:", err));
      }
      const npuMissed = session.compute === "npu_reads" && !stopped &&
        figures.npuTokens === 0 && (figures.readTokens ?? 0) >= NPU_MIN_TOKENS;
      const result = written.text();
      const run = recordRun({
        purpose: options.purpose,
        backend: ID,
        backendLabel: "BigMoE",
        computeLabel: this.computeRan(session, figures, npuMissed),
        computeMode: bigMoeComputeMode(session.compute),
        ...(session.wanted !== session.compute
          ? { wantedCompute: session.wanted, ...(session.modeChangeReason ? { computeChangeReason: session.modeChangeReason } : {}) }
          : {}),
        modelName: name,
        modelId: model.id,
        artifactLabel: model.quant ? `GGUF ${model.quant}` : "GGUF",
        soc: this.probeResult?.soc ?? undefined,
        coldLoadMs: cold ? loaded.startMs + loaded.loadMs : undefined,
        reusedSession: !cold,
        promptTokens: figures.promptTokens,
        prefillMs: figures.readMs,
        cachedPromptTokens: figures.cachedTokens,
        ttftMs: figures.firstTokenMs,
        prefillTokensPerSecond: figures.readPerSecond,
        generatedTokens: figures.writtenTokens,
        generatedChars: result.length,
        decodeTokensPerSecond: figures.writtenPerSecond,
        totalMs: Date.now() - started,
        stopReason: finishReason ?? undefined,
        ...(outputLimit ? { outputLimit: thought ? { ...outputLimit, thought: { ...thought, asked: options.thinkingLimit ?? null } } : outputLimit } : {}),
        contextSize: loaded.contextSize,
        historyTrimmed: fitted.trimmed,
        requestedSampling: sampling,
      });
      if (npuMissed) {
        this.lastNpu = `did not read a prompt of ${figures.readTokens} tokens`;
        if (model.id) this.ports.ask({ modelId: model.id, modelName: name, loadFailed: false });
      }
      return {
        run,
        text: result,
        content: result,
        tokensPredicted: figures.writtenTokens ?? 0,
        tokensPerSecond: figures.writtenPerSecond ?? 0,
        tokensEvaluated: figures.promptTokens,
        stoppedByUser: stopped,
      };
    } catch (err) {
      const native = this.ports.native();
      if (native) await this.readLog(native);
      const error = err instanceof BigMoeError ? err
        : new BigMoeError("request-failed", err instanceof Error ? err.message : String(err));
      // The process is gone, and the session with it. The next turn loads the model again.
      if (error.code === "engine-ended") this.session = null;
      return this.fail(error, "generate");
    } finally {
      this.running = null;
    }
  }

  /**
   * One answer. The engine can only cut the thinking at an exact token, in the middle of a word, and
   * a model that was not finished then goes on thinking in its answer. So LODNARB ends it: after the
   * next sentence, with a closing one, and the answer is written on from there. The engine's own
   * limit stands a little higher, for a template that this does not know and for a failed cancel.
   */
  private async answer(
    { engine, model }: Session, ask: AnswerRequest, written: ReturnType<typeof answerText>,
    { signal, stopped }: { signal: AbortSignal; stopped: () => boolean },
  ): Promise<{ figures: EngineRunFigures; finishReason: string | null; thought?: Omit<ThinkingOutcome, "asked"> }> {
    const { budget, sampling } = ask;
    const chat = { model: model.displayName, messages: ask.messages, ...ask.thinking };
    const rendered = budget ? await engine.renderPrompt(chat) : null;
    const canGoOn = promptAfterThinking(rendered, "") !== null;
    const request = {
      ...chat, ...sampling,
      ...definedOnly({ max_tokens: ask.maxTokens, reasoning_budget_tokens: canGoOn ? budget! + SENTENCE_ROOM : budget }),
    };

    let read: EngineRunFigures | null = null;
    if (canGoOn && ask.promptTokens > READ_FIRST_TOKENS) {
      if (!stopped()) read = (await engine.chat({ ...request, max_tokens: 1 }, { signal })).figures;
      if (stopped()) return { figures: read ?? {}, finishReason: "cancelled" };
    }

    let tokens = 0;
    let thoughts = "";
    let answering = false;
    let limitAt: number | null = null;
    let ended: string | null = null;
    const first = await engine.chat(request, {
      signal,
      onDelta: (delta) => {
        if (ended !== null) return;
        const before = delta.replace ? "" : thoughts;
        thoughts = before + delta.reasoning;
        if (delta.reasoning && !delta.replace) tokens++;
        if (delta.content) answering = true;
        if (canGoOn && !answering && !delta.replace && tokens >= budget! && !stopped()) {
          limitAt ??= before.length;
          const end = thoughtEnd(thoughts, limitAt)
            // A sentence without an end: then at least between two words.
            ?? (tokens >= budget! + SENTENCE_ROOM - 16 && /^\s/.test(delta.reasoning) ? before.length : null);
          if (end !== null) {
            ended = thoughts.slice(0, end);
            written.add({ reasoning: `${ended.slice(before.length).trimEnd()}\n\n${CLOSING_THOUGHT}`, content: "", replace: false });
            // If this fails, the engine ends the thinking a moment later and finishes the answer itself.
            engine.cancel().catch(() => undefined);
            return;
          }
        }
        written.add(delta);
      },
    });
    const figures = { ...first.figures, ...read };
    // The request before it wrote one word: that says nothing about the speed.
    figures.writtenTokens = first.figures.writtenTokens;
    figures.writtenPerSecond = first.figures.writtenPerSecond;

    if (ended === null || first.completion.finishReason !== "cancelled") {
      const { reasoning, content, finishReason } = first.completion;
      written.finish(reasoning, content);
      const engineLimit = budget === undefined ? Infinity : canGoOn ? budget + SENTENCE_ROOM : budget;
      const end = !content.trim() ? "unfinished" as const : ended !== null || tokens >= engineLimit ? "engine" as const : "model" as const;
      return { figures, finishReason, ...(tokens > 0 ? { thought: { tokens, end } } : {}) };
    }

    const thought = { tokens, end: "limit" as const };
    figures.promptTokens ??= ask.promptTokens;
    figures.writtenTokens = tokens;
    written.finish();
    if (stopped()) return { figures, finishReason: "cancelled", thought };
    const rest = await engine.continueText({
      model: model.displayName, prompt: promptAfterThinking(rendered, ended)!, ...sampling,
      ...(ask.maxTokens === undefined ? {} : { max_tokens: Math.max(1, ask.maxTokens - tokens) }),
    }, { signal, onDelta: written.add });
    written.finish();
    figures.writtenTokens = tokens + (rest.figures.writtenTokens ?? 0);
    figures.totalTokens = rest.figures.totalTokens ?? figures.totalTokens;
    figures.writtenPerSecond = rest.figures.writtenPerSecond ?? figures.writtenPerSecond;
    return { figures, finishReason: rest.completion.finishReason, thought };
  }

  /** Null: nothing is loaded, or the engine does not tell. */
  async countText(text: string): Promise<number | null> {
    if (!this.session) return null;
    const { engine, model } = this.session;
    return engine.countTokens({ model: model.displayName, messages: [{ role: "user", content: text }] });
  }

  /** The oldest messages go when the prompt leaves no room. The engine itself would refuse it. */
  private async fit(session: Session, messages: BackendMessage[], options: BackendGenerateOptions, extra: object) {
    const { engine, loaded, model } = session;
    const counted = await engine.countTokens({ model: model.displayName, messages, ...extra });
    const estimate = estimateTokens(messages);
    const tokens = counted ?? estimate;
    const measure = { tokens, source: counted === null ? ("estimate" as const) : ("tokenizer" as const) };
    const reserve = Math.max(MIN_OUTPUT_TOKENS, Math.min(options.maxTokens ?? 512, Math.floor(loaded.contextSize / 4)));
    const room = loaded.contextSize - reserve;
    if (tokens <= room) return { messages, measure, trimmed: false };
    // The trim works with the estimate; the count says how far that is off for this text.
    const scale = estimate / Math.max(1, tokens);
    const trim = trimHistoryToFit(messages, Math.floor(room * TRIM_TO * scale), 0);
    // Many templates refuse a conversation that opens with an answer.
    const open = trim.messages.findIndex((m) => m.role !== "system");
    if (trim.trimmed && trim.messages[open]?.role === "assistant") trim.messages.splice(open, 1);
    const recount = await engine.countTokens({ model: model.displayName, messages: trim.messages, ...extra });
    return {
      messages: trim.messages as BackendMessage[],
      measure: {
        tokens: recount ?? Math.ceil(estimateTokens(trim.messages) / scale),
        source: recount === null ? ("estimate" as const) : ("tokenizer" as const),
      },
      trimmed: trim.trimmed,
    };
  }

  /** What ran, from this answer's own figures and not from the setting. */
  private computeRan({ compute, loaded }: Session, figures: EngineRunFigures, npuMissed: boolean): string {
    if (compute === "cpu_only") return "CPU";
    if (compute !== "npu_reads") {
      const gb = (mib: number) => `${((mib * 1024 * 1024) / 1e9).toFixed(1)} GB`;
      const { npuMib = 0, cpuMib = 0 } = loaded.placement ?? {};
      const layers = layersOnNpu(compute);
      const weights = `NPU ${gb(npuMib)}${cpuMib > 0 ? `, CPU ${gb(cpuMib)}` : ""}`;
      return layers === null ? `NPU only (${weights})` : `${layers} layers on NPU (${weights})`;
    }
    if ((figures.npuTokens ?? 0) > 0) return "NPU read, CPU wrote";
    if (npuMissed) return "CPU (the NPU did not read this prompt)";
    if (figures.npuTokens === 0) return "CPU (too few new words for the NPU)";
    return "CPU wrote (not reported who read)";
  }

  stop(): void {
    this.running?.stop();
  }

  async unload(): Promise<BackendCleanupReceipt> {
    const requestedAt = Date.now();
    const session = this.session;
    if (!session) {
      return cleanupReceipt({ backend: ID, session: null, requestedAt, completedAt: requestedAt,
        jsStateCleared: true, native: null, details: { lane: ID } });
    }
    let gone = false;
    let forced = false;
    let message: string | null = null;
    try {
      const stopped = await session.engine.stop();
      ({ gone, forced } = stopped);
      if (!gone) message = "The engine process is still there after a forced stop.";
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    if (gone) this.session = null;
    const native = this.ports.native();
    if (native) await this.readLog(native);
    // Whatever loads next finds the engine's memory free.
    if (native && gone) await settledFreeBytes({ free: this.ports.freeBytes, delay: (ms) => native.delay(ms) }).catch(() => null);
    return cleanupReceipt({
      backend: ID,
      session: session.identity,
      requestedAt,
      completedAt: Date.now(),
      jsStateCleared: gone,
      native: {
        attempted: true,
        // An ended process owns nothing: no memory, no NPU session.
        proof: gone ? "native-ownership" : "none",
        ownershipEmpty: gone,
        steps: [{ step: forced ? "engine process: forced stop" : "engine process: stop", ok: gone, detail: message }],
        errorCode: gone ? null : "BIGMOE_STOP_FAILED",
        errorMessage: message,
        details: { forced },
      },
      details: { lane: ID, compute: session.compute },
    });
  }

  getDiagnostics(): BackendDiagnostics {
    const inBuild = this.ports.native() !== null;
    const session = this.session;
    return {
      id: ID,
      displayName: this.displayName,
      available: inBuild,
      loaded: session !== null,
      unavailableReason: inBuild ? null : t("bigmoe.offer.noEngine"),
      details: {
        compute: session?.compute ?? "n/a",
        options: this.tuningLine() ?? "n/a",
        chipset: this.probeResult?.soc ?? "not read yet",
        npuCheck: this.lastNpu ?? "no load yet",
        weights: session?.loaded.placement
          ? `NPU ${session.loaded.placement.npuMib.toFixed(0)} MiB, CPU ${session.loaded.placement.cpuMib.toFixed(0)} MiB` : "n/a",
        contextSize: session?.loaded.contextSize ?? "n/a",
        architecture: session?.loaded.architecture ?? "n/a",
        loadMs: session?.loaded.loadMs ?? "n/a",
        turnsSinceLoad: session?.turns ?? 0,
        lastExit: this.lastExit ?? "none",
        lastError: this.lastError ?? "none",
        // Paths name the user's model files, so only the file name is kept.
        lastLog: this.lastLog.slice(-20).map((l) => l.replace(/\/[^\s'"]*\//g, "")).join("\n") || "none",
      },
    };
  }
}

/** What this answer may take, and of that the thinking, so that the answer always has its share. */
function limits(options: BackendGenerateOptions, contextSize: number, prompt: PromptMeasure, reasons: boolean) {
  const outputLimit = refineOutputLimit(options.outputLimit, contextSize, prompt);
  const room = contextSize - prompt.tokens;
  if (!outputLimit || options.enableThinking === false || options.thinkingLimit === undefined || room < MIN_OUTPUT_TOKENS) {
    return { outputLimit };
  }
  // No limit was the user's choice: then nothing is kept for the answer either.
  if (options.thinkingLimit === null) {
    return { outputLimit: { ...resolveOutputLimit(room, contextSize, prompt), thinking: undefined } };
  }
  const plan = planThinking({ answer: outputLimit.requested, room, limit: options.thinkingLimit, reasons });
  const wanted = Math.max(outputLimit.requested, reasons ? outputLimit.requested + plan.thinking : 0);
  return {
    outputLimit: { ...resolveOutputLimit(wanted, contextSize, prompt), effective: plan.maxTokens, thinking: plan.thinking },
    budget: plan.thinking,
  };
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

const THINK_END = "</think>";

/**
 * The answer as LODNARB's other lanes give it: reasoning inside `<think>`, then the text.
 *
 * The engine may take back what it sent and send the whole text again. A stream of tokens cannot
 * do that, so only what continues the shown text is passed on; the final text is always right.
 */
function answerText(onToken?: (token: string) => void) {
  let reasoning = "";
  let content = "";
  let shown = "";
  const compose = (closed: boolean) =>
    reasoning ? `<think>${reasoning}${content || closed ? "</think>\n" : ""}${content}` : content;
  const show = () => {
    const full = compose(false);
    if (!full.startsWith(shown) || full.length === shown.length) return;
    const token = full.slice(shown.length);
    shown = full;
    onToken?.(token);
  };
  return {
    add(delta: ChatDelta) {
      reasoning = delta.replace ? delta.reasoning : reasoning + delta.reasoning;
      content = delta.replace ? delta.content : content + delta.content;
      show();
    },
    finish(finalReasoning = reasoning, finalContent = content) {
      // A second end mark: the model went on thinking after the first one.
      const again = finalContent.lastIndexOf(THINK_END);
      reasoning = again < 0 ? finalReasoning : `${finalReasoning}\n\n${finalContent.slice(0, again).trim()}`;
      content = again < 0 ? finalContent : finalContent.slice(again + THINK_END.length).trimStart();
    },
    hasThoughts: () => reasoning.trim().length > 0,
    /** Something the user can read, beyond reasoning. */
    hasAnswer: () => content.trim().length > 0,
    text: () => compose(true),
  };
}
