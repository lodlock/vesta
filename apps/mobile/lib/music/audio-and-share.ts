// Audio playback (Android MediaPlayer), file picking (expo-document-picker),
// and share/save dialogs (SystemActionsModule) for generated music outputs.
// Fakes remain exported for unit tests.

import { Clipboard, Share } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import {
  lodnarbMusicPlayerNative,
  musicPlayerEventEmitter,
  MUSIC_PLAYBACK_EVENT,
  type LodnarbMusicPlayerNative,
  type NativeMusicPlaybackState,
} from "../native/music-player";
import { saveMusicFile, shareMusicFile } from "../native/system-actions";
import type { MusicOutputFormat, MusicSongRecord } from "./types";

export interface MusicPlaybackState {
  songId: string | null;
  playing: boolean;
  positionSeconds: number;
  durationSeconds: number;
}

export interface MusicAudioPlayer {
  readonly isFake: boolean;
  play(song: MusicSongRecord): Promise<void>;
  pause(): Promise<void>;
  seek(positionSeconds: number): Promise<void>;
  stop(): Promise<void>;
  state(): MusicPlaybackState;
  subscribe(listener: (state: MusicPlaybackState) => void): () => void;
}

export interface MusicShareResult {
  ok: boolean;
  reason?: "unavailable" | "cancelled" | "failed";
}

export interface MusicSaveResult {
  ok: boolean;
  reason?: "unavailable" | "cancelled" | "failed";
}

export interface MusicSharer {
  readonly isFake: boolean;
  share(song: MusicSongRecord): Promise<MusicShareResult>;
  save(song: MusicSongRecord): Promise<MusicSaveResult>;
  copyText?(title: string, text: string): Promise<boolean>;
  shareText?(title: string, text: string): Promise<MusicShareResult>;
}

export interface MusicPickedFile {
  uri: string;
  name: string;
  sizeBytes: number | null;
}

export interface MusicFilePicker {
  readonly isFake: boolean;
  pickModelFile(): Promise<MusicPickedFile | null>;
  pickAudioFile?(): Promise<MusicPickedFile | null>;
}

export function audioMimeTypeForFormat(format: MusicOutputFormat): string {
  if (format.startsWith("flac")) return "audio/flac";
  if (format.startsWith("wav")) return "audio/wav";
  return "audio/mpeg";
}

export function audioExtensionForFormat(format: MusicOutputFormat): string {
  if (format.startsWith("flac")) return "flac";
  if (format.startsWith("wav")) return "wav";
  return "mp3";
}

export function suggestedSongFileName(song: Pick<MusicSongRecord, "title" | "format">): string {
  const safeBase = song.title
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[_.-]+|[_.-]+$/g, "")
    .slice(0, 80);
  const ext = audioExtensionForFormat(song.format);
  return `${safeBase || "song"}.${ext}`;
}

export class NativeMusicAudioPlayer implements MusicAudioPlayer {
  readonly isFake = false;
  private readonly native: LodnarbMusicPlayerNative;
  private current: MusicPlaybackState = {
    songId: null,
    playing: false,
    positionSeconds: 0,
    durationSeconds: 0,
  };
  private readonly listeners = new Set<(state: MusicPlaybackState) => void>();
  private eventUnsub: (() => void) | null = null;

  constructor(native: LodnarbMusicPlayerNative) {
    this.native = native;
  }

  private update(next: NativeMusicPlaybackState): void {
    this.current = {
      songId: next.songId ?? null,
      playing: Boolean(next.playing),
      positionSeconds: Number.isFinite(next.positionSeconds) ? Math.max(0, next.positionSeconds) : 0,
      durationSeconds: Number.isFinite(next.durationSeconds) ? Math.max(0, next.durationSeconds) : 0,
    };
    const snap = { ...this.current };
    for (const l of this.listeners) l(snap);
  }

  private ensureSubscribed(): void {
    if (this.eventUnsub) return;
    const emitter = musicPlayerEventEmitter();
    if (!emitter) return;
    const sub = emitter.addListener(MUSIC_PLAYBACK_EVENT, (payload: unknown) => {
      if (payload && typeof payload === "object") {
        this.update(payload as NativeMusicPlaybackState);
      }
    });
    this.eventUnsub = () => sub.remove();
  }

  async play(song: MusicSongRecord): Promise<void> {
    this.ensureSubscribed();
    await this.native.play(song.filePath, song.id);
    const snap = await this.native.position().catch(() => null);
    if (snap) this.update(snap);
  }

