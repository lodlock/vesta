// Failing-first regression tests for brief 086 batch 2:
// Q4: Pause & Cancel work for queued songs and never say "cancelling" when nothing is running.
// Q3: Hold during suspend/start serializes with admission/completion; chat is released only by owner.
// Q2: Queue chat restore failures keep marker on no_room and show single-song restore warnings.
// Q7: Fix, New ending, and Continue save the song's own record metadata (unknown stays unknown).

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

import { FakeMusicFilePicker } from "../../lib/music/audio-and-share";
import { ChatRestoreError, type ChatEngineSuspender, type ChatSuspendToken } from "../../lib/music/chat-suspender";
import type { MusicEngineState, MusicJobResult, MusicSongRecordMetaResult, MusicStartResult } from "../../lib/music/engine";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { loadActiveSongMarker } from "../../lib/music/recovery";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_MODELS, type MusicSongRecord } from "../../lib/music/types";
import { t } from "../../lib/strings";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-086-b2",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-086-b2",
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

function makeSuspender(opts?: {
  onSuspend?: () => Promise<ChatSuspendToken>;
  onRestore?: () => Promise<void>;
}) {
  const suspend = jest.fn(opts?.onSuspend ?? (async () => SAVED_TOKEN));
  const restore = jest.fn(opts?.onRestore ?? (async () => {}));
  const suspender: ChatEngineSuspender = { isFake: true, suspend, restore };
  return { suspender, suspend, restore };
}

class Batch2Engine extends FakeMusicEngine {
  public pauseCalls: string[] = [];
  public cancelCalls: string[] = [];
  public recordMetaByLibId = new Map<string, MusicSongRecordMetaResult>();
  public autoEmitRunningOnCheckQueue = true;
  public checkQueueGate: Promise<void> | null = null;
  public onCheckQueueEntered: (() => void) | null = null;
  private subs = new Set<(s: MusicEngineState) => void>();

  constructor() {
    super({ installedModels: MUSIC_MODELS.map((m) => m.id), manualCompletion: true });
  }

  override subscribe(listener: (s: MusicEngineState) => void): () => void {
    this.subs.add(listener);
    const unsubSuper = super.subscribe(listener);
    return () => {
      this.subs.delete(listener);
      unsubSuper();
    };
  }

  emitManual(state: MusicEngineState): void {
    for (const sub of this.subs) sub(state);
  }

  override async pause(jobId: string): Promise<void> {
    this.pauseCalls.push(jobId);
  }

  override async cancel(jobId: string): Promise<void> {
    this.cancelCalls.push(jobId);
    await super.cancel(jobId);
  }

  override async checkQueue(nowId?: string | null): Promise<void> {
    this.onCheckQueueEntered?.();
    if (this.checkQueueGate) await this.checkQueueGate;
    const q = await this.getQueueState();
    const target = (nowId ? q.items.find((i) => i.id === nowId) : q.items[0]) ?? null;
    if (!target) return;
    await super.removeQueued(target.id);
    if (this.autoEmitRunningOnCheckQueue) {
      this.emitManual({
        status: "running",
        jobId: target.id,
        progress: { stage: "semantic", done: 10, total: 100, fraction: 0.1 },
        deviceUsed: "npu",
        error: null,
        startedAt: Date.now(),
        finishedAt: null,
      });
    }
  }

  override async result(jobId: string): Promise<MusicJobResult | null> {
    return {
      jobId,
      libraryId: jobId,
      filePath: `file:///outputs/${jobId}/song.mp3`,
      format: "mp3",
      durationSeconds: 30,
      sizeBytes: 2048,
      deviceUsed: "npu",
      faults: [],
    };
  }

  override async getSongRecordMeta(libraryId: string): Promise<MusicSongRecordMetaResult> {
    return this.recordMetaByLibId.get(libraryId) ?? { ok: false };
  }

  override async startFix(
    _libraryId: string,
    _newEnding: boolean,
    jobId: string,
  ): Promise<MusicStartResult> {
    setTimeout(() => {
      this.emitManual({
        status: "completed",
        jobId,
        progress: { stage: "done", done: 100, total: 100, fraction: 1 },
        deviceUsed: "npu",
        error: null,
        startedAt: Date.now() - 100,
        finishedAt: Date.now(),
      });
    }, 10);
    return { ok: true, jobId };
  }

