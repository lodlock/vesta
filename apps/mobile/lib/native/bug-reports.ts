// Bridge to LodnarbBugReportModule.kt: what a bug report needs from Android. Nothing here sends
// anything.

import { NativeModules } from "react-native";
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

interface Native {
  noBackupDir?: string;
  phoneState(): Promise<PhoneState>;
  /** Null below Android 11, which keeps no record. */
  appExits(max: number): Promise<AppExit[] | null>;
  copySensitive(label: string, text: string): Promise<void>;
  /** Opens Android's file picker. False: closed without choosing a place. */
  saveText(fileName: string, mimeType: string, text: string): Promise<boolean>;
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
export const appExits = async (max: number) => (await native()?.appExits(max)) ?? null;
export const copySensitive = (label: string, text: string) => required().copySensitive(label, text);
export const saveText = (name: string, mime: string, text: string) => required().saveText(name, mime, text);
