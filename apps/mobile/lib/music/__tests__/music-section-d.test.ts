// Tests for brief 044 section D:
// - random seed by default (up to 2^53 - 1), fixed seed respected, seed shown in song list
// - no transcriber models (MERT, SheetSage2)
// - npu_library error message blames app build, not user settings
// - song texts kept in separate no-backup SQLite DB (`music-texts.db`), switch, delete all,
//   delete with song, Open again (with exact seed), privacy marker test
// - expo-document-picker uses copyToCacheDirectory: false (streaming, no second copy)
// - NativeMusicSharer shares/saves audio only via SystemActionsModule
// - NativeMusicAudioPlayer calls play/pause/seek/position/stop

import type { SQLiteDatabase } from "expo-sqlite";
import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";

const mockConfig: Record<string, string> = {};
const tempTexts = tempSqliteFile();
const textsDbMock = expoSqliteOver(tempTexts.raw) as unknown as SQLiteDatabase;
const mockOpenDbAsync = jest.fn(async () => textsDbMock);
const mockNoBackupDir = jest.fn(() => "/data/user/0/com.postcog.lodnarb/no_backup");

jest.mock("expo-sqlite", () => ({
  openDatabaseAsync: (...args: unknown[]) => mockOpenDbAsync(...(args as [])),
}));

jest.mock("../../native/bug-reports", () => ({
  noBackupDirectory: () => mockNoBackupDir(),
}));

const mockGetDocumentAsync = jest.fn();
jest.mock("expo-document-picker", () => ({
  getDocumentAsync: (...args: unknown[]) => mockGetDocumentAsync(...args),
}));

const mockShareMusicFile = jest.fn();
const mockSaveMusicFile = jest.fn();
jest.mock("../../native/system-actions", () => ({
  shareMusicFile: (...args: unknown[]) => mockShareMusicFile(...args),
  saveMusicFile: (...args: unknown[]) => mockSaveMusicFile(...args),
}));

jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => {
    mockConfig[k] = v;
  }),
}));

import {
  DocumentPickerMusicFilePicker,
  NativeMusicAudioPlayer,
  NativeMusicSharer,
  suggestedSongFileName,
} from "../audio-and-share";
import { FakeChatEngineSuspender } from "../chat-suspender";
import { FakeMusicEngine } from "../fake-engine";
import {
  safeMusicJobSummary,
  sanitizeMusicLogFields,
  sanitizeMusicMessage,
  type MusicLogEntry,
} from "../privacy";
import { InMemoryMusicSongStore } from "../songs";
import {
  MUSIC_TEXTS_DB_NAME,
  __resetMusicTextsDbForTests,
  sqliteMusicSongTextStore,
} from "../song-texts";
import {
  configureMusicDependencies,
  formatMusicSongMeta,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../store";
import {
  DEFAULT_MUSIC_SETTINGS,
  MUSIC_MODELS,
  buildMusicJobRequest,
  generateRandomMusicSeed,
  parseMusicSettings,
  type MusicSongRecord,
} from "../types";
import { t } from "../../strings";

const MARKER_STYLE = "MARKER_STYLE_9911_PRIVATE";
const MARKER_LYRICS = "MARKER_LYRICS_8822_PRIVATE";
const MARKER_ABC = "X:1\nT:MARKER_ABC_7733_PRIVATE\nM:4/4\nL:1/8\nQ:1/4=120\nK:C\nV:Vocal\nCDEF|";

const PRIVATE_DRAFT = {
  style: MARKER_STYLE,
  lyrics: MARKER_LYRICS,
  abc: MARKER_ABC,
};

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockOpenDbAsync.mockClear();
  mockNoBackupDir.mockClear();
  mockGetDocumentAsync.mockReset();
  mockShareMusicFile.mockReset();
  mockSaveMusicFile.mockReset();
  __resetMusicTextsDbForTests();
  resetMusicDependenciesForTests();
});

afterAll(() => {
  tempTexts.dispose();
});

