// System Actions — TypeScript bridge to native Android modules.
// Each function calls a Kotlin native module via NativeModules/expo-modules.
// The native side fires Android Intents (SET_ALARM, INSERT calendar event, etc.)

import { NativeModules, Platform, Linking } from "react-native";
import type { ToolCallResult } from "../orchestrator/types";

const { SystemActionsModule } = NativeModules;

const isAvailable =
  Platform.OS === "android" && !!SystemActionsModule;

function ensureAvailable(): void {
  if (!isAvailable) {
    throw new Error(
      "System actions require Android with the native module loaded",
    );
  }
}

export async function setAlarm(
  time: string,
  date?: string,
  label?: string,
): Promise<ToolCallResult> {
  ensureAvailable();

  const [hours, minutes] = time.split(":").map(Number);
  if (isNaN(hours) || isNaN(minutes)) {
    return { success: false, message: "Invalid time format", error: `Expected HH:MM, got "${time}"` };
  }
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return { success: false, message: "Time out of range", error: `Hours must be 0-23, minutes 0-59, got ${hours}:${minutes}` };
  }

  try {
    // NOTE: Android's AlarmClock.ACTION_SET_ALARM ignores the date parameter.
    // Alarms are always set for the next occurrence of the given time.
    await SystemActionsModule.setAlarm(hours, minutes, label || "", date || "");
    // Be honest about the date limitation: telling the user the alarm is set
    // for tomorrow when Android actually arms the next 07:30 (likely today)
    // is a trust-breaking lie for an alarm app.
    if (date) {
      return {
        success: true,
        message:
          `Alarm set for ${time} (Android arms the next occurrence of this time, not ${date}).`,
      };
    }
    return { success: true, message: `Alarm set for ${time}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, message: "Failed to set alarm", error: msg, errorCode: "action_failed" };
  }
}

// Spoken timers are often sub-minute ("thirty seconds"), which arrives here as
// a fraction of a minute — "0.5 minutes" is not something to say back to a user.
function describeSeconds(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  const parts: string[] = [];
  if (m) parts.push(`${m} ${m === 1 ? "minute" : "minutes"}`);
  if (s) parts.push(`${s} ${s === 1 ? "second" : "seconds"}`);
  return parts.join(" ");
}

export async function setTimer(
  minutes: number,
  label?: string,
): Promise<ToolCallResult> {
  ensureAvailable();

  if (!Number.isFinite(minutes) || minutes <= 0) {
    return {
      success: false,
      message: "Invalid timer duration",
      error: `Minutes must be greater than 0, got ${minutes}`,
    };
  }

  const seconds = Math.round(minutes * 60);
  if (seconds < 1) {
    return {
      success: false,
      message: "Invalid timer duration",
      error: `Timer must be at least 1 second, got ${minutes} minutes`,
    };
  }

  try {
    await SystemActionsModule.setTimer(seconds, label || "");
    return {
      success: true,
      message: `Timer set for ${describeSeconds(seconds)}${label ? ` (${label})` : ""}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, message: "Failed to set timer", error: msg, errorCode: "action_failed" };
  }
}

// Opens turn-by-turn navigation in the maps app. Uses the standard
// `google.navigation:` intent, falling back to a generic `geo:` search when
// no navigation-capable app is registered. Built on RN Linking — no native
// module or special permission required.
export async function navigateTo(destination: string): Promise<ToolCallResult> {
  const dest = destination?.trim();
  if (!dest) {
    return {
      success: false,
      message: "Missing destination",
      error: "destination is empty",
    };
  }

  const navUrl = `google.navigation:q=${encodeURIComponent(dest)}`;
  const geoUrl = `geo:0,0?q=${encodeURIComponent(dest)}`;
  try {
    if (await Linking.canOpenURL(navUrl)) {
      await Linking.openURL(navUrl);
    } else {
      await Linking.openURL(geoUrl);
    }
    return { success: true, message: `Navigating to ${dest}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, message: "Failed to start navigation", error: msg };
  }
}

export async function createEvent(
  title: string,
  start: string,
  end?: string,
  location?: string,
): Promise<ToolCallResult> {
  ensureAvailable();

  try {
    await SystemActionsModule.createCalendarEvent(
      title,
      start,
      end || "",
      location || "",
    );
    // ACTION_INSERT opens the calendar EDITOR; the user can still cancel there.
    // Don't claim the event is created until they save — record that the editor
    // was opened so a canceled insert isn't logged as a success.
    return {
      success: true,
      message: `Calendar editor opened for "${title}" — confirm to save.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, message: "Failed to create event", error: msg, errorCode: "action_failed" };
  }
}

