// Failing-first regression tests for brief 092 Part 1 (music-turns).
// Covers items 1-5 from review A of 6931950.

const mockConfig: Record<string, string> = {};
const mockAllowRetry = jest.fn();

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

jest.mock("../../lib/music/recovery", () => {
  const actual = jest.requireActual("../../lib/music/recovery");
  return {
    ...actual,
    allowMusicRecoveryRetry: (...args: unknown[]) => mockAllowRetry(...args),
  };
});

import { FakeMusicFilePicker } from "../../lib/music/audio-and-share";
import { ChatRestoreError, type ChatEngineSuspender, type ChatSuspendToken } from "../../lib/music/chat-suspender";
import { MusicController } from "../../lib/music/controller";
import type { MusicEngine, MusicEngineState, MusicJobResult } from "../../lib/music/engine";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { getNpuOwner, resetNpuGuardForTests } from "../../lib/engine-modules/npu-guard";
import { __resetEngineOwnerForTests } from "../../lib/llm/engine-owner";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import {
  DEFAULT_MUSIC_SETTINGS,
  MUSIC_BACKBONE_IDS,
  MUSIC_MODELS,
  type MusicSongRecord,
} from "../../lib/music/types";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-092",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-092",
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

function makeSuspender(): ChatEngineSuspender & {
  suspend: jest.Mock;
  restore: jest.Mock;
} {
  return {
    isFake: true,
    suspend: jest.fn(async () => SAVED_TOKEN),
    restore: jest.fn(async () => {}),
  };
}

function makeSong(overrides?: Partial<MusicSongRecord>): MusicSongRecord {
  return {
    id: "song-092",
    title: "Song 092",
    filePath: "file:///outputs/song-092/song.mp3",
    format: "mp3",
    durationSeconds: 95,
    sizeBytes: 2048,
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
    lyricsBytes: 20,
    abcBytes: 0,
    ...overrides,
  };
}

async function flushAsync(ticks = 10): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

let engine: FakeMusicEngine;
let suspender: ReturnType<typeof makeSuspender>;
let songStore: InMemoryMusicSongStore;
let songTextStore: InMemoryMusicSongTextStore;

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  resetNpuGuardForTests();
  __resetEngineOwnerForTests();
  resetMusicDependenciesForTests();
  engine = new FakeMusicEngine({ installedModels: MUSIC_MODELS.map((m) => m.id), autoStepDelayMs: 5 });
  suspender = makeSuspender();
  songStore = new InMemoryMusicSongStore();
  songTextStore = new InMemoryMusicSongTextStore();
  configureMusicDependencies({
    engine,
    suspender,
    songStore,
    songTextStore,
    filePicker: new FakeMusicFilePicker(),
  });
  await useMusicAddonStore.getState().hydrate();
  await useMusicAddonStore.getState().setEnabled(true);
});

afterEach(() => {
  engine.dispose();
  resetNpuGuardForTests();
});