describe("brief 044 §D: seed, models, and npu_library", () => {
  it("generates random seeds up to 2^53 - 1 by default and honors fixed seeds including 0", () => {
    expect(DEFAULT_MUSIC_SETTINGS.seed).toBeNull();
    const s1 = generateRandomMusicSeed();
    const s2 = generateRandomMusicSeed();
    expect(Number.isSafeInteger(s1)).toBe(true);
    expect(Number.isSafeInteger(s2)).toBe(true);
    expect(s1).toBeGreaterThanOrEqual(0);
    expect(s1).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    expect(s1).not.toBe(s2);

    const fixedZero = parseMusicSettings({ seed: 0 });
    expect(fixedZero.seed).toBe(0);
    expect(buildMusicJobRequest("j0", fixedZero, PRIVATE_DRAFT).seed).toBe(0);

    const fixedMax = parseMusicSettings({ seed: Number.MAX_SAFE_INTEGER });
    expect(fixedMax.seed).toBe(Number.MAX_SAFE_INTEGER);
    expect(buildMusicJobRequest("jm", fixedMax, PRIVATE_DRAFT).seed).toBe(Number.MAX_SAFE_INTEGER);

    const randomReq = buildMusicJobRequest("jr", DEFAULT_MUSIC_SETTINGS, PRIVATE_DRAFT);
    expect(Number.isSafeInteger(randomReq.seed)).toBe(true);
    expect(randomReq.seed).toBeGreaterThanOrEqual(0);
  });

  it("shows the seed used in the song list metadata", () => {
    const song: MusicSongRecord = {
      id: "s-seed",
      title: "Seeded",
      filePath: "/no_backup/music/outputs/s-seed.mp3",
      format: "mp3",
      durationSeconds: 30,
      sizeBytes: 1024,
      createdAt: 1,
      updatedAt: 1,
      deviceUsed: "npu",
      modelId: "yue2-3b-q5_k_m",
      seed: 123456789,
      steps: 32,
      score: "full",
      guidance: null,
      faultCount: 0,
      styleBytes: 10,
      lyricsBytes: 20,
      abcBytes: 0,
    };
    expect(formatMusicSongMeta(song)).toContain("123456789");
  });

  it("marks transcriber models (MERT, SheetSage2) as optional only (Brief 079 Part E)", () => {
    const transcribers = MUSIC_MODELS.filter((m) => m.role === "transcriber");
    expect(transcribers.map((m) => m.id).sort()).toEqual([
      "mert-v2-fullsong-q8_0",
      "sheetsage2-q8_0",
    ]);
    for (const m of transcribers) {
      expect(m.needed).toBe("optional");
    }
  });

  it("explains npu_library as an app fault rather than user settings", () => {
    expect(t("music.error.npuLibrary").toLowerCase()).toContain("not your settings");
  });
});

