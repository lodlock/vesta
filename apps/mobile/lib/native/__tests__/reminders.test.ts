// Reminder delivery (brief 005): alarmClock delivery, one exact-alarm request on the
// first reminder in the foreground, never from the lock screen, and an honest reply
// when exact alarms are off. (jest.mock calls are hoisted above these imports.)

import * as Notifications from "expo-notifications";
import { scheduleReminder, EXACT_ALARM_ASKED_KEY } from "../reminders";

const mockConfig = new Map<string, string>();
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockConfig.get(k) ?? null),
  setConfig: jest.fn(async (k: string, v: string) => void mockConfig.set(k, v)),
}));

const mockAppState = { currentState: "active" as string };
jest.mock("react-native", () => ({
  Platform: { OS: "android" },
  // Read at call time: the factory runs before this file's consts are initialised.
  AppState: {
    get currentState() {
      return mockAppState.currentState;
    },
  },
}));

jest.mock("expo-notifications", () => ({
  setNotificationHandler: jest.fn(),
  setNotificationChannelAsync: jest.fn(async () => undefined),
  getPermissionsAsync: jest.fn(async () => ({ granted: true })),
  requestPermissionsAsync: jest.fn(async () => ({ granted: true })),
  getExactAlarmPermissionsAsync: jest.fn(),
  requestExactAlarmPermissionsAsync: jest.fn(),
  scheduleNotificationAsync: jest.fn(async () => "id"),
  AndroidImportance: { HIGH: 4 },
  SchedulableTriggerInputTypes: { DATE: "date" },
}));

const N = Notifications as unknown as Record<string, jest.Mock>;
const future = () => new Date(Date.now() + 3_600_000).toISOString();

beforeEach(() => {
  mockConfig.clear();
  mockAppState.currentState = "active";
  jest.clearAllMocks();
});

it("schedules with alarmClock delivery and a plain reply when exact alarms are allowed", async () => {
  N.getExactAlarmPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
  const r = await scheduleReminder("call mum", future(), { mayAskExactAlarm: true });
  expect(r).toEqual({ success: true, message: 'Reminder set: "call mum"' });
  expect(N.requestExactAlarmPermissionsAsync).not.toHaveBeenCalled();
  const arg = N.scheduleNotificationAsync.mock.calls[0][0];
  expect(arg.trigger).toMatchObject({ type: "date", delivery: "alarmClock", channelId: "reminders" });
});

it("asks once, on the first reminder, and records that it asked", async () => {
  N.getExactAlarmPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
  N.requestExactAlarmPermissionsAsync.mockResolvedValue({ granted: true });
  const first = await scheduleReminder("a", future(), { mayAskExactAlarm: true });
  expect(N.requestExactAlarmPermissionsAsync).toHaveBeenCalledTimes(1);
  expect(first.message).toBe('Reminder set: "a"');
  expect(mockConfig.get(EXACT_ALARM_ASKED_KEY)).toBe("1");

  N.requestExactAlarmPermissionsAsync.mockClear();
  const second = await scheduleReminder("b", future(), { mayAskExactAlarm: true });
  expect(N.requestExactAlarmPermissionsAsync).not.toHaveBeenCalled();
  expect(second.success).toBe(true);
  expect(second.message).toContain("may arrive a few minutes late");
});

it("still sets the reminder and says it may be late when the user declines", async () => {
  N.getExactAlarmPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
  N.requestExactAlarmPermissionsAsync.mockResolvedValue({ granted: false });
  const r = await scheduleReminder("x", future(), { mayAskExactAlarm: true });
  expect(r.success).toBe(true);
  expect(r.message).toMatch(/^Reminder set: "x"\. It may arrive a few minutes late/);
  expect(r.notice).toMatch(/^It may arrive a few minutes late/);
  expect(N.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
});

it("never asks from the lock screen or when not asked to", async () => {
  N.getExactAlarmPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
  const r = await scheduleReminder("x", future(), { mayAskExactAlarm: false });
  await scheduleReminder("y", future());
  expect(N.requestExactAlarmPermissionsAsync).not.toHaveBeenCalled();
  expect(mockConfig.has(EXACT_ALARM_ASKED_KEY)).toBe(false);
  expect(r.message).toContain("may arrive a few minutes late");
});

it("does not ask while the app is in the background", async () => {
  mockAppState.currentState = "background";
  N.getExactAlarmPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
  await scheduleReminder("x", future(), { mayAskExactAlarm: true });
  expect(N.requestExactAlarmPermissionsAsync).not.toHaveBeenCalled();
});

it("treats a failing permission check as not exact, not as an error", async () => {
  N.getExactAlarmPermissionsAsync.mockRejectedValue(new Error("boom"));
  const spy = jest.spyOn(console, "warn").mockImplementation(() => {});
  const r = await scheduleReminder("x", future(), { mayAskExactAlarm: true });
  spy.mockRestore();
  expect(r.success).toBe(true);
  expect(r.message).toContain("may arrive a few minutes late");
});
