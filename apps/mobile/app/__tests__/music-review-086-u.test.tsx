// Failing-first regression tests for brief 086 second review (U1 to U9 and U11; U10 is not a fault).

import React from "react";
import { Pressable, Text } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";

const mockConfig: Record<string, string> = {};
const mockGetDocumentAsync = jest.fn();

jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: (cb: () => void | (() => void)) => {
    const ReactLib = require("react") as typeof import("react");
    ReactLib.useEffect(() => cb(), [cb]);
  },
}));

jest.mock("expo-document-picker", () => ({
  getDocumentAsync: (...args: unknown[]) => mockGetDocumentAsync(...args),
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
import {
  DocumentPickerMusicFilePicker,
  FakeMusicFilePicker,
  type MusicSharer,
} from "../../lib/music/audio-and-share";
import type { ChatEngineSuspender, ChatSuspendToken } from "../../lib/music/chat-suspender";
import type { MusicAbcConvertResult, MusicEngine, MusicSongScoreResult, MusicSongTags, MusicSongTagsResult } from "../../lib/music/engine";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import {
  MUSIC_BACKBONE_IDS,
  MUSIC_MODELS,
  type MusicSongRecord,
} from "../../lib/music/types";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-u",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-u",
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
    id: "song-u1",
    title: "Original Title",
    filePath: "file:///outputs/song-u1/song.mp3",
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

function emptyTags(title = "Original Title"): MusicSongTags {
  return {
    title,
    artist: "",
    album: "",
    albumArtist: "",
    track: "",
    disc: "",
    year: "",
    genre: "",
    composer: "",
    comment: "",
    custom: [],
  };
}

function makeSharer(overrides?: Partial<MusicSharer>): MusicSharer {
  return {
    isFake: true,
    share: jest.fn(async () => ({ ok: true })),
    save: jest.fn(async () => ({ ok: true })),
    copyText: jest.fn(async () => true),
    shareText: jest.fn(async () => ({ ok: true })),
    ...overrides,
  };
}

let engine: FakeMusicEngine;
let songStore: InMemoryMusicSongStore;
let songTextStore: InMemoryMusicSongTextStore;
let sharer: MusicSharer;
let tree: ReactTestRenderer | null = null;

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  resetMusicDependenciesForTests();
  engine = new FakeMusicEngine({ installedModels: MUSIC_MODELS.map((m) => m.id), autoStepDelayMs: 1 });
  songStore = new InMemoryMusicSongStore();
  songTextStore = new InMemoryMusicSongTextStore();
  sharer = makeSharer();
  configureMusicDependencies({
    engine,
    suspender: makeSuspender(),
    songStore,
    songTextStore,
    sharer,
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

describe("Brief 086 second review (U1-U9, U11)", () => {
  it("U1: loadSongTags returns error on failed read instead of empty tags", async () => {
    const song = makeSong();
    await songStore.save(song);
    jest.spyOn(engine, "getSongTags").mockResolvedValue({
      ok: false,
      tags: null,
      errorMessage: "Disk read failed",
    } as MusicSongTagsResult);

    const res = await useMusicAddonStore.getState().loadSongTags(song);
    expect(res.ok).toBe(false);
    expect(res.tags).toBeNull();
    expect(res.errorMessage).toMatch(/disk read failed/i);
  });

  it("U2: converter clears result on input/option change, ignores stale slow responses, and uses plain-word labels", async () => {
    let resolveSlow!: (v: MusicAbcConvertResult) => void;
    const slowPromise = new Promise<MusicAbcConvertResult>((r) => {
      resolveSlow = r;
    });
    let callIdx = 0;
    jest.spyOn(engine, "convertAbc").mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) return slowPromise;
      return Promise.resolve({
        ok: true,
        dialect: "STANDARD",
        convertedAbc: "X:1\nK:C\nV:Vocal\nEEEE|",
        nativeValidationPassed: true,
        lossless: true,
        isAlreadyNative: false,
        suggestedCot: "melody",
        summary: "Converted fast",
        warnings: [],
      });
    });

    await act(async () => {
      tree = renderer.create(<MusicScreen />);
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-button-music.compose.convertAbcBtn" }).props.onPress();
    });

    // No cramped "Ins" abbreviation.
    const allTexts = tree!.root.findAllByType(Text).map((n) => String(n.props.children));
    expect(allTexts).not.toContain("Ins");
    expect(allTexts).toContain("Instrumental");

    // Start slow convert #1.
    await act(async () => {
      tree!.root.findByProps({ testID: "music-converter-source" }).props.onChangeText("OLD");
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-converter-convert" }).props.onPress();
    });
    // Change source -> starts fast convert #2.
    await act(async () => {
      tree!.root.findByProps({ testID: "music-converter-source" }).props.onChangeText("NEW");
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-converter-convert" }).props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Now resolve stale #1 AFTER #2 has finished.
    await act(async () => {
      resolveSlow({
        ok: true,
        dialect: "STANDARD",
        convertedAbc: "X:1\nK:C\nV:Vocal\nCCCC|",
        nativeValidationPassed: true,
        lossless: true,
        isAlreadyNative: false,
        suggestedCot: "full",
        summary: "Stale slow",
        warnings: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Apply button exists for #2's result, then changing source clears it so Apply disappears.
    expect(tree!.root.findAllByProps({ testID: "music-converter-apply" }).length).toBeGreaterThan(0);
    await act(async () => {
      tree!.root.findByProps({ testID: "music-converter-source" }).props.onChangeText("CHANGED");
    });
    expect(tree!.root.findAllByProps({ testID: "music-converter-apply" })).toHaveLength(0);
    // And stale #1 text never replaced #2.
    const bodyTexts = tree!.root.findAllByType(Text).map((n) => String(n.props.children));
    expect(bodyTexts.join("\n")).not.toContain("Stale slow");
  });

  it("U3: moveAbcFromLyricsToScore + restorePreviousAbc restores lyrics, score, and score mode, even with no prior score, and refuses to overwrite later edits", async () => {
    // Case A: no prior score, score mode was off.
    await useMusicAddonStore.getState().updateSetting("score", "off");
    useMusicAddonStore.getState().updateField("lyrics", "X:1\nK:C\nCDEF|");
    await useMusicAddonStore.getState().moveAbcFromLyricsToScore();
    expect(useMusicAddonStore.getState().draft.abc).toBe("X:1\nK:C\nCDEF|");
    expect(useMusicAddonStore.getState().draft.lyrics).toBe("");
    expect(useMusicAddonStore.getState().config.settings.score).not.toBe("off");

    useMusicAddonStore.getState().restorePreviousAbc();
    expect(useMusicAddonStore.getState().draft.lyrics).toBe("X:1\nK:C\nCDEF|");
    expect(useMusicAddonStore.getState().draft.abc).toBe("");
    expect(useMusicAddonStore.getState().config.settings.score).toBe("off");

    // Case B: user edits score after moving -> undo MUST NOT overwrite later edits.
    useMusicAddonStore.getState().updateField("lyrics", "X:1\nK:G\nGABc|");
    await useMusicAddonStore.getState().moveAbcFromLyricsToScore();
    useMusicAddonStore.getState().updateField("abc", "X:1\nK:D\nDEFG|");
    useMusicAddonStore.getState().restorePreviousAbc();
    expect(useMusicAddonStore.getState().draft.abc).toBe("X:1\nK:D\nDEFG|");
  });

  it("U4: pickAudioFile uses copyToCacheDirectory: false and transcribeRecording checks models before opening picker", async () => {
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: "content://media/audio/123", name: "take.wav", size: 4096 }],
    });
    const picker = new DocumentPickerMusicFilePicker();
    const picked = await picker.pickAudioFile();
    expect(picked?.uri).toBe("content://media/audio/123");
    expect(mockGetDocumentAsync).toHaveBeenCalledWith(
      expect.objectContaining({ copyToCacheDirectory: false }),
    );

    // Without transcriber models installed, picker must NOT open.
    const noTransEngine = new FakeMusicEngine({ installedModels: [MUSIC_BACKBONE_IDS[0], "yue2-vae-f32"] });
    const pickAudioSpy = jest.fn(async () => ({ uri: "content://a", name: "a.wav", sizeBytes: 1 }));
    configureMusicDependencies({
      engine: noTransEngine,
      suspender: makeSuspender(),
      songStore,
      songTextStore,
      sharer,
      filePicker: { isFake: true, pickModelFile: jest.fn(async () => null), pickAudioFile: pickAudioSpy },
    });
    await useMusicAddonStore.getState().refreshModels();
    await useMusicAddonStore.getState().transcribeRecording();
    expect(pickAudioSpy).not.toHaveBeenCalled();
  });

  it("U5: finished transcription survives app restart and is reachable via View last transcription", async () => {
    const song = makeSong();
    await songStore.save(song);
    await useMusicAddonStore.getState().transcribeSong(song);
    const savedScore = useMusicAddonStore.getState().lastTranscribedScore;
    expect(savedScore).toBeTruthy();

    // Simulate app restart keeping songTextStore.
    resetMusicDependenciesForTests();
    configureMusicDependencies({
      engine: new FakeMusicEngine({ installedModels: MUSIC_MODELS.map((m) => m.id) }),
      suspender: makeSuspender(),
      songStore,
      songTextStore,
      sharer,
      filePicker: new FakeMusicFilePicker(),
    });
    await useMusicAddonStore.getState().hydrate();
    expect(useMusicAddonStore.getState().lastTranscribedScore).toBe(savedScore);

    await act(async () => {
      tree = renderer.create(<MusicScreen />);
    });
    const viewBtns = tree!.root.findAllByProps({ testID: "music-view-last-transcription" });
    expect(viewBtns.length).toBeGreaterThan(0);
    await act(async () => {
      (viewBtns[0].props as { onPress: () => void }).onPress();
    });
    const modalTexts = tree!.root.findAllByType(Text).map((n) => String(n.props.children));
    expect(modalTexts.join("\n")).toContain(savedScore!);
  });

  it("U6: Use in Create switches score mode away from off for both converter and score viewer", async () => {
    await useMusicAddonStore.getState().updateSetting("score", "off");
    await useMusicAddonStore.getState().applyConvertedAbc("X:1\nK:C\n\"C\"CDEF|", "off");
    expect(useMusicAddonStore.getState().config.settings.score).toBe("full");
    expect(useMusicAddonStore.getState().statusText).toMatch(/score/i);

    await useMusicAddonStore.getState().updateSetting("score", "off");
    useMusicAddonStore.getState().useSongScoreInCreate("X:1\nK:C\nCDEF|");
    expect(useMusicAddonStore.getState().config.settings.score).toBe("melody");
    expect(useMusicAddonStore.getState().statusText).toMatch(/score/i);
  });

  it("U7: Compare is hidden when there is no real output score distinct from the pasted input", async () => {
    const song = makeSong();
    await songStore.save(song);
    const sameAbc = "X:1\nK:C\nCDEF|";
    const nativeLikeEngine = Object.create(engine) as MusicEngine;
    Object.defineProperty(nativeLikeEngine, "isFake", { value: false });
    nativeLikeEngine.getSongScore = jest.fn(async (): Promise<MusicSongScoreResult> => ({
      ok: true,
      abc: sameAbc,
      inputAbc: sameAbc,
      scoreGenerated: false,
      textsMissing: false,
      errorMessage: null,
      ...( { hasOutputScore: false } as object ),
    }));
    configureMusicDependencies({
      engine: nativeLikeEngine,
      suspender: makeSuspender(),
      songStore,
      songTextStore,
      sharer,
      filePicker: new FakeMusicFilePicker(),
    });
    const view = await useMusicAddonStore.getState().loadSongScore(song);
    expect(view.inputAbc).toBeNull();
  });

  it("U8: saveSongTags cleans/shortens title once before retag and reports when list rename fails", async () => {
    const song = makeSong();
    await songStore.save(song);
    const retagSpy = jest.spyOn(engine, "retagSong").mockResolvedValue({
      ok: true,
      title: "ignored",
      errorMessage: null,
    });
    const longTitle = "  " + "A".repeat(160) + "  ";
    const renameSpy = jest.spyOn(songStore, "rename").mockResolvedValue(null);

    const res = await useMusicAddonStore.getState().saveSongTags(song, emptyTags(longTitle));
    expect(retagSpy).toHaveBeenCalledTimes(1);
    const passedTitle = retagSpy.mock.calls[0][1].title;
    expect(passedTitle.length).toBe(120);
    expect(renameSpy).toHaveBeenCalledWith(song.id, passedTitle);
    expect(res.ok).toBe(false);
    expect(useMusicAddonStore.getState().songsStatusText).toMatch(/list|rename|update/i);
  });

  it("U9: custom tag with a value but no name is refused instead of silently dropped", async () => {
    const song = makeSong();
    await songStore.save(song);
    const retagSpy = jest.spyOn(engine, "retagSong");

    const res = await useMusicAddonStore.getState().saveSongTags(song, {
      ...emptyTags(),
      custom: [{ key: "   ", value: "some value" }],
    });
    expect(res.ok).toBe(false);
    expect(res.errorMessage).toMatch(/name/i);
    expect(retagSpy).not.toHaveBeenCalled();
  });

  it("U11: copyMelodyOnly reports failure when clipboard copy fails", async () => {
    jest.spyOn(engine, "stripChords").mockResolvedValue({
      ok: true,
      abc: "X:1\nK:C\nCDEF|",
      errorMessage: null,
    });
    sharer.copyText = jest.fn(async () => false);

    const res = await useMusicAddonStore.getState().copyMelodyOnly("X:1\nK:C\n\"C\"CDEF|");
    expect(res.ok).toBe(false);
    expect(useMusicAddonStore.getState().songsStatusText).toMatch(/could not copy|copy failed/i);
  });

  // Sanity check that Pressable is referenced cleanly when needed.
  it("exposes Pressable sanity check", () => {
    expect(typeof Pressable).not.toBe("undefined");
  });
});