describe("brief 044 §D.4: song texts storage, privacy markers, and backup exclusion", () => {
  it("opens music-texts.db in Android no_backup directory", async () => {
    await sqliteMusicSongTextStore.save("song-nb", PRIVATE_DRAFT);
    expect(mockNoBackupDir).toHaveBeenCalled();
    expect(mockOpenDbAsync).toHaveBeenCalledWith(
      MUSIC_TEXTS_DB_NAME,
      undefined,
      "/data/user/0/com.postcog.lodnarb/no_backup",
    );
    expect(await sqliteMusicSongTextStore.get("song-nb")).toEqual(PRIVATE_DRAFT);
    expect(await sqliteMusicSongTextStore.count()).toBe(1);
    await sqliteMusicSongTextStore.remove("song-nb");
  });

  it("saves texts when enabled, keeps lengths only when off, never deletes on toggle off, and deletes with song/clearAll", async () => {
    const songStore = new InMemoryMusicSongStore();
    const logs: MusicLogEntry[] = [];
    const engine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      autoStepDelayMs: 1,
    });
    configureMusicDependencies({
      engine,
      suspender: new FakeChatEngineSuspender({ hadLoadedModel: false }),
      songStore,
      songTextStore: sqliteMusicSongTextStore,
      logger: (e) => logs.push(e),
    });

    await useMusicAddonStore.getState().hydrate();
    expect(useMusicAddonStore.getState().config.settings.keepSongTexts).toBe(true);

    useMusicAddonStore.getState().updateField("style", MARKER_STYLE);
    useMusicAddonStore.getState().updateField("lyrics", MARKER_LYRICS);
    useMusicAddonStore.getState().updateField("abc", MARKER_ABC);
    useMusicAddonStore.getState().updateField("seed", 987654321);

    // Run 1: keepSongTexts ON
    const out1 = await useMusicAddonStore.getState().generate();
    expect(out1.kind).toBe("completed");
    if (out1.kind !== "completed") return;
    expect(await sqliteMusicSongTextStore.get(out1.song.id)).toEqual(PRIVATE_DRAFT);
    expect(out1.song.seed).toBe(987654321);

    // Privacy marker check: NEVER in song metadata, logs, or summaries.
    const songMetaJson = JSON.stringify(await songStore.list());
    const logsJson = JSON.stringify(logs);
    const reqSummaryJson = JSON.stringify(
      safeMusicJobSummary(buildMusicJobRequest("chk", useMusicAddonStore.getState().config.settings, PRIVATE_DRAFT)),
    );
    const sanitizedError = sanitizeMusicMessage(
      `boom ${MARKER_STYLE} ${MARKER_LYRICS} ${MARKER_ABC}`,
      PRIVATE_DRAFT,
    );
    const sanitizedFieldsJson = JSON.stringify(
      sanitizeMusicLogFields(
        { style: MARKER_STYLE, lyrics: MARKER_LYRICS, abc: MARKER_ABC, detail: MARKER_LYRICS },
        PRIVATE_DRAFT,
      ),
    );
    for (const hay of [songMetaJson, logsJson, reqSummaryJson, sanitizedError, sanitizedFieldsJson]) {
      expect(hay).not.toContain(MARKER_STYLE);
      expect(hay).not.toContain(MARKER_LYRICS);
      expect(hay).not.toContain("MARKER_ABC_7733_PRIVATE");
    }

    // Turn switch OFF: existing texts are NOT deleted!
    await useMusicAddonStore.getState().updateSetting("keepSongTexts", false);
    expect(await sqliteMusicSongTextStore.get(out1.song.id)).toEqual(PRIVATE_DRAFT);

    // Run 2 with switch OFF: new song keeps lengths only, no text saved.
    const out2 = await useMusicAddonStore.getState().generate();
    expect(out2.kind).toBe("completed");
    if (out2.kind !== "completed") return;
    expect(out2.song.styleBytes).toBeGreaterThan(0);
    expect(out2.song.lyricsBytes).toBeGreaterThan(0);
    expect(await sqliteMusicSongTextStore.get(out2.song.id)).toBeNull();

    // "Open again" fills draft and exact seed back into the store.
    useMusicAddonStore.getState().updateField("style", "changed");
    useMusicAddonStore.getState().updateField("lyrics", "changed");
    useMusicAddonStore.getState().updateField("abc", "");
    useMusicAddonStore.getState().updateField("seed", 1);
    const loadedTexts = await useMusicAddonStore.getState().openSongAgain(out1.song);
    expect(loadedTexts).toBe(true);
    expect(useMusicAddonStore.getState().draft).toEqual(PRIVATE_DRAFT);
    expect(useMusicAddonStore.getState().config.settings.seed).toBe(987654321);

    // Restore defaults restores keepSongTexts = true and seed = null (random).
    await useMusicAddonStore.getState().restoreDefaults();
    expect(useMusicAddonStore.getState().config.settings.keepSongTexts).toBe(true);
    expect(useMusicAddonStore.getState().config.settings.seed).toBeNull();

    // Deleting a song deletes its texts too.
    await useMusicAddonStore.getState().deleteSong(out1.song.id);
    expect(await sqliteMusicSongTextStore.get(out1.song.id)).toBeNull();

    // Clear all texts keeps songs intact.
    await sqliteMusicSongTextStore.save(out2.song.id, PRIVATE_DRAFT);
    const removedCount = await useMusicAddonStore.getState().deleteAllSongTexts();
    expect(removedCount).toBe(1);
    expect(await sqliteMusicSongTextStore.count()).toBe(0);
    expect((await songStore.list()).map((s) => s.id)).toEqual([out2.song.id]);
  });
});

