// Deterministic fake implementation of MusicEngine for tests and the unbridged Music page.
// Never silently changes device "npu" to "cpu".

import {
  MUSIC_BACKBONE_IDS,
  MUSIC_MODELS,
  MUSIC_VAE_ID,
  matchMusicModelByHash,
  musicModelById,
  validateMusicInput,
  type MusicBackboneId,
  type MusicFault,
  type MusicJobRequest,
  type MusicModelAsset,
  type MusicModelId,
  type MusicProgress,
} from "./types";
import type {
  MusicEngine,
  MusicEngineError,
  MusicEngineState,
  MusicJobResult,
  MusicModelActionResult,
  MusicModelDownloadOptions,
  MusicModelState,
  MusicModelsApi,
  MusicModelsSnapshot,
  MusicStartResult,
} from "./engine";
import { sanitizeMusicMessage } from "./privacy";

export interface FakeMusicEngineOptions {
  /** Initially installed model IDs. Defaults to none. */
  installedModels?: MusicModelId[];
  /** Simulated free disk space in bytes. Defaults to 16 GB. */
  freeBytes?: number | null;
  /** When true, device "npu" fails with npu_unavailable instead of using CPU. */
  npuAvailable?: boolean;
  /** Simulated fault: engine returns deviceUsed "cpu" even when "npu" was requested. */
  simulateSilentCpuFallback?: boolean;
  /** Optional start refusal error. */
  failStartWith?: MusicEngineError | null;
  /** Optional runtime failure error emitted after progress ticks. */
  failRunWith?: MusicEngineError | null;
  /** Optional exception thrown when result() is called. */
  throwOnResult?: Error | null;
  /** If true, start() stays running until the test drives complete()/fail()/cancel(). */
  manualCompletion?: boolean;
  /** Progress steps emitted automatically when manualCompletion is false. */
  autoStepDelayMs?: number;
  /** Optional faults returned on completion. */
  resultFaults?: MusicFault[];
  /** Optional hash verifier override for importFile/verify tests. */
  computeHash?: (uriOrPath: string, modelId: MusicModelId | null) => Promise<{ sizeBytes: number; sha256: string }>;
}

const DEFAULT_FREE_BYTES = 16 * 1024 * 1024 * 1024;

function idleState(): MusicEngineState {
  return {
    status: "idle",
    jobId: null,
    progress: null,
    deviceUsed: null,
    error: null,
    startedAt: null,
    finishedAt: null,
  };
}

function makeProgress(stage: MusicProgress["stage"], done: number | null = null, total: number | null = null): MusicProgress {
  return {
    stage,
    done,
    total,
    fraction: done !== null && total !== null && total > 0 ? Math.min(1, done / total) : null,
  };
}

export class FakeMusicEngine implements MusicEngine {
  readonly isFake = true;
  readonly models: MusicModelsApi;
  readonly startedRequests: MusicJobRequest[] = [];
  readonly cancelledJobIds: string[] = [];

  private currentState: MusicEngineState = idleState();
  private activeRequest: MusicJobRequest | null = null;
  private results = new Map<string, MusicJobResult>();
  private stateListeners = new Set<(state: MusicEngineState) => void>();
  private modelListeners = new Set<(snapshot: MusicModelsSnapshot) => void>();
  private modelStates = new Map<MusicModelId, MusicModelState>();
  private freeSpaceBytes: number | null;
  private activeTransferId: MusicModelId | null = null;
  private transferCancelRequested = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();

  private npuAvailable: boolean;
  private simulateSilentCpuFallback: boolean;
  private failStartWith: MusicEngineError | null;
  private failRunWith: MusicEngineError | null;
  private throwOnResult: Error | null;
  private manualCompletion: boolean;
  private autoStepDelayMs: number;
  private resultFaults: MusicFault[];
  private computeHash?: FakeMusicEngineOptions["computeHash"];

