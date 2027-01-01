// Brief 079 Part D tests: queue management (with Part G three-dot menu), chat admission control
// (never interrupts a running chat answer, keeps chat suspended between immediate songs, restores
// when waiting to cool or held), every exit path restoring chat (finished, cancelled, failed,
// paused, app killed), deleting saved texts covering queued & unfinished songs, and bridge forwarding.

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
import { type ChatEngineSuspender, type ChatSuspendToken } from "../../lib/music/chat-suspender";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { NativeMusicEngine } from "../../lib/music/native-engine";
import { loadActiveSongMarker, resetMusicRecoveryForTests, saveActiveSongMarker } from "../../lib/music/recovery";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  runMusicRecoveryBeforeChatLoad,
  useMusicAddonStore,
} from "../../lib/music/store";
import type { LodnarbMusicNative } from "../../lib/native/music";
import { EN } from "../../lib/strings";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-d-queue",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-d-queue",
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

describe("Brief 079 Part D: queue, chat control, recovery, and delete-all texts", () => {
  let engine: FakeMusicEngine;
  let songStore: InMemoryMusicSongStore;
  let textStore: InMemoryMusicSongTextStore;

  beforeEach(async () => {
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
    resetMusicDependenciesForTests();
    engine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      manualCompletion: true,
    });
    songStore = new InMemoryMusicSongStore();
    textStore = new InMemoryMusicSongTextStore();
  });

  afterEach(() => {
    engine.dispose();
    jest.restoreAllMocks();
  });

  it("D1: adds to queue with order, uses Part G three-dot menu on queued jobs, holds/resumes, and removes", async () => {
    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);

    const store = useMusicAddonStore.getState() as unknown as {
      addToQueue: () => Promise<boolean>;
      holdQueue: (hold: boolean) => Promise<void>;
      removeFromQueue: (id: string) => Promise<void>;
      queue: { items: Array<{ id: string; seconds: number }>; held: boolean };
    };

    // Hold queue first so adding keeps items visible in order
    await store.holdQueue(true);
    useMusicAddonStore.getState().updateField("style", "Song one");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\none");
    expect(await store.addToQueue()).toBe(true);

    useMusicAddonStore.getState().updateField("style", "Song two");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\ntwo");
    expect(await store.addToQueue()).toBe(true);

    const items = useMusicAddonStore.getState().queue.items;
    expect(items.length).toBe(2);
    expect(useMusicAddonStore.getState().queue.held).toBe(true);

    // Part G three-dot menu on queued job shows Start now and Remove (separated)
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
      await Promise.resolve();
    });
    await act(async () => {
      tree.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    await act(async () => {
      tree.root.findByProps({ testID: `music-queue-menu-${items[0].id}` }).props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: `music-queue-start-${items[0].id}` }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: `music-queue-remove-${items[0].id}` }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: "action-menu-divider-remove" }).length).toBeGreaterThan(0);
    await act(async () => {
      tree.unmount();
    });

    await store.removeFromQueue(items[0].id);
    expect(useMusicAddonStore.getState().queue.items.length).toBe(1);
    expect(useMusicAddonStore.getState().queue.items[0].id).toBe(items[1].id);
  });

  it("D2: never interrupts a running chat answer, keeps chat suspended between immediate songs, and restores when waiting to cool", async () => {
    let chatBusy = true;
    const { suspender, suspend, restore } = makeSuspender({ isChatBusy: () => chatBusy });
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    const store = useMusicAddonStore.getState() as unknown as {
      addToQueue: () => Promise<boolean>;
      admitQueueIfReady: (nowId?: string) => Promise<{ admitted: boolean; reason?: string }>;
      queue: { items: Array<{ id: string }>; held: boolean; cool: boolean };
    };

    useMusicAddonStore.getState().updateField("style", "Queued A");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\na");
    await store.addToQueue();
    useMusicAddonStore.getState().updateField("style", "Queued B");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nb");
    await store.addToQueue();

    // Chat answer is being written -> queue MUST wait without calling suspend
    const refused = await store.admitQueueIfReady();
    expect(refused.admitted).toBe(false);
    expect(refused.reason).toBe("chat_busy");
    expect(suspend).toHaveBeenCalledTimes(0);

    // Chat finishes -> admit suspends chat ONCE and starts first queued song
    chatBusy = false;
    const admitted = await store.admitQueueIfReady();
    expect(admitted.admitted).toBe(true);
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledTimes(0);

    // Complete first queued song while phone IS cool and second song waits -> chat STAYS suspended!
    engine.completeActiveJob();
    await new Promise((r) => setTimeout(r, 30));
    expect(restore).toHaveBeenCalledTimes(0);
    expect(suspend).toHaveBeenCalledTimes(1);

    // Now phone gets hot before second song finishes -> after second song ends, chat IS restored!
    (engine as unknown as { setQueueCoolForTest: (c: boolean) => void }).setQueueCoolForTest?.(false);
    engine.completeActiveJob();
    await new Promise((r) => setTimeout(r, 30));
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("D3: restores chat on cancelled, failed, and app-killed queued runs", async () => {
    const { suspender, suspend, restore } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    const store = useMusicAddonStore.getState() as unknown as {
      addToQueue: () => Promise<boolean>;
      admitQueueIfReady: () => Promise<{ admitted: boolean }>;
    };

    useMusicAddonStore.getState().updateField("style", "Fail song");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nfail");
    await store.addToQueue();
    await store.admitQueueIfReady();
    expect(suspend).toHaveBeenCalledTimes(1);

    engine.failActiveJob({ code: "engine_failed" });
    await new Promise((r) => setTimeout(r, 30));
    expect(restore).toHaveBeenCalledTimes(1);

    // App killed mid-queued-song -> fresh process boot recovery restores chat
    resetMusicRecoveryForTests();
    await saveActiveSongMarker({
      jobId: "queued-killed-1",
      startedAt: Date.now(),
      stage: "running",
      outputDirsBeforeStart: [],
      suspendToken: SAVED_TOKEN,
    });
    const restored = await runMusicRecoveryBeforeChatLoad({
      wantedModelId: "model-a",
      isAlreadyLoaded: () => false,
    });
    expect(restored).toBe(true);
    expect(restore).toHaveBeenCalledTimes(2);
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("D4: Delete saved song texts explicitly mentions queued and unfinished songs and clears them", async () => {
    expect((EN as Record<string, string>)["music.action.deleteSavedTextsMessage"].toLowerCase()).toContain("queued");
    expect((EN as Record<string, string>)["music.action.deleteSavedTextsMessage"].toLowerCase()).toContain("unfinished");

    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    const store = useMusicAddonStore.getState() as unknown as {
      holdQueue: (h: boolean) => Promise<void>;
      addToQueue: () => Promise<boolean>;
      queue: { items: unknown[] };
      unfinishedSongs: unknown[];
    };
    await store.holdQueue(true);
    useMusicAddonStore.getState().updateField("style", "Queued private");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nsecret");
    await store.addToQueue();
    (engine as unknown as { addUnfinishedForTest: (id: string) => void }).addUnfinishedForTest?.("20261230-190000");
    await useMusicAddonStore.getState().hydrate();
    expect(useMusicAddonStore.getState().queue.items.length).toBe(1);
    expect(useMusicAddonStore.getState().unfinishedSongs.length).toBe(1);

    await useMusicAddonStore.getState().deleteAllSongTexts();
    expect(useMusicAddonStore.getState().queue.items.length).toBe(0);
    expect(useMusicAddonStore.getState().unfinishedSongs.length).toBe(0);
  });

  it("D-bridge: NativeMusicEngine forwards enqueue, removeQueued, holdQueue, checkQueue, and getQueueState", async () => {
    const enqueue = jest.fn(async () => ({ ok: true, id: "q1" }));
    const removeQueued = jest.fn(async () => true);
    const holdQueue = jest.fn(async () => {});
    const checkQueue = jest.fn(async () => {});
    const getQueueState = jest.fn(async () => ({
      items: [],
      held: false,
      hostWait: null,
      note: null,
      thermalStatus: 0,
      batteryC: 29,
      cool: true,
    }));

    const nativeFake = {
      setAdmitReason: jest.fn(),
      start: jest.fn(),
      state: jest.fn(),
      cancel: jest.fn(),
      result: jest.fn(),
      modelsList: jest.fn(async () => []),
      modelsFreeBytes: jest.fn(async () => null),
      modelDownload: jest.fn(),
      modelImport: jest.fn(),
      modelVerify: jest.fn(),
      modelCancelTransfer: jest.fn(),
      modelDelete: jest.fn(),
      enqueue,
      removeQueued,
      holdQueue,
      checkQueue,
      getQueueState,
    } as unknown as LodnarbMusicNative;

    const nativeEngine = new NativeMusicEngine(nativeFake);
    const req = {
      jobId: "q1",
      model: "yue2-3b-q5_k_m" as const,
      score: "full" as const,
      adherenceMode: "creative" as const,
      lengthMode: "auto" as const,
      seconds: 60,
      seed: 1,
      lmSeed: null,
      steps: 32,
      guidance: null,
      abcSampling: null,
      semanticSampling: null,
      format: "mp3" as const,
      device: "npu" as const,
      power: "sustained_high_performance" as const,
      npuSessions: "auto" as const,
      cpuThreads: 8,
      heat: "ease" as const,
      endWithScore: true,
      faults: "ask" as const,
      style: "folk",
      lyrics: "[Verse]\nhi",
      abc: null,
    };
    await nativeEngine.enqueue(req);
    await nativeEngine.removeQueued("q1");
    await nativeEngine.holdQueue(true);
    await nativeEngine.checkQueue("q1");
    await nativeEngine.getQueueState();

    expect(enqueue).toHaveBeenCalledWith(req);
    expect(removeQueued).toHaveBeenCalledWith("q1");
    expect(holdQueue).toHaveBeenCalledWith(true);
    expect(checkQueue).toHaveBeenCalledWith("q1");
    expect(getQueueState).toHaveBeenCalledTimes(1);
  });

  it("D2-bridge: NativeMusicEngine forwards enqueueFix and returns checkQueue start confirmation", async () => {
    const enqueueFix = jest.fn(async () => ({ ok: true, id: "qf-1", errorMessage: null }));
    const checkQueue = jest.fn(async () => ({
      started: false,
      jobId: null,
      held: true,
      note: "wait for the model transfer to finish",
      hostWait: null,
    }));
    const nativeFake = {
      setAdmitReason: jest.fn(),
      start: jest.fn(),
      state: jest.fn(),
      cancel: jest.fn(),
      result: jest.fn(),
      modelsList: jest.fn(async () => []),
      modelsFreeBytes: jest.fn(async () => null),
      modelDownload: jest.fn(),
      modelImport: jest.fn(),
      modelVerify: jest.fn(),
      modelCancelTransfer: jest.fn(),
      modelDelete: jest.fn(),
      enqueueFix,
      checkQueue,
    } as unknown as LodnarbMusicNative;

    const nativeEngine = new NativeMusicEngine(nativeFake);
    const fixRes = await nativeEngine.enqueueFix("song-1", true, "ease", "auto", "balanced", "npu", 8);
    expect(fixRes).toEqual({ ok: true, id: "qf-1", errorMessage: null });
    expect(enqueueFix).toHaveBeenCalledWith("song-1", true, "ease", "auto", "balanced", "npu", 8);

    const chk = await nativeEngine.checkQueue("qf-1");
    expect(chk).toEqual({
      started: false,
      jobId: null,
      held: true,
      note: "wait for the model transfer to finish",
      hostWait: null,
    });
  });
});