  override async resume(_libraryId: string, jobId: string): Promise<MusicStartResult> {
    setTimeout(() => {
      this.emitManual({
        status: "completed",
        jobId,
        progress: { stage: "done", done: 100, total: 100, fraction: 1 },
        deviceUsed: "npu",
        error: null,
        startedAt: Date.now() - 100,
        finishedAt: Date.now(),
      });
    }, 10);
    return { ok: true, jobId };
  }
}

async function flush(ms = 35): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

function makeSong(overrides?: Partial<MusicSongRecord>): MusicSongRecord {
  return {
    id: "orig-song",
    title: "Original",
    filePath: "file:///outputs/orig-song/song.mp3",
    format: "mp3",
    durationSeconds: 40,
    sizeBytes: 4096,
    createdAt: 1000,
    updatedAt: 1000,
    deviceUsed: "npu",
    modelId: "yue2-3b-q6_k",
    seed: 7777,
    steps: 44,
    score: "melody",
    guidance: 2.5,
    faultCount: 0,
    styleBytes: 18,
    lyricsBytes: 99,
    abcBytes: 42,
    ...overrides,
  };
}

let engine: Batch2Engine;
let songStore: InMemoryMusicSongStore;
let songTextStore: InMemoryMusicSongTextStore;

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  resetMusicDependenciesForTests();
  engine = new Batch2Engine();
  songStore = new InMemoryMusicSongStore();
  songTextStore = new InMemoryMusicSongTextStore();
});

async function setup(opts?: {
  onSuspend?: () => Promise<ChatSuspendToken>;
  onRestore?: () => Promise<void>;
}) {
  const s = makeSuspender(opts);
  configureMusicDependencies({
    engine,
    suspender: s.suspender,
    songStore,
    songTextStore,
    filePicker: new FakeMusicFilePicker(),
  });
  await useMusicAddonStore.getState().hydrate();
  await useMusicAddonStore.getState().setEnabled(true);
  useMusicAddonStore.getState().updateField("style", "Acoustic");
  useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nHello");
  return s;
}