  constructor(options: FakeMusicEngineOptions = {}) {
    this.freeSpaceBytes = options.freeBytes === undefined ? DEFAULT_FREE_BYTES : options.freeBytes;
    this.npuAvailable = options.npuAvailable ?? true;
    this.simulateSilentCpuFallback = options.simulateSilentCpuFallback ?? false;
    this.failStartWith = options.failStartWith ?? null;
    this.failRunWith = options.failRunWith ?? null;
    this.throwOnResult = options.throwOnResult ?? null;
    this.manualCompletion = options.manualCompletion ?? false;
    this.autoStepDelayMs = options.autoStepDelayMs ?? 10;
    this.resultFaults = options.resultFaults ?? [];
    this.computeHash = options.computeHash;

    const installed = new Set<MusicModelId>(options.installedModels ?? []);
    for (const asset of MUSIC_MODELS) {
      const isInstalled = installed.has(asset.id);
      this.modelStates.set(asset.id, {
        asset,
        status: isInstalled ? "installed" : "not_installed",
        bytesDownloaded: isInstalled ? asset.sizeBytes : 0,
        verified: isInstalled,
        resumable: false,
        filePath: isInstalled ? `fake://models/${asset.fileName}` : null,
        error: null,
      });
    }

    this.models = {
      list: async () => this.snapshotModels().models,
      freeBytes: async () => this.freeSpaceBytes,
      download: (modelId, downloadOptions) => this.downloadModel(modelId, downloadOptions),
      resume: (modelId) => this.downloadModel(modelId, { resume: true }),
      importFile: (uri, expectedModelId) => this.importModelFile(uri, expectedModelId),
      verify: (modelId) => this.verifyModel(modelId),
      cancelTransfer: async () => {
        if (!this.activeTransferId) return;
        this.transferCancelRequested = true;
        const current = this.modelStates.get(this.activeTransferId);
        if (current && current.status === "downloading") {
          this.modelStates.set(current.asset.id, {
            ...current,
            status: "paused",
            resumable: current.bytesDownloaded > 0,
            error: { code: "cancelled" },
          });
        }
        this.activeTransferId = null;
        this.emitModels();
      },
      delete: async (modelId) => this.deleteModel(modelId),
    };
  }

  /** Test helpers */
  setFreeBytes(bytes: number | null): void {
    this.freeSpaceBytes = bytes;
    this.emitModels();
  }

  setNpuAvailable(available: boolean): void {
    this.npuAvailable = available;
  }

  setPartialDownload(modelId: MusicModelId, bytesDownloaded: number): void {
    const existing = this.modelStates.get(modelId);
    if (!existing) return;
    this.modelStates.set(modelId, {
      ...existing,
      status: "paused",
      bytesDownloaded: Math.max(0, Math.min(existing.asset.sizeBytes, bytesDownloaded)),
      verified: false,
      resumable: true,
      filePath: null,
      error: null,
    });
    this.emitModels();
  }

  setProgress(stage: MusicProgress["stage"], done: number | null, total: number | null): void {
    if (this.currentState.status !== "running") return;
    this.updateState({ progress: makeProgress(stage, done, total) });
  }

  completeActiveJob(overrides: Partial<MusicJobResult> = {}): void {
    const req = this.activeRequest;
    if (!req || this.currentState.status === "completed" || this.currentState.status === "cancelled" || this.currentState.status === "failed") {
      return;
    }
    const deviceUsed: "npu" | "cpu" =
      overrides.deviceUsed ??
      (this.simulateSilentCpuFallback
        ? "cpu"
        : req.device === "cpu"
          ? "cpu"
          : this.npuAvailable
            ? "npu"
            : "cpu");

    const jobResult: MusicJobResult = {
      jobId: req.jobId,
      filePath: overrides.filePath ?? `fake://outputs/${req.jobId}.${req.format === "mp3" ? "mp3" : req.format.startsWith("flac") ? "flac" : "wav"}`,
      format: overrides.format ?? req.format,
      durationSeconds: overrides.durationSeconds ?? req.seconds,
      sizeBytes: overrides.sizeBytes ?? Math.max(1024, Math.round(req.seconds * 24_000)),
      deviceUsed,
      faults: overrides.faults ?? this.resultFaults,
    };
    this.results.set(req.jobId, jobResult);
    this.activeRequest = null;
    this.updateState({
      status: "completed",
      progress: makeProgress("done", 1, 1),
      deviceUsed,
      error: null,
      finishedAt: Date.now(),
    });
  }

