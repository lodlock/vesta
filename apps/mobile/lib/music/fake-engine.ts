// Deterministic fake implementation of MusicEngine for tests and the unbridged Music page.
// Never silently changes device "npu" to "cpu".

import {
  MUSIC_BACKBONE_IDS,
  MUSIC_MODELS,
  MUSIC_TRANSCRIBER_IDS,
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
  MusicAbcConvertResult,
  MusicAbcValidateResult,
  MusicEngine,
  MusicEngineError,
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
  MusicPreflightFinding,
  MusicPreflightResult,
  MusicQueuedItem,
  MusicQueueState,
  MusicRetagResult,
  MusicScoreCompareResult,
  MusicScoreDurationResult,
  MusicScoreSourceResult,
  MusicSongRecordMetaResult,
  MusicSongTags,
  MusicSongTagsResult,
  MusicStartResult,
  MusicStripChordsResult,
  MusicUnfinishedSong,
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
  private songTagsById = new Map<string, MusicSongTags>();
  private fixAvailabilityById = new Map<string, MusicFixAvailability>();
  private unfinishedMap = new Map<string, MusicUnfinishedSong>();
  private queueItems: Array<{ item: MusicQueuedItem; request: MusicJobRequest }> = [];
  private queueHeld = false;
  private queueCool = true;
  private queueSeq = 1;
  private queueHostWait: string | null = null;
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

  setQueueCoolForTest(cool: boolean): void {
    this.queueCool = cool;
  }

  setFixAvailability(libraryId: string, info: MusicFixAvailability): void {
    this.fixAvailabilityById.set(libraryId, info);
  }

  addUnfinishedForTest(id: string): void {
    this.unfinishedMap.set(id, {
      id,
      seconds: 60,
      musicSeconds: 18,
      musicDone: false,
      soundSteps: 0,
      steps: 32,
      hasCheckpoint: true,
      modelId: "yue2-3b-q5_k_m",
      format: "mp3",
      score: "full",
      isFix: false,
      newEnding: false,
      progressText: "18 s of music written",
    });
  }

  setProgress(stage: MusicProgress["stage"], done: number | null, total: number | null): void {
    if (this.currentState.status !== "running") return;
    this.updateState({ progress: makeProgress(stage, done, total) });
  }

  completeActiveJob(overrides: Partial<MusicJobResult> = {}): void {
    const req = this.activeRequest;
    if (!req || this.currentState.status === "completed" || this.currentState.status === "cancelled" || this.currentState.status === "paused" || this.currentState.status === "failed") {
      return;
    }
    this.unfinishedMap.delete(req.jobId);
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
      truncated: overrides.truncated,
      restedSeconds: overrides.restedSeconds,
      fadedSeconds: overrides.fadedSeconds,
      scoreGenerated: overrides.scoreGenerated ?? (req.score !== "off" && !req.abc),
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
    if (!req || this.currentState.status === "completed" || this.currentState.status === "cancelled" || this.currentState.status === "paused" || this.currentState.status === "failed") {
      return;
    }
    this.unfinishedMap.delete(req.jobId);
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

    const errors = validateMusicInput(
      {
        ...request,
        abcTemp: request.abcSampling?.temperature ?? null,
        abcTopP: request.abcSampling?.topP ?? null,
        abcTopK: request.abcSampling?.topK ?? null,
        abcRepPenalty: request.abcSampling?.repetitionPenalty ?? null,
        abcPenaltyWindow: request.abcSampling?.penaltyWindow ?? null,
        semTemp: request.semanticSampling?.temperature ?? null,
        semTopP: request.semanticSampling?.topP ?? null,
        semTopK: request.semanticSampling?.topK ?? null,
        semRepPenalty: request.semanticSampling?.repetitionPenalty ?? null,
        semPenaltyWindow: request.semanticSampling?.penaltyWindow ?? null,
      },
      {
        style: request.style,
        lyrics: request.lyrics,
        abc: request.abc ?? "",
      },
    );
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
      pausable: true,
      paused: false,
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

  async measureScoreDuration(abc: string): Promise<MusicScoreDurationResult> {
    const trimmed = abc.trim();
    if (!trimmed) {
      return {
        ok: false,
        nominalSeconds: null,
        suggestedCapSeconds: null,
        measureCount: null,
        bpm: null,
        clampedToLimit: false,
        scoreSha256: null,
        errorMessage: "No ABC score present to measure.",
        infoMessage: "No ABC score present to measure.",
      };
    }
    const parsed = parseSimpleNativeAbc(trimmed);
    if (!parsed) {
      const msg = "Score is not valid native YuE2 ABC.";
      return {
        ok: false,
        nominalSeconds: null,
        suggestedCapSeconds: null,
        measureCount: null,
        bpm: null,
        clampedToLimit: false,
        scoreSha256: null,
        errorMessage: msg,
        infoMessage: msg,
      };
    }
    const rawCap = Math.ceil(parsed.nominalSeconds + Math.max(20, 0.15 * parsed.nominalSeconds));
    const cap = Math.max(1, Math.min(600, rawCap));
    const clamped = rawCap > 600;
    const infoMessage = `Score: ${parsed.nominalSeconds.toFixed(1)} s (${parsed.measureCount} ${parsed.measureCount === 1 ? "bar" : "bars"}, ${parsed.bpm} BPM) -> cap ${cap} s${clamped ? " (clamped to 600 s engine limit)" : ""}`;
    return {
      ok: true,
      nominalSeconds: parsed.nominalSeconds,
      suggestedCapSeconds: cap,
      measureCount: parsed.measureCount,
      bpm: parsed.bpm,
      clampedToLimit: clamped,
      scoreSha256: simpleHash(trimmed),
      errorMessage: null,
      infoMessage,
    };
  }

  async estimateMemory(request: MusicJobRequest): Promise<MusicMemoryEstimateResult> {
    const modelBytes = musicModelById(request.model)?.sizeBytes ?? 2_622_936_832;
    const plan = computeFakeMemoryPlan(request, modelBytes);
    let longest = request.seconds;
    if (!plan.fits) {
      longest = 0;
      for (let s = 1; s <= 600; s++) {
        if (computeFakeMemoryPlan({ ...request, seconds: s }, modelBytes).fits) longest = s;
        else break;
      }
    }
    return {
      ok: true,
      ...plan,
      longestFittingSeconds: longest,
      errorMessage: null,
    };
  }

  async preflightCheck(request: MusicJobRequest): Promise<MusicPreflightResult> {
    const findings: MusicPreflightFinding[] = [];
    const abcText = request.abc?.trim() ?? "";
    let scoreNominalSeconds: number | null = null;
    let scoreSuggestedCapSeconds: number | null = null;
    if (abcText) {
      const dur = await this.measureScoreDuration(abcText);
      if (!dur.ok) {
        findings.push({
          severity: "ERROR",
          code: "abc",
          message: dur.errorMessage ?? "ABC is not in YuE2's native dialect.",
        });
      } else {
        scoreNominalSeconds = dur.nominalSeconds;
        scoreSuggestedCapSeconds = dur.suggestedCapSeconds;
      }
    }
    const abcInLyrics = looksLikeAbcText(request.lyrics);
    if (abcInLyrics) {
      findings.push({
        severity: "WARNING",
        code: "abc_in_lyrics",
        message:
          "ABC notation detected in Lyrics. Left in Lyrics, YuE2 treats it as lyrics text conditioning and writes its own score instead of using the ABC field.",
      });
    }
    if (!request.style.trim()) {
      findings.push({
        severity: "WARNING",
        code: "style",
        message: "Style is empty; describe genre, instruments, voice, language and tempo.",
      });
    }
    const ok = findings.every((f) => f.severity !== "ERROR");
    return {
      ok,
      findings,
      abcInLyrics,
      scoreNominalSeconds,
      scoreSuggestedCapSeconds,
    };
  }

  async stripChords(abc: string): Promise<MusicStripChordsResult> {
    const trimmed = abc.trim();
    if (!trimmed) return { ok: false, abc: null, errorMessage: "No ABC score to strip." };
    const stripped = trimmed.replace(/"[^"]*"/g, "");
    return { ok: true, abc: stripped, errorMessage: null };
  }

  async renderMelodyMidi(abc: string): Promise<MusicMelodyMidiResult> {
    const parsed = parseSimpleNativeAbc(abc.trim());
    if (!parsed) {
      return { ok: false, filePath: null, errorMessage: "Score is not valid native YuE2 ABC." };
    }
    return {
      ok: true,
      filePath: `fake://cache/melody-${simpleHash(abc.trim())}.mid`,
      errorMessage: null,
    };
  }

  async compareScores(inputAbc: string, outputAbc: string): Promise<MusicScoreCompareResult> {
    const a = parseSimpleNativeAbc(inputAbc.trim());
    const b = parseSimpleNativeAbc(outputAbc.trim());
    if (!a || !b) {
      return { ok: false, match: false, summary: "", errorMessage: "Could not compare scores." };
    }
    const diffs: string[] = [];
    if (a.bpm !== b.bpm) diffs.push(`Tempo changed from ${a.bpm} BPM to ${b.bpm} BPM`);
    if (a.measureCount !== b.measureCount) diffs.push(`Measures changed from ${a.measureCount} to ${b.measureCount}`);
    const exact = inputAbc.trim() === outputAbc.trim();
    if (!exact && diffs.length === 0) diffs.push("Score text differs.");
    const summary = [
      `Score comparison: ${exact ? "MATCH (exact symbolic equality)" : "DIFFERENCES FOUND"}`,
      `Tempo: ${a.bpm} BPM -> ${b.bpm} BPM`,
      `Measures: ${a.measureCount} -> ${b.measureCount}`,
      ...(diffs.length > 0 ? ["Summary of changes:", ...diffs.map((d) => `  - ${d}`)] : []),
    ].join("\n");
    return { ok: true, match: exact, summary, errorMessage: null };
  }

  async getSongTags(libraryId: string): Promise<MusicSongTagsResult> {
    const saved = this.songTagsById.get(libraryId);
    if (!saved) {
      return { ok: false, tags: null, errorMessage: null };
    }
    return {
      ok: true,
      tags: { ...saved, custom: saved.custom.map((c) => ({ ...c })) },
      errorMessage: null,
    };
  }

  async retagSong(libraryId: string, tags: MusicSongTags): Promise<MusicRetagResult> {
    const err = validateCustomSongTags(tags);
    if (err) {
      return { ok: false, title: null, errorMessage: err };
    }
    const cleaned: MusicSongTags = {
      ...tags,
      title: tags.title.trim(),
      custom: tags.custom
        .map((c) => ({ key: c.key.trim(), value: c.value }))
        .filter((c) => c.key.length > 0),
    };
    this.songTagsById.set(libraryId, cleaned);
    return { ok: true, title: cleaned.title, errorMessage: null };
  }

  async checkFix(libraryId: string): Promise<MusicFixAvailability> {
    return (
      this.fixAvailabilityById.get(libraryId) ?? {
        canFix: false,
        fixReason: "This song's music tokens were not kept or were deleted.",
        canNewEnding: false,
        newEndingReason: "This song's music tokens were not kept or were deleted.",
        faults: [],
      }
    );
  }

  async startFix(
    libraryId: string,
    newEnding: boolean,
    jobId: string,
    _heat: string,
    _npuSessions: string,
    _power: string,
    device: string,
    _cpuThreads: number,
  ): Promise<MusicStartResult> {
    const info = await this.checkFix(libraryId);
    if (newEnding && !info.canNewEnding) {
      return { ok: false, jobId, error: { code: "invalid_request", detail: info.newEndingReason ?? undefined } };
    }
    if (!newEnding && !info.canFix) {
      return { ok: false, jobId, error: { code: "invalid_request", detail: info.fixReason ?? undefined } };
    }
    if (this.currentState.status === "running" || this.currentState.status === "cancelling") {
      return { ok: false, jobId, error: { code: "busy" } };
    }
    const req: MusicJobRequest = {
      jobId,
      model: "yue2-3b-q5_k_m",
      score: "full",
      adherenceMode: "creative",
      lengthMode: "auto",
      seconds: 60,
      seed: 1,
      lmSeed: null,
      steps: 32,
      guidance: null,
      abcSampling: null,
      semanticSampling: null,
      format: "mp3",
      device: device === "cpu" ? "cpu" : device === "auto" ? "auto" : "npu",
      power: "sustained_high_performance",
      npuSessions: "auto",
      cpuThreads: 8,
      heat: "ease",
      endWithScore: true,
      faults: "ask",
      style: "",
      lyrics: "",
      abc: null,
    };
    this.activeRequest = req;
    this.currentState = {
      status: "running",
      jobId,
      progress: makeProgress("semantic", 1, 2),
      deviceUsed: device === "cpu" ? "cpu" : "npu",
      pausable: true,
      paused: false,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    };
    this.emitState();
    return { ok: true, jobId };
  }

  async pause(jobId: string): Promise<void> {
    const req = this.activeRequest;
    if (!req || req.jobId !== jobId) return;
    if (this.currentState.status !== "running") return;
    this.dispose();
    this.queueHeld = true; // as the real engine does
    this.unfinishedMap.set(jobId, {
      id: jobId,
      seconds: req.seconds,
      musicSeconds: Math.min(req.seconds, 12),
      musicDone: false,
      soundSteps: 0,
      steps: req.steps,
      hasCheckpoint: true,
      modelId: req.model,
      format: req.format,
      score: req.score,
      isFix: false,
      newEnding: false,
      progressText: `${Math.min(req.seconds, 12)} s of music written`,
    });
    this.activeRequest = null;
    this.updateState({
      status: "paused",
      paused: true,
      pausable: false,
      progress: makeProgress("failed"),
      error: { code: "cancelled" },
      finishedAt: Date.now(),
    });
  }

  async listUnfinished(): Promise<MusicUnfinishedSong[]> {
    return Array.from(this.unfinishedMap.values());
  }

  async resume(libraryId: string, jobId: string, _heat: string): Promise<MusicStartResult> {
    const u = this.unfinishedMap.get(libraryId);
    if (!u) {
      return { ok: false, jobId, error: { code: "not_found", detail: "This song can no longer be continued." } };
    }
    this.unfinishedMap.delete(libraryId);
    const req: MusicJobRequest = {
      jobId,
      model: (MUSIC_BACKBONE_IDS.includes(u.modelId as MusicBackboneId) ? u.modelId : "yue2-3b-q5_k_m") as MusicBackboneId,
      score: u.score === "off" || u.score === "melody" ? u.score : "full",
      adherenceMode: "creative",
      lengthMode: "auto",
      seconds: u.seconds,
      seed: 1,
      lmSeed: null,
      steps: u.steps,
      guidance: null,
      abcSampling: null,
      semanticSampling: null,
      format: "mp3",
      device: "npu",
      power: "sustained_high_performance",
      npuSessions: "auto",
      cpuThreads: 8,
      heat: "ease",
      endWithScore: true,
      faults: "ask",
      style: "",
      lyrics: "",
      abc: null,
    };
    this.activeRequest = req;
    this.currentState = {
      status: "running",
      jobId,
      progress: makeProgress("semantic", 1, 2),
      deviceUsed: "npu",
      pausable: true,
      paused: false,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    };
    this.emitState();
    return { ok: true, jobId };
  }

  async deleteUnfinished(libraryId: string): Promise<boolean> {
    return this.unfinishedMap.delete(libraryId);
  }

  async scrubAllSongTexts(): Promise<number> {
    const count = this.unfinishedMap.size + this.queueItems.length;
    this.unfinishedMap.clear();
    this.queueItems = [];
    return count;
  }

  async enqueue(request: MusicJobRequest): Promise<MusicEnqueueResult> {
    const id = `q-${this.queueSeq++}`;
    this.queueItems.push({
      item: {
        id,
        seconds: request.seconds,
        modelId: request.model,
        format: request.format,
        score: request.score,
        seed: request.seed,
        steps: request.steps,
        guidance: request.guidance,
        styleBytes: new TextEncoder().encode(request.style).length,
        lyricsBytes: new TextEncoder().encode(request.lyrics).length,
        abcBytes: request.abc ? new TextEncoder().encode(request.abc).length : 0,
        isFix: false,
        newEnding: false,
      },
      request: { ...request, jobId: id },
    });
    return { ok: true, id, errorMessage: null };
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
    const id = `qf-${this.queueSeq++}`;
    const request: MusicJobRequest = {
      jobId: id,
      model: "yue2-3b-q5_k_m",
      score: "full",
      adherenceMode: "creative",
      lengthMode: "auto",
      seconds: 60,
      seed: 1,
      lmSeed: null,
      steps: 32,
      guidance: null,
      abcSampling: null,
      semanticSampling: null,
      format: "mp3",
      device: device as MusicJobRequest["device"],
      power: power as MusicJobRequest["power"],
      npuSessions: npuSessions as MusicJobRequest["npuSessions"],
      cpuThreads,
      heat: heat as MusicJobRequest["heat"],
      endWithScore: true,
      faults: "ask",
      style: "",
      lyrics: "",
      abc: null,
    };
    this.queueItems.push({
      item: {
        id,
        seconds: 60,
        modelId: request.model,
        format: request.format,
        score: request.score,
        seed: request.seed,
        steps: request.steps,
        guidance: request.guidance,
        styleBytes: 0,
        lyricsBytes: 0,
        abcBytes: 0,
        isFix: true,
        newEnding,
        versionOf: libraryId,
      },
      request,
    });
    return { ok: true, id, errorMessage: null };
  }

  async removeQueued(libraryId: string): Promise<boolean> {
    const before = this.queueItems.length;
    this.queueItems = this.queueItems.filter((q) => q.item.id !== libraryId);
    return this.queueItems.length < before;
  }

  async holdQueue(hold: boolean): Promise<void> {
    this.queueHeld = hold;
  }

  async checkQueue(nowId?: string | null): Promise<void> {
    if (this.queueItems.length === 0) return;
    if (this.currentState.status === "running" || this.currentState.status === "cancelling") return;
    const ready = Boolean(nowId) || (!this.queueHeld && this.queueCool);
    if (!ready) return;
    const idx = nowId ? this.queueItems.findIndex((q) => q.item.id === nowId) : 0;
    const picked = idx >= 0 ? this.queueItems.splice(idx, 1)[0] : this.queueItems.shift();
    if (!picked) return;
    await this.start(picked.request);
  }

  async getQueueState(): Promise<MusicQueueState> {
    return {
      items: this.queueItems.map((q) => ({ ...q.item })),
      held: this.queueHeld,
      hostWait: this.queueHostWait,
      note: null,
      thermalStatus: this.queueCool ? 0 : 2,
      batteryC: this.queueCool ? 29 : 37,
      cool: this.queueCool,
    };
  }

  async speedTest(
    jobId: string,
    backboneId: string,
    device: string,
    power: string,
    npuSessions: string,
    cpuThreads: number,
  ): Promise<MusicStartResult> {
    const req: MusicJobRequest = {
      jobId,
      model: (MUSIC_BACKBONE_IDS.includes(backboneId as MusicBackboneId) ? backboneId : "yue2-3b-q5_k_m") as MusicBackboneId,
      score: "full",
      adherenceMode: "creative",
      lengthMode: "auto",
      seconds: 5,
      seed: 0,
      lmSeed: null,
      steps: 8,
      guidance: null,
      abcSampling: null,
      semanticSampling: null,
      format: "mp3",
      device: device as MusicJobRequest["device"],
      power: power as MusicJobRequest["power"],
      npuSessions: npuSessions as MusicJobRequest["npuSessions"],
      cpuThreads,
      heat: "full",
      endWithScore: false,
      faults: "ask",
      style: "speed test",
      lyrics: "[Verse]\ntest",
      abc: null,
    };
    return this.start(req);
  }

  async getHeatNow(): Promise<MusicHeatInfo> {
    return {
      thermalStatus: this.queueCool ? 0 : 2,
      thermalLabel: this.queueCool ? "no heat" : "moderate",
      batteryC: this.queueCool ? 29.5 : 37.5,
      charging: false,
      cool: this.queueCool,
    };
  }

  async describeScoreSource(
    score: string,
    abc: string | null,
    lyrics: string,
  ): Promise<MusicScoreSourceResult> {
    const abcRaw = abc?.trim() ?? "";
    const abcInLyricsDetected = looksLikeAbcText(lyrics);
    if (abcRaw.length > 0) {
      if (score === "off") {
        return {
          kind: "INVALID_SUPPLIED",
          label: "Score source: invalid (ABC supplied with score off)",
          detail: "Switch score mode to full or melody, or clear the score.",
          abcInLyricsDetected,
          normalizedNote: null,
        };
      }
      const hadCrlf = abcRaw.includes("\r");
      const normalized = abcRaw.replace(/\r\n?/g, "\n");
      const parsed = parseSimpleNativeAbc(normalized);
      if (!parsed) {
        return {
          kind: "INVALID_SUPPLIED",
          label: "Score source: invalid supplied ABC",
          detail: "Not valid native YuE2 ABC.",
          abcInLyricsDetected,
          normalizedNote: hadCrlf ? "normalized line endings" : null,
        };
      }
      const normNote = hadCrlf ? "normalized line endings" : null;
      return {
        kind: "SUPPLIED",
        label: "Score source: supplied native score (bypasses score generation)",
        detail: `${parsed.measureCount} bars, ${parsed.nominalSeconds.toFixed(1)} s, ${parsed.bpm} BPM${normNote ? ` · normalized: ${normNote}` : ""}`,
        abcInLyricsDetected,
        normalizedNote: normNote,
      };
    }
    if (score === "off") {
      return {
        kind: "NONE",
        label: "Score source: no score (straight to audio)",
        detail: abcInLyricsDetected
          ? "ABC detected in Lyrics will be read as lyrics text only."
          : "No ABC supplied and score writing is off.",
        abcInLyricsDetected,
        normalizedNote: null,
      };
    }
    return {
      kind: "MODEL_GENERATED",
      label: `Score source: model-generated (${score} mode — no ABC supplied)`,
      detail: abcInLyricsDetected
        ? "ABC notation is in Lyrics, not the score field: YuE2 will write its own score."
        : "YuE2 will write its own score before generating audio.",
      abcInLyricsDetected,
      normalizedNote: null,
    };
  }

  async getSongRecordMeta(_libraryId: string): Promise<MusicSongRecordMetaResult> {
    return { ok: false };
  }

  async setRestingDim(_dim: boolean): Promise<void> {}

  async transcribe(_recordingUri: string, jobId: string, _cpuThreads: number): Promise<MusicStartResult> {
    const req: MusicJobRequest = {
      jobId,
      model: "yue2-3b-q5_k_m",
      score: "melody",
      adherenceMode: "creative",
      lengthMode: "auto",
      seconds: 8,
      seed: 0,
      lmSeed: null,
      steps: 1,
      guidance: null,
      abcSampling: null,
      semanticSampling: null,
      format: "mp3",
      device: "cpu",
      power: "balanced",
      npuSessions: "auto",
      cpuThreads: 4,
      heat: "ease",
      endWithScore: false,
      faults: "ask",
      style: "transcribed",
      lyrics: "transcribed",
      abc: null,
    };
    const res = await this.start(req);
    if (res.ok) {
      const sampleScore = "X:1\nT:\nM:4/4\nL:1/8\nQ:1/4=120\nV: Vocal\nC2 D2 E2 F2 |\nV: Ins\nZ1 |\n";
      const origComplete = this.completeActiveJob.bind(this);
      this.completeActiveJob = () => {
        origComplete();
        const saved = this.results.get(jobId);
        if (saved) {
          this.results.set(jobId, { ...saved, transcriptionScore: sampleScore });
        }
        this.completeActiveJob = origComplete;
      };
    }
    return res;
  }

  async validateAbc(
    text: string,
    _arrangement: string,
    _policy: string,
    _outro: string,
  ): Promise<MusicAbcValidateResult> {
    const native = parseSimpleNativeAbc(text) !== null;
    const dialect = native ? "NATIVE_YUE2" : looksLikeAbcText(text) ? "STANDARD_ABC" : "UNKNOWN";
    return {
      dialect,
      nativeValid: native,
      summary: `Detected dialect: ${dialect.toLowerCase().replace("_", " ")}\nNative validation: ${native ? "passed" : "failed"}`,
      warnings: native ? [] : ["Input requires conversion to native YuE2 two-voice ABC."],
    };
  }

  async convertAbc(
    text: string,
    arrangement: string,
    _policy: string,
    outro: string,
  ): Promise<MusicAbcConvertResult> {
    const already = parseSimpleNativeAbc(text) !== null;
    const looksAbc = already || looksLikeAbcText(text);
    if (!looksAbc) {
      return {
        ok: false,
        dialect: "UNKNOWN",
        convertedAbc: null,
        nativeValidationPassed: false,
        lossless: false,
        isAlreadyNative: false,
        suggestedCot: null,
        summary: "Input is not recognized as ABC notation.",
        warnings: ["Input is not recognized as ABC notation."],
      };
    }
    if (already) {
      return {
        ok: true,
        dialect: "NATIVE_YUE2",
        convertedAbc: text,
        nativeValidationPassed: true,
        lossless: true,
        isAlreadyNative: true,
        suggestedCot: "melody",
        summary: "Score is already valid YuE2 native ABC.",
        warnings: [],
      };
    }
    const body = text
      .split(/\r?\n/)
      .filter((l) => !/^[XTMQLKV]:/.test(l.trim()) && l.trim().length > 0)
      .join("\n") || "C2 D2 E2 F2 |";
    const outroLine = outro !== "NONE" ? "% outro\n" : "";
    const convertedAbc =
      arrangement === "VOCAL_MELODY"
        ? `X:1\nT:\nM:4/4\nL:1/8\nQ:1/4=120\nK:C\n${outroLine}V: Vocal\n${body}\nV: Ins\nZ1 |\n`
        : `X:1\nT:\nM:4/4\nL:1/8\nQ:1/4=120\nK:C\n${outroLine}V: Vocal\nZ1 |\nV: Ins\n${body}\n`;
    return {
      ok: true,
      dialect: "STANDARD_ABC",
      convertedAbc,
      nativeValidationPassed: true,
      lossless: true,
      isAlreadyNative: false,
      suggestedCot: arrangement === "VOCAL_MELODY" ? "melody" : "full",
      summary: "Converted standard ABC to YuE2 native two-voice ABC.",
      warnings: [],
    };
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

export function areTranscriberModelsInstalled(models: MusicModelState[]): boolean {
  return MUSIC_TRANSCRIBER_IDS.every((id) =>
    models.some((m) => m.asset.id === id && m.status === "installed" && m.verified),
  );
}

const RESERVED_TAG_KEYS = new Set([
  "TITLE",
  "ARTIST",
  "ALBUM",
  "ALBUMARTIST",
  "TRACKNUMBER",
  "DISCNUMBER",
  "DATE",
  "GENRE",
  "COMPOSER",
  "COMMENT",
  "LYRICS",
  "UNSYNCEDLYRICS",
  "YEAR",
  "YUE2_RECIPE",
]);
const CUSTOM_TAG_KEY_RE = /^[A-Za-z0-9 _.-]{1,40}$/;

export function isValidCustomTagKey(key: string): boolean {
  return CUSTOM_TAG_KEY_RE.test(key) && key.trim() === key && !RESERVED_TAG_KEYS.has(key.toUpperCase());
}

export function validateCustomSongTags(tags: MusicSongTags): string | null {
  if (!tags.title.trim()) return "A song needs a title.";
  if (tags.custom.some((c) => !c.key.trim() && c.value.trim().length > 0)) {
    return "A custom field with a value needs a name.";
  }
  const keys = tags.custom.map((c) => c.key.trim()).filter((k) => k.length > 0);
  const bad = keys.find((k) => !isValidCustomTagKey(k));
  if (bad) return "Invalid field name: use letters, digits, spaces, _ . or -, and not a standard field name.";
  const seen = new Set(keys.map((k) => k.toLowerCase()));
  if (seen.size < keys.length) return "Each field name can be used once.";
  return null;
}

function simpleHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function parseSimpleNativeAbc(text: string): { measureCount: number; bpm: number; nominalSeconds: number } | null {
  if (!/^[ \t]*K:\s*[A-G]/m.test(text) || !/^[ \t]*V:\s*Vocal\b/m.test(text)) return null;
  const meterMatch = /^[ \t]*M:\s*(\d+)\/(\d+)/m.exec(text);
  const num = meterMatch ? Number(meterMatch[1]) : 4;
  const den = meterMatch ? Number(meterMatch[2]) : 4;
  const tempoMatch = /^[ \t]*Q:\s*(\d+)\/(\d+)=(\d+)/m.exec(text);
  const bpm = tempoMatch ? Number(tempoMatch[3]) : 120;
  if (!Number.isFinite(bpm) || bpm <= 0) return null;
  const vocalSection = text.split(/^[ \t]*V:\s*Vocal\b[^\n]*\n/m)[1]?.split(/^[ \t]*V:\s*/m)[0] ?? "";
  const bars = vocalSection
    .split("|")
    .map((b) => b.trim())
    .filter((b) => b.length > 0 && !b.startsWith("%"));
  const measureCount = bars.length;
  if (measureCount <= 0) return null;
  const beatsPerBar = num * (4 / den);
  const nominalSeconds = (measureCount * beatsPerBar * 60) / bpm;
  return { measureCount, bpm, nominalSeconds };
}

function looksLikeAbcText(raw: string): boolean {
  const hasIndex = /^[ \t]*X:\s*\d+/m.test(raw);
  const hasMeter = /^[ \t]*M:\s*(?:[1-9]\d*\/[1-9]\d*|C\|?)/m.test(raw);
  const hasUnit = /^[ \t]*L:\s*1\/[1-9]\d*/m.test(raw);
  const hasTempo = /^[ \t]*Q:\s*\d+\/\d+=\d+/m.test(raw);
  const hasKey = /^[ \t]*K:\s*[A-G]/m.test(raw);
  const hasVoice = /^[ \t]*V:\s*(?:Vocal|Ins|[A-Za-z0-9_]+)\b/m.test(raw);
  const headers = [hasIndex, hasMeter, hasUnit, hasTempo, hasKey, hasVoice].filter(Boolean).length;
  return (hasKey && (hasMeter || hasUnit || hasIndex || hasVoice)) || headers >= 3;
}

const KNOWN_LM_MB: Record<number, [number, number]> = {
  2_622_936_832: [1665, 260],
  2_943_331_072: [1831, 263],
  3_810_232_064: [2196, 315],
};

function computeFakeMemoryPlan(request: MusicJobRequest, modelBytes: number) {
  const windowMb = 3192;
  const marginMb = 64;
  const splitMarginMb = 256;
  const layers = 28;
  const headWindowShare = 32769 / 184704;
  const plansScore = request.score !== "off" && !request.abc?.trim();
  const promptTokens = Math.floor((request.style.length + request.lyrics.length + 1) / 2) + (request.abc?.length ?? 0) + 192;
  const totalSeq = promptTokens + (plansScore ? 4096 : 0) + Math.ceil(request.seconds * 25) + 64;
  const maxSeq = Math.max(2048, Math.min(24576, Math.floor((totalSeq + 1023) / 1024) * 1024));
  const defaultGuidance = request.score === "off" ? 1.01 : 1.0;
  const effectiveGuidance = request.guidance ?? defaultGuidance;
  const kvSets = effectiveGuidance !== 1.0 ? 2 : 1;
  const kvMb = Math.floor((2688 * maxSeq) / 24576) * kvSets;
  const known = KNOWN_LM_MB[modelBytes];
  const fullLm = known ? known[0] : Math.ceil((modelBytes / 1048576) * 0.62);
  const lmMb = known ? (plansScore ? known[0] : known[0] - known[1]) : fullLm;
  const oneNeed = lmMb + kvMb + marginMb;
  const oneFits = oneNeed <= windowMb;
  const useTwo = request.npuSessions === "2" || (request.npuSessions === "auto" && !oneFits);
  if (!useTwo) {
    return {
      maxSeq,
      sessions: 1,
      splitLayer: 0,
      fits: oneFits,
      lmMb,
      firstSessionMb: null,
      secondSessionMb: null,
      kvMb,
      kvSets,
      marginMb,
      windowMb,
      headroomMb: windowMb - oneNeed,
      description: `needs about ${oneNeed} MB of the NPU's ${windowMb} MB window (model ${lmMb} MB + song memory ${kvMb} MB${kvSets > 1 ? ", doubled by guidance" : ""} + ${marginMb} MB working space)`,
    };
  }
  const headFull = known ? known[1] / (1 - headWindowShare) : fullLm * 0.19;
  const head = plansScore ? headFull : headFull * headWindowShare;
  const layer = (fullLm - 2 * headFull) / layers;
  const kvLayer = kvMb / layers;
  let bestLayer = 1;
  let bestMax = Infinity;
  let bestA = 0;
  let bestB = 0;
  for (let s = 1; s < layers; s++) {
    const a = Math.ceil(headFull + s * (layer + kvLayer));
    const b = Math.ceil((layers - s) * (layer + kvLayer) + head);
    const m = Math.max(a, b);
    if (m < bestMax) {
      bestMax = m;
      bestLayer = s;
      bestA = a;
      bestB = b;
    }
  }
  const twoFits = bestMax + splitMarginMb <= windowMb;
  return {
    maxSeq,
    sessions: 2,
    splitLayer: bestLayer,
    fits: twoFits,
    lmMb,
    firstSessionMb: bestA,
    secondSessionMb: bestB,
    kvMb,
    kvSets,
    marginMb: splitMarginMb,
    windowMb,
    headroomMb: null,
    description: `split at layer ${bestLayer}: about ${bestA} MB on the first NPU session and ${bestB} MB on the second (+ ${splitMarginMb} MB working space each, of ${windowMb} MB per session; song memory ${kvMb} MB${kvSets > 1 ? ", doubled by guidance" : ""})`,
  };
}
