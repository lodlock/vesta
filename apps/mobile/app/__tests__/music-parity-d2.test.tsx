// Brief 079 Part D2 tests (written failing-first):
// Exercises a fake engine modeled directly after YuE2's Yue2Studio.checkQueue():
// - Own 30 s queue check loop (triggered via simulateNativeQueueTick()).
// - Calls host.admit() twice synchronously inside checkQueue() -> generate().
// - Refuses to start without admission, sets queueHostWait, and fires admitRequested.
// - Can refuse even when admitted (e.g. model missing, transfer running), setting queueHeld + queueNote.
// - Keeps admission closed during a running song so finishing a Create song cannot double-start.
// - Persists queued job settings & texts independently of live Create settings/draft, with local-time titles.
// - Supports queueing a Fix or New ending via enqueueFix.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";

const mockConfig: Record<string, string> = {};
jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: () => {},
}));

jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    mockConfig[key] = value;
  }),
  deleteConfig: jest.fn(async (key: string) => {
    delete mockConfig[key];
  }),
}));

jest.mock("../../lib/diagnostics/event-log", () => {
  const actual = jest.requireActual("../../lib/diagnostics/event-log");
  return { ...actual, emit: jest.fn() };
});

jest.mock("../../lib/models/model-registry", () => ({
  getActiveModel: jest.fn(async () => ({ id: "model-a" })),
  getModelById: jest.fn(async () => null),
}));

jest.mock("../../lib/bigmoe/settings", () => ({
  currentCompute: jest.fn(async () => ({ compute: "npu_reads", automatic: false })),
}));

jest.mock("../../lib/native/bigmoe", () => ({
  bigMoeNative: jest.fn(() => null),
}));

jest.mock("../../lib/llm/llm-engine", () => ({
  isLoaded: jest.fn(() => false),
}));

import MusicScreen from "../music";
import {
  acquireEngine,
  releaseEngine,
  __resetEngineOwnerForTests,
} from "../../lib/llm/engine-owner";
import type { ChatEngineSuspender, ChatSuspendToken } from "../../lib/music/chat-suspender";
import type {
  MusicCheckQueueResult,
  MusicEngine,
  MusicEngineState,
  MusicEnqueueResult,
  MusicJobResult,
  MusicModelsSnapshot,
  MusicQueuedItem,
  MusicQueueState,
  MusicStartResult,
} from "../../lib/music/engine";
import { loadActiveSongMarker, resetMusicRecoveryForTests } from "../../lib/music/recovery";
import { defaultSongTitle, InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_MODELS, type MusicJobRequest, type MusicModelId } from "../../lib/music/types";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-d2",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-d2",
    model: {
      id: "model-a",
      filePath: "file:///models/model-a.gguf",
      artifact: "gguf",
      backend: "bigmoe",
      contextSize: 4096,
      displayName: "Model A",
    },
    compute: "npu_reads",
    contextSize: 4096,
    expectedTokens: 42,
    llamaCommit: "s".repeat(64),
    dspLibSha256: "d".repeat(64),
    modelSha256: "m".repeat(64),
  },
};

function makeSuspender(opts: { isChatBusy?: () => boolean } = {}) {
  let count = 0;
  const suspend = jest.fn(async () => ({ ...SAVED_TOKEN, id: `tok-${++count}` }));
  const restore = jest.fn(async () => {});
  const suspender: ChatEngineSuspender & { isBusy?: () => boolean } = {
    isFake: true,
    suspend,
    restore,
    isBusy: opts.isChatBusy,
  };
  return { suspender, suspend, restore };
}

class OneShotAdmitGate {
  private jobId: string | null = null;
  private remaining = 0;
  private reason: string | null = "waiting for the chat model";

  get isOpen(): boolean {
    return this.remaining > 0;
  }

  get currentReason(): string | null {
    return this.remaining > 0 ? null : this.reason;
  }

  openFor(jobId: string, maxChecks = 2): void {
    this.jobId = jobId;
    this.remaining = maxChecks;
    this.reason = null;
  }

  close(reason = "waiting for the chat model"): void {
    this.jobId = null;
    this.remaining = 0;
    this.reason = reason;
  }

  admit(): string | null {
    if (this.remaining > 0) {
      this.remaining -= 1;
      if (this.remaining === 0) {
        this.jobId = null;
        this.reason = "waiting for the chat model";
      }
      return null;
    }
    return this.reason ?? "waiting for the chat model";
  }

