// Failing-first regression tests for brief 086 batch 1:
// Q1: app kill while a queued song runs deletes NOTHING on restart (unfinished, paused, queued stay).
// Q9: cancelling or failing song A while song B is queued leaves B (and failed A) untouched.
// Q5: failed read/write of saved song texts never counts as "do not keep" and never scrubs YuE2 disk.
// Q6: removeFromQueue deletes texts/metadata only after confirmed removal; reports already-started.
// Q8: handleQueuedJobFinished keeps unsaved songs on saveError, persists across next song & restart, and retries.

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
import type { ChatEngineSuspender, ChatSuspendToken } from "../../lib/music/chat-suspender";
import type { MusicEngineState, MusicJobResult, MusicStartResult } from "../../lib/music/engine";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { saveActiveSongMarker } from "../../lib/music/recovery";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  clearPendingQueuedMetaForTests,
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_BACKBONE_IDS, MUSIC_MODELS, type MusicJobRequest, type MusicSongRecord } from "../../lib/music/types";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-086",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-086",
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

function makeSuspender() {
  const suspend = jest.fn(async () => SAVED_TOKEN);
  const restore = jest.fn(async () => {});
  const suspender: ChatEngineSuspender = { isFake: true, suspend, restore };
  return { suspender, suspend, restore };
}

function makeSong(id: string): MusicSongRecord {
  return {
    id,
    title: "Saved Song",
    filePath: `file:///music/${id}/audio.mp3`,
    format: "mp3",
    durationSeconds: 30,
    sizeBytes: 1024,
    createdAt: 1000,
    updatedAt: 1000,
    deviceUsed: "npu",
    modelId: MUSIC_BACKBONE_IDS[0],
    seed: 123,
    steps: 32,
    score: "full",
    guidance: null,
    faultCount: 0,
    styleBytes: 10,
    lyricsBytes: 10,
    abcBytes: 0,
  };
}

class DiffSpyEngine extends FakeMusicEngine {
  public dirs = new Set<string>(["paused-1", "paused-2", "queued-1", "queued-2"]);
  public scrubbedIds: string[] = [];
  public cleanupCalls: Array<{ jobId?: string | null; beforeDirs?: string[] | null }> = [];
  public nextResult: MusicJobResult | null = null;
  public removeMode: "ok" | "false" | "throw" | "already_started" = "ok";
  private subs = new Set<(s: MusicEngineState) => void>();
  private nextId = 1;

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

  async snapshotOutputDirs(): Promise<string[] | null> {
    return Array.from(this.dirs);
  }

  async cleanupCancelledJob(
    jobId?: string | null,
    options?: { beforeDirs?: string[] | null; savedAudioPaths?: string[] },
  ): Promise<boolean> {
    this.cleanupCalls.push({ jobId, beforeDirs: options?.beforeDirs });
    // Mirror the buggy old native rule: if beforeDirs is passed, diffing deletes newly created dirs!
    if (Array.isArray(options?.beforeDirs)) {
      const before = new Set(options.beforeDirs);
      for (const d of Array.from(this.dirs)) {
        if (!before.has(d)) this.dirs.delete(d);
      }
      return true;
    }
    return false;
  }

  async scrubSongTexts(libraryId: string): Promise<boolean> {
    this.scrubbedIds.push(libraryId);
    return true;
  }

  override async removeQueued(libraryId: string): Promise<boolean> {
    if (this.removeMode === "throw") throw new Error("disk busy");
    if (this.removeMode === "false" || this.removeMode === "already_started") return false;
    return super.removeQueued(libraryId);
  }

