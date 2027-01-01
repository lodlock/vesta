// Brief 079 Part F + D2 follow-up tests (written failing-first):
// - D2 followup #1: main-thread serialization in LodnarbMusicModule.kt for checkQueue/generate/resume/enqueue.
// - D2 followup #2: queued song completion after restart reads YuE2's own record or stores unknown seed (-1), never today's seed.
// - F1: quick speed test (5 s, 8 steps, speedTest = true, not saved to song library).
// - F2: current heat status and battery temperature display.
// - F3: warnings before a hot start and before a long song while charging (user can continue).
// - F4: score source status readout (supplied, invalid, model-generated, none).
// - F5: offer to move ABC from Lyrics to Score (+ restore previous ABC).
// - F6: timing summary, ended by itself vs cut at length cap, fade length.
// - F7: note when pasted score format was normalized.
// - F8: dimming the screen while resting for heat (touch resets 20 s timer).

import fs from "fs";
import path from "path";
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
import type { ChatEngineSuspender, ChatSuspendToken } from "../../lib/music/chat-suspender";
import type { MusicEngine, MusicEngineState, MusicJobResult } from "../../lib/music/engine";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { NativeMusicEngine } from "../../lib/music/native-engine";
import type { LodnarbMusicNative } from "../../lib/native/music";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  clearPendingQueuedMetaForTests,
  configureMusicDependencies,
  formatMusicSongMeta,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-f",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-f",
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
  let n = 0;
  const suspend = jest.fn(async () => ({ ...SAVED_TOKEN, id: `tok-${++n}` }));
  const restore = jest.fn(async () => {});
  const suspender: ChatEngineSuspender = { isFake: true, suspend, restore };
  return { suspender, suspend, restore };
}