  failActiveJob(error: MusicEngineError): void {
    const req = this.activeRequest;
    if (!req || this.currentState.status === "completed" || this.currentState.status === "cancelled" || this.currentState.status === "failed") {
      return;
    }
    const safeError: MusicEngineError = {
      code: error.code,
      detail: error.detail ? sanitizeMusicMessage(error.detail, req) : undefined,
    };
    this.activeRequest = null;
    this.updateState({
      status: "failed",
      progress: makeProgress("failed"),
      error: safeError,
      finishedAt: Date.now(),
    });
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  subscribe(listener: (state: MusicEngineState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.cloneState());
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  subscribeModels(listener: (snapshot: MusicModelsSnapshot) => void): () => void {
    this.modelListeners.add(listener);
    listener(this.snapshotModels());
    return () => {
      this.modelListeners.delete(listener);
    };
  }

  async state(jobId?: string): Promise<MusicEngineState> {
    if (jobId && this.currentState.jobId && this.currentState.jobId !== jobId) {
      return idleState();
    }
    return this.cloneState();
  }

  async start(request: MusicJobRequest): Promise<MusicStartResult> {
    this.startedRequests.push({ ...request });

    if (this.currentState.status === "running" || this.currentState.status === "cancelling") {
      return { ok: false, jobId: request.jobId, error: { code: "busy" } };
    }

    if (this.failStartWith) {
      const safeError: MusicEngineError = {
        code: this.failStartWith.code,
        detail: this.failStartWith.detail ? sanitizeMusicMessage(this.failStartWith.detail, request) : undefined,
      };
      this.updateState({
        status: "failed",
        jobId: request.jobId,
        progress: makeProgress("failed"),
        deviceUsed: null,
        error: safeError,
        startedAt: Date.now(),
        finishedAt: Date.now(),
      });
      return { ok: false, jobId: request.jobId, error: safeError };
    }

    const errors = validateMusicInput(request, {
      style: request.style,
      lyrics: request.lyrics,
      abc: request.abc ?? "",
    });
    if (errors.length > 0) {
      const err: MusicEngineError = {
        code: "invalid_request",
        detail: errors.map((e) => `${e.field}:${e.code}`).join(", "),
      };
      return { ok: false, jobId: request.jobId, error: err };
    }

    if (!this.isModelReady(request.model) || !this.isModelReady(MUSIC_VAE_ID)) {
      return { ok: false, jobId: request.jobId, error: { code: "model_missing" } };
    }

    // Strict NPU rule: "npu" fails instead of silently falling back to CPU.
    if (request.device === "npu" && !this.npuAvailable && !this.simulateSilentCpuFallback) {
      const err: MusicEngineError = { code: "npu_unavailable" };
      this.updateState({
        status: "failed",
        jobId: request.jobId,
        progress: makeProgress("failed"),
        deviceUsed: null,
        error: err,
        startedAt: Date.now(),
        finishedAt: Date.now(),
      });
      return { ok: false, jobId: request.jobId, error: err };
    }

    const now = Date.now();
    this.activeRequest = { ...request };
    this.currentState = {
      status: "running",
      jobId: request.jobId,
      progress: makeProgress("start"),
      deviceUsed: this.simulateSilentCpuFallback ? "cpu" : request.device === "cpu" ? "cpu" : this.npuAvailable ? "npu" : "cpu",
      error: null,
      startedAt: now,
      finishedAt: null,
    };
    this.emitState();

    if (!this.manualCompletion) {
      this.scheduleAutoRun(request);
    }

    return { ok: true, jobId: request.jobId };
  }

  async cancel(jobId: string): Promise<void> {
    this.cancelledJobIds.push(jobId);
    if (!this.activeRequest || this.activeRequest.jobId !== jobId) return;
    if (this.currentState.status !== "running" && this.currentState.status !== "cancelling") return;
    this.dispose();
    this.activeRequest = null;
    this.updateState({
      status: "cancelled",
      progress: makeProgress("failed"),
      error: { code: "cancelled" },
      finishedAt: Date.now(),
    });
  }

  async result(jobId: string): Promise<MusicJobResult | null> {
    if (this.throwOnResult) throw this.throwOnResult;
    const found = this.results.get(jobId);
    return found ? { ...found, faults: [...found.faults] } : null;
  }

  private scheduleAutoRun(request: MusicJobRequest): void {
    const steps: MusicProgress[] = [
      makeProgress("load_lm"),
      ...(request.score !== "off" && !request.abc ? [makeProgress("plan", 1, 2)] : []),
      makeProgress("semantic", 1, 2),
      makeProgress("semantic", 2, 2),
      makeProgress("nar", 1, request.steps),
      makeProgress("nar", request.steps, request.steps),
      makeProgress("vae", 1, 2),
      makeProgress("vae", 2, 2),
    ];
    let index = 0;
    const tick = () => {
      if (!this.activeRequest || this.activeRequest.jobId !== request.jobId) return;
      if (index < steps.length) {
        this.updateState({ progress: steps[index++] });
        if (this.failRunWith && index >= 2) {
          this.failActiveJob(this.failRunWith);
          return;
        }
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          tick();
        }, this.autoStepDelayMs);
        this.timers.add(timer);
      } else {
        this.completeActiveJob();
      }
    };
    const initial = setTimeout(() => {
      this.timers.delete(initial);
      tick();
    }, this.autoStepDelayMs);
    this.timers.add(initial);
  }