describe("brief 044 §D.5-D.7: document picker, share/save, and native player", () => {
  it("DocumentPickerMusicFilePicker disables cache copying to stream multi-GB files", async () => {
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: "content://provider/model.gguf", name: "YuE2-3B-Q5_K_M.gguf", size: 2_622_936_832 }],
    });
    const picker = new DocumentPickerMusicFilePicker();
    const picked = await picker.pickModelFile();
    expect(mockGetDocumentAsync).toHaveBeenCalledWith({
      type: "*/*",
      multiple: false,
      copyToCacheDirectory: false,
    });
    expect(picked).toEqual({
      uri: "content://provider/model.gguf",
      name: "YuE2-3B-Q5_K_M.gguf",
      sizeBytes: 2_622_936_832,
    });

    mockGetDocumentAsync.mockResolvedValue({ canceled: true, assets: null });
    expect(await picker.pickModelFile()).toBeNull();
  });

  it("NativeMusicSharer shares and saves audio only via SystemActionsModule", async () => {
    const song: MusicSongRecord = {
      id: "s1",
      title: "Midnight Rain!",
      filePath: "/data/user/0/com.postcog.lodnarb/no_backup/music/outputs/s1.flac",
      format: "flac16",
      durationSeconds: 42,
      sizeBytes: 4096,
      createdAt: 1,
      updatedAt: 1,
      deviceUsed: "npu",
      modelId: "yue2-3b-q5_k_m",
      seed: 7,
      steps: 32,
      score: "full",
      guidance: null,
      faultCount: 0,
      styleBytes: 10,
      lyricsBytes: 20,
      abcBytes: 0,
    };
    mockShareMusicFile.mockResolvedValue({ status: "shared", uri: "content://...", mimeType: "audio/flac", fileName: "s1.flac", readPermissionGranted: true });
    mockSaveMusicFile.mockResolvedValue(true);

    const sharer = new NativeMusicSharer();
    expect(await sharer.share(song)).toEqual({ ok: true });
    expect(mockShareMusicFile).toHaveBeenCalledWith(song.filePath, "audio/flac", "Midnight Rain!");
    expect(await sharer.save(song)).toEqual({ ok: true });
    expect(mockSaveMusicFile).toHaveBeenCalledWith(song.filePath, suggestedSongFileName(song), "audio/flac");
    expect(suggestedSongFileName(song)).toBe("Midnight_Rain.flac");
  });

  it("NativeMusicAudioPlayer delegates play, pause, seek, position, and stop", async () => {
    const native = {
      play: jest.fn(async () => {}),
      pause: jest.fn(async () => {}),
      seek: jest.fn(async () => {}),
      stop: jest.fn(async () => {}),
      position: jest.fn(async () => ({ songId: "s1", playing: true, positionSeconds: 12.5, durationSeconds: 60 })),
    };
    const player = new NativeMusicAudioPlayer(native);
    const song: MusicSongRecord = {
      id: "s1",
      title: "Track",
      filePath: "/no_backup/music/outputs/s1.mp3",
      format: "mp3",
      durationSeconds: 60,
      sizeBytes: 1024,
      createdAt: 1,
      updatedAt: 1,
      deviceUsed: "npu",
      modelId: "yue2-3b-q5_k_m",
      seed: 7,
      steps: 32,
      score: "full",
      guidance: null,
      faultCount: 0,
      styleBytes: 10,
      lyricsBytes: 20,
      abcBytes: 0,
    };

    await player.play(song);
    expect(native.play).toHaveBeenCalledWith(song.filePath, "s1");
    expect(player.state()).toEqual({ songId: "s1", playing: true, positionSeconds: 12.5, durationSeconds: 60 });

    await player.seek(25);
    expect(native.seek).toHaveBeenCalledWith(25);

    await player.pause();
    expect(native.pause).toHaveBeenCalled();

    await player.stop();
    expect(native.stop).toHaveBeenCalled();
  });
});