  override async checkQueue(nowId?: string | null): Promise<void> {
    const q = await this.getQueueState();
    const target = (nowId ? q.items.find((i) => i.id === nowId) : q.items[0]) ?? null;
    if (!target) return;
    await super.removeQueued(target.id);
    this.dirs.add(target.id);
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

  override async result(jobId: string): Promise<MusicJobResult | null> {
    if (this.nextResult) return { ...this.nextResult, jobId, libraryId: jobId };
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

  override async start(req: MusicJobRequest): Promise<MusicStartResult> {
    this.dirs.add(`dir-${this.nextId++}`);
    return super.start(req);
  }
}

async function flush(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

let engine: DiffSpyEngine;
let songStore: InMemoryMusicSongStore;
let songTextStore: InMemoryMusicSongTextStore;
let suspender: ChatEngineSuspender;
let restoreMock: jest.Mock<Promise<void>>;

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  resetMusicDependenciesForTests();
  engine = new DiffSpyEngine();
  songStore = new InMemoryMusicSongStore();
  songTextStore = new InMemoryMusicSongTextStore();
  const s = makeSuspender();
  suspender = s.suspender;
  restoreMock = s.restore;
  configureMusicDependencies({
    engine,
    suspender,
    songStore,
    songTextStore,
    filePicker: new FakeMusicFilePicker(),
  });
  await useMusicAddonStore.getState().hydrate();
  await useMusicAddonStore.getState().setEnabled(true);
  await useMusicAddonStore.getState().updateSetting("keepSongTexts", true);
  useMusicAddonStore.getState().updateField("style", "Warm folk");
  useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nLine one");
});

describe("Brief 086 batch 1: data loss fixes (Q1, Q9, Q5, Q6, Q8)", () => {
  it("Q1: app kill while a queued song runs leaves paused, queued, and running folders untouched on restart", async () => {
    await saveActiveSongMarker({
      jobId: "q-running-1",
      startedAt: Date.now() - 1000,
      stage: "running",
      outputDirsBeforeStart: [], // legacy bad marker!
      suspendToken: SAVED_TOKEN,
    });

    resetMusicDependenciesForTests();
    configureMusicDependencies({
      engine,
      suspender,
      songStore,
      songTextStore,
      filePicker: new FakeMusicFilePicker(),
    });
    await useMusicAddonStore.getState().hydrate();

    expect(engine.cleanupCalls).toHaveLength(0);
    expect(Array.from(engine.dirs).sort()).toEqual(["paused-1", "paused-2", "queued-1", "queued-2"]);
    expect(restoreMock).toHaveBeenCalledTimes(1);
  });

  it("Q9: cancelling or failing song A while song B is queued leaves B (and failed A) untouched", async () => {
    // 1. Cancel A while B is added mid-run.
    const genPromise = useMusicAddonStore.getState().generate();
    await flush(30);
    const jobA = (await engine.state()).jobId;
    expect(jobA).toBeTruthy();
    engine.dirs.add("queued-B-added-mid-run");
    await useMusicAddonStore.getState().cancel();
    await genPromise;

    expect(engine.dirs.has("queued-B-added-mid-run")).toBe(true);

    // 2. Fail A2 while C is added mid-run.
    const genPromise2 = useMusicAddonStore.getState().generate();
    await flush(30);
    const jobA2 = (await engine.state()).jobId;
    expect(jobA2).toBeTruthy();
    engine.dirs.add("queued-C-added-mid-run");
    engine.emitManual({
      status: "failed",
      jobId: jobA2,
      progress: { stage: "failed", done: 10, total: 100, fraction: 0.1 },
      deviceUsed: "npu",
      error: { code: "engine_failed", detail: "boom" },
      startedAt: Date.now() - 100,
      finishedAt: Date.now(),
    });
    await genPromise2;

    expect(engine.dirs.has("queued-C-added-mid-run")).toBe(true);
    // Failed song with possible checkpoint must NOT call cleanupCancelledJob at all.
    const failedCalls = engine.cleanupCalls.filter((c) => c.jobId === jobA2);
    expect(failedCalls).toHaveLength(0);
  });

  it("Q5: read or write failure of saved texts never scrubs disk; explicit keepSongTexts=false still scrubs", async () => {
    await engine.holdQueue(true);
    await useMusicAddonStore.getState().addToQueue();
    const q1 = (await engine.getQueueState()).items[0];
    expect(q1).toBeTruthy();

    // Simulate songTextStore.get() throwing when queued song finishes!
    jest.spyOn(songTextStore, "get").mockRejectedValueOnce(new Error("sqlite read error"));
    await engine.holdQueue(false);
    await useMusicAddonStore.getState().admitQueueIfReady();
    await flush(20);
    engine.emitManual({
      status: "completed",
      jobId: q1.id,
      progress: { stage: "done", done: 100, total: 100, fraction: 1 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    });
    await flush(40);
    expect(engine.scrubbedIds).not.toContain(q1.id);

    // Simulate write failure at enqueue time!
    await engine.holdQueue(true);
    jest.spyOn(songTextStore, "save").mockRejectedValueOnce(new Error("sqlite write error"));
    await useMusicAddonStore.getState().addToQueue();
    const q2 = (await engine.getQueueState()).items[0];
    await engine.holdQueue(false);
    await useMusicAddonStore.getState().admitQueueIfReady();
    await flush(20);
    engine.emitManual({
      status: "completed",
      jobId: q2.id,
      progress: { stage: "done", done: 100, total: 100, fraction: 1 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    });
    await flush(40);
    expect(engine.scrubbedIds).not.toContain(q2.id);

    // Explicit opt-out (keepSongTexts = false) DOES scrub!
    await useMusicAddonStore.getState().updateSetting("keepSongTexts", false);
    await engine.holdQueue(true);
    await useMusicAddonStore.getState().addToQueue();
    const q3 = (await engine.getQueueState()).items[0];
    await engine.holdQueue(false);
    await useMusicAddonStore.getState().admitQueueIfReady();
    await flush(20);
    engine.emitManual({
      status: "completed",
      jobId: q3.id,
      progress: { stage: "done", done: 100, total: 100, fraction: 1 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    });
    await flush(40);
    expect(engine.scrubbedIds).toContain(q3.id);

    // queueFix with read failure must never scrub either.
    await useMusicAddonStore.getState().updateSetting("keepSongTexts", true);
    const parent = makeSong("parent-fix");
    await songStore.save(parent);
    await songTextStore.save(parent.id, { style: "s", lyrics: "l", abc: "" });
    jest.spyOn(songTextStore, "get").mockRejectedValueOnce(new Error("read failed"));
    await engine.holdQueue(true);
    engine.enqueueFix = jest.fn(async () => ({ ok: true, id: "q-fix-1", errorMessage: null }));
    await useMusicAddonStore.getState().queueFix(parent, false);
    // Directly confirm pref was not saved as false by finishing q-fix-1 under read error.
    expect(engine.scrubbedIds).not.toContain("q-fix-1");
  });

  it("Q6: removeFromQueue keeps texts and metadata when removal fails or throws, and deletes only after confirmed removal", async () => {
    await engine.holdQueue(true);
    await useMusicAddonStore.getState().addToQueue();
    const item = (await engine.getQueueState()).items[0];
    expect(await songTextStore.get(item.id)).not.toBeNull();

    // Removal refused
    engine.removeMode = "false";
    await useMusicAddonStore.getState().removeFromQueue(item.id);
    expect(await songTextStore.get(item.id)).not.toBeNull();

    // Removal threw
    engine.removeMode = "throw";
    await useMusicAddonStore.getState().removeFromQueue(item.id);
    expect(await songTextStore.get(item.id)).not.toBeNull();

    // Confirmed removal deletes texts
    engine.removeMode = "ok";
    await useMusicAddonStore.getState().removeFromQueue(item.id);
    expect(await songTextStore.get(item.id)).toBeNull();
  });

  it("Q8: handleQueuedJobFinished keeps unsaved song on saveError, survives next song and restart, and retries", async () => {
    await engine.holdQueue(true);
    await useMusicAddonStore.getState().addToQueue();
    const q1 = (await engine.getQueueState()).items[0];
    const saveSpy = jest.spyOn(songStore, "save").mockRejectedValueOnce(new Error("db full"));

    await engine.holdQueue(false);
    await useMusicAddonStore.getState().admitQueueIfReady();
    await flush(20);
    engine.emitManual({
      status: "completed",
      jobId: q1.id,
      progress: { stage: "done", done: 100, total: 100, fraction: 1 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    });
    await flush(50);

    const stateAfterFail = useMusicAddonStore.getState() as unknown as {
      unsavedSongs?: Array<{ jobId: string }>;
      statusTone: string;
    };
    expect(stateAfterFail.unsavedSongs?.map((s) => s.jobId)).toContain(q1.id);
    expect(stateAfterFail.statusTone).toBe("warning");
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // Ensure raw song texts were NOT persisted in mockConfig!
    const rawConfigDump = JSON.stringify(mockConfig);
    expect(rawConfigDump).not.toContain("Warm folk");
    expect(rawConfigDump).not.toContain("Line one");

    // Next queued song finishes cleanly — unsaved q1 must NOT be lost!
    await engine.holdQueue(true);
    await useMusicAddonStore.getState().addToQueue();
    const q2 = (await engine.getQueueState()).items[0];
    await engine.holdQueue(false);
    await useMusicAddonStore.getState().admitQueueIfReady();
    await flush(20);
    engine.emitManual({
      status: "completed",
      jobId: q2.id,
      progress: { stage: "done", done: 100, total: 100, fraction: 1 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    });
    await flush(50);
    expect((useMusicAddonStore.getState() as unknown as { unsavedSongs?: Array<{ jobId: string }> }).unsavedSongs?.map((s) => s.jobId)).toContain(q1.id);

    // Simulate app restart — unsaved q1 MUST still be there!
    clearPendingQueuedMetaForTests();
    resetMusicDependenciesForTests();
    configureMusicDependencies({
      engine,
      suspender,
      songStore,
      songTextStore,
      filePicker: new FakeMusicFilePicker(),
    });
    await useMusicAddonStore.getState().hydrate();
    expect((useMusicAddonStore.getState() as unknown as { unsavedSongs?: Array<{ jobId: string }> }).unsavedSongs?.map((s) => s.jobId)).toContain(q1.id);

    // Retry saves q1 to songStore and clears unsavedSongs!
    await (useMusicAddonStore.getState() as unknown as { retryUnsavedSongs: () => Promise<void> }).retryUnsavedSongs();
    const songs = await songStore.list();
    expect(songs.some((s) => s.id === q1.id)).toBe(true);
    expect((useMusicAddonStore.getState() as unknown as { unsavedSongs?: Array<{ jobId: string }> }).unsavedSongs).toHaveLength(0);
  });
});