  private isModelReady(id: MusicModelId): boolean {
    const st = this.modelStates.get(id);
    return Boolean(st && st.status === "installed" && st.verified);
  }

  private async downloadModel(modelId: MusicModelId, options?: MusicModelDownloadOptions): Promise<MusicModelActionResult> {
    const current = this.modelStates.get(modelId);
    if (!current) return { ok: false, modelId, error: { code: "unknown_model" } };
    if (this.activeTransferId && this.activeTransferId !== modelId) {
      return { ok: false, modelId, error: { code: "busy" } };
    }

    const startOffset = options?.resume && current.resumable ? current.bytesDownloaded : 0;
    const remainingBytes = Math.max(0, current.asset.sizeBytes - startOffset);
    if (this.freeSpaceBytes !== null && this.freeSpaceBytes < remainingBytes) {
      const error: MusicEngineError = { code: "insufficient_space" };
      this.modelStates.set(modelId, { ...current, status: "failed", error });
      this.emitModels();
      return { ok: false, modelId, error };
    }

    this.activeTransferId = modelId;
    this.transferCancelRequested = false;

    const half = Math.max(startOffset, Math.round(startOffset + remainingBytes * 0.5));
    this.modelStates.set(modelId, {
      ...current,
      status: "downloading",
      bytesDownloaded: half,
      verified: false,
      resumable: true,
      error: null,
    });
    this.emitModels();

    if (this.transferCancelRequested) {
      return { ok: false, modelId, error: { code: "cancelled" } };
    }

    this.modelStates.set(modelId, {
      ...current,
      status: "verifying",
      bytesDownloaded: current.asset.sizeBytes,
      verified: false,
      resumable: false,
      error: null,
    });
    this.emitModels();

    if (this.computeHash) {
      const digest = await this.computeHash(`fake://models/${current.asset.fileName}`, modelId);
      if (digest.sizeBytes !== current.asset.sizeBytes || digest.sha256.toLowerCase() !== current.asset.sha256.toLowerCase()) {
        const error: MusicEngineError = { code: "sha256_mismatch" };
        this.activeTransferId = null;
        this.modelStates.set(modelId, {
          ...current,
          status: "failed",
          bytesDownloaded: current.asset.sizeBytes,
          verified: false,
          resumable: false,
          filePath: null,
          error,
        });
        this.emitModels();
        return { ok: false, modelId, error };
      }
    }

    if (this.freeSpaceBytes !== null) {
      this.freeSpaceBytes = Math.max(0, this.freeSpaceBytes - remainingBytes);
    }
    this.activeTransferId = null;
    this.modelStates.set(modelId, {
      ...current,
      status: "installed",
      bytesDownloaded: current.asset.sizeBytes,
      verified: true,
      resumable: false,
      filePath: `fake://models/${current.asset.fileName}`,
      error: null,
    });
    this.emitModels();
    return { ok: true, modelId };
  }

