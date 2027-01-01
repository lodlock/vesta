// Failing-first regression tests for Music Create numeric draft inputs (real MusicScreen + real PTE fields).

import React from "react";
import { Text, TextInput } from "react-native";
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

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
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  MUSIC_ADDON_CONFIG_KEY,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_BACKBONE_IDS, MUSIC_MODELS, type MusicSongRecord } from "../../lib/music/types";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-num",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-num",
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

function makeSuspender(): {
  suspender: ChatEngineSuspender;
  suspend: jest.Mock<Promise<ChatSuspendToken>>;
  restore: jest.Mock<Promise<void>>;
} {
  const suspend = jest.fn(async () => SAVED_TOKEN);
  const restore = jest.fn(async () => {});
  const suspender: ChatEngineSuspender = { isFake: true, suspend, restore };
  return { suspender, suspend, restore };
}

function makeSong(overrides?: Partial<MusicSongRecord>): MusicSongRecord {
  return {
    id: "song-1",
    title: "Saved Song",
    filePath: "file:///music/song-1/audio.mp3",
    format: "mp3",
    durationSeconds: 45,
    sizeBytes: 1024,
    createdAt: 1000,
    updatedAt: 1000,
    deviceUsed: "npu",
    seed: 12345,
    steps: 44,
    guidance: 3.5,
    modelId: MUSIC_BACKBONE_IDS[0],
    score: "full",
    faultCount: 0,
    styleBytes: 0,
    lyricsBytes: 0,
    abcBytes: 0,
    ...overrides,
  };
}

function findInput(tree: ReactTestRenderer, nodeId: string): ReactTestInstance {
  const input = tree.root
    .findAllByType(TextInput)
    .find((n) => n.props.testID === `pte-input-${nodeId}`);
  if (!input) {
    throw new Error(`Missing TextInput pte-input-${nodeId}`);
  }
  return input;
}

function tryFindInput(tree: ReactTestRenderer, nodeId: string): ReactTestInstance | undefined {
  return tree.root
    .findAllByType(TextInput)
    .find((n) => n.props.testID === `pte-input-${nodeId}`);
}

function findErrorText(tree: ReactTestRenderer, nodeId: string): string | null {
  const node = tree.root
    .findAllByType(Text)
    .find((n) => n.props.testID === `pte-error-${nodeId}`);
  if (!node) return null;
  const children = Array.isArray(node.props.children) ? node.props.children : [node.props.children];
  return children.filter((c) => typeof c === "string" || typeof c === "number").join("");
}

async function pressPanelToggle(tree: ReactTestRenderer, panelId: string): Promise<void> {
  const toggle = tree.root.find((n) => n.props.testID === `pte-panel-toggle-${panelId}` && typeof n.props.onPress === "function");
  await act(async () => {
    toggle.props.onPress();
  });
}

async function typeInto(tree: ReactTestRenderer, nodeId: string, text: string): Promise<void> {
  const input = findInput(tree, nodeId);
  await act(async () => {
    input.props.onChangeText(text);
  });
}

function savedSettings(): Record<string, unknown> {
  const raw = mockConfig[MUSIC_ADDON_CONFIG_KEY];
  if (!raw) return {};
  return (JSON.parse(raw) as { settings: Record<string, unknown> }).settings;
}

let engine: FakeMusicEngine;
let suspender: ChatEngineSuspender;
let suspendMock: jest.Mock<Promise<ChatSuspendToken>>;
let songStore: InMemoryMusicSongStore;
let songTextStore: InMemoryMusicSongTextStore;
let filePicker: FakeMusicFilePicker;
let tree: ReactTestRenderer | null = null;

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  resetMusicDependenciesForTests();
  engine = new FakeMusicEngine({ installedModels: MUSIC_MODELS.map((m) => m.id) });
  const fakeSuspender = makeSuspender();
  suspender = fakeSuspender.suspender;
  suspendMock = fakeSuspender.suspend;
  songStore = new InMemoryMusicSongStore();
  songTextStore = new InMemoryMusicSongTextStore();
  filePicker = new FakeMusicFilePicker();
  configureMusicDependencies({
    engine,
    suspender,
    songStore,
    songTextStore,
    filePicker,
  });
  await useMusicAddonStore.getState().hydrate();
  await useMusicAddonStore.getState().setEnabled(true);
  await useMusicAddonStore.getState().updateSetting("lengthMode", "fixed");
  await act(async () => {
    tree = renderer.create(<MusicScreen />);
  });
});