  get admittedJobId(): string | null {
    return this.jobId;
  }
}

/**
 * Fake modeled after Yue2Studio.checkQueue() + LodnarbMusicHost one-shot admission.
 */
class YuE2LikeQueueFakeEngine implements MusicEngine {
  readonly isFake = true;
  readonly gate = new OneShotAdmitGate();
  readonly startedJobIds: string[] = [];
  readonly admitAskedCountRef = { count: 0 };
  readonly enqueueFixCalls: Array<{
    libraryId: string;
    newEnding: boolean;
    heat: string;
    npuSessions: string;
    power: string;
    device: string;
    cpuThreads: number;
  }> = [];

  queueHeld = false;
  queueCool = true;
  queueNote: string | null = null;
  queueHostWait: string | null = null;
  refuseNextQueuedStartWith: string | null = null;
  simulateOldWideOpenAdmit = false;

  private seq = 1;
  private running = false;
  private currentJobId: string | null = null;
  private activeRequest: MusicJobRequest | null = null;
  private queued: Array<{ item: MusicQueuedItem; request: MusicJobRequest }> = [];
  private results = new Map<string, MusicJobResult>();
  private stateListeners = new Set<(s: MusicEngineState) => void>();
  private modelListeners = new Set<(s: MusicModelsSnapshot) => void>();
  private stateSnap: MusicEngineState = {
    status: "idle",
    jobId: null,
    progress: null,
    deviceUsed: null,
    error: null,
    startedAt: null,
    finishedAt: null,
  };

  readonly models = {
    list: async () =>
      MUSIC_MODELS.map((asset) => ({
        asset,
        status: "installed" as const,
        bytesDownloaded: asset.sizeBytes,
        verified: true,
        resumable: false,
        filePath: `fake://models/${asset.fileName}`,
        error: null,
      })),
    freeBytes: async () => 16 * 1024 * 1024 * 1024,
    download: async (id: MusicModelId) => ({ ok: true, modelId: id }),
    resume: async (id: MusicModelId) => ({ ok: true, modelId: id }),
    importFile: async () => ({ ok: true, modelId: null }),
    verify: async (id: MusicModelId) => ({ ok: true, modelId: id }),
    cancelTransfer: async () => {},
    delete: async (id: MusicModelId) => ({ ok: true, modelId: id }),
  };

  setAdmitReason(reason: string | null): Promise<void> {
    if (reason !== null) {
      this.gate.close(reason);
    }
    return Promise.resolve();
  }