  private async importModelFile(uri: string, expectedModelId?: MusicModelId): Promise<MusicModelActionResult> {
    if (!uri.trim()) return { ok: false, modelId: expectedModelId ?? null, error: { code: "invalid_request" } };
    const matchedByName =
      (expectedModelId ? musicModelById(expectedModelId) : undefined) ??
      MUSIC_MODELS.find((m) => uri.toLowerCase().includes(m.fileName.toLowerCase()));

    if (this.computeHash) {
      const digest = await this.computeHash(uri, matchedByName?.id ?? null);
      const matchedByHash = matchMusicModelByHash(digest.sizeBytes, digest.sha256);
      if (!matchedByHash || (expectedModelId && matchedByHash.id !== expectedModelId)) {
        const targetId = expectedModelId ?? matchedByName?.id ?? null;
        if (targetId) {
          const existing = this.modelStates.get(targetId);
          if (existing) {
            this.modelStates.set(targetId, { ...existing, status: "failed", verified: false, error: { code: "sha256_mismatch" } });
            this.emitModels();
          }
        }
        return { ok: false, modelId: targetId, error: { code: "sha256_mismatch" } };
      }
      const existing = this.modelStates.get(matchedByHash.id)!;
      if (this.freeSpaceBytes !== null && this.freeSpaceBytes < matchedByHash.sizeBytes) {
        const error: MusicEngineError = { code: "insufficient_space" };
        this.modelStates.set(matchedByHash.id, { ...existing, status: "failed", error });
        this.emitModels();
        return { ok: false, modelId: matchedByHash.id, error };
      }
      if (this.freeSpaceBytes !== null) {
        this.freeSpaceBytes = Math.max(0, this.freeSpaceBytes - matchedByHash.sizeBytes);
      }
      this.modelStates.set(matchedByHash.id, {
        ...existing,
        status: "installed",
        bytesDownloaded: matchedByHash.sizeBytes,
        verified: true,
        resumable: false,
        filePath: uri,
        error: null,
      });
      this.emitModels();
      return { ok: true, modelId: matchedByHash.id };
    }

    if (!matchedByName) {
      return { ok: false, modelId: expectedModelId ?? null, error: { code: "unknown_model" } };
    }
    const existing = this.modelStates.get(matchedByName.id)!;
    if (this.freeSpaceBytes !== null && this.freeSpaceBytes < matchedByName.sizeBytes) {
      const error: MusicEngineError = { code: "insufficient_space" };
      this.modelStates.set(matchedByName.id, { ...existing, status: "failed", error });
      this.emitModels();
      return { ok: false, modelId: matchedByName.id, error };
    }
    if (this.freeSpaceBytes !== null) {
      this.freeSpaceBytes = Math.max(0, this.freeSpaceBytes - matchedByName.sizeBytes);
    }
    this.modelStates.set(matchedByName.id, {
      ...existing,
      status: "installed",
      bytesDownloaded: matchedByName.sizeBytes,
      verified: true,
      resumable: false,
      filePath: uri,
      error: null,
    });
    this.emitModels();
    return { ok: true, modelId: matchedByName.id };
  }