describe("Brief 092 Part 1: songs always give the chat back", () => {
  it("1. catches a missed queued-song completion on foreground return and processes it once", async () => {
    // Drop terminal subscribe events to simulate Android dropping emitEvent while React is inactive.
    const origSub = engine.subscribe.bind(engine);
    jest.spyOn(engine, "subscribe").mockImplementation((cb) =>
      origSub((st) => {
        if (st.status === "completed") return;
        cb(st);
      }),
    );
    resetMusicDependenciesForTests();
    configureMusicDependencies({
      engine,
      suspender,
      songStore,
      songTextStore,
      filePicker: new FakeMusicFilePicker(),
    });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);

    useMusicAddonStore.getState().updateField("style", "Folk");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nOne");
    await useMusicAddonStore.getState().addToQueue();
    const qId = useMusicAddonStore.getState().queue.items[0]!.id;

    // Admit queue job; dropped completed event leaves queueToken held until poll catches it.
    await useMusicAddonStore.getState().admitQueueIfReady(qId);
    const completedResult: MusicJobResult = {
      jobId: qId,
      libraryId: qId,
      filePath: `file:///outputs/${qId}/song.mp3`,
      format: "mp3",
      durationSeconds: 72,
      sizeBytes: 4096,
      deviceUsed: "npu",
      faults: [],
    };
    const completedState: MusicEngineState = {
      status: "completed",
      jobId: qId,
      deviceUsed: "npu",
      progress: { stage: "done", done: 1, total: 1, fraction: 1 },
      pausable: false,
      paused: false,
      error: null,
      startedAt: 1,
      finishedAt: 2,
    };
    jest.spyOn(engine, "state").mockResolvedValue(completedState);
    jest.spyOn(engine, "result").mockResolvedValue(completedResult);

    // Foreground return must detect completion even though no event arrived.
    await useMusicAddonStore.getState().setAppForeground(true);
    await flushAsync();
    // Second foreground check / refreshQueue must NOT double-process.
    await useMusicAddonStore.getState().setAppForeground(true);
    await useMusicAddonStore.getState().refreshQueue();
    await flushAsync();

    expect(suspender.restore).toHaveBeenCalledTimes(1);
    expect(getNpuOwner()).toBeNull();
    expect((await songStore.list()).length).toBe(1);
  });

  it("2a. retries failed state reads during stop check and holds chat/NPU if stop is unconfirmed", async () => {
    let stateCalls = 0;
    const stopEngine = Object.create(engine) as MusicEngine;
    stopEngine.subscribe = undefined;
    stopEngine.start = jest.fn(async (req) => ({ ok: true, jobId: req.jobId }));
    stopEngine.cancel = jest.fn(async () => {});
    stopEngine.state = jest.fn(async (jobId?: string): Promise<MusicEngineState> => {
      stateCalls += 1;
      // First call throws during run -> triggers catch -> cancelAndConfirmStopped.
      if (stateCalls === 1) throw new Error("transient IPC error");
      // Second call fails too -> must retry, NOT give up immediately!
      if (stateCalls === 2) throw new Error("still busy");
      // Keep reporting running until timeout.
      return {
        status: "running",
        jobId: jobId ?? null,
        deviceUsed: "npu",
        progress: { stage: "semantic", done: 1, total: 3, fraction: 0.3 },
        pausable: false,
        paused: false,
        error: null,
        startedAt: 1,
        finishedAt: null,
      };
    });
    const ctrl = new MusicController({
      engine: stopEngine,
      suspender,
      songStore,
      songTextStore,
      pollIntervalMs: 10,
      fallbackPollIntervalMs: 10,
      maxConsecutivePollFailures: 1,
      stopConfirmTimeoutMs: 60,
    } as ConstructorParameters<typeof MusicController>[0]);

    const outcome = await ctrl.run(DEFAULT_MUSIC_SETTINGS, { style: "Pop", lyrics: "[Verse]\nHi", abc: "" });
    // Must have retried state() beyond the single failing read in catch.
    expect(stateCalls).toBeGreaterThanOrEqual(3);
    // Stop was never confirmed -> chat NOT restored, NPU NOT released!
    expect(suspender.restore).not.toHaveBeenCalled();
    expect(getNpuOwner()).not.toBeNull();
    expect(outcome.kind).toBe("failed");
    expect((outcome as { stopUnconfirmed?: boolean }).stopUnconfirmed).toBe(true);
  });

  it("2b. Fix/Continue (runManagedJob) also waits for stop confirmation before releasing chat/NPU", async () => {
    let calls = 0;
    const managedEngine = Object.create(engine) as MusicEngine;
    managedEngine.subscribe = undefined;
    managedEngine.cancel = jest.fn(async () => {});
    managedEngine.state = jest.fn(async (jobId?: string): Promise<MusicEngineState> => {
      calls += 1;
      if (calls === 1) throw new Error("IPC glitch");
      return {
        status: "running",
        jobId: jobId ?? null,
        deviceUsed: "npu",
        progress: { stage: "semantic", done: 1, total: 3, fraction: 0.3 },
        pausable: false,
        paused: false,
        error: null,
        startedAt: 1,
        finishedAt: null,
      };
    });
    const ctrl = new MusicController({
      engine: managedEngine,
      suspender,
      songStore,
      songTextStore,
      pollIntervalMs: 10,
      fallbackPollIntervalMs: 10,
      maxConsecutivePollFailures: 1,
      stopConfirmTimeoutMs: 60,
    } as ConstructorParameters<typeof MusicController>[0]);

    const outcome = await ctrl.runManagedJob(
      DEFAULT_MUSIC_SETTINGS,
      async (jobId) => ({ ok: true, jobId }),
      { sourceLibraryId: "orig-1" },
    );
    expect(managedEngine.cancel).toHaveBeenCalled();
    expect(suspender.restore).not.toHaveBeenCalled();
    expect(getNpuOwner()).not.toBeNull();
    expect((outcome as { stopUnconfirmed?: boolean }).stopUnconfirmed).toBe(true);
  });

  it("3. queue's own restore does not trigger another admit try, and repeated same refusal backs off", async () => {
    await engine.holdQueue(true);
    useMusicAddonStore.getState().updateField("style", "Jazz");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nOne");
    await useMusicAddonStore.getState().addToQueue();
    const qId = useMusicAddonStore.getState().queue.items[0]!.id;
    await engine.holdQueue(false);

    // Simulate queue refusal AND chat release event during restore.
    const checkSpy = jest
      .spyOn(engine as MusicEngine, "checkQueue")
      .mockResolvedValue({
        started: false,
        jobId: null,
        held: false,
        note: "still hot",
        hostWait: null,
      });
    const origRestore = suspender.restore.getMockImplementation()!;
    suspender.restore.mockImplementation(async (token) => {
      await origRestore(token);
      // Fire a real engine release event right during queue restore: must NOT re-enter admit.
      const { acquireEngine, releaseEngine } = jest.requireActual("../../lib/llm/engine-owner") as {
        acquireEngine: (req: { surface: "system"; conversationId: null }) => { acquired: boolean; claim?: unknown };
        releaseEngine: (claim: unknown) => boolean;
      };
      const acq = acquireEngine({ surface: "system", conversationId: null });
      if (acq.acquired && acq.claim) releaseEngine(acq.claim);
    });

    const first = await useMusicAddonStore.getState().admitQueueIfReady();
    expect(first.admitted).toBe(false);
    expect(first.reason).toBe("start_refused");
    expect(useMusicAddonStore.getState().statusText).toMatch(/still hot/i);
    expect(suspender.suspend).toHaveBeenCalledTimes(1);
    expect(checkSpy).toHaveBeenCalledTimes(1);

    // Immediate automatic retry must be blocked by backoff without suspending chat again.
    const second = await useMusicAddonStore.getState().admitQueueIfReady();
    expect(second.admitted).toBe(false);
    expect(second.reason).toBe("backoff");
    expect(suspender.suspend).toHaveBeenCalledTimes(1);

    // User explicit "Start now" still works immediately.
    checkSpy.mockResolvedValueOnce({ started: true, jobId: qId, held: false, note: null, hostWait: null });
    const forced = await useMusicAddonStore.getState().admitQueueIfReady(qId);
    expect(forced).toEqual({ admitted: true });
  });

  it("4. Start now with a missing song id refuses instead of starting queue[0]", async () => {
    await engine.holdQueue(true);
    useMusicAddonStore.getState().updateField("style", "Rock");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nFirst");
    await useMusicAddonStore.getState().addToQueue();
    const checkSpy = jest.spyOn(engine, "checkQueue");

    const out = await useMusicAddonStore.getState().admitQueueIfReady("does-not-exist");
    expect(out.admitted).toBe(false);
    expect(out.reason).toBe("not_found");
    expect(checkSpy).not.toHaveBeenCalled();
    expect(suspender.suspend).not.toHaveBeenCalled();
    expect(useMusicAddonStore.getState().statusText).toMatch(/no longer in the queue|not found|missing/i);
  });

  it("5. Fix, New ending, and Continue call allowMusicRecoveryRetry after no_room just like Create", async () => {
    suspender.restore.mockRejectedValue(new ChatRestoreError("no_room", "no memory", true));
    jest.spyOn(engine, "checkFix").mockResolvedValue({
      canFix: true,
      canNewEnding: true,
      fixReason: null,
      newEndingReason: null,
      faults: [],
    });
    const origStartFix = engine.startFix.bind(engine);
    const origResume = engine.resume.bind(engine);
    const timers: ReturnType<typeof setTimeout>[] = [];
    jest.spyOn(engine, "startFix").mockImplementation(async (...args) => {
      const r = await origStartFix(...args);
      if (r.ok) timers.push(setTimeout(() => engine.completeActiveJob(), 10));
      return r;
    });
    jest.spyOn(engine, "resume").mockImplementation(async (...args) => {
      const r = await origResume(...args);
      if (r.ok) timers.push(setTimeout(() => engine.completeActiveJob(), 10));
      return r;
    });

    try {
      const parent = makeSong({ id: "parent-092" });
      await useMusicAddonStore.getState().fixSong(parent, false);
      expect(mockAllowRetry).toHaveBeenCalledTimes(1);

      await useMusicAddonStore.getState().fixSong(parent, true);
      expect(mockAllowRetry).toHaveBeenCalledTimes(2);

      engine.addUnfinishedForTest("unfin-092");
      await useMusicAddonStore.getState().resumeUnfinished("unfin-092");
      expect(mockAllowRetry).toHaveBeenCalledTimes(3);
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  });
});
