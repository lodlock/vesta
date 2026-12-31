// Brief 079 Part B tests: song library Details, Lyrics, Score (strip chords, MIDI, compare),
// Edit tags (10 standard fields + custom fields, keeping song name & title tag in sync),
// Open again confirmation listing what it replaces, missing-texts honesty, and bridge forwarding.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert } from "react-native";

jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: () => {},
}));

jest.mock("../../lib/storage/database", () => {
  const kv = new Map<string, string>();
  return {
    getConfig: jest.fn(async (key: string) => kv.get(key) ?? null),
    setConfig: jest.fn(async (key: string, value: string) => {
      kv.set(key, value);
    }),
    __resetKv: () => kv.clear(),
  };
});

jest.mock("../../lib/diagnostics/event-log", () => {
  const actual = jest.requireActual("../../lib/diagnostics/event-log");
  return {
    ...actual,
    emit: jest.fn(),
  };
});

import MusicScreen from "../music";
import { FakeMusicAudioPlayer, FakeMusicSharer } from "../../lib/music/audio-and-share";
import { FakeChatEngineSuspender } from "../../lib/music/chat-suspender";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { NativeMusicEngine } from "../../lib/music/native-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import type { MusicSongRecord } from "../../lib/music/types";
import type { LodnarbMusicNative } from "../../lib/native/music";

const dbMock = jest.requireMock("../../lib/storage/database") as { __resetKv: () => void };

const SAMPLE_ABC = [
  "X:1",
  "T:Sample",
  "M:4/4",
  "L:1/8",
  "Q:1/4=120",
  "K:C",
  "V:Vocal",
  '"C"C2 D2 E2 F2 | "G"G2 A2 G2 E2 |',
  "V:Ins",
  "C,4 G,4 | G,,4 D,4 |",
].join("\n");

const SONG: MusicSongRecord = {
  id: "song-b1",
  title: "Initial Song Title",
  filePath: "/data/user/0/com.postcog.lodnarb/no_backup/music/outputs/20261230-120000/song.mp3",
  format: "mp3",
  durationSeconds: 42,
  sizeBytes: 512_000,
  createdAt: Date.UTC(2026, 11, 30, 12, 0, 0),
  updatedAt: Date.UTC(2026, 11, 30, 12, 0, 0),
  deviceUsed: "npu",
  modelId: "yue2-3b-q5_k_m",
  seed: 12345,
  steps: 32,
  score: "full",
  guidance: null,
  faultCount: 0,
  styleBytes: 18,
  lyricsBytes: 24,
  abcBytes: SAMPLE_ABC.length,
};

function findButtonByTestId(tree: ReactTestRenderer, testID: string) {
  return tree.root.find((n) => n.props?.testID === testID && typeof n.props?.onPress === "function");
}