  subscribe(listener: (s: MusicEngineState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  subscribeModels(listener: (s: MusicModelsSnapshot) => void): () => void {
    this.modelListeners.add(listener);
    return () => this.modelListeners.delete(listener);
  }

  private emitState(extra: Partial<MusicEngineState> = {}): void {
    const snap = { ...this.stateSnap, ...extra };
    for (const l of this.stateListeners) l(snap);
  }

  private callHostAdmit(suppressEvent: boolean): string | null {
    const wait = this.gate.admit();
    if (wait !== null && !suppressEvent) {
      this.admitAskedCountRef.count += 1;
      this.emitState({ admitRequested: true });
    }
    return wait;
  }

  async start(request: MusicJobRequest): Promise<MusicStartResult> {
    if (this.running) {
      return { ok: false, jobId: request.jobId, error: { code: "busy" } };
    }
    this.gate.openFor(request.jobId, 1);
    try {
      const wait = this.callHostAdmit(true);
      if (wait) {
        return { ok: false, jobId: request.jobId, error: { code: "busy", detail: wait } };
      }
      this.running = true;
      this.currentJobId = request.jobId;
      this.activeRequest = request;
      this.startedJobIds.push(request.jobId);
      this.stateSnap = {
        status: "running",
        jobId: request.jobId,
        progress: { stage: "semantic", done: 1, total: 2, fraction: 0.5 },
        deviceUsed: "npu",
        error: null,
        startedAt: Date.now(),
        finishedAt: null,
      };
      this.emitState();
      return { ok: true, jobId: request.jobId };
    } finally {
      this.gate.close();
    }
  }

  async state(jobId?: string): Promise<MusicEngineState> {
    if (jobId && jobId !== this.stateSnap.jobId) {
      return { ...this.stateSnap, jobId };
    }
    return { ...this.stateSnap };
  }

  async cancel(jobId: string): Promise<void> {
    if (this.currentJobId === jobId) {
      this.running = false;
      this.stateSnap = { ...this.stateSnap, status: "cancelled", finishedAt: Date.now() };
      this.emitState();
    }
  }

  async result(jobId: string): Promise<MusicJobResult | null> {
    return this.results.get(jobId) ?? null;
  }

  async enqueue(request: MusicJobRequest): Promise<MusicEnqueueResult> {
    const id = `q-${this.seq++}`;
    const storedReq: MusicJobRequest = { ...request, jobId: id };
    this.queued.push({
      item: {
        id,
        seconds: storedReq.seconds,
        modelId: storedReq.model,
        format: storedReq.format,
        score: storedReq.score,
        seed: storedReq.seed,
        steps: storedReq.steps,
        guidance: storedReq.guidance,
        styleBytes: Buffer.byteLength(storedReq.style, "utf8"),
        lyricsBytes: Buffer.byteLength(storedReq.lyrics, "utf8"),
        abcBytes: storedReq.abc ? Buffer.byteLength(storedReq.abc, "utf8") : 0,
        isFix: false,
        newEnding: false,
      },
      request: storedReq,
    });
    this.queueHeld = false;
    this.queueNote = null;
    // Matches Yue2Studio.enqueue(): calls checkQueue() immediately (with gate closed).
    this.runYue2CheckQueue(null, true);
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
    this.enqueueFixCalls.push({ libraryId, newEnding, heat, npuSessions, power, device, cpuThreads });
    const id = `qf-${this.seq++}`;
    const req: MusicJobRequest = {
      jobId: id,
      model: "yue2-3b-q5_k_m",
      score: "full",
      adherenceMode: "creative",
      lengthMode: "auto",
      seconds: 60,
      seed: 12345,
      lmSeed: null,
      steps: 32,
      guidance: null,
      abcSampling: null,
      semanticSampling: null,
      format: "flac16",
      device: device as MusicJobRequest["device"],
      power: power as MusicJobRequest["power"],
      npuSessions: npuSessions as MusicJobRequest["npuSessions"],
      cpuThreads,
      heat: heat as MusicJobRequest["heat"],
      endWithScore: true,
      faults: "ask",
      style: "Fixed style",
      lyrics: "[Verse]\nfixed",
      abc: "X:1\nK:C\nV:Vocal\nC D E F |",
    };
    this.queued.push({
      item: {
        id,
        seconds: 60,
        modelId: req.model,
        format: req.format,
        score: req.score,
        seed: req.seed,
        steps: req.steps,
        guidance: req.guidance,
        styleBytes: Buffer.byteLength(req.style, "utf8"),
        lyricsBytes: Buffer.byteLength(req.lyrics, "utf8"),
        abcBytes: Buffer.byteLength(req.abc!, "utf8"),
        isFix: true,
        newEnding,
        versionOf: libraryId,
      },
      request: req,
    });
    this.queueHeld = false;
    this.queueNote = null;
    this.runYue2CheckQueue(null, true);
    return { ok: true, id, errorMessage: null };
  }

  async removeQueued(id: string): Promise<boolean> {
    const before = this.queued.length;
    this.queued = this.queued.filter((q) => q.item.id !== id);
    return this.queued.length < before;
  }

  async holdQueue(hold: boolean): Promise<void> {
    this.queueHeld = hold;
    if (!hold) {
      this.queueNote = null;
      this.runYue2CheckQueue(null, true);
    }
  }

  async checkQueue(nowId?: string | null): Promise<MusicCheckQueueResult> {
    const cleanNow = nowId && nowId.trim().length > 0 ? nowId : null;
    const candidate = cleanNow
      ? this.queued.find((q) => q.item.id === cleanNow)
      : this.queued[0];
    if (!candidate) {
      return { started: false, jobId: null, held: this.queueHeld, note: this.queueNote, hostWait: this.queueHostWait };
    }
    this.gate.openFor(candidate.item.id, 2);
    try {
      const startedId = this.runYue2CheckQueue(cleanNow, true);
      return {
        started: startedId !== null,
        jobId: startedId,
        held: this.queueHeld,
        note: this.queueNote,
        hostWait: this.queueHostWait,
      };
    } finally {
      this.gate.close();
    }
  }

  async getQueueState(): Promise<MusicQueueState> {
    return {
      items: this.queued.map((q) => ({ ...q.item })),
      held: this.queueHeld,
      hostWait: this.queueHostWait,
      note: this.queueNote,
      thermalStatus: this.queueCool ? 0 : 2,
      batteryC: this.queueCool ? 29 : 38,
      cool: this.queueCool,
    };
  }

  /** Simulates YuE2's own 30 s timer tick or post-finish main.post { checkQueue() }. */
  simulateNativeQueueTick(): string | null {
    return this.runYue2CheckQueue(null, false);
  }

  private runYue2CheckQueue(now: string | null, suppressAdmitEvent: boolean): string | null {
    if (this.queued.length === 0) return null;
    const ready = !this.running && (now !== null || (!this.queueHeld && this.queueCool));
    const hostWait = ready ? this.callHostAdmit(suppressAdmitEvent) : null;
    this.queueHostWait = hostWait;
    if (ready && hostWait === null) {
      const idx = now ? this.queued.findIndex((q) => q.item.id === now) : 0;
      const candidate = idx >= 0 ? this.queued[idx] : this.queued[0];
      // Second synchronous host.admit() inside Yue2Studio.generate()!
      const genWait = this.callHostAdmit(suppressAdmitEvent);
      if (genWait !== null) {
        this.queueHeld = true;
        this.queueNote = genWait;
        return null;
      }
      if (this.refuseNextQueuedStartWith) {
        this.queueHeld = true;
        this.queueNote = this.refuseNextQueuedStartWith;
        this.refuseNextQueuedStartWith = null;
        return null;
      }
      this.queued.splice(idx >= 0 ? idx : 0, 1);
      this.running = true;
      this.currentJobId = candidate.item.id;
      this.activeRequest = candidate.request;
      this.queueHeld = false;
      this.queueNote = null;
      this.startedJobIds.push(candidate.item.id);
      this.stateSnap = {
        status: "running",
        jobId: candidate.item.id,
        progress: { stage: "semantic", done: 1, total: 2, fraction: 0.5 },
        deviceUsed: "npu",
        error: null,
        startedAt: Date.now(),
        finishedAt: null,
      };
      this.emitState();
      return candidate.item.id;
    }
    return null;
  }

  completeActiveJob(): void {
    const id = this.currentJobId;
    const req = this.activeRequest;
    if (!id || !req) return;
    this.results.set(id, {
      jobId: id,
      libraryId: id,
      filePath: `file:///data/no_backup/music/outputs/${id}/song.${req.format.startsWith("flac") ? "flac" : "mp3"}`,
      format: req.format,
      durationSeconds: req.seconds,
      sizeBytes: 2048,
      deviceUsed: "npu",
      faults: [],
    });
    this.running = false;
    this.currentJobId = null;
    this.activeRequest = null;
    this.stateSnap = {
      status: "completed",
      jobId: id,
      progress: { stage: "done", done: 100, total: 100, fraction: 1 },
      deviceUsed: "npu",
      error: null,
      startedAt: this.stateSnap.startedAt,
      finishedAt: Date.now(),
    };
    this.emitState();
    // Matches Yue2Studio.onFinished: main.post { checkQueue() }
    this.runYue2CheckQueue(null, false);
  }
}

async function flushAsync(ms = 40): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("Brief 079 Part D2: coordinator, start confirmation, one-shot admission, shared record saving, queueFix", () => {
  let engine: YuE2LikeQueueFakeEngine;
  let songStore: InMemoryMusicSongStore;
  let textStore: InMemoryMusicSongTextStore;

  beforeEach(() => {
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
    __resetEngineOwnerForTests();
    resetMusicDependenciesForTests();
    resetMusicRecoveryForTests();
    engine = new YuE2LikeQueueFakeEngine();
    songStore = new InMemoryMusicSongStore();
    textStore = new InMemoryMusicSongTextStore();
  });

  afterEach(() => {
    __resetEngineOwnerForTests();
    jest.restoreAllMocks();
  });

  it("D2.1a: addToQueue starts the waiting song automatically when cool and chat is idle", async () => {
    const { suspender, suspend } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    useMusicAddonStore.getState().updateField("style", "Warm acoustic");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nhello");
    const ok = await useMusicAddonStore.getState().addToQueue();
    expect(ok).toBe(true);
    await flushAsync();

    expect(suspend).toHaveBeenCalledTimes(1);
    expect(engine.startedJobIds).toEqual(["q-1"]);
  });

  it("D2.1b: starts automatically when phone cools down and native 30s check fires (with MusicScreen closed)", async () => {
    const { suspender, suspend } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    // Phone starts hot: queued song must wait.
    engine.queueCool = false;
    useMusicAddonStore.getState().updateField("style", "Hot wait");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nwait");
    expect(await useMusicAddonStore.getState().addToQueue()).toBe(true);
    await flushAsync();
    expect(engine.startedJobIds).toHaveLength(0);
    expect(suspend).toHaveBeenCalledTimes(0);

    // Phone cools down and YuE2's own 30 s tick fires -> MusicScreen is NOT mounted!
    engine.queueCool = true;
    const directStart = engine.simulateNativeQueueTick();
    expect(directStart).toBeNull(); // gate is closed, YuE2 must ask LODNARB!
    await flushAsync();

    expect(suspend).toHaveBeenCalledTimes(1);
    expect(engine.startedJobIds).toEqual(["q-1"]);
  });

  it("D2.1c: starts automatically when a chat answer releases engine-owner", async () => {
    const { suspender, suspend } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    const chat = acquireEngine({ surface: "chat", state: "generating", reason: "turn" });
    expect(chat.acquired).toBe(true);
    if (!chat.acquired) return;

    useMusicAddonStore.getState().updateField("style", "After chat");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nafter");
    expect(await useMusicAddonStore.getState().addToQueue()).toBe(true);
    await flushAsync();
    expect(engine.startedJobIds).toHaveLength(0);
    expect(suspend).toHaveBeenCalledTimes(0);

    // Chat answer ends and releases its claim -> queue starts automatically!
    releaseEngine(chat.claim);
    await flushAsync();
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(engine.startedJobIds).toEqual(["q-1"]);
  });

  it("D2.1d: starts queued song after a Create song finishes, NEVER running two engines at once", async () => {
    const { suspender, suspend, restore } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);

    // Start a Create song first.
    useMusicAddonStore.getState().updateField("style", "Create song");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\ncreate");
    const runPromise = useMusicAddonStore.getState().generate();
    await flushAsync();
    expect(engine.startedJobIds).toHaveLength(1);
    expect(engine.gate.isOpen).toBe(false); // D2.3: admission is closed during the whole song!

    // Queue another song while Create is running.
    useMusicAddonStore.getState().updateField("style", "Queued behind create");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nbehind");
    expect(await useMusicAddonStore.getState().addToQueue()).toBe(true);
    await flushAsync();
    expect(engine.startedJobIds).toHaveLength(1); // still only Create running

    // Finish Create song -> YuE2's post-finish checkQueue() finds gate CLOSED, cannot race restore!
    engine.completeActiveJob();
    const outcome = await runPromise;
    expect(outcome.kind).toBe("completed");
    expect(restore).toHaveBeenCalledTimes(1);

    // After Create finishes and restores, coordinator starts the queued song cleanly.
    await flushAsync(60);
    expect(engine.startedJobIds).toHaveLength(2);
    expect(engine.startedJobIds[1]).toBe("q-1");
    expect(suspend).toHaveBeenCalledTimes(2);
  });

  it("D2.2: when YuE2 refuses a queued start (held + note), restores chat, clears marker, closes admission, and shows note", async () => {
    const { suspender, suspend, restore } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    engine.queueCool = false;
    useMusicAddonStore.getState().updateField("style", "Refused song");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nrefused");
    await useMusicAddonStore.getState().addToQueue();
    await flushAsync(10);

    engine.refuseNextQueuedStartWith = "wait for the model transfer to finish";
    const res = await useMusicAddonStore.getState().admitQueueIfReady("q-1");

    expect(res.admitted).toBe(false);
    expect(res.reason).toBe("start_refused");
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(engine.gate.isOpen).toBe(false);
    expect(await loadActiveSongMarker()).toBeNull();
    expect(useMusicAddonStore.getState().queue.held).toBe(true);
    expect(useMusicAddonStore.getState().queue.note).toBe("wait for the model transfer to finish");
    expect(useMusicAddonStore.getState().statusText).toContain("wait for the model transfer to finish");
  });

  it("D2.2b: same refusal check after 'next song follows at once' in handleQueuedJobFinished", async () => {
    const { suspender, suspend, restore } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    engine.queueCool = false;
    useMusicAddonStore.getState().updateField("style", "First queued");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nfirst");
    await useMusicAddonStore.getState().addToQueue();
    useMusicAddonStore.getState().updateField("style", "Second queued");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nsecond");
    await useMusicAddonStore.getState().addToQueue();
    await flushAsync(10);

    engine.queueCool = true;
    await useMusicAddonStore.getState().holdQueue(false);
    await flushAsync();
    expect(engine.startedJobIds).toEqual(["q-1"]);
    expect(suspend).toHaveBeenCalledTimes(1);

    // Second song will be refused by YuE2!
    engine.refuseNextQueuedStartWith = "YuE2-Vae-F32.gguf is not installed and verified";
    engine.completeActiveJob();
    await flushAsync(60);

    expect(restore).toHaveBeenCalledTimes(1);
    expect(engine.gate.isOpen).toBe(false);
    expect(await loadActiveSongMarker()).toBeNull();
    expect(useMusicAddonStore.getState().queue.note).toBe("YuE2-Vae-F32.gguf is not installed and verified");
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-Vae-F32.gguf is not installed and verified");
  });

  it("D2.3: admission is one-shot per named job and closed once started", async () => {
    const { suspender, suspend, restore } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    engine.queueCool = false;
    useMusicAddonStore.getState().updateField("style", "One");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\none");
    await useMusicAddonStore.getState().addToQueue();
    useMusicAddonStore.getState().updateField("style", "Two");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\ntwo");
    await useMusicAddonStore.getState().addToQueue();
    await flushAsync(10);

    await useMusicAddonStore.getState().startQueuedNow("q-1");
    expect(engine.startedJobIds).toEqual(["q-1"]);
    // Gate must ALREADY be closed while q-1 is running!
    expect(engine.gate.isOpen).toBe(false);
    expect(engine.gate.currentReason).toBe("waiting for the chat model");
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledTimes(0);

    // A rogue checkQueue tick during/after q-1 without LODNARB admission cannot start q-2.
    expect(engine.simulateNativeQueueTick()).toBeNull();
  });

  it("D2.4: queued song saves its OWN settings, concrete random seed, texts, and local-time title", async () => {
    const fixedNow = new Date(2026, 11, 31, 9, 5, 0).getTime();
    jest.spyOn(Date, "now").mockReturnValue(fixedNow);

    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    engine.queueCool = false;
    await useMusicAddonStore.getState().updateSetting("model", "yue2-3b-q6_k");
    await useMusicAddonStore.getState().updateSetting("score", "melody");
    await useMusicAddonStore.getState().updateSetting("steps", 44);
    await useMusicAddonStore.getState().updateSetting("guidance", 2.5);
    await useMusicAddonStore.getState().updateSetting("format", "flac16");
    await useMusicAddonStore.getState().updateSetting("seed", null); // random!
    await useMusicAddonStore.getState().updateSetting("keepSongTexts", true);
    useMusicAddonStore.getState().updateField("style", "Queued synthpop");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nsecret queued lyric");
    useMusicAddonStore.getState().updateField("abc", "X:1\nK:C\nV:Vocal\nC D E F |");
    expect(await useMusicAddonStore.getState().addToQueue()).toBe(true);

    const queuedItem = useMusicAddonStore.getState().queue.items[0];
    expect(typeof queuedItem.seed).toBe("number");
    expect(queuedItem.seed).toBeGreaterThan(0);

    // Change ALL Create settings and draft before the queued song finishes!
    await useMusicAddonStore.getState().updateSetting("model", "yue2-3b-q8_0");
    await useMusicAddonStore.getState().updateSetting("score", "off");
    await useMusicAddonStore.getState().updateSetting("steps", 12);
    await useMusicAddonStore.getState().updateSetting("guidance", 7.0);
    await useMusicAddonStore.getState().updateSetting("format", "mp3");
    await useMusicAddonStore.getState().updateSetting("seed", 999);
    useMusicAddonStore.getState().updateField("style", "DIFFERENT STYLE");
    useMusicAddonStore.getState().updateField("lyrics", "DIFFERENT LYRICS");
    useMusicAddonStore.getState().updateField("abc", "");

    await useMusicAddonStore.getState().startQueuedNow(queuedItem.id);
    engine.completeActiveJob();
    await flushAsync(60);

    const songs = await songStore.list();
    expect(songs).toHaveLength(1);
    const saved = songs[0];
    expect(saved.title).toBe(defaultSongTitle(fixedNow));
    expect(saved.modelId).toBe("yue2-3b-q6_k");
    expect(saved.score).toBe("melody");
    expect(saved.steps).toBe(44);
    expect(saved.guidance).toBe(2.5);
    expect(saved.format).toBe("flac16");
    expect(saved.seed).toBe(queuedItem.seed); // NOT 0 and NOT 999!
    expect(saved.styleBytes).toBe(Buffer.byteLength("Queued synthpop", "utf8"));
    expect(saved.lyricsBytes).toBe(Buffer.byteLength("[Verse]\nsecret queued lyric", "utf8"));
    expect(saved.abcBytes).toBe(Buffer.byteLength("X:1\nK:C\nV:Vocal\nC D E F |", "utf8"));

    const savedTexts = await textStore.get(saved.id);
    expect(savedTexts).toEqual({
      style: "Queued synthpop",
      lyrics: "[Verse]\nsecret queued lyric",
      abc: "X:1\nK:C\nV:Vocal\nC D E F |",
    });
  });

  it("D2.5: queues a Fix or New ending via queueFix when busy or explicitly requested", async () => {
    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    engine.queueCool = false;

    const sampleSong = {
      id: "parent-song-1",
      title: "Parent",
      filePath: "file:///data/no_backup/music/outputs/parent-song-1/song.flac",
      format: "flac16" as const,
      durationSeconds: 60,
      sizeBytes: 2048,
      createdAt: 1000,
      updatedAt: 1000,
      deviceUsed: "npu" as const,
      modelId: "yue2-3b-q5_k_m" as const,
      seed: 7,
      steps: 32,
      score: "full" as const,
      guidance: null,
      faultCount: 1,
      styleBytes: 10,
      lyricsBytes: 10,
      abcBytes: 20,
    };
    await songStore.save(sampleSong);
    await textStore.save(sampleSong.id, {
      style: "Parent style",
      lyrics: "[Verse]\nparent",
      abc: "X:1\nK:C\nV:Vocal\nC D E F |",
    });

    const store = useMusicAddonStore.getState() as unknown as {
      queueFix: (song: typeof sampleSong, newEnding: boolean) => Promise<boolean>;
    };
    expect(typeof store.queueFix).toBe("function");
    const ok = await store.queueFix(sampleSong, true);
    expect(ok).toBe(true);
    expect(engine.enqueueFixCalls).toHaveLength(1);
    expect(engine.enqueueFixCalls[0].libraryId).toBe("parent-song-1");
    expect(engine.enqueueFixCalls[0].newEnding).toBe(true);
    expect(useMusicAddonStore.getState().queue.items).toHaveLength(1);
    expect(useMusicAddonStore.getState().queue.items[0].isFix).toBe(true);
    expect(useMusicAddonStore.getState().queue.items[0].newEnding).toBe(true);
    expect(await textStore.get(useMusicAddonStore.getState().queue.items[0].id)).toEqual({
      style: "Parent style",
      lyrics: "[Verse]\nparent",
      abc: "X:1\nK:C\nV:Vocal\nC D E F |",
    });
  });

  it("D2.6: MusicComponents shows queue.note when YuE2 holds the queue with a reason", async () => {
    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);
    // Keep q-1 waiting in the queue (Yue2Studio.enqueue resets queueHeld = false).
    engine.queueCool = false;
    useMusicAddonStore.getState().updateField("style", "Note test");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nnote");
    await useMusicAddonStore.getState().addToQueue();
    engine.queueHeld = true;
    engine.queueNote = "wait for the model transfer to finish";
    await useMusicAddonStore.getState().refreshQueue();

    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
      await Promise.resolve();
    });
    await act(async () => {
      tree.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    expect(JSON.stringify(tree.toJSON())).toContain("wait for the model transfer to finish");
    await act(async () => {
      tree.unmount();
    });
  });
});