describe("Brief 086 batch 2: wrong behaviour fixes (Q4, Q3, Q2, Q7)", () => {
  it("Q4: pause and cancel reach the active queued job, and idle pause/cancel never says cancelling", async () => {
    await setup();

    // Idle: must NOT set "cancelling".
    const idleStatus = useMusicAddonStore.getState().statusText;
    await useMusicAddonStore.getState().pause();
    expect(useMusicAddonStore.getState().statusText).toBe(idleStatus);
    expect(useMusicAddonStore.getState().statusText).not.toBe(t("music.status.cancelling"));
    await useMusicAddonStore.getState().cancel();
    expect(useMusicAddonStore.getState().statusText).toBe(idleStatus);
    expect(engine.pauseCalls).toHaveLength(0);
    expect(engine.cancelCalls).toHaveLength(0);

    // Queued job running: pause and cancel MUST pass the queued job's id.
    await engine.holdQueue(true);
    await useMusicAddonStore.getState().addToQueue();
    const q1 = (await engine.getQueueState()).items[0];
    await engine.holdQueue(false);
    await useMusicAddonStore.getState().admitQueueIfReady();
    await flush(20);

    await useMusicAddonStore.getState().pause();
    expect(engine.pauseCalls).toEqual([q1.id]);

    await useMusicAddonStore.getState().cancel();
    expect(engine.cancelCalls).toEqual([q1.id]);
  });

  it("Q3: hold pressed between suspend and first running event does not restore early or lose the completed song", async () => {
    let releaseCheck!: () => void;
    let enteredCheck!: () => void;
    const checkEntered = new Promise<void>((r) => {
      enteredCheck = r;
    });
    engine.checkQueueGate = new Promise<void>((r) => {
      releaseCheck = r;
    });
    engine.onCheckQueueEntered = () => enteredCheck();
    engine.autoEmitRunningOnCheckQueue = false;
    const s = await setup();

    await engine.holdQueue(true);
    await useMusicAddonStore.getState().addToQueue();
    const q1 = (await engine.getQueueState()).items[0];
    await engine.holdQueue(false);

    const admitPromise = useMusicAddonStore.getState().admitQueueIfReady();
    // Wait until suspend() has finished (queueToken is set!) and checkQueue() is waiting before first running event!
    await checkEntered;
    const holdPromise = useMusicAddonStore.getState().holdQueue(true);
    await flush(15);
    releaseCheck();
    await admitPromise;
    await holdPromise;

    // Chat must NOT be restored before the song finishes!
    expect(s.restore).not.toHaveBeenCalled();

    // Now the engine finally emits running and then completed.
    engine.emitManual({
      status: "running",
      jobId: q1.id,
      progress: { stage: "semantic", done: 20, total: 100, fraction: 0.2 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    });
    engine.emitManual({
      status: "completed",
      jobId: q1.id,
      progress: { stage: "done", done: 100, total: 100, fraction: 1 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now() - 100,
      finishedAt: Date.now(),
    });
    await flush(50);

    // Song MUST be saved and chat restored cleanly AFTER completion!
    const songs = await songStore.list();
    expect(songs.some((x) => x.id === q1.id)).toBe(true);
    expect(s.restore).toHaveBeenCalledTimes(1);
  });

  it("Q2: queue restore failures keep marker for no_room and show single-song restore warnings", async () => {
    let mode: "no_room" | "restore_refused" | "other" = "no_room";
    await setup({
      onRestore: async () => {
        if (mode === "no_room") throw new ChatRestoreError("no_room", "NPU busy", true);
        if (mode === "restore_refused") throw new ChatRestoreError("restore_refused", "refused", false);
        throw new Error("boom");
      },
    });

    const runQueueOnce = async (nextMode: "no_room" | "restore_refused" | "other") => {
      mode = nextMode;
      await engine.holdQueue(true);
      await useMusicAddonStore.getState().addToQueue();
      const q = (await engine.getQueueState()).items[0];
      await engine.holdQueue(false);
      await useMusicAddonStore.getState().admitQueueIfReady();
      await flush(20);
      engine.emitManual({
        status: "completed",
        jobId: q.id,
        progress: { stage: "done", done: 100, total: 100, fraction: 1 },
        deviceUsed: "npu",
        error: null,
        startedAt: Date.now() - 100,
        finishedAt: Date.now(),
      });
      await flush(50);
    };

    await runQueueOnce("no_room");
    expect(await loadActiveSongMarker()).not.toBeNull();
    expect(useMusicAddonStore.getState().statusTone).toBe("warning");
    expect(useMusicAddonStore.getState().statusText).toMatch(/not enough npu memory/i);
    expect(useMusicAddonStore.getState().statusText).not.toContain("Writing the music tokens");

    await runQueueOnce("restore_refused");
    expect(await loadActiveSongMarker()).toBeNull();
    expect(useMusicAddonStore.getState().statusTone).toBe("warning");
    expect(useMusicAddonStore.getState().statusText).toMatch(/restore|chat/i);

    await runQueueOnce("other");
    expect(await loadActiveSongMarker()).toBeNull();
    expect(useMusicAddonStore.getState().statusTone).toBe("warning");
    expect(useMusicAddonStore.getState().statusText).toContain("boom");
  });

  it("Q7: Fix and Continue save the song's own metadata (unknown stays unknown), not today's Create settings", async () => {
    await setup();
    // Change Create settings to completely different values.
    await useMusicAddonStore.getState().updateSetting("model", "yue2-3b-q8_0");
    await useMusicAddonStore.getState().updateSetting("seed", 999999);
    await useMusicAddonStore.getState().updateSetting("steps", 12);
    await useMusicAddonStore.getState().updateSetting("score", "off");
    await useMusicAddonStore.getState().updateSetting("guidance", 9.0);

    // Fix song with parent metadata (no native record meta for the new job).
    const parent = makeSong();
    const fixOut = await useMusicAddonStore.getState().fixSong(parent, false);
    expect(fixOut.kind).toBe("completed");
    if (fixOut.kind === "completed") {
      expect(fixOut.song.modelId).toBe("yue2-3b-q6_k");
      expect(fixOut.song.seed).toBe(7777);
      expect(fixOut.song.steps).toBe(44);
      expect(fixOut.song.score).toBe("melody");
      expect(fixOut.song.guidance).toBe(2.5);
      expect(fixOut.song.styleBytes).toBe(18);
      expect(fixOut.song.lyricsBytes).toBe(99);
      expect(fixOut.song.abcBytes).toBe(42);
    }

    // Continue unfinished song with NO metadata available -> unknown stays unknown!
    const resumeOut = await useMusicAddonStore.getState().resumeUnfinished("unfin-unknown");
    expect(resumeOut.kind).toBe("completed");
    if (resumeOut.kind === "completed") {
      expect(resumeOut.song.seed).toBe(-1);
      expect(resumeOut.song.steps).toBe(0);
      expect(resumeOut.song.guidance).toBeNull();
    }
  });
});
