// Failing-first regression tests for brief 085 (automatic song length, parts B-D).

import React from "react";
import { TextInput } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";

const mockConfig: Record<string, string> = {};
jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: (cb: () => void | (() => void)) => {
    const ReactLib = require("react") as typeof import("react");
    ReactLib.useEffect(() => cb(), [cb]);
  },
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
import type { MusicJobResult, MusicSongRecordMetaResult, MusicStartResult } from "../../lib/music/engine";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { eventLogSafeMusicFields } from "../../lib/music/privacy";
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
  parseMusicSettings,
  type MusicJobRequest,
  type MusicSongRecord,
} from "../../lib/music/types";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-085",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-085",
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

function makeSuspender(): ChatEngineSuspender {
  return {
    isFake: true,
    suspend: jest.fn(async () => SAVED_TOKEN),
    restore: jest.fn(async () => {}),
  };
}

function makeSong(overrides?: Partial<MusicSongRecord>): MusicSongRecord {
  return {
    id: "song-085",
    title: "Test Song",
    filePath: "file:///outputs/song-085/song.mp3",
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

class AutoLengthEngine extends FakeMusicEngine {
  public enqueuedRequests: MusicJobRequest[] = [];
  public nextEndedBy: "model" | "score" | "limit" | null = null;
  public nextLimitSeconds: number | null = null;
  public nextStartError: { code: "engine_failed"; detail: string } | null = null;
  public metaMap = new Map<string, MusicSongRecordMetaResult>();
  public autoEstimateResult = {
    ok: true,
    likelySeconds: 100,
    capSeconds: 210,
    fromScore: false,
    limitedByMemory: false,
    reason: "192 words, 2 instrumental parts, 92 BPM",
    fits: true,
    errorMessage: null,
  };

  constructor() {
    super({ installedModels: MUSIC_MODELS.map((m) => m.id), autoStepDelayMs: 1 });
  }

  override async start(req: MusicJobRequest): Promise<MusicStartResult> {
    if (this.nextStartError) {
      const err = this.nextStartError;
      this.nextStartError = null;
      return { ok: false, jobId: req.jobId, error: err };
    }
    return super.start(req);
  }

  override async enqueue(req: MusicJobRequest) {
    this.enqueuedRequests.push(req);
    return super.enqueue(req);
  }

  override async result(jobId: string): Promise<MusicJobResult | null> {
    const base = await super.result(jobId);
    if (!base) return null;
    return {
      ...base,
      ...(this.nextEndedBy ? { endedBy: this.nextEndedBy } : {}),
      ...(this.nextLimitSeconds !== null ? { limitSeconds: this.nextLimitSeconds } : {}),
    } as MusicJobResult;
  }

  override async getSongRecordMeta(libraryId: string): Promise<MusicSongRecordMetaResult> {
    return this.metaMap.get(libraryId) ?? { ok: false };
  }

  async estimateAutoLength(_req: MusicJobRequest) {
    return this.autoEstimateResult;
  }
}

let engine: AutoLengthEngine;
let songStore: InMemoryMusicSongStore;
let songTextStore: InMemoryMusicSongTextStore;
let tree: ReactTestRenderer | null = null;

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  resetMusicDependenciesForTests();
  engine = new AutoLengthEngine();
  songStore = new InMemoryMusicSongStore();
  songTextStore = new InMemoryMusicSongTextStore();
  configureMusicDependencies({
    engine,
    suspender: makeSuspender(),
    songStore,
    songTextStore,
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
});

describe("Brief 085: Automatic song length", () => {
  it("defaults lengthMode to auto, including when loading an older saved config without lengthMode", () => {
    expect((DEFAULT_MUSIC_SETTINGS as unknown as { lengthMode?: string }).lengthMode).toBe("auto");
    const parsed = parseMusicSettings({ seconds: 120, steps: 24 });
    expect((parsed as unknown as { lengthMode?: string }).lengthMode).toBe("auto");
    expect(parsed.seconds).toBe(120);
  });

  it("hides Length input in Automatic mode, shows it in Set length, and lets auto start with empty seconds", async () => {
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
    });
    const findSeconds = () =>
      tree!.root.findAllByType(TextInput).find((n) => n.props.testID === "pte-input-music.field.seconds");

    // Default is auto -> seconds field hidden.
    expect(findSeconds()).toBeUndefined();

    // Switch to fixed -> seconds field appears; clear it -> empty.
    await act(async () => {
      useMusicAddonStore.getState().updateField("lengthMode", "fixed");
      useMusicAddonStore.getState().updateField("style", "Folk");
      useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nOne");
    });
    expect(findSeconds()).toBeDefined();
    await act(async () => {
      findSeconds()!.props.onChangeText("");
    });

    // Fixed with empty seconds MUST fail.
    let fixedOut: unknown;
    await act(async () => {
      fixedOut = await useMusicAddonStore.getState().generate();
    });
    expect((fixedOut as { kind: string }).kind).toBe("validation_failed");
    expect(engine.startedRequests).toHaveLength(0);

    // Switch back to auto with empty seconds draft -> MUST start and pass lengthMode="auto"!
    await act(async () => {
      useMusicAddonStore.getState().updateField("lengthMode", "auto");
    });
    let autoOut: unknown;
    await act(async () => {
      autoOut = await useMusicAddonStore.getState().generate();
    });
    expect((autoOut as { kind: string }).kind).toBe("completed");
    expect((engine.startedRequests[0] as unknown as { lengthMode?: string }).lengthMode).toBe("auto");

    // Switch back to fixed with 90 s -> passes lengthMode="fixed" and seconds=90.
    await act(async () => {
      useMusicAddonStore.getState().updateField("lengthMode", "fixed");
      useMusicAddonStore.getState().updateField("seconds", 90);
    });
    await act(async () => {
      await useMusicAddonStore.getState().generate();
    });
    expect(engine.startedRequests).toHaveLength(2);
    const fixedReq = engine.startedRequests[1] as unknown as { lengthMode?: string; seconds: number };
    expect(fixedReq.lengthMode).toBe("fixed");
    expect(fixedReq.seconds).toBe(90);
  });

  it("shows the debounced automatic length estimate and warns when it does not fit NPU memory", async () => {
    jest.useFakeTimers();
    try {
      await act(async () => {
        tree = renderer.create(<MusicScreen />);
      });
      await act(async () => {
        useMusicAddonStore.getState().updateField("style", "Folk");
        useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nOne");
      });
      // Wait for 350ms debounce.
      await act(async () => {
        jest.advanceTimersByTime(400);
        await Promise.resolve();
      });
      expect(useMusicAddonStore.getState().autoLengthText).toMatch(/1:40/);
      expect(useMusicAddonStore.getState().autoLengthText).toMatch(/192 words/);

      engine.autoEstimateResult = {
        ...engine.autoEstimateResult,
        fits: false,
        limitedByMemory: true,
      };
      await act(async () => {
        useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nOne\nTwo");
      });
      await act(async () => {
        jest.advanceTimersByTime(400);
        await Promise.resolve();
      });
      expect(useMusicAddonStore.getState().autoLengthText).toMatch(/NPU|memory|cut/i);
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps each queued job's lengthMode choice", async () => {
    await engine.holdQueue(true);
    useMusicAddonStore.getState().updateField("style", "Folk");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nOne");

    useMusicAddonStore.getState().updateField("lengthMode", "auto");
    await useMusicAddonStore.getState().addToQueue();

    useMusicAddonStore.getState().updateField("lengthMode", "fixed");
    useMusicAddonStore.getState().updateField("seconds", 111);
    await useMusicAddonStore.getState().addToQueue();

    expect((engine.enqueuedRequests[0] as unknown as { lengthMode?: string }).lengthMode).toBe("auto");
    expect((engine.enqueuedRequests[1] as unknown as { lengthMode?: string }).lengthMode).toBe("fixed");
    expect(engine.enqueuedRequests[1].seconds).toBe(111);
  });

  it("shows endedBy text in status and song details, and nothing for older songs without endedBy", async () => {
    useMusicAddonStore.getState().updateField("style", "Pop");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nHello");
    useMusicAddonStore.getState().updateField("lengthMode", "auto");

    engine.nextEndedBy = "model";
    await useMusicAddonStore.getState().generate();
    expect(useMusicAddonStore.getState().statusText).toMatch(/ended by itself|model/i);

    engine.nextEndedBy = "score";
    await useMusicAddonStore.getState().generate();
    expect(useMusicAddonStore.getState().statusText).toMatch(/score/i);

    engine.nextEndedBy = "limit";
    engine.nextLimitSeconds = 210;
    await useMusicAddonStore.getState().generate();
    expect(useMusicAddonStore.getState().statusText).toMatch(/limit|cut|faded/i);
    expect(useMusicAddonStore.getState().statusText).toMatch(/full|melody/i);

    // Song details: endedBy present vs absent (older song).
    const songWithEnded = makeSong({ id: "s-ended" });
    engine.metaMap.set("s-ended", { ok: true, endedBy: "model", automaticLength: true } as MusicSongRecordMetaResult);
    const d1 = await useMusicAddonStore.getState().loadSongDetails(songWithEnded);
    expect(d1.text).toMatch(/ended by itself/i);

    const oldSong = makeSong({ id: "s-old" });
    engine.metaMap.set("s-old", { ok: true } as MusicSongRecordMetaResult);
    const d2 = await useMusicAddonStore.getState().loadSongDetails(oldSong);
    expect(d2.text).not.toMatch(/ended by/i);

    // openSongAgain restores lengthMode from automaticLength.
    await useMusicAddonStore.getState().openSongAgain(songWithEnded);
    expect((useMusicAddonStore.getState().config.settings as unknown as { lengthMode?: string }).lengthMode).toBe("auto");
    engine.metaMap.set("s-fixed", { ok: true, automaticLength: false } as MusicSongRecordMetaResult);
    await useMusicAddonStore.getState().openSongAgain(makeSong({ id: "s-fixed" }));
    expect((useMusicAddonStore.getState().config.settings as unknown as { lengthMode?: string }).lengthMode).toBe("fixed");
  });

  it("allows lengthMode, estimate, limit, and endedBy in diagnostics and formats context-exceeded errors plainly", async () => {
    const safe = eventLogSafeMusicFields({
      lengthMode: "auto",
      estimate: 100,
      limit: 210,
      endedBy: "model",
      lyrics: "SECRET",
      style: "SECRET",
      abc: "SECRET",
    });
    expect(safe).toEqual({ lengthMode: "auto", estimate: 100, limit: 210, endedBy: "model" });

    useMusicAddonStore.getState().updateField("style", "Pop");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nLong");
    engine.nextStartError = { code: "engine_failed", detail: "prefix 1200 + budget 4000 exceeds context 4096" };
    await useMusicAddonStore.getState().generate();
    expect(useMusicAddonStore.getState().statusText).toMatch(/too long.*shorten/i);
  });
});
