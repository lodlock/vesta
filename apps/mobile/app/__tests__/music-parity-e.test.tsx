// Brief 079 Part E tests (written failing-first):
// - Optional transcriber models (MERT v2 + SheetSage2) in MUSIC_MODELS, never blocking song generation.
// - Transcribe from a recording or saved song without a score (CPU, suspends/restores chat, never overwrites Create until applied).
// - Offline standard ABC converter (validateAbc, convertAbc, apply to Create with restore support).
// - NativeMusicEngine bridge forwarding for transcribe, validateAbc, and convertAbc.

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
import { FakeMusicFilePicker } from "../../lib/music/audio-and-share";
import type { ChatEngineSuspender, ChatSuspendToken } from "../../lib/music/chat-suspender";
import { FakeMusicEngine, isRequiredModelSetInstalled } from "../../lib/music/fake-engine";
import { NativeMusicEngine } from "../../lib/music/native-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_MODELS, type MusicSongRecord } from "../../lib/music/types";
import type { LodnarbMusicNative } from "../../lib/native/music";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-e",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-e",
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

const SAMPLE_SONG: MusicSongRecord = {
  id: "song-no-score",
  title: "No Score Song",
  filePath: "file:///data/no_backup/music/outputs/song-no-score/song.mp3",
  format: "mp3",
  durationSeconds: 30,
  sizeBytes: 2048,
  createdAt: 1000,
  updatedAt: 1000,
  deviceUsed: "npu",
  modelId: "yue2-3b-q5_k_m",
  seed: 42,
  steps: 32,
  score: "off",
  guidance: null,
  faultCount: 0,
  styleBytes: 10,
  lyricsBytes: 10,
  abcBytes: 0,
};