async function flushAsync(ms = 40): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("Brief 079 Part F and D2 follow-ups", () => {
  let engine: FakeMusicEngine;
  let songStore: InMemoryMusicSongStore;
  let textStore: InMemoryMusicSongTextStore;

  beforeEach(() => {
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

  it("D2-followup #1: LodnarbMusicModule.kt dispatches checkQueue, generate, resume, enqueue, and speedTest on the main thread", () => {
    const kt = fs.readFileSync(
      path.resolve(__dirname, "../../native/android-music/LodnarbMusicModule.kt"),
      "utf8",
    );
    expect(kt).toContain("runOnMainThread");
    expect(kt).toContain("Looper.getMainLooper()");
    for (const fnName of ["fun start(", "fun startFix(", "fun resume(", "fun enqueue(", "fun enqueueFix(", "fun checkQueue(", "fun speedTest("]) {
      const idx = kt.indexOf(fnName);
      expect(idx).toBeGreaterThan(-1);
      const nextMethod = kt.indexOf("@ReactMethod", idx + fnName.length);
      const body = kt.slice(idx, nextMethod > idx ? nextMethod : kt.length);
      expect(body).toContain("runOnMainThread");
    }
  });

  it("D2-followup #2a: queued song completion without pending meta reads YuE2's own record instead of today's settings", async () => {
    const { suspender } = makeSuspender();
    const recordMeta = {
      ok: true,
      modelId: "yue2-3b-q8_0",
      seed: 777666,
      steps: 48,
      score: "melody",
      guidance: 3.25,
      styleBytes: 12,
      lyricsBytes: 34,
      abcBytes: 56,
      endedItself: true,
      restedSeconds: 0,
      fadedSeconds: 0,
      scoreGenerated: false,
      speedTest: false,
    };
    const eng = engine as unknown as MusicEngine & {
      getSongRecordMeta: jest.Mock;
      emitRawStateForTest?: (s: MusicEngineState) => void;
    };
    eng.getSongRecordMeta = jest.fn(async () => recordMeta);
    const listeners = new Set<(s: MusicEngineState) => void>();
    const origSub = engine.subscribe.bind(engine);
    engine.subscribe = (l) => {
      listeners.add(l);
      return origSub(l);
    };

    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    // Set live Create settings to completely different values
    await useMusicAddonStore.getState().updateSetting("model", "yue2-3b-q5_k_m");
    await useMusicAddonStore.getState().updateSetting("seed", 111);
    await useMusicAddonStore.getState().updateSetting("steps", 10);
    await useMusicAddonStore.getState().updateSetting("score", "off");
    await useMusicAddonStore.getState().updateSetting("guidance", 9.0);

    // Enqueue with cool=false so we simulate starting and finishing via restart (no pending meta)
    engine.setQueueCoolForTest(false);
    useMusicAddonStore.getState().updateField("style", "Restart style");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nrestart");
    await useMusicAddonStore.getState().addToQueue();
    await flushAsync(10);

    // Simulate startQueuedNow to establish queueToken + queueJobId, then clear nothing else
    await useMusicAddonStore.getState().startQueuedNow("q-1");
    // Overwrite live result so meta lookup is the source of truth
    (engine as unknown as { results: Map<string, MusicJobResult> }).results?.set("q-1", {
      jobId: "q-1",
      libraryId: "q-1",
      filePath: "file:///data/no_backup/music/outputs/q-1/song.mp3",
      format: "mp3",
      durationSeconds: 30,
      sizeBytes: 1024,
      deviceUsed: "npu",
      faults: [],
    });

    // Simulate app restart losing in-memory pending meta right before the queued song completes.
    clearPendingQueuedMetaForTests();
    engine.completeActiveJob();
    await flushAsync(50);
    const saved = (await songStore.list())[0];
    expect(saved).toBeDefined();
    expect(saved.modelId).toBe("yue2-3b-q8_0");
    expect(saved.seed).toBe(777666);
    expect(saved.steps).toBe(48);
    expect(saved.score).toBe("melody");
    expect(saved.guidance).toBe(3.25);
  });

  it("D2-followup #2c: stores unknown seed (-1) when both pending meta and YuE2 record are unavailable", async () => {
    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().updateSetting("seed", 999888);

    engine.setQueueCoolForTest(false);
    useMusicAddonStore.getState().updateField("style", "Lost meta");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nlost");
    await useMusicAddonStore.getState().addToQueue();
    await flushAsync(10);
    await useMusicAddonStore.getState().startQueuedNow("q-1");

    clearPendingQueuedMetaForTests();
    engine.completeActiveJob();
    await flushAsync(50);
    const saved = (await songStore.list())[0];
    expect(saved).toBeDefined();
    expect(saved.seed).toBe(-1); // NEVER 999888 and NEVER 0!
  });

  it("D2-followup #2b: formatMusicSongMeta prints unknown when seed is negative (-1)", () => {
    const meta = formatMusicSongMeta({
      id: "s-unknown",
      title: "Recovered Song",
      filePath: "file:///song.mp3",
      format: "mp3",
      durationSeconds: 45,
      sizeBytes: 1024,
      createdAt: 1000,
      updatedAt: 1000,
      deviceUsed: "npu",
      modelId: "yue2-3b-q5_k_m",
      seed: -1,
      steps: 32,
      score: "full",
      guidance: null,
      faultCount: 0,
      styleBytes: 0,
      lyricsBytes: 0,
      abcBytes: 0,
    });
    expect(meta.toLowerCase()).toContain("unknown");
    expect(meta).not.toContain("-1");
  });

  it("F1: quick speed test runs 5 s / 8 steps with speedTest=true and does not add to song library", async () => {
    const { suspender, suspend, restore } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);

    const store = useMusicAddonStore.getState() as unknown as {
      runSpeedTest: () => Promise<unknown>;
    };
    expect(typeof store.runSpeedTest).toBe("function");
    const promise = store.runSpeedTest();
    await flushAsync(20);
    expect(suspend).toHaveBeenCalledTimes(1);
    engine.completeActiveJob();
    await promise;
    expect(restore).toHaveBeenCalledTimes(1);
    expect(await songStore.list()).toHaveLength(0);
    expect(useMusicAddonStore.getState().statusText.toLowerCase()).toContain("speed test");
  });

  it("F2: displays current heat status and battery temperature on Create", async () => {
    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);

    const store = useMusicAddonStore.getState() as unknown as {
      refreshHeat: () => Promise<{ thermalStatus: number; batteryC: number | null; charging: boolean }>;
      heatStatusText: string;
    };
    expect(typeof store.refreshHeat).toBe("function");
    await store.refreshHeat();
    expect(useMusicAddonStore.getState().heatStatusText.toLowerCase()).toContain("°c");

    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
      await Promise.resolve();
    });
    expect(JSON.stringify(tree.toJSON())).toContain("°C");
    await act(async () => {
      tree.unmount();
    });
  });

  it("F3: detects hot-start and long-charging-Burst warnings cleanly while letting user continue", async () => {
    const { checkStartWarnings } = require("../../lib/music/store") as {
      checkStartWarnings: (args: {
        heat: { thermalStatus: number; charging: boolean; cool: boolean };
        device: string;
        power: string;
        seconds: number;
      }) => { hotStart: boolean; chargingLongBurst: boolean };
    };
    expect(typeof checkStartWarnings).toBe("function");
    expect(
      checkStartWarnings({
        heat: { thermalStatus: 2, charging: true, cool: false },
        device: "npu",
        power: "burst",
        seconds: 120,
      }),
    ).toEqual({ hotStart: true, chargingLongBurst: true });
    expect(
      checkStartWarnings({
        heat: { thermalStatus: 0, charging: true, cool: true },
        device: "cpu",
        power: "burst",
        seconds: 180,
      }),
    ).toEqual({ hotStart: false, chargingLongBurst: false });
    expect(
      checkStartWarnings({
        heat: { thermalStatus: 1, charging: false, cool: true },
        device: "npu",
        power: "sustained_high_performance",
        seconds: 240,
      }),
    ).toEqual({ hotStart: false, chargingLongBurst: false });
  });

  it("F4 & F7: shows score source status (supplied, invalid, model-generated, none) and normalization note", async () => {
    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    const store = useMusicAddonStore.getState() as unknown as {
      refreshScoreSource: () => Promise<void>;
      scoreSourceText: string;
    };
    expect(typeof store.refreshScoreSource).toBe("function");

    // Model-generated (no ABC, score=full)
    await useMusicAddonStore.getState().updateSetting("score", "full");
    useMusicAddonStore.getState().updateField("abc", "");
    await store.refreshScoreSource();
    expect(useMusicAddonStore.getState().scoreSourceText.toLowerCase()).toContain("model");

    // None (no ABC, score=off)
    await useMusicAddonStore.getState().updateSetting("score", "off");
    await store.refreshScoreSource();
    expect(useMusicAddonStore.getState().scoreSourceText.toLowerCase()).toContain("no score");

    // Supplied with normalization note (CRLF line endings)
    await useMusicAddonStore.getState().updateSetting("score", "full");
    useMusicAddonStore.getState().updateField("abc", "X:1\r\nM:4/4\r\nL:1/8\r\nQ:1/4=120\r\nK:C\r\nV:Vocal\r\nC D E F |\r\n");
    await store.refreshScoreSource();
    expect(useMusicAddonStore.getState().scoreSourceText.toLowerCase()).toContain("supplied");
    expect(useMusicAddonStore.getState().scoreSourceText.toLowerCase()).toContain("normalized");

    // Invalid supplied
    useMusicAddonStore.getState().updateField("abc", "not a valid score");
    await store.refreshScoreSource();
    expect(useMusicAddonStore.getState().scoreSourceText.toLowerCase()).toContain("invalid");
  });

  it("F5: detects ABC in Lyrics and offers one-tap move to Score with restore support", async () => {
    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    const pastedAbc = "X:1\nM:4/4\nL:1/8\nQ:1/4=120\nK:C\nV:Vocal\n\"C\"C D E F |\n";
    useMusicAddonStore.getState().updateField("abc", "PREVIOUS ABC");
    useMusicAddonStore.getState().updateField("lyrics", pastedAbc);
    await useMusicAddonStore.getState().updateSetting("score", "off");

    const store = useMusicAddonStore.getState() as unknown as {
      refreshScoreSource: () => Promise<void>;
      abcInLyricsDetected: boolean;
      moveAbcFromLyricsToScore: () => Promise<void>;
      restorePreviousAbc: () => void;
    };
    await store.refreshScoreSource();
    expect(useMusicAddonStore.getState().abcInLyricsDetected).toBe(true);

    await store.moveAbcFromLyricsToScore();
    expect(useMusicAddonStore.getState().draft.abc).toBe(pastedAbc);
    expect(useMusicAddonStore.getState().draft.lyrics).toBe("");
    expect(useMusicAddonStore.getState().config.settings.score).toBe("full");

    store.restorePreviousAbc();
    expect(useMusicAddonStore.getState().draft.abc).toBe("PREVIOUS ABC");
  });

  it("F6: completion status includes ended itself / length cap with fade seconds / timingSummary", async () => {
    const { suspender } = makeSuspender();
    const customEngine = engine as unknown as {
      result: (jobId: string) => Promise<MusicJobResult | null>;
    };
    const origResult = engine.result.bind(engine);
    customEngine.result = async (jobId: string) => {
      const base = await origResult(jobId);
      return base
        ? {
            ...base,
            truncated: true,
            fadedSeconds: 4,
            timingSummary: "LM 12.3s · Audio 40.1s",
          }
        : null;
    };

    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);
    useMusicAddonStore.getState().updateField("style", "Warm folk");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nline");

    const genPromise = useMusicAddonStore.getState().generate();
    await flushAsync(20);
    engine.completeActiveJob();
    await genPromise;

    const status = useMusicAddonStore.getState().statusText;
    expect(status.toLowerCase()).toContain("length cap");
    expect(status).toContain("4");
    expect(status).toContain("LM 12.3s");
  });

  it("F8: dims screen while resting for heat and undims on touch or completion", async () => {
    const setRestingDim = jest.fn(async (_dim: boolean) => {});
    (engine as unknown as { setRestingDim: typeof setRestingDim }).setRestingDim = setRestingDim;

    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    const store = useMusicAddonStore.getState() as unknown as {
      setMusicPageFocused: (focused: boolean, nowMs?: number) => Promise<void>;
      updateRestingDim: (resting: boolean, nowMs?: number) => Promise<void>;
      noteScreenTouch: (nowMs?: number) => Promise<void>;
    };
    expect(typeof store.updateRestingDim).toBe("function");
    await store.setMusicPageFocused(true, 1_000);
    await store.noteScreenTouch(1_000);
    await store.updateRestingDim(true, 10_000); // only 9 s since touch -> stay lit
    expect(setRestingDim).not.toHaveBeenCalledWith(true);

    await store.updateRestingDim(true, 25_000); // 24 s since touch -> dim!
    expect(setRestingDim).toHaveBeenCalledWith(true);

    await store.noteScreenTouch(26_000); // touch -> undim immediately!
    expect(setRestingDim).toHaveBeenCalledWith(false);
  });

  it("F-bridge: NativeMusicEngine forwards speedTest, getHeatNow, describeScoreSource, getSongRecordMeta, and setRestingDim", async () => {
    const speedTest = jest.fn(async () => ({ ok: true, jobId: "st-1" }));
    const getHeatNow = jest.fn(async () => ({
      thermalStatus: 1,
      thermalLabel: "light",
      batteryC: 31.2,
      charging: true,
      cool: true,
    }));
    const describeScoreSource = jest.fn(async () => ({
      kind: "MODEL_GENERATED" as const,
      label: "Score source: model-generated",
      detail: "ok",
      abcInLyricsDetected: false,
      normalizedNote: null,
    }));
    const getSongRecordMeta = jest.fn(async () => ({ ok: true, seed: 42, steps: 32 }));
    const setRestingDim = jest.fn(async () => {});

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
      speedTest,
      getHeatNow,
      describeScoreSource,
      getSongRecordMeta,
      setRestingDim,
    } as unknown as LodnarbMusicNative;

    const nativeEngine = new NativeMusicEngine(nativeFake);
    await nativeEngine.speedTest("st-1", "yue2-3b-q5_k_m", "npu", "balanced", "auto", 8);
    await nativeEngine.getHeatNow();
    await nativeEngine.describeScoreSource("full", null, "hi");
    await nativeEngine.getSongRecordMeta("s1");
    await nativeEngine.setRestingDim(true);

    expect(speedTest).toHaveBeenCalledWith("st-1", "yue2-3b-q5_k_m", "npu", "balanced", "auto", 8);
    expect(getHeatNow).toHaveBeenCalledTimes(1);
    expect(describeScoreSource).toHaveBeenCalledWith("full", null, "hi");
    expect(getSongRecordMeta).toHaveBeenCalledWith("s1");
    expect(setRestingDim).toHaveBeenCalledWith(true);
  });
});
