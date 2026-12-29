// Real SQLite test for migration 26 and sqliteMusicSongStore CRUD.

import type { SQLiteDatabase } from "expo-sqlite";
import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";

const mockHolder: { db: SQLiteDatabase | null } = { db: null };
jest.mock("expo-sqlite", () => ({
  openDatabaseAsync: jest.fn(async () => mockHolder.db),
}));

import { getDatabase } from "../../storage/database";
import { sqliteMusicSongStore } from "../songs";
import type { MusicSongRecord } from "../types";

const temp = tempSqliteFile();
mockHolder.db = expoSqliteOver(temp.raw) as unknown as SQLiteDatabase;

afterAll(() => {
  temp.dispose();
});

function makeSong(overrides: Partial<MusicSongRecord> = {}): MusicSongRecord {
  return {
    id: "song-a",
    title: "First song",
    filePath: "fake://outputs/song-a.mp3",
    format: "mp3",
    durationSeconds: 45,
    sizeBytes: 2048,
    createdAt: 1000,
    updatedAt: 1000,
    deviceUsed: "npu",
    modelId: "yue2-3b-q5_k_m",
    seed: 42,
    steps: 32,
    score: "full",
    guidance: 1.5,
    faultCount: 0,
    styleBytes: 12,
    lyricsBytes: 40,
    abcBytes: 0,
    ...overrides,
  };
}

describe("music_songs SQLite migration 26", () => {
  it("creates music_songs without raw lyrics, style, or ABC columns and supports CRUD", async () => {
    const db = await getDatabase();
    const cols = await db.getAllAsync<{ name: string }>("PRAGMA table_info(music_songs)");
    const names = cols.map((c) => c.name);
    expect(names).not.toContain("style");
    expect(names).not.toContain("lyrics");
    expect(names).not.toContain("abc");
    expect(names).toEqual(expect.arrayContaining(["id", "title", "file_path", "device_used", "style_bytes", "lyrics_bytes", "abc_bytes"]));

    await sqliteMusicSongStore.save(makeSong({ id: "s1", createdAt: 100, title: "Older" }));
    await sqliteMusicSongStore.save(makeSong({ id: "s2", createdAt: 200, title: "Newer" }));

    const listed = await sqliteMusicSongStore.list();
    expect(listed.map((s) => s.id)).toEqual(["s2", "s1"]);

    expect(await sqliteMusicSongStore.rename("s1", "   ")).toBeNull();
    const renamed = await sqliteMusicSongStore.rename("s1", "  Renamed   Song  ");
    expect(renamed?.title).toBe("Renamed Song");

    expect(await sqliteMusicSongStore.remove("s2")).toBe(true);
    expect(await sqliteMusicSongStore.remove("missing")).toBe(false);
    expect((await sqliteMusicSongStore.list()).map((s) => s.id)).toEqual(["s1"]);
  });
});
