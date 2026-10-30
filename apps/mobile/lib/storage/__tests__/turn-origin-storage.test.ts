// A continued lock-screen turn's provenance survives SQLite (migration 17), over a real engine.
//
//   • written with the timestamps of when the turn RAN, not when Open chat wrote it;
//   • `turn_origin` reads back identically, on the assistant message only;
//   • every other message reads back with no `turnOrigin` key at all (NULL stays absent);
//   • a corrupt or unknown-version blob is dropped, the message itself intact.

import { expoSqliteOver, tempSqliteFile } from "./real-sqlite";
import type { LockedTurnRecord } from "../../lockscreen/continuation";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
let mockN = 0;
jest.mock("uuid", () => ({ v4: () => `id-${++mockN}` }));

type Database = typeof import("../database");
type Continuation = typeof import("../../lockscreen/continuation");

let file: ReturnType<typeof tempSqliteFile>;

function boot(): { db: Database; continuation: Continuation } {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  /* eslint-disable @typescript-eslint/no-require-imports */
  return { db: require("../database"), continuation: require("../../lockscreen/continuation") };
  /* eslint-enable @typescript-eslint/no-require-imports */
}

beforeEach(() => {
  file = tempSqliteFile();
});
afterEach(() => file.dispose());

const record: LockedTurnRecord = {
  prompt: "set a timer for 2 minutes",
  response: "Timer set for 2 minutes.",
  origin: {
    v: 1,
    origin: "lockscreen_assist",
    invocationId: 7,
    invokedAt: 1_000,
    completedAt: 1_400,
    capability: "timers_alarms",
    lockPolicy: "allow_locked",
    executedWhileLocked: true,
    alreadyProduced: true,
    producer: { kind: "tool", tool: "set_timer", success: true, executedAt: 1_300, parameters: { seconds: 120 } },
  },
};

it("writes the turn as it ran and reads its provenance back unchanged", async () => {
  const { db, continuation } = boot();
  const w = await continuation.writeLockedTurn(record, 90_000);
  expect(w).not.toBeNull();
  const msgs = await db.getMessages(w!.conversationId);
  expect(msgs.map((m) => [m.role, m.content, m.createdAt])).toEqual([
    ["user", "set a timer for 2 minutes", 1_000],
    ["assistant", "Timer set for 2 minutes.", 1_400],
  ]);
  expect(msgs[0]).not.toHaveProperty("turnOrigin");
  expect(msgs[1].turnOrigin).toEqual({ ...record.origin, continuedAt: 90_000 });
  expect(msgs[1].toolCall ?? null).toBeNull(); // no replayable tool payload

  // A restart: same file, fresh module state.
  file.reopen();
  const again = boot();
  expect((await again.db.getMessages(w!.conversationId))[1].turnOrigin).toEqual({ ...record.origin, continuedAt: 90_000 });
});

it("drops a corrupt or unknown-version record; the message is still whole", async () => {
  const { db, continuation } = boot();
  const w = await continuation.writeLockedTurn(record, 90_000);
  file.raw.prepare("UPDATE messages SET turn_origin = ? WHERE id = ?").run("{not json", w!.assistantMessageId);
  let msgs = await db.getMessages(w!.conversationId);
  expect(msgs[1]).not.toHaveProperty("turnOrigin");
  expect(msgs[1].content).toBe("Timer set for 2 minutes.");
  file.raw.prepare("UPDATE messages SET turn_origin = ? WHERE id = ?")
    .run(JSON.stringify({ ...record.origin, v: 99, continuedAt: 1 }), w!.assistantMessageId);
  msgs = await db.getMessages(w!.conversationId);
  expect(msgs[1]).not.toHaveProperty("turnOrigin");
});
