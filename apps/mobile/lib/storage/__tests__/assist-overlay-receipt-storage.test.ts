// An assistant-overlay turn written by Open chat survives SQLite, over a real engine.
//
//   • written with the times the turn RAN, not when Open chat wrote it;
//   • the receipt reads back as thread chat stores one: the dispatched call, its result and the
//     producer record ("deterministic · scheduling · set_timer · executed · router not invoked");
//   • the `assist_overlay` turn origin reads back unchanged, on the assistant message only.

import { expoSqliteOver, tempSqliteFile } from "./real-sqlite";
import type { AssistSession } from "../../store/assist-session";
import type { MessageProducer } from "../../orchestrator/message-producer";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
let mockN = 0;
jest.mock("uuid", () => ({ v4: () => `id-${++mockN}` }));

type Database = typeof import("../database");
type Session = typeof import("../../store/assist-session");

let file: ReturnType<typeof tempSqliteFile>;

function boot(): { db: Database; session: Session } {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  /* eslint-disable @typescript-eslint/no-require-imports */
  return { db: require("../database"), session: require("../../store/assist-session") };
  /* eslint-enable @typescript-eslint/no-require-imports */
}

beforeEach(() => {
  file = tempSqliteFile();
});
afterEach(() => file.dispose());

const producer: MessageProducer = {
  v: 1,
  kind: "deterministic",
  layer: "scheduling",
  router: { invoked: false },
  action: { tool: "set_timer", status: "executed" },
  visible: "tool_receipt",
  startedAt: 1_010,
  finishedAt: 1_030,
};

const turn: AssistSession = {
  sessionId: 12,
  prompt: "set a timer for 2 minutes",
  response: "Timer set for 2 minutes.",
  kind: "deterministic",
  complete: true,
  persistedChatId: null,
  invokedAt: 1_000,
  evidence: {
    invokedAt: 1_000,
    completedAt: 1_040,
    producer,
    action: {
      tool: "set_timer",
      parameters: { seconds: 120 },
      result: { success: true, message: "Timer set for 2 minutes." },
    },
  },
};

it("writes the overlay turn as it ran, with its receipt and producer, and reads it back", async () => {
  const { db, session } = boot();
  const id = await session.persistAssistSession(turn, 90_000);
  expect(id).not.toBeNull();

  const msgs = await db.getMessages(id!);
  expect(msgs.map((m) => [m.role, m.content, m.createdAt])).toEqual([
    ["user", "set a timer for 2 minutes", 1_000],
    ["assistant", "Timer set for 2 minutes.", 1_040],
  ]);
  const [user, assistant] = msgs;
  expect(user).not.toHaveProperty("turnOrigin");
  expect(user.toolCall ?? null).toBeNull();
  expect(JSON.parse(assistant.toolCall!)).toEqual({ tool: "set_timer", parameters: { seconds: 120 } });
  expect(JSON.parse(assistant.toolResult!)).toEqual({ success: true, message: "Timer set for 2 minutes." });
  expect(assistant.producer).toEqual(producer);
  expect(assistant.turnOrigin).toEqual({
    v: 1,
    origin: "assist_overlay",
    invocationId: 12,
    invokedAt: 1_000,
    completedAt: 1_040,
    continuedAt: 90_000,
    alreadyProduced: true,
    producer: { kind: "tool", tool: "set_timer", success: true, executedAt: 1_040, parameters: { seconds: 120 } },
  });

  // A restart: same file, fresh module state.
  file.reopen();
  const again = boot();
  expect((await again.db.getMessages(id!))[1].turnOrigin).toMatchObject({ origin: "assist_overlay", invocationId: 12 });
});

it("a turn without evidence (a model answer) is written exactly as before", async () => {
  const { db, session } = boot();
  const id = await session.persistAssistSession(
    { ...turn, kind: "model", evidence: undefined, invokedAt: undefined, response: "Providence." },
    90_000,
  );
  const [, assistant] = await db.getMessages(id!);
  expect(assistant.content).toBe("Providence.");
  expect(assistant.toolCall ?? null).toBeNull();
  expect(assistant).not.toHaveProperty("turnOrigin");
  expect(assistant).not.toHaveProperty("producer");
});