  async pause(): Promise<void> {
    await this.native.pause();
    const snap = await this.native.position().catch(() => null);
    if (snap) this.update(snap);
  }

  async seek(positionSeconds: number): Promise<void> {
    const clamped = Number.isFinite(positionSeconds) ? Math.max(0, positionSeconds) : 0;
    await this.native.seek(clamped);
    const snap = await this.native.position().catch(() => null);
    if (snap) this.update(snap);
  }

  async stop(): Promise<void> {
    await this.native.stop();
    const snap = await this.native.position().catch(() => null);
    if (snap) {
      this.update(snap);
    } else {
      this.update({ songId: null, playing: false, positionSeconds: 0, durationSeconds: 0 });
    }
  }

  state(): MusicPlaybackState {
    return { ...this.current };
  }

  subscribe(listener: (state: MusicPlaybackState) => void): () => void {
    this.ensureSubscribed();
    this.listeners.add(listener);
    listener(this.state());
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.eventUnsub) {
        this.eventUnsub();
        this.eventUnsub = null;
      }
    };
  }
}

export class NativeMusicSharer implements MusicSharer {
  readonly isFake = false;

  async share(song: MusicSongRecord): Promise<MusicShareResult> {
    try {
      const mime = audioMimeTypeForFormat(song.format);
      const res = await shareMusicFile(song.filePath, mime, song.title);
      return res.status === "shared" ? { ok: true } : { ok: false, reason: "unavailable" };
    } catch {
      return { ok: false, reason: "failed" };
    }
  }

  async save(song: MusicSongRecord): Promise<MusicSaveResult> {
    try {
      const mime = audioMimeTypeForFormat(song.format);
      const fileName = suggestedSongFileName(song);
      const saved = await saveMusicFile(song.filePath, fileName, mime);
      return saved ? { ok: true } : { ok: false, reason: "cancelled" };
    } catch {
      return { ok: false, reason: "failed" };
    }
  }

  async copyText(_title: string, text: string): Promise<boolean> {
    try {
      Clipboard.setString(text);
      return true;
    } catch {
      return false;
    }
  }

  async shareText(title: string, text: string): Promise<MusicShareResult> {
    try {
      const res = await Share.share({ title, message: text });
      return res.action === Share.sharedAction ? { ok: true } : { ok: false, reason: "cancelled" };
    } catch {
      return { ok: false, reason: "failed" };
    }
  }
}

/**
 * Picks a model file using the installed `expo-document-picker` with
 * `copyToCacheDirectory: false` so multi-GB GGUF files are streamed directly
 * from the content:// URI without buffering in RAM or making a second copy.
 */
export class DocumentPickerMusicFilePicker implements MusicFilePicker {
  readonly isFake = false;

  async pickModelFile(): Promise<MusicPickedFile | null> {
    const res = await DocumentPicker.getDocumentAsync({
      type: "*/*",
      multiple: false,
      copyToCacheDirectory: false,
    });
    if (res.canceled || !res.assets || res.assets.length === 0) {
      return null;
    }
    const asset = res.assets[0];
    if (!asset?.uri) return null;
    return {
      uri: asset.uri,
      name: asset.name ?? "model.gguf",
      sizeBytes: typeof asset.size === "number" ? asset.size : null,
    };
  }

  async pickAudioFile(): Promise<MusicPickedFile | null> {
    const res = await DocumentPicker.getDocumentAsync({
      type: "audio/*",
      multiple: false,
      copyToCacheDirectory: false,
    });
    if (res.canceled || !res.assets || res.assets.length === 0) {
      return null;
    }
    const asset = res.assets[0];
    if (!asset?.uri) return null;
    return {
      uri: asset.uri,
      name: asset.name ?? "recording.wav",
      sizeBytes: typeof asset.size === "number" ? asset.size : null,
    };
  }
}

/** Deletes a picked audio file copy only when it lives inside DocumentPicker's cache directory. */
export async function deleteCachedPickedAudio(uri: string): Promise<void> {
  if (!uri || !uri.startsWith("file://")) return;
  try {
    const FS = require("expo-file-system/legacy") as {
      cacheDirectory?: string | null;
      deleteAsync?: (fileUri: string, opts?: { idempotent?: boolean }) => Promise<void>;
    };
    const cacheDir = FS?.cacheDirectory;
    if (!cacheDir || typeof FS.deleteAsync !== "function") return;
    const prefix = `${cacheDir.replace(/\/+$/, "")}/DocumentPicker/`;
    if (!uri.startsWith(prefix)) return;
    await FS.deleteAsync(uri, { idempotent: true });
  } catch {
    // Non-fatal: cache cleanup is best-effort.
  }
}

