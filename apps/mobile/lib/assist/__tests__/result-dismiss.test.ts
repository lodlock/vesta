// The assistant result window setting: the offered choices, its 10-second default, safe
// fallback for anything stored that is not one of them, and persistence across a restart over
// a real SQLite engine.

import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";
import {
  DEFAULT_RESULT_DISMISS_SECONDS,
  RESULT_DISMISS_CHOICES,
  msUntilNextTick,
  parseResultDismissSeconds,
  secondsUntil,
} from "../result-dismiss";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

type Setting = typeof import("../result-dismiss");
type Database = typeof import("../../storage/database");

let file: ReturnType<typeof tempSqliteFile>;

/** A fresh process over the same database file. */
function boot(): { setting: Setting; db: Database } {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  /* eslint-disable @typescript-eslint/no-require-imports */
  return { setting: require("../result-dismiss"), db: require("../../storage/database") };
  /* eslint-enable @typescript-eslint/no-require-imports */
}

beforeEach(() => {
  file = tempSqliteFile();
});
afterEach(() => file.dispose());

describe("parseResultDismissSeconds", () => {
  it("offers exactly 5, 8, 10, 15, 30 and 60 seconds, defaulting to 10", () => {
    expect([...RESULT_DISMISS_CHOICES]).toEqual([5, 8, 10, 15, 30, 60]);
    expect(DEFAULT_RESULT_DISMISS_SECONDS).toBe(10);
  });

  it.each(RESULT_DISMISS_CHOICES.map((s) => [s]))("reads %i back as itself", (s) => {
    expect(parseResultDismissSeconds(String(s))).toBe(s);
  });

  it.each([[null], [undefined], [""], ["0"], ["7"], ["-5"], ["10.5"], ["1e1"], ["abc"], ["600"], [" "]])(
    "falls back to the default for %p",
    (raw) => {
      expect(parseResultDismissSeconds(raw as string | null | undefined)).toBe(10);
    },
  );
});

describe("persistence", () => {
  it("an install with no stored preference gets the 10-second default", async () => {
    const { setting } = boot();
    expect(await setting.loadResultDismissSeconds()).toBe(10);
  });

  it.each(RESULT_DISMISS_CHOICES.map((s) => [s]))("a saved %is survives an app restart", async (s) => {
    const first = boot();
    await first.setting.saveResultDismissSeconds(s);
    file.reopen();
    const again = boot();
    expect(await again.setting.loadResultDismissSeconds()).toBe(s);
  });

  it("refuses to store a value that is not offered, keeping the previous one", async () => {
    const { setting } = boot();
    await setting.saveResultDismissSeconds(30);
    await expect(setting.saveResultDismissSeconds(0)).rejects.toThrow(/Unsupported/);
    await expect(setting.saveResultDismissSeconds(7)).rejects.toThrow(/Unsupported/);
    expect(await setting.loadResultDismissSeconds()).toBe(30);
  });

  it("an invalid value already in the table reads as the default", async () => {
    const { setting, db } = boot();
    await db.setConfig(setting.RESULT_DISMISS_KEY, "0");
    expect(await setting.loadResultDismissSeconds()).toBe(10);
    await db.setConfig(setting.RESULT_DISMISS_KEY, "forever");
    expect(await setting.loadResultDismissSeconds()).toBe(10);
  });
});

describe("the countdown's arithmetic", () => {
  it("rounds the seconds left up, and never below 0", () => {
    expect(secondsUntil(10_000, 0)).toBe(10);
    expect(secondsUntil(10_000, 1)).toBe(10);
    expect(secondsUntil(10_000, 1_000)).toBe(9);
    expect(secondsUntil(10_000, 9_999)).toBe(1);
    expect(secondsUntil(10_000, 10_000)).toBe(0);
    expect(secondsUntil(10_000, 12_000)).toBe(0);
  });

  it("schedules the next update exactly when the shown number changes", () => {
    expect(msUntilNextTick(10_000, 0)).toBe(1_000);
    expect(msUntilNextTick(10_000, 500)).toBe(500);
    expect(msUntilNextTick(10_000, 9_400)).toBe(600);
    // Each update lands on a boundary where the number has just changed.
    for (const now of [0, 250, 3_700, 9_999]) {
      const next = msUntilNextTick(10_000, now)!;
      expect(secondsUntil(10_000, now + next)).toBe(secondsUntil(10_000, now) - 1);
      expect(next).toBeLessThanOrEqual(1_000);
    }
    expect(msUntilNextTick(10_000, 10_000)).toBeNull();
    expect(msUntilNextTick(10_000, 11_000)).toBeNull();
  });
});
