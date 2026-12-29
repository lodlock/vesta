// Bridge to LodnarbBackupModule.kt: opt-in Android cloud backup (brief 046).
// Single policy seam so future privacy levels (PRIVACY_LEVELS.md) can gate individual
// data scopes (chats, memories, settings) without changing callers.

import { NativeModules, Platform } from "react-native";

export const ANDROID_CLOUD_BACKUP_LIMIT_BYTES = 25 * 1024 * 1024;

export type BackupDataScope = "chats" | "memories" | "settings";

export interface AndroidBackupStatus {
  cloudBackupEnabled: boolean;
  lastStatus: string | null;
  lastBytes: number;
  lastAt: number;
  limitBytes: number;
  databaseBytes: number;
}

interface LodnarbBackupNative {
  getStatus(): Promise<AndroidBackupStatus>;
  setCloudBackupEnabled(enabled: boolean): Promise<boolean>;
}

function native(): LodnarbBackupNative | null {
  if (Platform.OS !== "android") return null;
  return (NativeModules.LodnarbBackup as LodnarbBackupNative | undefined) ?? null;
}

export function isAndroidBackupSupported(): boolean {
  return native() !== null;
}

export async function getAndroidBackupStatus(): Promise<AndroidBackupStatus | null> {
  const mod = native();
  if (!mod) return null;
  try {
    return await mod.getStatus();
  } catch {
    return null;
  }
}

export async function setAndroidCloudBackupEnabled(enabled: boolean): Promise<boolean> {
  const mod = native();
  if (!mod) return false;
  return mod.setCloudBackupEnabled(enabled);
}

/** Policy seam for future per-set privacy levels (PRIVACY_LEVELS.md). */
export function isScopeEligibleForCloudBackup(
  cloudBackupOptIn: boolean,
  _scope: BackupDataScope,
): boolean {
  return cloudBackupOptIn === true;
}

/** True when the database exceeds Android's 25 MB Auto Backup cloud quota. */
export function isBackupOverCloudLimit(
  status: Pick<AndroidBackupStatus, "databaseBytes" | "limitBytes" | "lastStatus">,
): boolean {
  if (status.lastStatus === "too_large") return true;
  const limit = status.limitBytes > 0 ? status.limitBytes : ANDROID_CLOUD_BACKUP_LIMIT_BYTES;
  return status.databaseBytes > limit;
}
