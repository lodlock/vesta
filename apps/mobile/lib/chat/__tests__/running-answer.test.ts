// The app is ended while an answer is written: over a real SQLite engine, with a new module state
// for the next start.

import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";
import type { Message } from "../../orchestrator/types";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
let mockExits: { at: number; reason: string; importance: number }[] | null = [];
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
jest.mock("../../native/bug-reports", () => ({ appExits: jest.fn(async () => mockExits) }));

let file: ReturnType<typeof tempSqliteFile>;
let now = 1_000_000;

function boot() {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  /* eslint-disable @typescript-eslint/no-require-imports -- a fresh start of the app */
  return {
    db: require("../../storage/database") as typeof import("../../storage/database"),
    run: require("../running-answer") as typeof import("../running-answer"),
    ends: require("../../diagnostics/app-ends") as typeof import("../../diagnostics/app-ends"),
  };
  /* eslint-enable @typescript-eslint/no-require-imports */
}
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const user = (id: string, conversationId: string): Message => ({ id, conversationId, role: "user", content: "Write.", createdAt: now });
const rows = () => file.raw.prepare("SELECT * FROM running_answers").all();

beforeEach(() => {
  file = tempSqliteFile();
  now = 1_000_000;
  mockExits = [];
  jest.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => { file.dispose(); jest.restoreAllMocks(); });

it("keeps what was written, with its thinking, and files it once at the next start", async () => {
  let app = boot();
  await app.db.saveFirstMessage(user("u1", "c1"));
  const keeper = app.run.keepAnswer("a1", "c1", () => undefined);
  keeper.add("<think>plan</think>One. ");
  await settle();
  now += 1000;
  keeper.add("Two. ");
  await settle();
  expect(rows()).toMatchObject([{ content: "<think>plan</think>One. " }]);
  now += 2000;
  keeper.add("Three. ");
  await settle();
  mockExits = [{ at: now + 500, reason: "low_memory", importance: 125 }];

  app = boot();
  expect(await app.run.recoverRunningAnswers()).toBe(1);
  // The start runs again for a second screen of the same process.
  expect(await app.run.recoverRunningAnswers()).toBe(1);
  expect(await app.db.getMessages("c1")).toMatchObject([
    { id: "u1" }, { id: "a1", role: "assistant", content: "<think>plan</think>One. Two. Three. ", unfinished: "low_memory" },
  ]);
  expect(rows()).toEqual([]);
  expect((await app.db.getLatestConversation())?.messageCount).toBe(2);
});

it("leaves a trace when the app ends while the model loads or reads", async () => {
  let app = boot();
  await app.db.saveFirstMessage(user("u1", "c1"));
  app.run.keepAnswer("a1", "c1", () => undefined).begin();
  await settle();
  app = boot();
  await app.run.recoverRunningAnswers();
  expect((await app.db.getMessages("c1"))[1]).toMatchObject({ content: "", unfinished: "unknown" });
});

it("never files an answer twice, and none of a deleted chat", async () => {
  let app = boot();
  await app.db.saveFirstMessage(user("u1", "c1"));
  await app.db.saveFirstMessage(user("u2", "c2"));
  app.run.keepAnswer("a1", "c1", () => undefined).add("Done.");
  await settle();
  await app.db.saveMessage({ ...user("a1", "c1"), role: "assistant", content: "Done." });
  await app.db.saveRunningAnswer({ id: "a2", conversationId: "gone", content: "x", startedAt: 1, savedAt: 1 });
  app.run.keepAnswer("a3", "c2", () => undefined).add("Text");
  await settle();
  await app.db.deleteConversation("c2");
  app = boot();
  expect(await app.run.recoverRunningAnswers()).toBe(0);
  expect((await app.db.getMessages("c1")).map((m) => [m.content, m.unfinished])).toEqual([["Write.", undefined], ["Done.", undefined]]);
  expect(rows()).toEqual([]);
});

it("does not show half a tool call as an answer", async () => {
  let app = boot();
  await app.db.saveFirstMessage(user("u1", "c1"));
  app.run.keepAnswer("a1", "c1", () => undefined).add('<think>a timer</think>{"tool": "set_timer", "parameters": {"minutes"');
  await settle();
  app = boot();
  await app.run.recoverRunningAnswers();
  const [, left] = await app.db.getMessages("c1");
  expect(left.content).toBe("");
  expect(left.reasoning).toBe("a timer");
});

it("goes on with a full storage, says so once, and saves again when there is room", async () => {
  const app = boot();
  await app.db.saveFirstMessage(user("u1", "c1"));
  const real = mockDb!.runAsync;
  mockDb!.runAsync = async () => { throw new Error("database or disk is full"); };
  const failed = jest.fn();
  const keeper = app.run.keepAnswer("a1", "c1", failed);
  for (let i = 0; i < 4; i++) { keeper.add("word "); await settle(); now += 5000; }
  expect(failed).toHaveBeenCalledTimes(1);
  mockDb!.runAsync = real;
  // The finished message could not be stored either: the text stays for the next start.
  await keeper.end(false);
  expect(rows()).toMatchObject([{ content: "word word word word " }]);
});

it("is saved at once when the app leaves the screen, and gone when the answer is finished", async () => {
  const app = boot();
  await app.db.saveFirstMessage(user("u1", "c1"));
  const keeper = app.run.keepAnswer("a1", "c1", () => undefined);
  keeper.add("One. ");
  await settle();
  keeper.add("Two. ");
  await app.run.saveRunningAnswerNow();
  expect(rows()).toMatchObject([{ content: "One. Two. " }]);
  await keeper.end(true);
  expect(rows()).toEqual([]);
});

it("counts why earlier runs ended and tells only of an end that could be noticed", async () => {
  let app = boot();
  mockExits = [{ at: now - 10, reason: "low_memory", importance: 125 }];
  expect(await app.ends.countAppEnds()).toBeNull();
  expect((await app.ends.appEnds())?.counts).toEqual({});
  now += 100_000;
  mockExits = [
    { at: now - 10, reason: "low_memory", importance: 400 },
    { at: now - 20, reason: "low_memory", importance: 125 },
    { at: now - 30, reason: "user_request", importance: 125 },
  ];
  app = boot();
  expect(await app.ends.countAppEnds()).toEqual({ at: now - 20 });
  app = boot();
  expect(await app.ends.countAppEnds()).toBeNull();
  expect((await app.ends.appEnds())?.counts).toEqual({ low_memory: 2, user_request: 1 });
  mockExits = null;
  app = boot();
  expect(await app.ends.countAppEnds()).toBeNull();
});

it("opens the chat that was on screen, and shows all of a long one", async () => {
  const app = boot();
  await app.db.saveFirstMessage(user("u1", "c1"));
  for (let i = 2; i <= 80; i++) { now++; await app.db.saveMessage(user(`u${i}`, "c1")); }
  now += 10;
  await app.db.saveFirstMessage(user("x", "c2"));
  expect((await app.db.getLatestConversation())?.id).toBe("c2");
  expect((await app.db.getLatestConversation("c1"))?.id).toBe("c1");
  expect((await app.db.getLatestConversation("gone"))?.id).toBe("c2");
  expect((await app.db.getMessages("c1")).at(-1)?.id).toBe("u80");
});

it.each([
  ["the finished message could not be stored", "end"],
  ["the app leaves the screen", "leave"],
])("saves the newest words too when a write is still under way: %s", async (_, how) => {
  const app = boot();
  await app.db.saveFirstMessage(user("u1", "c1"));
  const real = mockDb!.runAsync;
  let free!: () => void;
  const gate = new Promise<void>((r) => { free = r; });
  mockDb!.runAsync = async (...args: Parameters<typeof real>) => { await gate; return real(...args); };
  const keeper = app.run.keepAnswer("a1", "c1", () => undefined);
  keeper.add("One. ");
  await settle();
  keeper.add("Two. ");
  const done = how === "end" ? keeper.end(false) : app.run.saveRunningAnswerNow();
  free();
  await done;
  expect(rows()).toMatchObject([{ content: "One. Two. " }]);
});