async function flushAsync(ms = 40): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("Brief 079 Part E: transcribe and offline ABC converter", () => {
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

  it("E1: optional transcriber models are registered with exact hashes and do not block song generation", async () => {
    const mert = MUSIC_MODELS.find((m) => m.id === "mert-v2-fullsong-q8_0");
    const ss2 = MUSIC_MODELS.find((m) => m.id === "sheetsage2-q8_0");
    expect(mert).toBeDefined();
    expect(ss2).toBeDefined();
    expect(mert!.sha256).toBe("35a6032ec7e8123c02becdefc7bfe10a3adb33faa8a1951dc0af864b4494b8ef");
    expect(ss2!.sha256).toBe("95d8fa8761753b4833782a52b68d5c0afa3bd3cfbc03d3dcbbf8ded0c13f611e");
    expect(mert!.sizeBytes).toBe(902_283_712);
    expect(ss2!.sizeBytes).toBe(105_629_856);

    const list = await engine.models.list();
    // Only backbone + VAE are installed — song generation must STILL be allowed!
    expect(isRequiredModelSetInstalled(list, "yue2-3b-q5_k_m")).toBe(true);
  });

  it("E2: transcribes a recording or song without a score, restoring chat and keeping Create untouched until applied", async () => {
    const fullEngine = new FakeMusicEngine({
      installedModels: [
        "yue2-3b-q5_k_m",
        "yue2-vae-f32",
        "mert-v2-fullsong-q8_0",
        "sheetsage2-q8_0",
      ] as never,
      manualCompletion: true,
    });
    const picker = new FakeMusicFilePicker();
    (picker as unknown as { pickAudioFile: () => Promise<{ uri: string; name: string; sizeBytes: number | null }> }).pickAudioFile = async () => ({
      uri: "file:///recordings/demo.wav",
      name: "demo.wav",
      sizeBytes: 4096,
    });
    const { suspender, suspend, restore } = makeSuspender();
    configureMusicDependencies({ engine: fullEngine, suspender, songStore, songTextStore: textStore, filePicker: picker });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);
    useMusicAddonStore.getState().updateField("abc", "EXISTING SCORE");

    const store = useMusicAddonStore.getState() as unknown as {
      transcribeRecording: () => Promise<string | null>;
    };
    expect(typeof store.transcribeRecording).toBe("function");
    const promise = store.transcribeRecording();
    await flushAsync(20);
    expect(suspend).toHaveBeenCalledTimes(1);
    fullEngine.completeActiveJob();
    const transcribed = await promise;
    expect(restore).toHaveBeenCalledTimes(1);
    expect(typeof transcribed).toBe("string");
    expect(transcribed!.length).toBeGreaterThan(0);
    // Create's existing ABC must NOT be overwritten automatically!
    expect(useMusicAddonStore.getState().draft.abc).toBe("EXISTING SCORE");

    // Song menu exposes "Transcribe score" for a song without a score
    await songStore.save(SAMPLE_SONG);
    await useMusicAddonStore.getState().refreshSongs();
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
      await Promise.resolve();
    });
    await act(async () => {
      tree.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    await act(async () => {
      tree.root.findByProps({ testID: `music-song-menu-${SAMPLE_SONG.id}` }).props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: `music-song-transcribe-${SAMPLE_SONG.id}` }).length).toBeGreaterThan(0);
    await act(async () => {
      tree.unmount();
    });
    fullEngine.dispose();
  });

  it("E3: offline ABC converter validates, converts, and applies to Create with restore support", async () => {
    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    useMusicAddonStore.getState().updateField("abc", "OLD ABC");

    const store = useMusicAddonStore.getState() as unknown as {
      validateAbc: (text: string, opts: { arrangement: string; policy: string; outro: string }) => Promise<{ nativeValid: boolean; summary: string }>;
      convertAbc: (text: string, opts: { arrangement: string; policy: string; outro: string }) => Promise<{ ok: boolean; convertedAbc: string | null; suggestedCot: string | null }>;
      applyConvertedAbc: (abc: string, suggestedCot?: string | null) => Promise<void>;
      restorePreviousAbc: () => void;
    };
    expect(typeof store.validateAbc).toBe("function");
    expect(typeof store.convertAbc).toBe("function");

    const standardAbc = "X:1\nM:4/4\nL:1/8\nK:C\nCDEF GABc |\n";
    const val = await store.validateAbc(standardAbc, {
      arrangement: "INSTRUMENTAL",
      policy: "STRICT",
      outro: "NONE",
    });
    expect(val.summary.length).toBeGreaterThan(0);

    const conv = await store.convertAbc(standardAbc, {
      arrangement: "VOCAL_MELODY",
      policy: "BEST_EFFORT",
      outro: "NONE",
    });
    expect(conv.ok).toBe(true);
    expect(conv.convertedAbc).toContain("V: Vocal");

    // Original Create ABC untouched until explicitly applied
    expect(useMusicAddonStore.getState().draft.abc).toBe("OLD ABC");
    await store.applyConvertedAbc(conv.convertedAbc!, conv.suggestedCot);
    expect(useMusicAddonStore.getState().draft.abc).toBe(conv.convertedAbc);
    store.restorePreviousAbc();
    expect(useMusicAddonStore.getState().draft.abc).toBe("OLD ABC");
  });

  it("E-bridge: NativeMusicEngine forwards transcribe, validateAbc, and convertAbc", async () => {
    const transcribe = jest.fn(async () => ({ ok: true, jobId: "tr-1" }));
    const validateAbc = jest.fn(async () => ({
      dialect: "STANDARD_ABC",
      nativeValid: false,
      summary: "ok",
      warnings: [],
    }));
    const convertAbc = jest.fn(async () => ({
      ok: true,
      dialect: "STANDARD_ABC",
      convertedAbc: "X:1\nK:C\nV: Vocal\nC4|\n",
      nativeValidationPassed: true,
      lossless: true,
      isAlreadyNative: false,
      suggestedCot: "melody",
      summary: "converted",
      warnings: [],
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
      transcribe,
      validateAbc,
      convertAbc,
    } as unknown as LodnarbMusicNative;

    const nativeEngine = new NativeMusicEngine(nativeFake);
    await nativeEngine.transcribe("file:///a.wav", "tr-1", 8);
    await nativeEngine.validateAbc("X:1", "INSTRUMENTAL", "STRICT", "NONE");
    await nativeEngine.convertAbc("X:1", "VOCAL_MELODY", "BEST_EFFORT", "MARK_FINAL_GROUP");

    expect(transcribe).toHaveBeenCalledWith("file:///a.wav", "tr-1", 8);
    expect(validateAbc).toHaveBeenCalledWith("X:1", "INSTRUMENTAL", "STRICT", "NONE");
    expect(convertAbc).toHaveBeenCalledWith("X:1", "VOCAL_MELODY", "BEST_EFFORT", "MARK_FINAL_GROUP");
  });
});