export interface NativeDeviceInfo {
  /** Local capability scope only; never uploaded or rendered in diagnostics. */
  evidenceDeviceId?: string | null;
  totalMemMb: number;
  availMemMb: number;
  lowRam: boolean;
  model: string | null;
  manufacturer: string | null;
  // Chipset id ("SM8850"), or null below API 31. An NPU artifact is compiled
  // for a specific one of these.
  soc?: string | null;
  /** Android's own build number. A system update changes it, and brings new graphics drivers. */
  systemBuild?: string | null;
}

// Returns device RAM + model, or null when the native module isn't available
// (iOS / Expo Go). Callers must treat null as "unknown" and not hard-gate.
export async function getDeviceInfo(): Promise<NativeDeviceInfo | null> {
  if (!isAvailable || typeof SystemActionsModule.getDeviceInfo !== "function") {
    return null;
  }
  try {
    return (await SystemActionsModule.getDeviceInfo()) as NativeDeviceInfo;
  } catch {
    return null;
  }
}

/** Each value is null when the phone does not say. */
export interface NativeComputeHardware {
  /** As the graphics driver names it, for example "Adreno (TM) 750". */
  gpu: string | null;
  driver: string | null;
  dotprod: boolean | null;
  i8mm: boolean | null;
}

/** Null without the native module, and when the question failed. */
export async function getComputeHardware(): Promise<NativeComputeHardware | null> {
  if (!isAvailable || typeof SystemActionsModule.getComputeHardware !== "function") return null;
  try {
    return (await SystemActionsModule.getComputeHardware()) as NativeComputeHardware;
  } catch (err) {
    console.warn("[compute] graphics hardware not read:", err);
    return null;
  }
}

// NOTE: reminders are now scheduled as real local notifications via
// lib/native/reminders.ts (offline, reliably alerting). The old native
// calendar-insert path was removed because ACTION_INSERT did not honor the
// reminder alarm.

// ── Sharing a file ─────────────────────────────────────────────────────
// How the full diagnostics report leaves the device. A content:// URI rather
// than a clipboard string: `Clipboard.setString` is a Binder call with a ~1 MB
// shared buffer, and a report that outgrew it took the process down. See
// lib/diagnostics/deliver.ts for the caller and the file it writes.

export interface ShareFileResult {
  /**
   * What happened. "shared" means the chooser opened — not that the user
   * picked anything, which Android does not report back.
   */
  status: "shared" | "no-activity" | "no-handler";
  /** The content:// URI handed to the chooser. Never a filesystem path. */
  uri: string;
  mimeType: string;
  fileName: string;
  /** Whether FLAG_GRANT_READ_URI_PERMISSION was set on the intent. */
  readPermissionGranted: boolean;
}

/**
 * Opens the Android share sheet for a file in the app's own cache.
 *
 * Throws on a real failure — a missing file, a path the provider will not
 * serve, no foreground Activity — so a caller can report it rather than
 * claiming a share that never happened. The native side refuses any path
 * outside the app cache; this is not a general file-sharing bridge.
 */
export async function shareFile(
  path: string,
  mimeType: string,
  title: string,
): Promise<ShareFileResult> {
  if (!isAvailable || typeof SystemActionsModule.shareFile !== "function") {
    throw new Error("Sharing is not available in this build");
  }
  return (await SystemActionsModule.shareFile(
    path,
    mimeType,
    title,
  )) as ShareFileResult;
}

/**
 * Shares a single generated song (audio only) from `noBackupFilesDir/music/outputs/`
 * via a one-file FileProvider read grant.
 */
export async function shareMusicFile(
  path: string,
  mimeType: string,
  title: string,
): Promise<ShareFileResult> {
  if (!isAvailable || typeof SystemActionsModule.shareMusicFile !== "function") {
    throw new Error("Sharing is not available in this build");
  }
  return (await SystemActionsModule.shareMusicFile(
    path,
    mimeType,
    title,
  )) as ShareFileResult;
}

/**
 * Opens Android's Save dialog and streams a generated song's audio bytes to the
 * chosen location. Resolves `true` if saved, `false` if the user cancelled.
 */
export async function saveMusicFile(
  path: string,
  fileName: string,
  mimeType: string,
): Promise<boolean> {
  if (!isAvailable || typeof SystemActionsModule.saveMusicFile !== "function") {
    throw new Error("Saving is not available in this build");
  }
  return Boolean(await SystemActionsModule.saveMusicFile(path, fileName, mimeType));
}
