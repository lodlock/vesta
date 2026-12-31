// Song library persistence for the official Music add-on.
// Stores non-sensitive metadata only (no raw style, lyrics, or ABC).

import { getDatabase } from "../storage/database";
import { MUSIC_LIMITS, type MusicBackboneId, type MusicOutputFormat, type MusicScoreMode, type MusicSongRecord } from "./types";

export interface MusicSongStore {
  list(): Promise<MusicSongRecord[]>;
  save(song: MusicSongRecord): Promise<void>;
  rename(id: string, title: string): Promise<MusicSongRecord | null>;
  remove(id: string): Promise<boolean>;
}

export function normalizeSongTitle(raw: string): string | null {
  const cleaned = raw.trim().replace(/\s+/g, " ");
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, MUSIC_LIMITS.titleMaxLength);
}

/** Extracts YuE2's `outputs/<libraryId>` folder name from a song path, falling back to `song.id`. */
export function extractSongLibraryId(song: Pick<MusicSongRecord, "id" | "filePath">): string {
  const norm = song.filePath.replace(/\\/g, "/");
  const m = /\/music\/outputs\/([^/]+)\/[^/]+$/i.exec(norm);
  if (m && m[1] && m[1] !== ".." && m[1] !== ".") {
    return m[1];
  }
  return song.id;
}

/** The name a new song gets: the phone's own date and time (#179). */
export function defaultSongTitle(createdAt: number): string {
  const d = new Date(createdAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `Song ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface SongRow {
  id: string;
  title: string;
  file_path: string;
  format: string;
  duration_seconds: number;
  size_bytes: number;
  created_at: number;
  updated_at: number;
  device_used: string | null;
  model_id: string;
  seed: number;
  steps: number;
  score: string;
  guidance: number | null;
  fault_count: number;
  style_bytes: number;
  lyrics_bytes: number;
  abc_bytes: number;
}

function rowToSong(row: SongRow): MusicSongRecord {
  return {
    id: row.id,
    title: row.title,
    filePath: row.file_path,
    format: row.format as MusicOutputFormat,
    durationSeconds: row.duration_seconds,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deviceUsed: row.device_used === "npu" || row.device_used === "cpu" ? row.device_used : null,
    modelId: row.model_id as MusicBackboneId,
    seed: row.seed,
    steps: row.steps,
    score: row.score as MusicScoreMode,
    guidance: row.guidance,
    faultCount: row.fault_count,
    styleBytes: row.style_bytes,
    lyricsBytes: row.lyrics_bytes,
    abcBytes: row.abc_bytes,
  };
}

export const sqliteMusicSongStore: MusicSongStore = {
  async list(): Promise<MusicSongRecord[]> {
    const db = await getDatabase();
    const rows = await db.getAllAsync<SongRow>(
      `SELECT id, title, file_path, format, duration_seconds, size_bytes, created_at, updated_at,
              device_used, model_id, seed, steps, score, guidance, fault_count,
              style_bytes, lyrics_bytes, abc_bytes
       FROM music_songs
       ORDER BY created_at DESC`,
    );
    return rows.map(rowToSong);
  },

  async save(song: MusicSongRecord): Promise<void> {
    const db = await getDatabase();
    await db.runAsync(
      `INSERT INTO music_songs (
        id, title, file_path, format, duration_seconds, size_bytes, created_at, updated_at,
        device_used, model_id, seed, steps, score, guidance, fault_count,
        style_bytes, lyrics_bytes, abc_bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        file_path = excluded.file_path,
        format = excluded.format,
        duration_seconds = excluded.duration_seconds,
        size_bytes = excluded.size_bytes,
        updated_at = excluded.updated_at,
        device_used = excluded.device_used,
        fault_count = excluded.fault_count`,
      song.id,
      song.title,
      song.filePath,
      song.format,
      song.durationSeconds,
      song.sizeBytes,
      song.createdAt,
      song.updatedAt,
      song.deviceUsed,
      song.modelId,
      song.seed,
      song.steps,
      song.score,
      song.guidance,
      song.faultCount,
      song.styleBytes,
      song.lyricsBytes,
      song.abcBytes,
    );
  },

  async rename(id: string, title: string): Promise<MusicSongRecord | null> {
    const normalized = normalizeSongTitle(title);
    if (!normalized) return null;
    const db = await getDatabase();
    const now = Date.now();
    const res = await db.runAsync(
      `UPDATE music_songs SET title = ?, updated_at = ? WHERE id = ?`,
      normalized,
      now,
      id,
    );
    if (res.changes === 0) return null;
    const row = await db.getFirstAsync<SongRow>(
      `SELECT id, title, file_path, format, duration_seconds, size_bytes, created_at, updated_at,
              device_used, model_id, seed, steps, score, guidance, fault_count,
              style_bytes, lyrics_bytes, abc_bytes
       FROM music_songs WHERE id = ?`,
      id,
    );
    return row ? rowToSong(row) : null;
  },

  async remove(id: string): Promise<boolean> {
    const db = await getDatabase();
    const res = await db.runAsync(`DELETE FROM music_songs WHERE id = ?`, id);
    return res.changes > 0;
  },
};

export class InMemoryMusicSongStore implements MusicSongStore {
  private readonly items = new Map<string, MusicSongRecord>();

  async list(): Promise<MusicSongRecord[]> {
    return Array.from(this.items.values())
      .map((s) => ({ ...s }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async save(song: MusicSongRecord): Promise<void> {
    this.items.set(song.id, { ...song });
  }

  async rename(id: string, title: string): Promise<MusicSongRecord | null> {
    const normalized = normalizeSongTitle(title);
    if (!normalized) return null;
    const existing = this.items.get(id);
    if (!existing) return null;
    const updated: MusicSongRecord = { ...existing, title: normalized, updatedAt: Date.now() };
    this.items.set(id, updated);
    return { ...updated };
  }

  async remove(id: string): Promise<boolean> {
    return this.items.delete(id);
  }
}