afterEach(async () => {
  if (tree) {
    await act(async () => {
      tree?.unmount();
    });
    tree = null;
  }
});

describe("Music Create numeric draft fields", () => {
  it("clears 60 in Length, stays empty without saying Manual duration: 60 s, then accepts 90", async () => {
    const t = tree!;
    expect(findInput(t, "music.field.seconds").props.value).toBe("60");

    await typeInto(t, "music.field.seconds", "");
    expect(findInput(t, "music.field.seconds").props.value).toBe("");
    expect(useMusicAddonStore.getState().durationStatusText).not.toContain("60");
    expect(useMusicAddonStore.getState().config.settings.seconds).toBe(60);

    await typeInto(t, "music.field.seconds", "90");
    expect(findInput(t, "music.field.seconds").props.value).toBe("90");
    expect(useMusicAddonStore.getState().config.settings.seconds).toBe(90);
    expect(savedSettings().seconds).toBe(90);
    expect(useMusicAddonStore.getState().durationStatusText).toContain("90");
  });

  it("keeps 60 -> 960 -> 90 without resetting 960 back to 60", async () => {
    const t = tree!;
    await typeInto(t, "music.field.seconds", "960");
    expect(findInput(t, "music.field.seconds").props.value).toBe("960");
    expect(useMusicAddonStore.getState().config.settings.seconds).toBe(60);
    expect(savedSettings().seconds).toBe(60);
    expect(useMusicAddonStore.getState().durationStatusText).not.toContain("60");

    await typeInto(t, "music.field.seconds", "90");
    expect(findInput(t, "music.field.seconds").props.value).toBe("90");
    expect(useMusicAddonStore.getState().config.settings.seconds).toBe(90);
    expect(savedSettings().seconds).toBe(90);
  });

  it("empty Length + Create shows range error, starts nothing, does not suspend chat, and clears error on edit", async () => {
    const t = tree!;
    const startSpy = jest.spyOn(engine, "start");
    await act(async () => {
      useMusicAddonStore.getState().updateField("style", "Warm folk");
      useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nHello");
    });

    await typeInto(t, "music.field.seconds", "");
    let outcome: unknown;
    await act(async () => {
      outcome = await useMusicAddonStore.getState().generate();
    });

    expect((outcome as { kind: string }).kind).toBe("validation_failed");
    expect(startSpy).not.toHaveBeenCalled();
    expect(suspendMock).not.toHaveBeenCalled();
    expect(findErrorText(t, "music.field.seconds")).toMatch(/1 to 600/);

    await typeInto(t, "music.field.seconds", "45");
    expect(findErrorText(t, "music.field.seconds")).toBeNull();
  });

  it("lets the user type 0.9 key by key in Top P without losing 0 or the decimal point", async () => {
    const t = tree!;
    await pressPanelToggle(t, "music.compose.samplingPanel");

    await typeInto(t, "music.field.abcTopP", "0");
    expect(findInput(t, "music.field.abcTopP").props.value).toBe("0");
    expect(useMusicAddonStore.getState().config.settings.abcTopP).toBeNull();

    await typeInto(t, "music.field.abcTopP", "0.");
    expect(findInput(t, "music.field.abcTopP").props.value).toBe("0.");
    expect(useMusicAddonStore.getState().config.settings.abcTopP).toBeNull();

    await typeInto(t, "music.field.abcTopP", "0.9");
    expect(findInput(t, "music.field.abcTopP").props.value).toBe("0.9");
    expect(useMusicAddonStore.getState().config.settings.abcTopP).toBe(0.9);
    expect(savedSettings().abcTopP).toBe(0.9);
  });

  it("lets the user clear steps and cpuThreads without resetting to defaults", async () => {
    const t = tree!;
    await pressPanelToggle(t, "music.compose.optionsPanel");
    expect(findInput(t, "music.field.steps").props.value).toBe("32");
    expect(findInput(t, "music.field.cpuThreads").props.value).toBe("8");

    await typeInto(t, "music.field.steps", "");
    expect(findInput(t, "music.field.steps").props.value).toBe("");
    expect(useMusicAddonStore.getState().config.settings.steps).toBe(32);

    await typeInto(t, "music.field.cpuThreads", "");
    expect(findInput(t, "music.field.cpuThreads").props.value).toBe("");
    expect(useMusicAddonStore.getState().config.settings.cpuThreads).toBe(8);
  });

  it("keeps unfinished numbers when changing another setting", async () => {
    const t = tree!;
    await typeInto(t, "music.field.seconds", "960");
    await act(async () => {
      useMusicAddonStore.getState().updateField("format", "flac16");
    });
    expect(findInput(t, "music.field.seconds").props.value).toBe("960");
    expect(useMusicAddonStore.getState().config.settings.format).toBe("flac16");
    expect(savedSettings().seconds).toBe(60);
  });

  it("loads the last valid saved number on restart after an unfinished edit", async () => {
    const t = tree!;
    await typeInto(t, "music.field.seconds", "120");
    expect(savedSettings().seconds).toBe(120);

    await typeInto(t, "music.field.seconds", "960");
    expect(findInput(t, "music.field.seconds").props.value).toBe("960");
    expect(savedSettings().seconds).toBe(120);

    await act(async () => {
      t.unmount();
    });
    tree = null;
    resetMusicDependenciesForTests();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore, filePicker });
    await useMusicAddonStore.getState().hydrate();
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
    });
    expect(findInput(tree!, "music.field.seconds").props.value).toBe("120");
  });

  it("blocks addToQueue, estimateMemory, checkSong, runSpeedTest, transcribe, fixSong, queueFix on invalid drafts and opens closed panels", async () => {
    const t = tree!;
    await act(async () => {
      useMusicAddonStore.getState().updateField("style", "Acoustic");
      useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nTest");
    });

    const enqueueSpy = jest.spyOn(engine, "enqueue");
    const estSpy = jest.spyOn(engine, "estimateMemory");
    const pfSpy = jest.spyOn(engine, "preflightCheck");
    const speedSpy = jest.spyOn(engine, "speedTest");
    const transcribeSpy = jest.spyOn(engine, "transcribe");
    const fixSpy = jest.spyOn(engine, "startFix");
    const queueFixSpy = jest.spyOn(engine, "enqueueFix");

    // 1. Invalid seconds blocks addToQueue, estimateMemory, checkSong.
    await typeInto(t, "music.field.seconds", "960");
    let queued = true;
    await act(async () => {
      queued = await useMusicAddonStore.getState().addToQueue();
    });
    expect(queued).toBe(false);
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(findErrorText(t, "music.field.seconds")).toMatch(/1 to 600/);

    await act(async () => {
      await useMusicAddonStore.getState().estimateMemory();
      await useMusicAddonStore.getState().checkSong();
    });
    expect(estSpy).not.toHaveBeenCalled();
    expect(pfSpy).not.toHaveBeenCalled();

    // Fix seconds, then break cpuThreads inside closed optionsPanel.
    await typeInto(t, "music.field.seconds", "60");
    await pressPanelToggle(t, "music.compose.optionsPanel");
    await typeInto(t, "music.field.cpuThreads", "");
    // Collapse optionsPanel again to verify auto-open!
    await pressPanelToggle(t, "music.compose.optionsPanel");
    expect(tryFindInput(t, "music.field.cpuThreads")).toBeUndefined();

    await act(async () => {
      await useMusicAddonStore.getState().runSpeedTest();
    });
    expect(speedSpy).not.toHaveBeenCalled();
    expect(suspendMock).not.toHaveBeenCalled();
    expect(tryFindInput(t, "music.field.cpuThreads")).toBeDefined();
    expect(findErrorText(t, "music.field.cpuThreads")).toMatch(/0 to 32/);

    // Collapse again, verify transcribeSong, fixSong, queueFix open it too.
    const song = makeSong();
    await pressPanelToggle(t, "music.compose.optionsPanel");
    await act(async () => {
      await useMusicAddonStore.getState().transcribeSong(song);
    });
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(suspendMock).not.toHaveBeenCalled();
    expect(tryFindInput(t, "music.field.cpuThreads")).toBeDefined();

    await pressPanelToggle(t, "music.compose.optionsPanel");
    await act(async () => {
      await useMusicAddonStore.getState().fixSong(song, false);
    });
    expect(fixSpy).not.toHaveBeenCalled();
    expect(suspendMock).not.toHaveBeenCalled();
    expect(tryFindInput(t, "music.field.cpuThreads")).toBeDefined();

    await pressPanelToggle(t, "music.compose.optionsPanel");
    let qFix = true;
    await act(async () => {
      qFix = await useMusicAddonStore.getState().queueFix(song, false);
    });
    expect(qFix).toBe(false);
    expect(queueFixSpy).not.toHaveBeenCalled();
    expect(tryFindInput(t, "music.field.cpuThreads")).toBeDefined();
  });

  it("opens closed samplingPanel when generate fails on invalid Top P", async () => {
    const t = tree!;
    await act(async () => {
      useMusicAddonStore.getState().updateField("style", "Jazz");
      useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nSwing");
    });

    await pressPanelToggle(t, "music.compose.samplingPanel");
    await typeInto(t, "music.field.abcTopP", "0");
    await pressPanelToggle(t, "music.compose.samplingPanel");
    expect(tryFindInput(t, "music.field.abcTopP")).toBeUndefined();

    await act(async () => {
      await useMusicAddonStore.getState().generate();
    });
    expect(suspendMock).not.toHaveBeenCalled();
    expect(tryFindInput(t, "music.field.abcTopP")).toBeDefined();
    expect(findErrorText(t, "music.field.abcTopP")).toMatch(/0.*1/);
  });

  it("clears matching drafts on Reset sampling, Use score length, openSongAgain, and Restore defaults", async () => {
    const t = tree!;
    await pressPanelToggle(t, "music.compose.samplingPanel");
    await pressPanelToggle(t, "music.compose.optionsPanel");

    // Reset sampling clears sampling drafts, leaves seconds draft alone.
    await typeInto(t, "music.field.seconds", "960");
    await typeInto(t, "music.field.abcTopP", "0");
    await act(async () => {
      await useMusicAddonStore.getState().resetSamplingDefaults();
    });
    expect(findInput(t, "music.field.abcTopP").props.value).toBe("");
    expect(findInput(t, "music.field.seconds").props.value).toBe("960");

    // Use score length clears seconds draft so measured length shows.
    await act(async () => {
      useMusicAddonStore.getState().updateField(
        "abc",
        [
          "X:1",
          "T:Test",
          "M:4/4",
          "L:1/8",
          "Q:1/4=120",
          "K:C",
          "V:Vocal",
          '"C"C2 D2 E2 F2 | G2 A2 G2 E2 | "G"D2 E2 F2 D2 | "C"C4 z4 |',
          "V:Ins",
          "C,4 G,4 | C,4 G,4 | G,,4 D,4 | C,8 |",
        ].join("\n"),
      );
    });
    await act(async () => {
      await useMusicAddonStore.getState().useScoreLength();
    });
    expect(findInput(t, "music.field.seconds").props.value).not.toBe("960");

    // openSongAgain clears seed, steps, guidance drafts.
    await typeInto(t, "music.field.seed", "abc");
    await typeInto(t, "music.field.steps", "999");
    await typeInto(t, "music.field.guidance", "99");
    await act(async () => {
      await useMusicAddonStore.getState().openSongAgain(makeSong({ seed: 777, steps: 28, guidance: 4.5 }));
    });
    expect(findInput(t, "music.field.seed").props.value).toBe("777");
    expect(findInput(t, "music.field.steps").props.value).toBe("28");
    expect(findInput(t, "music.field.guidance").props.value).toBe("4.5");

    // Restore defaults clears all remaining drafts and resets lengthMode to auto (keeping seconds=60).
    await typeInto(t, "music.field.seconds", "960");
    await typeInto(t, "music.field.cpuThreads", "");
    await act(async () => {
      await useMusicAddonStore.getState().restoreDefaults();
    });
    expect(useMusicAddonStore.getState().config.settings.lengthMode).toBe("auto");
    expect(useMusicAddonStore.getState().config.settings.seconds).toBe(60);
    await act(async () => {
      useMusicAddonStore.getState().updateField("lengthMode", "fixed");
    });
    expect(findInput(t, "music.field.seconds").props.value).toBe("60");
    expect(findInput(t, "music.field.cpuThreads").props.value).toBe("8");
  });
});
