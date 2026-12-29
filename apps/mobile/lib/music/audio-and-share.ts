// Thin interfaces for audio playback, file picking, and sharing of music outputs.
// expo-audio and expo-sharing are not installed in this build; fakes stand in until wired.

import type { MusicSongRecord } from "./types";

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
  stop(): Promise<void>;
  state(): MusicPlaybackState;
  subscribe(listener: (state: MusicPlaybackState) => void): () => void;
}

export interface MusicShareResult {
  ok: boolean;
  reason?: "unavailable" | "cancelled" | "failed";
}

export interface MusicSharer {
  readonly isFake: boolean;
  share(song: MusicSongRecord): Promise<MusicShareResult>;
}

export interface MusicPickedFile {
  uri: string;
  name: string;
  sizeBytes: number | null;
}

export interface MusicFilePicker {
  readonly isFake: boolean;
  pickModelFile(): Promise<MusicPickedFile | null>;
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
  nextResult: MusicShareResult = { ok: false, reason: "unavailable" };

  async share(song: MusicSongRecord): Promise<MusicShareResult> {
    this.sharedSongIds.push(song.id);
    return this.nextResult;
  }
}

export class FakeMusicFilePicker implements MusicFilePicker {
  readonly isFake = true;
  nextFile: MusicPickedFile | null = null;

  async pickModelFile(): Promise<MusicPickedFile | null> {
    return this.nextFile;
  }
}
