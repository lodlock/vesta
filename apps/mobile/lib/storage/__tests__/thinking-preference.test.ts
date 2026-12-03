// Storing the user's reasoning choice, and reading it back the same way twice.
//
// Driven against a small fake of the expo-sqlite surface the store uses — a
// real engine is not available in CI (see migrations.test.ts). The fake
// executes the UPDATE against its own row and answers the SELECT from it, so
// what is asserted is the behaviour the SQL describes.
//
// The claims worth pinning here are about NULL, which this column uses as a
// value rather than as a missing one:
//
//   • clearing the choice stores NULL, which the reader turns back into "the
//     model's own default" — not into a remembered "off";
//   • a value nothing recognises reads as no preference, in the store and in
//     the registry's row mapping alike, because the two share one parser;
//   • a row that is not there, and a database that will not answer, are both
//     "nothing has been chosen" rather than an error a turn has to handle.

import {
  readThinkingPreference,
  writeThinkingPreference,
} from "../thinking-preference-store";
import { parseThinkingPreference } from "../../models/thinking-capability";

const mockRows: Record<string, string | null> = {};
let mockFailNext = false;

const mockDb = {
  async getFirstAsync<T>(sql: string, ...params: unknown[]): Promise<T | null> {
    if (mockFailNext) throw new Error("database is locked");
    expect(sql).toMatch(/SELECT thinking_preference FROM models WHERE id = \?/);
    const id = String(params[0]);
    return id in mockRows ? ({ thinking_preference: mockRows[id] } as unknown as T) : null;
  },
  async runAsync(sql: string, ...params: unknown[]): Promise<void> {
    if (mockFailNext) throw new Error("database is locked");
    expect(sql).toMatch(/UPDATE models SET thinking_preference = \? WHERE id = \?/);
    const [value, id] = params as [string | null, string];
    // Only an existing row is updated, exactly as SQL would.
    if (String(id) in mockRows) mockRows[String(id)] = value;
  },
};

jest.mock("../database", () => ({ getDatabase: jest.fn(async () => mockDb) }));

beforeEach(() => {
  for (const key of Object.keys(mockRows)) delete mockRows[key];
  mockRows["m1"] = null;
  mockRows["m2"] = null;
  mockFailNext = false;
});

it("round-trips a choice, and only for the row it names", async () => {
  await writeThinkingPreference("m1", "off");
  expect(await readThinkingPreference("m1")).toBe("off");
  // The other installed model is untouched: the WHERE clause is asserted
  // against a store holding more than one row, because a single-row fake
  // proves nothing about it.
  expect(await readThinkingPreference("m2")).toBeNull();

  await writeThinkingPreference("m1", "on");
  expect(await readThinkingPreference("m1")).toBe("on");
});

it("clears back to the model's own default rather than to a remembered value", async () => {
  await writeThinkingPreference("m1", "off");
  await writeThinkingPreference("m1", null);
  expect(mockRows["m1"]).toBeNull();
  expect(await readThinkingPreference("m1")).toBeNull();
});

it("reads an unrecognised stored value as no preference", async () => {
  // A row written by a future build, or a hand-edited database. "maybe" is not
  // a preference LODNARB can honour, and honouring it would mean sending
  // something to a runtime nobody asked for.
  mockRows["m1"] = "maybe";
  expect(await readThinkingPreference("m1")).toBeNull();
  // The registry's row mapping goes through the same parser, so the Models
  // screen and a generation cannot read one value two ways.
  expect(parseThinkingPreference("maybe")).toBeNull();
  expect(parseThinkingPreference("on")).toBe("on");
  expect(parseThinkingPreference("off")).toBe("off");
  expect(parseThinkingPreference(null)).toBeNull();
});

it("reads a missing row as no preference", async () => {
  expect(await readThinkingPreference("never-installed")).toBeNull();
});

it("lets a database failure surface, for the caller to treat as no preference", async () => {
  // The store does not swallow it: a caller that cannot tell a failure from a
  // value cannot log one. `turnThinkingMode` is the one that catches, and its
  // own test pins that a failed read still runs the turn.
  mockFailNext = true;
  await expect(readThinkingPreference("m1")).rejects.toThrow("database is locked");
});
