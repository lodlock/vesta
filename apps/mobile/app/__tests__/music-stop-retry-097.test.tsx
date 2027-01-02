// Failing-first regression tests for brief 097 (N1: stopUnconfirmed recovery path).

import React from "react";
import { Text } from "react-native";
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

jest.mock("../../lib/native/module-host", () => ({
  lodnarbModuleHostNative: jest.fn(() => ({})),
}));

import { FakeMusicFilePicker } from "../../lib/music/audio-and-share";
import type { ChatEngineSuspender, ChatSuspendToken } from "../../lib/music/chat-suspender";
import type { MusicEngine, MusicEngineState } from "../../lib/music/engine";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { acquireNpuOwner, getNpuOwner, resetNpuGuardForTests } from "../../lib/engine-modules/npu-guard";
import { useModuleHostStore } from "../../lib/engine-modules/store";
import { __resetEngineOwnerForTests } from "../../lib/llm/engine-owner";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_MODELS } from "../../lib/music/types";
import { t } from "../../lib/strings";
import MusicScreen from "../music";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-097",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-097",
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

class ControlledStopEngine extends FakeMusicEngine {
  public failStateReads = true;
  public stateOverride: ((jobId: string) => MusicEngineState | Promise<MusicEngineState>) | null = null;
  public cancelCount = 0;
  public stateCount = 0;
  public checkQueueCalls: (string | null | undefined)[] = [];
  private listeners = new Set<(s: MusicEngineState) => void>();

  constructor() {
    super({ installedModels: MUSIC_MODELS.map((m) => m.id), manualCompletion: true });
  }

  override subscribe(listener: (s: MusicEngineState) => void): () => void {
    this.listeners.add(listener);
    const unsub = super.subscribe(listener);
    return () => {
      this.listeners.delete(listener);
      unsub();
    };
  }

  emitManualState(state: MusicEngineState): void {
    for (const listener of this.listeners) listener(state);
  }

  override async start(req: Parameters<FakeMusicEngine["start"]>[0]) {
    const res = await super.start(req);
    return res;
  }

  override async cancel(jobId: string): Promise<void> {
    this.cancelCount += 1;
    await super.cancel(jobId);
  }

  override async state(jobId: string): Promise<MusicEngineState> {
    this.stateCount += 1;
    if (this.failStateReads) {
      throw new Error("engine temporarily unreachable");
    }
    if (this.stateOverride) {
      return await this.stateOverride(jobId);
    }
    return {
      status: "cancelled",
      jobId,
      progress: { stage: "done", done: 0, total: 100, fraction: 0 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now(),
      finishedAt: Date.now(),
    };
  }

  override async checkQueue(nowId?: string | null): Promise<void> {
    this.checkQueueCalls.push(nowId);
  }
}

let engine: ControlledStopEngine;
let suspender: ReturnType<typeof makeSuspender>;
let tree: ReactTestRenderer | null = null;

async function triggerStopUnconfirmed(): Promise<string> {
  useMusicAddonStore.getState().updateField("style", "Ambient");
  useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nOne");
  const genPromise = useMusicAddonStore.getState().generate();
  // Advance past fallback polling failures + stop confirmation deadline (5000 ms).
  for (let i = 0; i < 200; i += 1) {
    await jest.advanceTimersByTimeAsync(100);
    if (useMusicAddonStore.getState().stopUnconfirmed) break;
  }
  const outcome = await genPromise;
  expect(outcome).toMatchObject({ kind: "failed", stopUnconfirmed: true });
  expect(useMusicAddonStore.getState().stopUnconfirmed).toBe(true);
  expect(suspender.restore).not.toHaveBeenCalled();
  expect(getNpuOwner()).not.toBeNull();
  return (outcome as { jobId: string }).jobId;
}

async function flushMicrotasks(turns = 30): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  __resetEngineOwnerForTests();
  resetNpuGuardForTests();
  resetMusicDependenciesForTests();
  engine = new ControlledStopEngine();
  suspender = makeSuspender();
  configureMusicDependencies({
    engine: engine as MusicEngine,
    suspender,
    songStore: new InMemoryMusicSongStore(),
    songTextStore: new InMemoryMusicSongTextStore(),
    filePicker: new FakeMusicFilePicker(),
  });
  await useMusicAddonStore.getState().hydrate();
  await useMusicAddonStore.getState().setEnabled(true);
});

afterEach(async () => {
  if (tree) {
    await act(async () => {
      tree?.unmount();
    });
    tree = null;
  }
  resetMusicDependenciesForTests();
  resetNpuGuardForTests();
  __resetEngineOwnerForTests();
  jest.useRealTimers();
});

