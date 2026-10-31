// A message's producer record survives SQLite (migration 19), over a real engine.
//
//   • a deterministic and a router producer read back identically, after a restart;
//   • a message without one (a user message, an old row) reads back with no `producer` key;
//   • a corrupt or unknown-version blob is dropped, the message itself intact;
//   • the producer never changes `content`, the only field a prompt is built from.

import { expoSqliteOver, tempSqliteFile } from "./real-sqlite";
import type { Message } from "../../orchestrator/types";
import type { MessageProducer } from "../../orchestrator/message-producer";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

type Database = typeof import("../database");
let file: ReturnType<typeof tempSqliteFile>;

function boot(): Database {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("../database");
}

beforeEach(() => {
  file = tempSqliteFile();
});
afterEach(() => file.dispose());

const deterministic: MessageProducer = {
  v: 1,
  kind: "deterministic",
  layer: "scheduling",
  router: { invoked: false },
  action: { tool: "set_timer", status: "executed" },
  visible: "tool_receipt",
  startedAt: 1_000,
  finishedAt: 1_012,
};

const routed: MessageProducer = {
  v: 1,
  kind: "router",
  router: {
    invoked: true,
    backend: "functiongemma",
    backendLabel: "FunctionGemma",
    engine: "functiongemma",
    code: "OK",
    outcome: "act",
    proposedTool: "navigate_to",
    admitted: true,
    durationMs: 140,
    roundTripMs: 120,
  },
  action: { tool: "navigate_to", status: "executed" },
  visible: "tool_receipt",
  startedAt: 2_000,
  finishedAt: 2_150,
};

function msg(id: string, role: Message["role"], content: string, createdAt: number, producer?: MessageProducer): Message {
  return { id, conversationId: "c1", role, content, createdAt, ...(producer ? { producer } : {}) };
}

it("writes deterministic and router producers and reads them back unchanged after a restart", async () => {
  const db = boot();
  await db.saveFirstMessage(msg("u1", "user", "Set a two minute timer", 1_000));
  await db.saveMessage({
    ...msg("a1", "assistant", "Timer set for 2 minutes.", 1_012, deterministic),
    toolCall: JSON.stringify({ tool: "set_timer", parameters: { minutes: 2 } }),
    toolResult: JSON.stringify({ success: true, message: "Timer set for 2 minutes." }),
  });
  await db.saveMessage(msg("a2", "assistant", "Starting navigation.", 2_150, routed));

  let msgs = await db.getMessages("c1");
  expect(msgs[0]).not.toHaveProperty("producer");
  expect(msgs[1].producer).toEqual(deterministic);
  expect(msgs[2].producer).toEqual(routed);
  // The producer is a sibling: `content` is exactly what was written.
  expect(msgs[1].content).toBe("Timer set for 2 minutes.");

  file.reopen();
  const again = boot();
  msgs = await again.getMessages("c1");
  expect(msgs[1].producer).toEqual(deterministic);
  expect(msgs[2].producer).toEqual(routed);
});

it("drops a corrupt or unknown-version record; the message is still whole", async () => {
  const db = boot();
  await db.saveFirstMessage(msg("a1", "assistant", "Timer set.", 1_012, deterministic));
  file.raw.prepare("UPDATE messages SET producer_meta = ? WHERE id = ?").run("{not json", "a1");
  let msgs = await db.getMessages("c1");
  expect(msgs[0]).not.toHaveProperty("producer");
  expect(msgs[0].content).toBe("Timer set.");

  file.raw.prepare("UPDATE messages SET producer_meta = ? WHERE id = ?").run(JSON.stringify({ ...deterministic, v: 99 }), "a1");
  msgs = await db.getMessages("c1");
  expect(msgs[0]).not.toHaveProperty("producer");
});

it("a message saved without a producer stores NULL", async () => {
  const db = boot();
  await db.saveFirstMessage(msg("a1", "assistant", "Hello.", 1_000));
  const row = file.raw.prepare("SELECT producer_meta FROM messages WHERE id = ?").get("a1") as { producer_meta: unknown };
  expect(row.producer_meta).toBeNull();
});
