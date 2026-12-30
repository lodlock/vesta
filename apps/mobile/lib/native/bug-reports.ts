// Bridge to LodnarbBugReportModule.kt: what a bug report needs from Android. Nothing here sends
// anything.

import { NativeEventEmitter, NativeModules } from "react-native";
import * as FileSystem from "expo-file-system/legacy";

export interface PhoneState {
  androidVersion: string;
  sdk: number;
  abi: string | null;
  freeStorageMb: number | null;
  totalStorageMb: number | null;
  /** Android's own names; null below Android 10. */
  heat: string | null;
  batteryPercent: number | null;
  charging: boolean | null;
  powerSave: boolean | null;
}

/** One entry of Android's record of why this app's process ended. */
export interface AppExit {
  at: number;
  reason: string;
  status: number;
  /** Android's importance of the process at the end; 100 is "on screen". */
  importance: number;
  memoryMb: number | null;
  description: string | null;
}

/** For the overlay with live figures. Null: this phone does not tell an app. */
export interface LiveState {
  heat: string | null;
  /** 1.0 is where Android slows the phone down strongly. */
  headroom: number | null;
  batteryC: number | null;
  batteryPercent: number | null;
  /** As the phone reports it; whether charging counts as plus differs between makers. */
  batteryMa: number | null;
  freeMemoryMb: number | null;
  appMemoryMb: number | null;
  /** Processor time the app has used so far, over all cores. */
  appCpuMs: number;
  cores: number;
  gpuPct: number | null;
  freeStorageMb: number | null;
}

export interface MemoryState {
  /** What Android can still hand out, without closing anything. */
  availableMb: number;
  /** Below this Android itself calls memory low. */
  thresholdMb: number;
}

interface Native {
  noBackupDir?: string;
  phoneState(): Promise<PhoneState>;
  liveState?(): Promise<LiveState>;
  memoryState?(delayMs: number): Promise<MemoryState | null>;
  /** Null below Android 11, which keeps no record. */
  appExits(max: number): Promise<AppExit[] | null>;
  copySensitive(label: string, text: string): Promise<void>;
  /** Opens Android's file picker. False: closed without choosing a place. */
  saveText(fileName: string, mimeType: string, text: string): Promise<boolean>;
  setShakeReport?(enabled: boolean, sensitivity: string): void;
  setShakePromptOpen?(open: boolean): void;
}

const native = (): Native | undefined => NativeModules.LodnarbBugReport as Native | undefined;

function required(): Native {
  const module = native();
  if (!module) throw new Error("This build has no bug report module.");
  return module;
}

/**
 * Android's folder for files that its backup and its phone-to-phone copy leave out. Without the
 * module it is named by its fixed place beside the app's files folder.
 */
export function noBackupDirectory(): string {
  const dir = native()?.noBackupDir ??
    FileSystem.documentDirectory?.replace(/^file:\/\//, "").replace(/\/files\/?$/, "/no_backup");
  if (!dir || !/\/no_backup\/?$/.test(dir)) throw new Error("The folder for bug reports is not known.");
  return dir;
}

export const phoneState = () => required().phoneState();
/** Null in a build without it. */
export const liveState = async (): Promise<LiveState | null> => (await native()?.liveState?.()) ?? null;
/** Looks after this time, also while the app is in the background. Null: a build or phone without it. */
export const memoryState = async (delayMs: number): Promise<MemoryState | null> => (await native()?.memoryState?.(delayMs)) ?? null;
export const appExits = async (max: number) => (await native()?.appExits(max)) ?? null;
export const copySensitive = (label: string, text: string) => required().copySensitive(label, text);
export const saveText = (name: string, mime: string, text: string) => required().saveText(name, mime, text);
export const setShakeReport = (enabled: boolean, sensitivity: string): void => {
  native()?.setShakeReport?.(enabled, sensitivity);
};
export const setShakePromptOpen = (open: boolean): void => {
  native()?.setShakePromptOpen?.(open);
};
export function subscribeShakeReport(listener: () => void): () => void {
  const mod = native();
  if (!mod?.setShakeReport) return () => {};
  const emitter = new NativeEventEmitter(mod as never);
  const sub = emitter.addListener("lodnarbShakeReport", listener);
  return () => sub.remove();
}