describe("Brief 097 N1: stopUnconfirmed always has a way out", () => {
  it("retries state automatically with backoff without resending cancel, releases chat/NPU, and lets queue go on", async () => {
    await engine.holdQueue(true);
    useMusicAddonStore.getState().updateField("style", "Queued");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nNext");
    await useMusicAddonStore.getState().addToQueue();
    // Unhold queue in engine state so queue is ready once stop is confirmed.
    await engine.holdQueue(false);
    useMusicAddonStore.setState((prev) => ({
      queue: { ...prev.queue, held: false, cool: true },
    }));

    const jobId = await triggerStopUnconfirmed();
    const cancelAfterUnconfirmed = engine.cancelCount;
    const stateAfterUnconfirmed = engine.stateCount;

    // First auto-retry happens after 2 s (still unreachable -> stays held).
    await jest.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    expect(engine.stateCount).toBe(stateAfterUnconfirmed + 1);
    expect(engine.cancelCount).toBe(cancelAfterUnconfirmed);
    expect(useMusicAddonStore.getState().stopUnconfirmed).toBe(true);
    expect(suspender.restore).not.toHaveBeenCalled();

    // Next auto-retry backs off to 4 s (nothing at 2 s more).
    await jest.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    expect(engine.stateCount).toBe(stateAfterUnconfirmed + 1);

    // Engine now reports final state; auto-retry at 4 s proves stop and releases without any tap.
    engine.failStateReads = false;
    engine.stateOverride = () => ({
      status: "cancelled",
      jobId,
      progress: { stage: "done", done: 0, total: 100, fraction: 0 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now(),
      finishedAt: Date.now(),
    });
    await jest.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();

    expect(engine.cancelCount).toBe(cancelAfterUnconfirmed);
    expect(useMusicAddonStore.getState().stopUnconfirmed).toBe(false);
    expect(suspender.restore).toHaveBeenCalledTimes(1);
    // Queue proceeds once released (taking the NPU claim for the queued song).
    expect(engine.checkQueueCalls.length).toBeGreaterThanOrEqual(1);
    expect(getNpuOwner()?.jobId).toMatch(/^queue:/);
  });

  it("shows a Try again button beside the stopUnconfirmed sentence on the Music page and releases on tap", async () => {
    const jobId = await triggerStopUnconfirmed();
    const cancelAfterUnconfirmed = engine.cancelCount;

    await act(async () => {
      tree = renderer.create(<MusicScreen />);
    });
    const text = tree!.root.findAllByType(Text).map((n) => String(n.props.children)).join("\n");
    expect(text).toContain(t("music.status.stopUnconfirmed"));
    const retryBtn = tree!.root.findByProps({ testID: "music-retry-stop" });

    engine.failStateReads = false;
    engine.stateOverride = () => ({
      status: "idle",
      jobId,
      progress: { stage: "done", done: 0, total: 100, fraction: 0 },
      deviceUsed: null,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    await act(async () => {
      await retryBtn.props.onPress();
    });

    expect(engine.cancelCount).toBe(cancelAfterUnconfirmed);
    expect(useMusicAddonStore.getState().stopUnconfirmed).toBe(false);
    expect(suspender.restore).toHaveBeenCalledTimes(1);
    expect(getNpuOwner()).toBeNull();
  });

  it("checks state again on return to the foreground and releases once proven", async () => {
    const jobId = await triggerStopUnconfirmed();
    const cancelAfterUnconfirmed = engine.cancelCount;

    engine.failStateReads = false;
    engine.stateOverride = () => ({
      status: "cancelled",
      jobId,
      progress: { stage: "done", done: 0, total: 100, fraction: 0 },
      deviceUsed: "npu",
      error: null,
      startedAt: Date.now(),
      finishedAt: Date.now(),
    });

    await useMusicAddonStore.getState().setAppForeground(true);
    await flushMicrotasks();

    expect(engine.cancelCount).toBe(cancelAfterUnconfirmed);
    expect(useMusicAddonStore.getState().stopUnconfirmed).toBe(false);
    expect(suspender.restore).toHaveBeenCalledTimes(1);
    expect(getNpuOwner()).toBeNull();
  });

  it("checks state again when an event for that pending job arrives", async () => {
    const jobId = await triggerStopUnconfirmed();
    const cancelAfterUnconfirmed = engine.cancelCount;

    engine.failStateReads = false;
    engine.stateOverride = () => ({
      status: "failed",
      jobId,
      progress: { stage: "failed", done: 0, total: 100, fraction: 0 },
      deviceUsed: "npu",
      error: { code: "engine_failed", detail: "stopped" },
      startedAt: Date.now(),
      finishedAt: Date.now(),
    });

    engine.emitManualState({
      status: "failed",
      jobId,
      progress: { stage: "failed", done: 0, total: 100, fraction: 0 },
      deviceUsed: "npu",
      error: { code: "engine_failed", detail: "stopped" },
      startedAt: Date.now(),
      finishedAt: Date.now(),
    });
    await flushMicrotasks();

    expect(engine.cancelCount).toBe(cancelAfterUnconfirmed);
    expect(useMusicAddonStore.getState().stopUnconfirmed).toBe(false);
    expect(suspender.restore).toHaveBeenCalledTimes(1);
    expect(getNpuOwner()).toBeNull();
  });

  it("Images refuses with the same stopUnconfirmed sentence when stop cannot be confirmed", async () => {
    acquireNpuOwner("music", "song-stuck");
    useMusicAddonStore.setState({ stopUnconfirmed: true });
    useModuleHostStore.setState({
      modulesRoot: "file:///modules",
      registry: {
        schemaVersion: 1,
        modules: {
          "sd-test": {
            id: "sd-test",
            kind: "image",
            currentVersion: "1.0.0",
            previousVersion: null,
            versions: {
              "1.0.0": {
                id: "sd-test",
                name: "SD Test",
                version: "1.0.0",
                kind: "image",
                dir: "sd-test",
                modelsNeeded: [],
                installedAt: 1,
                sha256: "a".repeat(64),
                backend: "qnn",
              },
            },
          },
        },
      } as never,
      imageRunning: false,
      imageStatusText: "",
    });

    await useModuleHostStore.getState().createImage();
    expect(useModuleHostStore.getState().imageStatusText).toBe(t("music.status.stopUnconfirmed"));
  });
});
