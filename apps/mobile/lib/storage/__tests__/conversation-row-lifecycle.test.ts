// The conversation row's lifecycle, against REAL SQLite (`docs/BUGS.md` #82).
//
// The store-level thread routing tests mock `storage/database` wholesale, so
// none of the SQL below ran under test: INSERT OR IGNORE meeting an early
// override, the counter, the timestamps, migration 15, or which rows boot
// restore and History may pick. Here `database.ts` boots exactly as on device —
// baseline schema plus every migration — over a `node:sqlite` file.
//
// The rule being held: a conversation row exists only while it carries
// durable state. Messages count; the user's own thread model choice counts
// (a zero-message draft pinned to a model is restorable, not listed in
// History); a row with neither is never restored and never listed, and
// Return to default never creates one.

import { expoSqliteOver, tempSqliteFile } from "./real-sqlite";
import { buildFallbackChoices } from "../../models/fallback-profile";
import { optionTarget, serializeThreadOverride, type ThreadRoutingOverride } from "../../models/thread-routing";
import type { PlannerInput } from "../../models/execution-planner";
import type { Message } from "../../orchestrator/types";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

type Database = typeof import("../database");
type RoutingStore = typeof import("../../store/thread-routing-store");

let file: ReturnType<typeof tempSqliteFile>;
let db: Database;
let clock = 1_000;

/** A fresh process over the same file: module state (the cached handle) gone. */
function boot(): { db: Database; routing: RoutingStore } {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return { db: require("../database"), routing: require("../../store/thread-routing-store") };
}