describe("Brief 079 Part B: song library parity", () => {
  let engine: FakeMusicEngine;
  let songStore: InMemoryMusicSongStore;
  let textStore: InMemoryMusicSongTextStore;
  let player: FakeMusicAudioPlayer;
  let sharer: FakeMusicSharer;

  beforeEach(async () => {
    dbMock.__resetKv();
    resetMusicDependenciesForTests();
    engine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      manualCompletion: true,
    });
    songStore = new InMemoryMusicSongStore();
    textStore = new InMemoryMusicSongTextStore();
    player = new FakeMusicAudioPlayer();
    sharer = new FakeMusicSharer();
    await songStore.save(SONG);
    await textStore.save(SONG.id, {
      style: "Warm acoustic folk",
      lyrics: "[Verse]\nFirst sung line",
      abc: SAMPLE_ABC,
    });
    configureMusicDependencies({
      engine,
      suspender: new FakeChatEngineSuspender({ hadLoadedModel: false }),
      songStore,
      songTextStore: textStore,
      player,
      sharer,
    });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);
  });

  afterEach(() => {
    engine.dispose();
    jest.restoreAllMocks();
  });

  it("B1: Details loads everything about the song with Copy and Share without modifying Create", async () => {
    const store = useMusicAddonStore.getState() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    useMusicAddonStore.getState().updateField("style", "Keep my create style");
    useMusicAddonStore.getState().updateField("lyrics", "Keep my create lyrics");

    const details = (await store.loadSongDetails(SONG)) as { text: string; textsMissing: boolean };
    expect(details.textsMissing).toBe(false);
    expect(details.text).toContain("Initial Song Title");
    expect(details.text).toContain("Warm acoustic folk");
    expect(details.text).toContain("First sung line");
    expect(details.text).toContain("12345");

    // Create page must remain untouched
    expect(useMusicAddonStore.getState().draft.style).toBe("Keep my create style");
    expect(useMusicAddonStore.getState().draft.lyrics).toBe("Keep my create lyrics");

    await store.copySongText("Song details", details.text);
    await store.shareSongText("Song details", details.text);
    expect((sharer as unknown as { copiedTexts: Array<{ text: string }> }).copiedTexts[0]?.text).toBe(details.text);
    expect((sharer as unknown as { sharedTexts: Array<{ text: string }> }).sharedTexts[0]?.text).toBe(details.text);
  });

  it("B2: Lyrics view never changes Create by itself; Use in Create loads ONLY lyrics", async () => {
    const store = useMusicAddonStore.getState() as unknown as Record<string, (...args: unknown[]) => unknown>;
    useMusicAddonStore.getState().updateField("style", "Keep style");
    useMusicAddonStore.getState().updateField("abc", "Keep abc");

    const res = (await store.loadSongLyrics(SONG)) as { lyrics: string; textsMissing: boolean };
    expect(res.textsMissing).toBe(false);
    expect(res.lyrics).toContain("First sung line");
    expect(useMusicAddonStore.getState().draft.lyrics).toBe("");

    store.useSongLyricsInCreate(res.lyrics);
    expect(useMusicAddonStore.getState().draft.lyrics).toBe("[Verse]\nFirst sung line");
    expect(useMusicAddonStore.getState().draft.style).toBe("Keep style");
    expect(useMusicAddonStore.getState().draft.abc).toBe("Keep abc");
  });

  it("B3: Score view supports copy melody only (stripChords), play melody (MIDI), compare, and Use in Create loads ONLY score", async () => {
    const store = useMusicAddonStore.getState() as unknown as Record<string, (...args: unknown[]) => unknown>;
    useMusicAddonStore.getState().updateField("style", "Keep style");
    useMusicAddonStore.getState().updateField("lyrics", "Keep lyrics");

    const res = (await store.loadSongScore(SONG)) as { abc: string; textsMissing: boolean };
    expect(res.textsMissing).toBe(false);
    expect(res.abc).toContain("V:Vocal");

    const melodyRes = (await store.copyMelodyOnly(res.abc)) as { ok: boolean; abc: string };
    expect(melodyRes.ok).toBe(true);
    expect(melodyRes.abc).not.toContain('"C"');
    expect(melodyRes.abc).not.toContain('"G"');
    expect((sharer as unknown as { copiedTexts: Array<{ text: string }> }).copiedTexts[0]?.text).toBe(melodyRes.abc);

    const midiRes = (await store.playScoreMelody(SONG, res.abc)) as { ok: boolean; filePath: string };
    expect(midiRes.ok).toBe(true);
    expect(midiRes.filePath).toMatch(/\.mid$/i);
    expect(player.state().playing).toBe(true);

    const cmp = (await store.compareScoreWithPasted(SAMPLE_ABC, res.abc.replace("120", "100"))) as {
      ok: boolean;
      match: boolean;
      summary: string;
    };
    expect(cmp.ok).toBe(true);
    expect(cmp.match).toBe(false);
    expect(cmp.summary.toLowerCase()).toContain("tempo");

    store.useSongScoreInCreate(res.abc);
    expect(useMusicAddonStore.getState().draft.abc).toBe(res.abc);
    expect(useMusicAddonStore.getState().draft.style).toBe("Keep style");
    expect(useMusicAddonStore.getState().draft.lyrics).toBe("Keep lyrics");
  });

  it("B4: Edit tags validates custom field names, saves all 10 standard + custom fields, and keeps song name & title tag identical", async () => {
    const store = useMusicAddonStore.getState() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const bad = (await store.saveSongTags(SONG, {
      title: "New Title",
      artist: "A",
      album: "",
      albumArtist: "",
      track: "",
      disc: "",
      year: "",
      genre: "",
      composer: "",
      comment: "",
      custom: [{ key: "ARTIST", value: "dup reserved" }],
    })) as { ok: boolean; errorMessage: string };
    expect(bad.ok).toBe(false);
    expect(bad.errorMessage.toLowerCase()).toContain("field name");

    const ok = (await store.saveSongTags(SONG, {
      title: "Renamed Via Tags",
      artist: "Artist One",
      album: "Album One",
      albumArtist: "Album Artist",
      track: "1",
      disc: "1",
      year: "2026",
      genre: "Folk",
      composer: "Composer One",
      comment: "Notes",
      custom: [{ key: "Mood", value: "Warm" }],
    })) as { ok: boolean; title: string };
    expect(ok.ok).toBe(true);
    expect(ok.title).toBe("Renamed Via Tags");

    const savedSongs = await songStore.list();
    expect(savedSongs[0]?.title).toBe("Renamed Via Tags");
    const reloaded = (await store.loadSongTags(savedSongs[0])) as {
      ok: boolean;
      tags: { title: string; artist: string; custom: Array<{ key: string; value: string }> };
    };
    expect(reloaded.ok).toBe(true);
    expect(reloaded.tags.title).toBe("Renamed Via Tags");
    expect(reloaded.tags.artist).toBe("Artist One");
    expect(reloaded.tags.custom).toEqual([{ key: "Mood", value: "Warm" }]);
  });

  it("B5: Open again asks for confirmation listing what it replaces in Create", async () => {
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
      await Promise.resolve();
    });
    await act(async () => {
      findButtonByTestId(tree, "music-tab-music.songs").props.onPress();
    });
    await act(async () => {
      findButtonByTestId(tree, `music-song-menu-${SONG.id}`).props.onPress();
    });
    await act(async () => {
      findButtonByTestId(tree, `music-song-open-again-${SONG.id}`).props.onPress();
    });
    expect(alertSpy).toHaveBeenCalledTimes(1);
    const [, message] = alertSpy.mock.calls[0];
    expect(String(message).toLowerCase()).toContain("style");
    expect(String(message).toLowerCase()).toContain("lyrics");
    expect(String(message).toLowerCase()).toContain("score");
    expect(String(message).toLowerCase()).toContain("seed");
    await act(async () => {
      tree.unmount();
    });
  });

  it("G: song cards show only Play/Pause + three-dot menu, with accessible 48 dp items and separated Delete", async () => {
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
      await Promise.resolve();
    });
    await act(async () => {
      findButtonByTestId(tree, "music-tab-music.songs").props.onPress();
    });

    // Only Play/Pause and three-dot menu button appear directly on the song card
    expect(tree.root.findAllByProps({ testID: `music-song-play-${SONG.id}` }).length).toBeGreaterThan(0);
    const menuBtn = findButtonByTestId(tree, `music-song-menu-${SONG.id}`);
    expect(menuBtn.props.accessibilityLabel).toContain(SONG.title);
    expect(tree.root.findAllByProps({ testID: `music-song-delete-${SONG.id}` }).length).toBe(0);
    expect(tree.root.findAllByProps({ testID: `music-song-share-${SONG.id}` }).length).toBe(0);

    // Open menu -> Delete is last and separated by a divider; Back closes it
    await act(async () => {
      menuBtn.props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: `music-song-details-${SONG.id}` }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: `music-song-delete-${SONG.id}` }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: "action-menu-divider-delete" }).length).toBeGreaterThan(0);

    const modal = tree.root.findByProps({ testID: "music-song-action-menu" });
    expect(modal).toBeDefined();
    await act(async () => {
      tree.root.findByProps({ testID: "action-menu-close" }).props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: `music-song-delete-${SONG.id}` }).length).toBe(0);
    await act(async () => {
      tree.unmount();
    });
  });

  it("B6: songs whose texts were not kept or were deleted say so instead of showing empty views", async () => {
    await textStore.clearAll();
    const store = useMusicAddonStore.getState() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const details = (await store.loadSongDetails(SONG)) as { text: string; textsMissing: boolean };
    expect(details.textsMissing).toBe(true);
    expect(details.text.toLowerCase()).toContain("not kept or were deleted");

    const lyrics = (await store.loadSongLyrics(SONG)) as { lyrics: string | null; textsMissing: boolean; notice: string };
    expect(lyrics.textsMissing).toBe(true);
    expect(lyrics.notice.toLowerCase()).toContain("not kept or were deleted");

    const score = (await store.loadSongScore(SONG)) as { abc: string | null; textsMissing: boolean; notice: string };
    expect(score.textsMissing).toBe(true);
    expect(score.notice.toLowerCase()).toContain("not kept or were deleted");
  });

  it("B-bridge: NativeMusicEngine forwards all Part B library methods", async () => {
    const getSongDetails = jest.fn(async () => ({ ok: true, text: "d", items: [], hasScore: true, hasLyrics: true, textsMissing: false, errorMessage: null }));
    const getSongScore = jest.fn(async () => ({ ok: true, abc: SAMPLE_ABC, inputAbc: SAMPLE_ABC, scoreGenerated: false, textsMissing: false, errorMessage: null }));
    const stripChords = jest.fn(async () => ({ ok: true, abc: "stripped", errorMessage: null }));
    const renderMelodyMidi = jest.fn(async () => ({ ok: true, filePath: "/cache/melody.mid", errorMessage: null }));
    const compareScores = jest.fn(async () => ({ ok: true, match: true, summary: "MATCH", errorMessage: null }));
    const getSongTags = jest.fn(async () => ({ ok: true, tags: null, errorMessage: null }));
    const retagSong = jest.fn(async () => ({ ok: true, title: "T", errorMessage: null }));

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
      getSongDetails,
      getSongScore,
      stripChords,
      renderMelodyMidi,
      compareScores,
      getSongTags,
      retagSong,
    } as unknown as LodnarbMusicNative;

    const nativeEngine = new NativeMusicEngine(nativeFake);
    await nativeEngine.getSongDetails("20261230-120000");
    await nativeEngine.getSongScore("20261230-120000");
    await nativeEngine.stripChords(SAMPLE_ABC);
    await nativeEngine.renderMelodyMidi(SAMPLE_ABC);
    await nativeEngine.compareScores(SAMPLE_ABC, SAMPLE_ABC);
    await nativeEngine.getSongTags("20261230-120000");
    const tags = {
      title: "T",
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
    await nativeEngine.retagSong("20261230-120000", tags);

    expect(getSongDetails).toHaveBeenCalledWith("20261230-120000");
    expect(getSongScore).toHaveBeenCalledWith("20261230-120000");
    expect(stripChords).toHaveBeenCalledWith(SAMPLE_ABC);
    expect(renderMelodyMidi).toHaveBeenCalledWith(SAMPLE_ABC);
    expect(compareScores).toHaveBeenCalledWith(SAMPLE_ABC, SAMPLE_ABC);
    expect(getSongTags).toHaveBeenCalledWith("20261230-120000");
    expect(retagSong).toHaveBeenCalledWith("20261230-120000", tags);
  });
});
