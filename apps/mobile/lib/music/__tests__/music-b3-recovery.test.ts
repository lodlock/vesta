// Regression tests for Brief 061 B3: unified boot recovery path shared by
// hydrate() and loadSelectedModel(), with model/compute check and no_room retention.

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, val: string) => {
    mockConfig[key] = val;
  }),
  deleteConfig: jest.fn(async (key: string) => {
    delete mockConfig[key];
  }),
}));

const mockActiveModelId = { current: "model-a" as string | null };
const mockWantedCompute = { current: "npu_reads" as string | null };
jest.mock("../../models/model-registry", () => ({
  getActiveModel: jest.fn(async () => (mockActiveModelId.current ? { id: mockActiveModelId.current } : null)),
  getModelById: jest.fn(async () => null),
}));
jest.mock("../../bigmoe/settings", () => ({
  currentCompute: jest.fn(async () => ({ compute: mockWantedCompute.current ?? "npu_reads", automatic: false })),
}));
jest.mock("../../native/bigmoe", () => ({
  bigMoeNative: jest.fn(() => null),
}));
jest.mock("../../llm/llm-engine", () => ({
  isLoaded: jest.fn(() => false),
}));

import { ChatRestoreError, type ChatEngineSuspender, type ChatSuspendToken } from "../chat-suspender";
import { FakeMusicEngine } from "../fake-engine";
import { loadActiveSongMarker, saveActiveSongMarker } from "../recovery";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  runMusicRecoveryBeforeChatLoad,
  useMusicAddonStore,
} from "../store";
import { InMemoryMusicSongStore } from "../songs";
import { t } from "../../strings";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-b3",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-b3",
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

describe("Brief 061 B3: unified boot recovery path", () => {
  beforeEach(() => {
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
    mockActiveModelId.current = "model-a";
    mockWantedCompute.current = "npu_reads";
    resetMusicDependenciesForTests();
  });

  it("calls restore() only once when hydrate() races with loadSelectedModel() recovery", async () => {
    await saveActiveSongMarker({
      jobId: "job-b3-race",
      startedAt: 100,
      stage: "running",
      outputDirsBeforeStart: ["old-dir"],
      suspendToken: SAVED_TOKEN,
    });

    let releaseModels!: () => void;
    const modelsGate = new Promise<void>((resolve) => {
      releaseModels = resolve;
    });
    const engine = new FakeMusicEngine();
    const origList = engine.models.list.bind(engine.models);
    engine.models.list = async () => {
      await modelsGate;
      return origList();
    };

    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    let restoreCalls = 0;
    const suspender: ChatEngineSuspender = {
      isFake: true,
      suspend: async () => SAVED_TOKEN,
      restore: async () => {
        restoreCalls += 1;
        if (restoreCalls === 1) {
          await restoreGate;
          return;
        }
        throw new Error("engine busy: second restore");
      },
    };
    configureMusicDependencies({ engine, suspender, songStore: new InMemoryMusicSongStore() });

    const hydratePromise = useMusicAddonStore.getState().hydrate();
    // Concurrent loadSelectedModel() recovery starts while hydrate() awaits models.list().
    const loadRecoveryPromise = runMusicRecoveryBeforeChatLoad({ wantedModelId: "model-a", isAlreadyLoaded: () => false });
    await new Promise((r) => setTimeout(r, 15));
    // Now release models.list() WHILE the first restore is STILL in flight.
    releaseModels();
    await new Promise((r) => setTimeout(r, 15));
    releaseRestore();
    await Promise.all([loadRecoveryPromise, hydratePromise]);

    expect(restoreCalls).toBe(1);
    expect(useMusicAddonStore.getState().statusText).not.toBe(t("music.status.appEndedFallback"));
  });

  it("does not restore Model A in hydrate() after the user switched to Model B", async () => {
    await saveActiveSongMarker({
      jobId: "job-b3-switch",
      startedAt: 100,
      stage: "running",
      outputDirsBeforeStart: null,
      suspendToken: SAVED_TOKEN,
    });
    mockActiveModelId.current = "model-b";

    let restoreCalls = 0;
    const suspender: ChatEngineSuspender = {
      isFake: true,
      suspend: async () => SAVED_TOKEN,
      restore: async () => {
        restoreCalls += 1;
      },
    };
    configureMusicDependencies({
      engine: new FakeMusicEngine(),
      suspender,
      songStore: new InMemoryMusicSongStore(),
    });

    await useMusicAddonStore.getState().hydrate();
    expect(restoreCalls).toBe(0);
    expect(await loadActiveSongMarker()).toBeNull();
  });

  it("keeps the marker and sets appEndedNoRoom status when restore throws no_room", async () => {
    await saveActiveSongMarker({
      jobId: "job-b3-noroom",
      startedAt: 100,
      stage: "finished",
      outputDirsBeforeStart: null,
      suspendToken: SAVED_TOKEN,
    });

    const engine = new FakeMusicEngine();
    const cleanupSpy = jest.fn(async () => false);
    Object.assign(engine, { cleanupCancelledJob: cleanupSpy });

    const suspender: ChatEngineSuspender = {
      isFake: true,
      suspend: async () => SAVED_TOKEN,
      restore: async () => {
        throw new ChatRestoreError("no_room", "NPU busy", true);
      },
    };
    configureMusicDependencies({ engine, suspender, songStore: new InMemoryMusicSongStore() });

    await useMusicAddonStore.getState().hydrate();
    expect(cleanupSpy).not.toHaveBeenCalled(); // finished marker must never be cleaned up
    expect(await loadActiveSongMarker()).not.toBeNull();
    expect(useMusicAddonStore.getState().statusText).toBe(t("music.status.appEndedNoRoom"));
  });
});
