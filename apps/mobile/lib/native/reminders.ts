// Reminders via expo-notifications — schedules a real local notification that
// fires at the requested time, fully offline (Android AlarmManager under the
// hood). This replaces the old calendar-insert approach, which did not reliably
// alert. No native code needed; POST_NOTIFICATIONS is already declared.
//
// Timing (brief 005, reminders arrived minutes late): a plain DATE trigger is an
// inexact alarm that Android and OEM battery policies may defer. Reminders are
// therefore scheduled with `delivery: 'alarmClock'` (AlarmManager.setAlarmClock,
// which the system never adjusts). That needs the exact-alarm permission
// (SCHEDULE_EXACT_ALARM, declared in app.json), which Android 14+ denies by
// default to a new install. LODNARB asks once, when the first reminder is set
// and only while the app itself is in front, never from the lock screen. Without
// the permission expo-notifications falls back to inexact delivery, and the
// reply says so instead of pretending the reminder will be on time.
//
// Reminders scheduled by an older build are left as they are: they keep their
// original (inexact) delivery until they fire.

import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";
import type { ToolCallResult } from "../orchestrator/types";
import { getConfig, setConfig } from "../storage/database";
import { t } from "../strings";

/** Config key: the exact-alarm question was already put to the user once. */
export const EXACT_ALARM_ASKED_KEY = "reminders.exact_alarm_asked";

const CHANNEL_ID = "reminders";
let configured = false;

async function ensureConfigured(): Promise<void> {
  if (configured) return;
  // Show reminders even when the app is foregrounded.
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
      name: "Reminders",
      importance: Notifications.AndroidImportance.HIGH,
    });
  }
  configured = true;
}

async function ensurePermission(): Promise<boolean> {
  const current = await Notifications.getPermissionsAsync();
  if (current.granted) return true;
  const requested = await Notifications.requestPermissionsAsync();
  return requested.granted;
}

/**
 * Whether reminders can be delivered on time. Asks the user (opens the system
 * "Alarms & reminders" screen) only when `mayAsk` is set, the question was never
 * asked before and the app is in the foreground. Any failure reads as "not exact":
 * the reminder is still set, and the reply is honest about its timing.
 */
async function ensureExactAlarms(mayAsk: boolean): Promise<boolean> {
  if (Platform.OS !== "android") return true;
  try {
    const current = await Notifications.getExactAlarmPermissionsAsync();
    if (current.granted) return true;
    if (!mayAsk || !current.canAskAgain || AppState.currentState !== "active") return false;
    if ((await getConfig(EXACT_ALARM_ASKED_KEY)) === "1") return false;
    await setConfig(EXACT_ALARM_ASKED_KEY, "1");
    const requested = await Notifications.requestExactAlarmPermissionsAsync();
    return requested.granted;
  } catch (err) {
    console.warn("[Reminders] exact-alarm check failed:", err);
    return false;
  }
}

export interface ScheduleReminderOptions {
  /**
   * May this call open the system exact-alarm screen? False on a lock-screen
   * turn: nothing opens over the keyguard.
   */
  mayAskExactAlarm?: boolean;
}

export async function scheduleReminder(
  text: string,
  datetime: string,
  options: ScheduleReminderOptions = {},
): Promise<ToolCallResult> {
  const when = new Date(datetime);
  if (isNaN(when.getTime())) {
    return {
      success: false,
      message: "Invalid reminder time",
      error: `Could not parse datetime "${datetime}"`,
      errorCode: "invalid_parameters",
    };
  }
  // Allow a small grace window for "now"-ish times; reject genuine past times.
  if (when.getTime() <= Date.now() + 1000) {
    return {
      success: false,
      message: "That time has already passed",
      error: "Reminder time must be in the future",
      errorCode: "time_in_past",
    };
  }

  try {
    await ensureConfigured();
    if (!(await ensurePermission())) {
      return {
        success: false,
        message: "Notifications are turned off",
        error: "Enable notifications to use reminders.",
        errorCode: "permission_denied",
      };
    }
    const exact = await ensureExactAlarms(options.mayAskExactAlarm === true);
    await Notifications.scheduleNotificationAsync({
      content: { title: "LODNARB reminder", body: text, sound: true },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: when,
        channelId: CHANNEL_ID,
        // Falls back to inexact delivery by itself when the permission is missing.
        delivery: "alarmClock",
      },
    });
    if (exact) return { success: true, message: `Reminder set: "${text}"` };
    // In `message` for surfaces that show it as it is (the lock screen), and as a
    // `notice` for the chat, which words a reminder from its own arguments and so
    // never showed the warning (found on build 1223).
    const notice = t("reminders.notExact");
    return { success: true, message: `Reminder set: "${text}". ${notice}`, notice };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, message: "Failed to set reminder", error: message, errorCode: "action_failed" };
  }
}