const input: PlannerInput = {
  installed: [
    model("qairt", { backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850", quant: "w4a16" }),
    model("hifi", { backend: "geniex_llama_cpp", runtimeModelName: "local/hifi", displayName: "Qwen3 4B HiFi" }),
    model("gemma", { displayName: "Gemma-2B" }),
  ],
  requestedModelId: "qairt",
  device: { totalRamMb: 16384 },
  npu: runtime().npu,
  llamaCpp: { available: true, reason: null },
  geniexCompute: [{ modelId: "hifi", computeUnit: "gpu", status: "available", reason: "t" }],
};
const choices = buildFallbackChoices(input);
const GPU = optionTarget(choices.options.gpu.find((o) => o.selection.model.id === "hifi")!);
const CPU = optionTarget(choices.options.cpu.find((o) => o.selection.model.id === "gemma")!);
const override = (target = GPU): ThreadRoutingOverride => ({
  version: 1,
  target,
  setAt: 500,
  origin: { kind: "thread-picker" },
});
const json = (target = GPU) => serializeThreadOverride(override(target));

interface Row {
  id: string;
  title: string | null;
  message_count: number;
  created_at: number;
  updated_at: number;
  routing_override: string | null;
}
const rows = (): Row[] =>
  file.raw.prepare("SELECT * FROM conversations ORDER BY id").all().map((r) => ({ ...r }) as unknown as Row);
const row = (id: string): Row | undefined => rows().find((r) => r.id === id);
const orphanMessages = (): number =>
  Number(
    (
      file.raw
        .prepare("SELECT COUNT(*) AS n FROM messages m WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = m.conversation_id)")
        .get() as { n: number }
    ).n,
  );
const messageCount = (id: string): number =>
  Number((file.raw.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?").get(id) as { n: number }).n);

const message = (conversationId: string, n: number): Message => ({
  id: `${conversationId}-m${n}`,
  conversationId,
  role: n % 2 ? "user" : "assistant",
  content: `message ${n}`,
  createdAt: clock,
});

/** The chat store's first-message path. */
async function sendFirst(id: string): Promise<void> {
  await db.saveFirstMessage(message(id, 1));
}
async function sendMore(id: string, n: number): Promise<void> {
  await db.saveMessage(message(id, n));
  await db.touchConversation(id);
}

/** Every visible surface at once: what boot would restore, what History lists. */
async function surfaces() {
  const latest = await db.getLatestConversation();
  const history = await db.getAllConversationsWithPreview();
  return { restore: latest?.id ?? null, history: history.map((c) => c.id) };
}

beforeEach(async () => {
  clock = 1_000;
  jest.spyOn(Date, "now").mockImplementation(() => clock);
  file = tempSqliteFile();
  db = boot().db;
  // Opens the file and applies baseline + migrations, as the app's first read does.
  await db.getDatabase();
});
afterEach(() => {
  jest.restoreAllMocks();
  mockDb = null;
  file.dispose();
});

describe("the real database boots", () => {
  it("runs baseline + every migration and carries routing_override", async () => {
    await db.getDatabase();
    const version = (file.raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    expect(version).toBe(db.MIGRATIONS[db.MIGRATIONS.length - 1].version);
    const columns = file.raw.prepare("PRAGMA table_info(conversations)").all().map((c) => (c as { name: string }).name);
    expect(columns).toContain("routing_override");
  });
});

describe("A. clearing the override of a chat that exists only on screen", () => {
  it("creates no row", async () => {
    await db.setConversationRoutingOverride("X", null);
    expect(rows()).toEqual([]);
    expect(await surfaces()).toEqual({ restore: null, history: [] });
  });

  it("through the routing store's Return to default, too", async () => {
    const { db: fresh, routing } = boot();
    db = fresh;
    routing.useThreadRoutingStore.getState().markFresh("X");
    await routing.useThreadRoutingStore.getState().clearOverride("X");
    await routing.useThreadRoutingStore.getState().clearOverride("X");
    expect(rows()).toEqual([]);
    expect(routing.cachedThreadRouting("X")).toEqual({ kind: "default" });
    // And a "restart" finds nothing to restore.
    db = boot().db;
    expect(await db.getLatestConversation()).toBeNull();
  });
});

describe("B. choosing a thread model before the first message", () => {
  it("persists a zero-message draft whose override round-trips exactly", async () => {
    await db.setConversationRoutingOverride("X", json());
    expect(row("X")).toMatchObject({ message_count: 0, title: null, created_at: 1_000, updated_at: 1_000 });
    expect(await db.getConversationRoutingOverride("X")).toBe(json());

    const { routing } = boot();
    expect(await routing.useThreadRoutingStore.getState().hydrate("X")).toEqual({
      kind: "override",
      override: override(),
    });
  });

  it("is restorable but not listed in History", async () => {
    await db.setConversationRoutingOverride("X", json());
    expect(await surfaces()).toEqual({ restore: "X", history: [] });
  });
});

describe("C. clearing a zero-message draft's override", () => {
  it("removes the row: nothing meaningless is left behind", async () => {
    await db.setConversationRoutingOverride("X", json());
    clock = 2_000;
    await db.setConversationRoutingOverride("X", null);
    expect(rows()).toEqual([]);
    expect(await surfaces()).toEqual({ restore: null, history: [] });
  });

  it("through the routing store", async () => {
    const { db: fresh, routing } = boot();
    db = fresh;
    await routing.useThreadRoutingStore.getState().setOverride("X", override());
    expect(row("X")).toBeDefined();
    await routing.useThreadRoutingStore.getState().clearOverride("X");
    expect(rows()).toEqual([]);
    expect(routing.useThreadRoutingStore.getState().changes.map((c) => c.kind)).toEqual(["cleared", "set"]);
  });
});

describe("D. the lazy first-message create after an early override", () => {
  it("keeps the override, makes no second row and leaves the fields initialized", async () => {
    await db.setConversationRoutingOverride("X", json());
    clock = 2_000;
    await db.createConversation("X", "ignored title");
    expect(rows()).toHaveLength(1);
    // OR IGNORE: the existing row is left exactly as it was.
    expect(row("X")).toEqual({
      id: "X",
      title: null,
      message_count: 0,
      created_at: 1_000,
      updated_at: 1_000,
      routing_override: json(), writing_mode: null, sampling: null, prompt: null });
  });
});

describe("E. the first message after an early override", () => {
  it("counts the message, bumps updated_at and keeps the override", async () => {
    await db.setConversationRoutingOverride("X", json());
    clock = 3_000;
    await sendFirst("X");
    await db.updateConversationTitle("X", "message 1");
    expect(row("X")).toMatchObject({
      message_count: 1,
      created_at: 1_000,
      updated_at: 3_000,
      title: "message 1",
      routing_override: json(),
    });
    expect(await surfaces()).toEqual({ restore: "X", history: ["X"] });
  });
});

describe("F. clearing the override of a conversation with messages", () => {
  it("keeps the row, its messages and its count; routing becomes default", async () => {
    await sendFirst("X");
    await sendMore("X", 2);
    clock = 2_000;
    await db.setConversationRoutingOverride("X", json());
    clock = 3_000;
    await db.setConversationRoutingOverride("X", null);
    expect(row("X")).toMatchObject({ message_count: 2, updated_at: 1_000, routing_override: null });
    expect(messageCount("X")).toBe(2);
    expect(await db.getConversationRoutingOverride("X")).toBeNull();
    expect(await surfaces()).toEqual({ restore: "X", history: ["X"] });
  });

  it("never deletes a row whose counter drifted to 0 while messages exist", async () => {
    await db.createConversation("X");
    await db.saveMessage(message("X", 1));
    // touchConversation never ran: the counter says 0, the table says 1.
    await db.setConversationRoutingOverride("X", json());
    await db.setConversationRoutingOverride("X", null);
    expect(row("X")).toMatchObject({ message_count: 0, routing_override: null });
    expect(messageCount("X")).toBe(1);
  });
});

describe("G. which row boot restores", () => {
  async function seed() {
    clock = 1_000;
    await sendFirst("real"); // 1: old, with messages
    clock = 2_000;
    // 2: newer, meaningless — what the old Return to default left behind.
    file.raw
      .prepare("INSERT INTO conversations (id, title, message_count, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)")
      .run("empty", 2_000, 2_000);
    clock = 3_000;
    await db.setConversationRoutingOverride("draft", json()); // 3: newest draft
  }

  it("picks the newest meaningful draft over a newer-than-real empty row", async () => {
    await seed();
    expect(await db.getLatestConversation()).toMatchObject({ id: "draft", messageCount: 0 });
  });

  it("falls back to the real conversation, never the empty row, once the draft is cleared", async () => {
    await seed();
    await db.setConversationRoutingOverride("draft", null);
    expect(row("draft")).toBeUndefined();
    expect(await db.getLatestConversation()).toMatchObject({ id: "real", messageCount: 1 });
  });

  it("…or deleted", async () => {
    await seed();
    await db.deleteConversation("draft");
    expect((await db.getLatestConversation())?.id).toBe("real");
  });

  it("an empty-string override reads as none and is not restored", async () => {
    file.raw
      .prepare("INSERT INTO conversations (id, message_count, created_at, updated_at, routing_override) VALUES (?, 0, ?, ?, '')")
      .run("blank", 9_000, 9_000);
    expect(await db.getLatestConversation()).toBeNull();
  });

  it("a malformed override is restored, hydrates unreadable, and Return to default removes the row", async () => {
    file.raw
      .prepare("INSERT INTO conversations (id, message_count, created_at, updated_at, routing_override) VALUES (?, 0, ?, ?, ?)")
      .run("garbage", 9_000, 9_000, "{not json");
    expect((await db.getLatestConversation())?.id).toBe("garbage");
    const { db: fresh, routing } = boot();
    db = fresh;
    expect((await routing.useThreadRoutingStore.getState().hydrate("garbage")).kind).toBe("unreadable");
    await routing.useThreadRoutingStore.getState().clearOverride("garbage");
    expect(rows()).toEqual([]);
  });
});

describe("H. what History lists", () => {
  it("only conversations with messages — no empty rows, no drafts", async () => {
    await sendFirst("real");
    clock = 2_000;
    await db.setConversationRoutingOverride("draft", json());
    file.raw
      .prepare("INSERT INTO conversations (id, message_count, created_at, updated_at) VALUES (?, 0, ?, ?)")
      .run("empty", 3_000, 3_000);
    const history = await db.getAllConversationsWithPreview();
    expect(history.map((c) => c.id)).toEqual(["real"]);
    expect(history[0].preview).toBe("message 1");
  });
});

describe("I. migration 15 on a database that predates it", () => {
  it("adds routing_override; old conversations read as default and old empty rows are not restored", async () => {
    await db.getDatabase();
    // Roll the file back to schema 14 as a device would hold it.
    file.raw.exec("ALTER TABLE conversations DROP COLUMN routing_override; ALTER TABLE conversations DROP COLUMN writing_mode; ALTER TABLE conversations DROP COLUMN sampling; ALTER TABLE conversations DROP COLUMN prompt; ALTER TABLE messages DROP COLUMN turn_origin; ALTER TABLE messages DROP COLUMN producer_meta; ALTER TABLE messages DROP COLUMN unfinished; ALTER TABLE models DROP COLUMN shared_artifact_of; ALTER TABLE models DROP COLUMN gguf_file_type; PRAGMA user_version = 14;");
    file.raw
      .prepare("INSERT INTO conversations (id, title, message_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("old", "Old chat", 3, 100, 100);
    file.raw
      .prepare("INSERT INTO conversations (id, title, message_count, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)")
      .run("old-empty", 200, 200);
    file.reopen();

    const booted = boot();
    db = booted.db;
    await db.getDatabase();
    expect((file.raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
      db.MIGRATIONS[db.MIGRATIONS.length - 1].version,
    );
    expect(row("old")).toMatchObject({ routing_override: null, message_count: 3 });
    expect(await booted.routing.useThreadRoutingStore.getState().hydrate("old")).toEqual({ kind: "default" });
    expect((await db.getLatestConversation())?.id).toBe("old");
  });
});

describe("J. deleting an override-only draft", () => {
  it("removes it and every trace of its routing", async () => {
    await db.setConversationRoutingOverride("X", json());
    await db.deleteConversation("X");
    expect(rows()).toEqual([]);
    expect(await db.getConversationRoutingOverride("X")).toBeNull();
    expect(await surfaces()).toEqual({ restore: null, history: [] });
  });
});

describe("idempotence", () => {
  it("setting the same override twice is one row, unchanged", async () => {
    await db.setConversationRoutingOverride("X", json());
    clock = 2_000;
    await db.setConversationRoutingOverride("X", json());
    expect(rows()).toEqual([
      { id: "X", title: null, message_count: 0, created_at: 1_000, updated_at: 1_000, routing_override: json(), writing_mode: null, sampling: null, prompt: null },
    ]);
  });

  it("changing A → B replaces the value and does not move updated_at", async () => {
    await sendFirst("X");
    clock = 2_000;
    await db.setConversationRoutingOverride("X", json(GPU));
    clock = 3_000;
    await db.setConversationRoutingOverride("X", json(CPU));
    expect(row("X")).toMatchObject({ routing_override: json(CPU), updated_at: 1_000, message_count: 1 });
  });

  it("clearing twice on a real conversation is harmless", async () => {
    await sendFirst("X");
    await db.setConversationRoutingOverride("X", json());
    await db.setConversationRoutingOverride("X", null);
    await db.setConversationRoutingOverride("X", null);
    expect(row("X")).toMatchObject({ message_count: 1, routing_override: null });
  });

  it("an override on an EXISTING older conversation does not jump it ahead in restore", async () => {
    await sendFirst("older");
    clock = 2_000;
    await sendFirst("newer");
    clock = 3_000;
    await db.setConversationRoutingOverride("older", json());
    expect((await db.getLatestConversation())?.id).toBe("newer");
  });

  it("clearing one conversation's override touches no other row", async () => {
    await db.setConversationRoutingOverride("A", json());
    await db.setConversationRoutingOverride("B", json(CPU));
    await db.setConversationRoutingOverride("A", null);
    expect(rows().map((r) => [r.id, r.routing_override])).toEqual([["B", json(CPU)]]);
  });
});

// ── The first send racing Return to default ─────────────────────────────────
//
// No wall clock: `pauseBefore` holds the send at the exact statement named and
// runs the clear to completion there, on the same real database, then lets the
// send continue. Each point is a place an `await` lets another task in.

/** Run `action` immediately before the first statement matching `sql`. */
function pauseBefore(sql: RegExp, action: () => Promise<void>): { fired: () => boolean } {
  const adapter = mockDb!;
  const run = adapter.runAsync;
  let fired = false;
  adapter.runAsync = async (text: string, ...args: unknown[]) => {
    if (!fired && sql.test(text)) {
      fired = true;
      await action();
    }
    return run.call(adapter, text, ...args);
  };
  return { fired: () => fired };
}
const MESSAGE_INSERT = /^\s*INSERT INTO messages/;
const SECOND_ENSURE_OR_COUNT = /SET message_count = message_count \+ 1/;
const clearX = () => db.setConversationRoutingOverride("X", null);

describe("Return to default during the first send", () => {
  it.each([
    ["a fresh chat", false],
    ["an override-only draft", true],
  ])("between the row and the message, on %s: the send survives and Default wins", async (_label, draft) => {
    if (draft) await db.setConversationRoutingOverride("X", json());
    clock = 3_000;
    const pause = pauseBefore(MESSAGE_INSERT, clearX);
    await expect(sendFirst("X")).resolves.toBeUndefined();
    expect(pause.fired()).toBe(true);
    expect(row("X")).toMatchObject({ message_count: 1, routing_override: null, updated_at: 3_000 });
    expect(messageCount("X")).toBe(1);
    expect(orphanMessages()).toBe(0);
    expect(await surfaces()).toEqual({ restore: "X", history: ["X"] });
  });

  it("after the message, before it is counted: nothing is deleted", async () => {
    await db.setConversationRoutingOverride("X", json());
    clock = 3_000;
    const pause = pauseBefore(SECOND_ENSURE_OR_COUNT, clearX);
    await sendFirst("X");
    expect(pause.fired()).toBe(true);
    expect(row("X")).toMatchObject({ message_count: 1, routing_override: null, created_at: 1_000, updated_at: 3_000 });
    expect(orphanMessages()).toBe(0);
  });

  it("the sequence it replaced orphans the message at exactly that point", async () => {
    // createConversation → saveMessage → touchConversation, as the store did.
    await db.createConversation("X");
    await clearX();
    await db.saveMessage(message("X", 1));
    await db.touchConversation("X");
    expect(row("X")).toBeUndefined();
    expect(orphanMessages()).toBe(1);
  });

  it("Default fully before the send: the send makes an ordinary default conversation", async () => {
    await db.setConversationRoutingOverride("X", json());
    await clearX();
    expect(rows()).toEqual([]);
    clock = 3_000;
    await sendFirst("X");
    expect(row("X")).toEqual({
      id: "X",
      title: null,
      message_count: 1,
      created_at: 3_000,
      updated_at: 3_000,
      routing_override: null, writing_mode: null, sampling: null, prompt: null });
  });

  it("Default after the send: only the override goes", async () => {
    await db.setConversationRoutingOverride("X", json());
    clock = 3_000;
    await sendFirst("X");
    clock = 4_000;
    await clearX();
    await clearX();
    expect(row("X")).toMatchObject({ message_count: 1, routing_override: null, updated_at: 3_000 });
    expect(messageCount("X")).toBe(1);
  });

  it("no Default at all: the first send keeps the exact override", async () => {
    await db.setConversationRoutingOverride("X", json());
    await sendFirst("X");
    expect(row("X")).toMatchObject({ message_count: 1, created_at: 1_000, routing_override: json() });
    const { routing } = boot();
    expect(await routing.useThreadRoutingStore.getState().hydrate("X")).toEqual({ kind: "override", override: override() });
  });

  it("a later message is counted once; the first send's double ensure adds no count", async () => {
    await sendFirst("X");
    await sendMore("X", 2);
    expect(row("X")).toMatchObject({ message_count: 2 });
    expect(messageCount("X")).toBe(2);
  });
});

describe("K. writing mode is durable state too", () => {
  const mode = '{"v":1,"temperature":1}';

  it("keeps an empty draft, restores it, and removes it with the mode", async () => {
    await db.setConversationWritingMode("X", mode);
    expect(await db.getConversationWritingMode("X")).toBe(mode);
    expect((await db.getLatestConversation())?.id).toBe("X");
    await db.setConversationWritingMode("X", null);
    expect(rows()).toEqual([]);
  });

  it("clearing one of the two choices keeps a draft that still has the other", async () => {
    await db.setConversationWritingMode("X", mode);
    await db.setConversationRoutingOverride("X", json());
    await db.setConversationRoutingOverride("X", null);
    expect(row("X")).toMatchObject({ writing_mode: mode, routing_override: null });
    await db.setConversationRoutingOverride("X", json());
    await db.setConversationWritingMode("X", null);
    expect(row("X")).toMatchObject({ writing_mode: null, routing_override: json() });
  });

  it("turning it off never creates a row", async () => {
    await db.setConversationWritingMode("X", null);
    expect(rows()).toEqual([]);
  });
});

describe("the sampling values of a conversation", () => {
  const values = '{"temperature":0.9}';

  it("keep a draft, and the draft goes with its last choice", async () => {
    await db.setConversationSampling("X", values);
    expect(await db.getConversationSampling("X")).toBe(values);
    expect((await surfaces()).restore).toBe("X");
    await db.setConversationWritingMode("X", "{}");
    await db.setConversationRoutingOverride("X", json());
    await db.setConversationWritingMode("X", null);
    await db.setConversationRoutingOverride("X", null);
    expect(row("X")).toMatchObject({ sampling: values, writing_mode: null, routing_override: null });
    await db.setConversationSampling("X", null);
    expect(rows()).toEqual([]);
  });

  it("are removed without the conversation when it has messages", async () => {
    await db.setConversationSampling("X", values);
    await sendFirst("X");
    await db.setConversationSampling("X", null);
    expect(row("X")).toMatchObject({ sampling: null, message_count: 1 });
  });
});

it("a conversation's own instructions keep its row, also when another choice goes", async () => {
  const json = '{"story":{"texts":{},"off":["craft"],"own":[]}}';
  await db.setConversationPrompt("X", json);
  await db.setConversationSampling("X", "{}");
  await db.setConversationSampling("X", null);
  expect(await db.getConversationPrompt("X")).toBe(json);
  expect((await db.getLatestConversation())?.id).toBe("X");
  await db.setConversationPrompt("X", null);
  expect(row("X")).toBeUndefined();
});