export class UnavailableMusicAudioPlayer implements MusicAudioPlayer {
  readonly isFake = false;
  private readonly empty: MusicPlaybackState = {
    songId: null,
    playing: false,
    positionSeconds: 0,
    durationSeconds: 0,
  };

  async play(): Promise<void> {
    throw new Error("Audio playback is not available in this build.");
  }

  async pause(): Promise<void> {}

  async seek(): Promise<void> {}

  async stop(): Promise<void> {}

  state(): MusicPlaybackState {
    return { ...this.empty };
  }

  subscribe(listener: (state: MusicPlaybackState) => void): () => void {
    listener(this.state());
    return () => {};
  }
}

export function createDefaultMusicAudioPlayer(): MusicAudioPlayer {
  const native = lodnarbMusicPlayerNative();
  if (native) return new NativeMusicAudioPlayer(native);
  return new UnavailableMusicAudioPlayer();
}

export function createDefaultMusicSharer(): MusicSharer {
  return new NativeMusicSharer();
}

export function createDefaultMusicFilePicker(): MusicFilePicker {
  return new DocumentPickerMusicFilePicker();
}

export class FakeMusicAudioPlayer implements MusicAudioPlayer {
  readonly isFake = true;
  private current: MusicPlaybackState = {
    songId: null,
    playing: false,
    positionSeconds: 0,
    durationSeconds: 0,
  };
  private listeners = new Set<(state: MusicPlaybackState) => void>();

  private emit(): void {
    const snap = { ...this.current };
    for (const l of this.listeners) l(snap);
  }

  async play(song: MusicSongRecord): Promise<void> {
    this.current = {
      songId: song.id,
      playing: true,
      positionSeconds: this.current.songId === song.id ? this.current.positionSeconds : 0,
      durationSeconds: song.durationSeconds,
    };
    this.emit();
  }

  async pause(): Promise<void> {
    if (!this.current.songId) return;
    this.current = { ...this.current, playing: false };
    this.emit();
  }

  async seek(positionSeconds: number): Promise<void> {
    if (!this.current.songId) return;
    const clamped = Math.max(0, Math.min(this.current.durationSeconds, positionSeconds));
    this.current = { ...this.current, positionSeconds: clamped };
    this.emit();
  }

  async stop(): Promise<void> {
    this.current = { songId: null, playing: false, positionSeconds: 0, durationSeconds: 0 };
    this.emit();
  }

  state(): MusicPlaybackState {
    return { ...this.current };
  }

  subscribe(listener: (state: MusicPlaybackState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state());
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export class FakeMusicSharer implements MusicSharer {
  readonly isFake = true;
  readonly sharedSongIds: string[] = [];
  readonly savedSongIds: string[] = [];
  readonly copiedTexts: Array<{ title: string; text: string }> = [];
  readonly sharedTexts: Array<{ title: string; text: string }> = [];
  nextResult: MusicShareResult = { ok: false, reason: "unavailable" };
  nextSaveResult: MusicSaveResult = { ok: false, reason: "unavailable" };

  async share(song: MusicSongRecord): Promise<MusicShareResult> {
    this.sharedSongIds.push(song.id);
    return this.nextResult;
  }

  async save(song: MusicSongRecord): Promise<MusicSaveResult> {
    this.savedSongIds.push(song.id);
    return this.nextSaveResult;
  }

  async copyText(title: string, text: string): Promise<boolean> {
    this.copiedTexts.push({ title, text });
    return true;
  }

  async shareText(title: string, text: string): Promise<MusicShareResult> {
    this.sharedTexts.push({ title, text });
    return { ok: true };
  }
}

export class FakeMusicFilePicker implements MusicFilePicker {
  readonly isFake = true;
  nextFile: MusicPickedFile | null = null;
  nextAudioFile: MusicPickedFile | null = null;

  async pickModelFile(): Promise<MusicPickedFile | null> {
    return this.nextFile;
  }

  async pickAudioFile(): Promise<MusicPickedFile | null> {
    return this.nextAudioFile;
  }
}
