// Thin JS wrapper for LodnarbMusicPlayerModule.kt (Android MediaPlayer + audio focus).

import { NativeEventEmitter, NativeModules, Platform } from "react-native";

export interface NativeMusicPlaybackState {
  songId: string | null;
  playing: boolean;
  positionSeconds: number;
  durationSeconds: number;
}

export interface LodnarbMusicPlayerNative {
  play(path: string, songId: string): Promise<void>;
  pause(): Promise<void>;
  seek(positionSeconds: number): Promise<void>;
  position(): Promise<NativeMusicPlaybackState>;
  stop(): Promise<void>;
  addListener?(eventName: string): void;
  removeListeners?(count: number): void;
}

export const MUSIC_PLAYBACK_EVENT = "LodnarbMusicPlayback";

export function lodnarbMusicPlayerNative(): LodnarbMusicPlayerNative | null {
  if (Platform.OS !== "android") return null;
  return (NativeModules.LodnarbMusicPlayer as LodnarbMusicPlayerNative | undefined) ?? null;
}

export function musicPlayerEventEmitter(): NativeEventEmitter | null {
  const mod = lodnarbMusicPlayerNative();
  if (!mod) return null;
  return new NativeEventEmitter(mod as unknown as ConstructorParameters<typeof NativeEventEmitter>[0]);
}