  private async verifyModel(modelId: MusicModelId): Promise<MusicModelActionResult> {
    const existing = this.modelStates.get(modelId);
    if (!existing) return { ok: false, modelId, error: { code: "unknown_model" } };
    if (!existing.filePath) return { ok: false, modelId, error: { code: "not_found" } };

    this.modelStates.set(modelId, { ...existing, status: "verifying", error: null });
    this.emitModels();

    if (this.computeHash) {
      const digest = await this.computeHash(existing.filePath, modelId);
      if (digest.sizeBytes !== existing.asset.sizeBytes || digest.sha256.toLowerCase() !== existing.asset.sha256.toLowerCase()) {
        const error: MusicEngineError = { code: "sha256_mismatch" };
        this.modelStates.set(modelId, { ...existing, status: "failed", verified: false, error });
        this.emitModels();
        return { ok: false, modelId, error };
      }
    }

    this.modelStates.set(modelId, { ...existing, status: "installed", verified: true, error: null });
    this.emitModels();
    return { ok: true, modelId };
  }

  private async deleteModel(modelId: MusicModelId): Promise<MusicModelActionResult> {
    const existing = this.modelStates.get(modelId);
    if (!existing) return { ok: false, modelId, error: { code: "unknown_model" } };
    if (this.activeTransferId === modelId) {
      this.activeTransferId = null;
      this.transferCancelRequested = true;
    }
    if (this.freeSpaceBytes !== null && existing.bytesDownloaded > 0) {
      this.freeSpaceBytes += existing.bytesDownloaded;
    }
    this.modelStates.set(modelId, {
      ...existing,
      status: "not_installed",
      bytesDownloaded: 0,
      verified: false,
      resumable: false,
      filePath: null,
      error: null,
    });
    this.emitModels();
    return { ok: true, modelId };
  }

  private cloneState(): MusicEngineState {
    return {
      ...this.currentState,
      progress: this.currentState.progress ? { ...this.currentState.progress } : null,
      error: this.currentState.error ? { ...this.currentState.error } : null,
    };
  }

  private snapshotModels(): MusicModelsSnapshot {
    return {
      models: MUSIC_MODELS.map((m) => {
        const s = this.modelStates.get(m.id)!;
        return { ...s, error: s.error ? { ...s.error } : null };
      }),
      freeBytes: this.freeSpaceBytes,
      activeTransferId: this.activeTransferId,
    };
  }

  private updateState(patch: Partial<MusicEngineState>): void {
    this.currentState = { ...this.currentState, ...patch };
    this.emitState();
  }

  private emitState(): void {
    const snap = this.cloneState();
    for (const l of this.stateListeners) l(snap);
  }

  private emitModels(): void {
    const snap = this.snapshotModels();
    for (const l of this.modelListeners) l(snap);
  }
}

export function missingRequiredModels(
  models: MusicModelState[],
  selectedBackbone: MusicBackboneId,
): MusicModelAsset[] {
  const missing: MusicModelAsset[] = [];
  const backboneReady = models.some(
    (m) =>
      m.asset.id === selectedBackbone &&
      MUSIC_BACKBONE_IDS.includes(selectedBackbone) &&
      m.status === "installed" &&
      m.verified,
  );
  if (!backboneReady) {
    const asset = MUSIC_MODELS.find((m) => m.id === selectedBackbone);
    if (asset) missing.push(asset);
  }
  const vaeReady = models.some(
    (m) => m.asset.id === MUSIC_VAE_ID && m.status === "installed" && m.verified,
  );
  if (!vaeReady) {
    const asset = MUSIC_MODELS.find((m) => m.id === MUSIC_VAE_ID);
    if (asset) missing.push(asset);
  }
  return missing;
}

export function isRequiredModelSetInstalled(models: MusicModelState[], selectedBackbone: MusicBackboneId): boolean {
  return missingRequiredModels(models, selectedBackbone).length === 0;
}
