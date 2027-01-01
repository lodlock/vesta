// Only the owner deletes a memory. Up to 0.4.1.19678 every start of the app faded the ones that had not been extracted
// again for 30 days, and deleted them after 22 starts. The real start of the app runs here, over a real SQLite engine.

import { expoSqliteOver, tempSqliteFile } from "./real-sqlite";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
jest.mock("uuid", () => ({ v4: () => `id-${Math.random()}` }));
jest.mock("../../llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  isLoaded: jest.fn(() => false),
  loadedSession: jest.fn(() => null),
  getModelInfo: jest.fn(() => ({ loaded: false })),
  stopGeneration: jest.fn(async () => {}),
}));
jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  getInfoAsync: jest.fn(async () => ({ exists: false })),
}));
jest.mock("../../orchestrator/orchestrator", () => ({ processMessage: jest.fn(), executeToolCall: jest.fn() }));
jest.mock("../../orchestrator/session-warmer", () => ({ warmSessionCache: jest.fn() }));
jest.mock("../../native/lodnarb-service", () => ({ startLodnarbService: jest.fn(async () => {}) }));

const DAY = 24 * 60 * 60 * 1000;
let file: ReturnType<typeof tempSqliteFile>;

/** One start of the app, in a new process. */
async function start() {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  /* eslint-disable @typescript-eslint/no-require-imports -- a fresh start of the app */
  const app = {
    db: require("../database") as typeof import("../database"),
    memories: require("../../orchestrator/memory-manager") as typeof import("../../orchestrator/memory-manager"),
    chat: require("../../store/chat-store") as typeof import("../../store/chat-store"),
  };
  /* eslint-enable @typescript-eslint/no-require-imports */
  await app.chat.useChatStore.getState().init({ loadModel: false });
  // What the start does not wait for.
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  return app;
}

const row = (id: string) => file.raw.prepare("SELECT confidence FROM memories WHERE id = ?").get(id) as { confidence: number } | undefined;
function add(id: string, content: string, daysOld: number, confidence = 1): void {
  const at = Date.now() - daysOld * DAY;
  file.raw.prepare("INSERT INTO memories (id, category, content, confidence, access_count, created_at, last_accessed) VALUES (?, 'fact', ?, ?, 0, ?, ?)")
    .run(id, content, confidence, at, at);
}

beforeEach(() => { file = tempSqliteFile(); });
afterEach(() => { file.dispose(); });

it("keeps an old memory through 50 starts, in the list and in the prompt", async () => {
  await start();
  add("old", "The user is allergic to nuts", 31);
  let app!: Awaited<ReturnType<typeof start>>;
  for (let i = 0; i < 50; i++) app = await start();
  expect(row("old")).toEqual({ confidence: 1 });
  expect((await app.memories.listMemories()).map((m) => m.id)).toEqual(["old"]);
  expect(await app.memories.getMemoriesForPrompt()).toContain("allergic to nuts");
}, 60_000);

it("brings back what earlier versions had faded, once", async () => {
  let app = await start();
  // As an earlier version leaves it: faded, and without the mark of this one.
  file.raw.prepare("DELETE FROM config WHERE key = 'memories_unfaded'").run();
  add("hidden", "The user has a sister called Ann", 90, 0.12);
  add("fresh", "The user likes tea", 1);
  app = await start();
  expect(row("hidden")).toEqual({ confidence: 1 });
  expect(await app.memories.getMemoriesForPrompt()).toContain("sister called Ann");
  // A later reason for another value is not undone at the next start.
  file.raw.prepare("UPDATE memories SET confidence = 0.5 WHERE id = 'fresh'").run();
  await start();
  expect(row("fresh")).toEqual({ confidence: 0.5 });
});

it("hides no stored memory from the lists, whatever its confidence", async () => {
  // An older version may run in between and fade it again.
  const app = await start();
  add("low", "The user works at night", 200, 0.05);
  expect((await app.db.getAllMemories()).map((m) => m.id)).toEqual(["low"]);
  expect((await app.db.getTopMemories()).map((m) => m.id)).toEqual(["low"]);
});
