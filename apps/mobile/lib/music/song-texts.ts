// On-device-only storage for song texts (style, lyrics, ABC).
//
// Stored in its own SQLite database inside Android's `no_backup` directory
// (same convention as `lib/bug-reports/store.ts`), separate from `lodnarb.db`
// and from the `music_songs` metadata table:
//   1. Lists, diagnostics, and bug reports never read these rows by accident.
//   2. Android Auto Backup and phone-to-phone transfer leave `noBackupFilesDir`
//      out entirely, whereas `lodnarb.db` is backed up whole when allowBackup=true.
//
// Never log style, lyrics, or ABC from this module.

import * as SQLite from "expo-sqlite";
import { noBackupDirectory } from "../native/bug-reports";
import type { MusicSongTexts } from "./types";

export const MUSIC_TEXTS_DB_NAME = "music-texts.db";

export const MUSIC_TEXTS_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS music_song_texts (
     song_id TEXT PRIMARY KEY,
     style TEXT NOT NULL,
     lyrics TEXT NOT NULL,
     abc TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   );`,
];

export interface MusicSongTextStore {
  get(songId: string): Promise<MusicSongTexts | null>;
  save(songId: string, texts: MusicSongTexts): Promise<void>;
  remove(songId: string): Promise<boolean>;
  /** Deletes all kept song texts; returns how many rows were removed. */
  clearAll(): Promise<number>;
  count(): Promise<number>;
}

let textsDb: SQLite.SQLiteDatabase | null = null;
let textsDbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

async function getTextsDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (textsDb) return textsDb;
  if (textsDbPromise) return textsDbPromise;
  textsDbPromise = (async () => {
    const database = await SQLite.openDatabaseAsync(
      MUSIC_TEXTS_DB_NAME,
      undefined,
      noBackupDirectory(),
    );
    const row = await database.getFirstAsync<{ user_version: number }>("PRAGMA user_version");
    let version = row?.user_version ?? 0;
    for (; version < MUSIC_TEXTS_MIGRATIONS.length; version++) {
      const sql = MUSIC_TEXTS_MIGRATIONS[version];
      const next = version + 1;
      await database.withTransactionAsync(async () => {
        await database.execAsync(sql);
        await database.execAsync(`PRAGMA user_version = ${next}`);
      });
    }
    textsDb = database;
    return database;
  })();
  try {
    return await textsDbPromise;
  } catch (err) {
    textsDbPromise = null;
    throw err;
  }
}

export function __resetMusicTextsDbForTests(): void {
  textsDb = null;
  textsDbPromise = null;
}

export const sqliteMusicSongTextStore: MusicSongTextStore = {
  async get(songId: string): Promise<MusicSongTexts | null> {
    const db = await getTextsDatabase();
    const row = await db.getFirstAsync<{ style: string; lyrics: string; abc: string }>(
      `SELECT style, lyrics, abc FROM music_song_texts WHERE song_id = ?`,
      songId,
    );
    return row ? { style: row.style, lyrics: row.lyrics, abc: row.abc } : null;
  },

  async save(songId: string, texts: MusicSongTexts): Promise<void> {
    const db = await getTextsDatabase();
    await db.runAsync(
      `INSERT INTO music_song_texts (song_id, style, lyrics, abc, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(song_id) DO UPDATE SET
         style = excluded.style,
         lyrics = excluded.lyrics,
         abc = excluded.abc,
         updated_at = excluded.updated_at`,
      songId,
      texts.style,
      texts.lyrics,
      texts.abc,
      Date.now(),
    );
  },

  async remove(songId: string): Promise<boolean> {
    const db = await getTextsDatabase();
    const res = await db.runAsync(`DELETE FROM music_song_texts WHERE song_id = ?`, songId);
    return res.changes > 0;
  },

  async clearAll(): Promise<number> {
    const db = await getTextsDatabase();
    const res = await db.runAsync(`DELETE FROM music_song_texts`);
    return res.changes;
  },

  async count(): Promise<number> {
    const db = await getTextsDatabase();
    const row = await db.getFirstAsync<{ n: number }>(
      `SELECT COUNT(*) AS n FROM music_song_texts`,
    );
    return row?.n ?? 0;
  },
};

export class InMemoryMusicSongTextStore implements MusicSongTextStore {
  private readonly items = new Map<string, MusicSongTexts>();

  async get(songId: string): Promise<MusicSongTexts | null> {
    const hit = this.items.get(songId);
    return hit ? { ...hit } : null;
  }

  async save(songId: string, texts: MusicSongTexts): Promise<void> {
    this.items.set(songId, { style: texts.style, lyrics: texts.lyrics, abc: texts.abc });
  }

  async remove(songId: string): Promise<boolean> {
    return this.items.delete(songId);
  }

  async clearAll(): Promise<number> {
    const n = this.items.size;
    this.items.clear();
    return n;
  }

  async count(): Promise<number> {
    return this.items.size;
  }
}
