// The storage layer's half of per-message provenance.
//
// Three things must hold across a restart, which is the only thing that really
// tests persistence:
//
//   • a message with metadata writes it and reads it back identically;
//   • a message WITHOUT metadata writes NULL, exactly as every row written
//     before this column existed holds NULL — so old conversations keep
//     loading, with no metadata and no error;
//   • the raw column never escapes the storage layer: callers get a parsed
//     object or `undefined`, never a JSON string that something upstream might
//     mistake for text and put in front of a model.
//
// Driven against a small fake of the expo-sqlite surface `database.ts` uses,
// because a real engine is not available in CI (see migrations.test.ts). The
// fake stores the bound parameters verbatim, so what is asserted is what would
// have gone into SQLite.

import { saveMessage, getMessages, MIGRATIONS } from "../database";
import { generationMetadataFromRun } from "../../llm/generation-metadata";
import type { RunRecord } from "../../llm/run-record";
import type { Message } from "../../orchestrator/types";

type Row = Record<string, unknown>;

/** Rows as the fake DB holds them, keyed the way the INSERT binds them. */
const rows: Row[] = [];

const COLUMNS = [
  "id",
  "conversation_id",
  "role",
  "content",
  "tool_call",
  "tool_result",
  "model_used",
  "latency_ms",
  "generation_meta",
  "reasoning",
  "created_at",
];

jest.mock("expo-sqlite", () => ({
  openDatabaseAsync: jest.fn(async () => ({
    async execAsync() {},
    async getFirstAsync() {
      // PRAGMA user_version — pretend the DB is already current so the fake
      // does not have to execute migration SQL.
      return { user_version: 99 };
    },
    async withTransactionAsync(cb: () => Promise<void>) {
      await cb();
    },
    async runAsync(sql: string, ...params: unknown[]) {
      if (!/INSERT INTO messages/i.test(sql)) return;
      const row: Row = {};
      COLUMNS.forEach((c, i) => (row[c] = params[i]));
      rows.push(row);
    },
    async getAllAsync(sql: string, conversationId: string) {
      if (!/FROM messages/i.test(sql)) return [];
      // Mirrors the SELECT's aliases, which is the mapping under test.
      return rows
        .filter((r) => r.conversation_id === conversationId)
        .map((r) => ({
          id: r.id,
          conversationId: r.conversation_id,
          role: r.role,
          content: r.content,
          toolCall: r.tool_call,
          toolResult: r.tool_result,
          modelUsed: r.model_used,
          latencyMs: r.latency_ms,
          generationMeta: r.generation_meta,
          reasoning: r.reasoning,
          createdAt: r.created_at,
        }));
    },
  })),
}));

jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "/docs/",
  getInfoAsync: jest.fn(async () => ({ exists: false })),
}));

const run: RunRecord = {
  purpose: "foreground",
  at: 1_700_000_000_000,
  backend: "qualcomm_npu",
  backendLabel: "Qualcomm GenieX / QAIRT",
  computeLabel: "Hexagon HTP / NPU",
  modelName: "Gemma 3n E4B it",
  modelId: "row-gemma",
  artifactLabel: "w4a16 context bundle",
  soc: "SM8850",
  ttftMs: 180,
  generatedTokens: 18,
  decodeTokensPerSecond: 13.9,
  totalMs: 3800,
  stopReason: "eos",
  historyTrimmed: true,
};

const message = (over: Partial<Message> = {}): Message => ({
  id: "m1",
  conversationId: "c1",
  role: "assistant",
  content: "Providence.",
  createdAt: 1,
  ...over,
});

beforeEach(() => {
  rows.length = 0;
});

describe("the messages table round-trip", () => {
  it("writes the metadata as JSON and reads it back as the same object", async () => {
    const generation = generationMetadataFromRun(run, { generations: 1 });
    await saveMessage(message({ generation }));

    expect(typeof rows[0].generation_meta).toBe("string");

    const [back] = await getMessages("c1");
    expect(back.generation).toEqual(generation);
    expect(back.generation?.modelName).toBe("Gemma 3n E4B it");
    expect(back.generation?.historyTrimmed).toBe(true);
    // Absent on this lane, and still absent after the round trip.
    expect("prefillMs" in back.generation!).toBe(false);
  });

  it("writes NULL for a message with no metadata, and reads it back with none", async () => {
    await saveMessage(message({ id: "m2" }));

    expect(rows[0].generation_meta).toBeNull();

    const [back] = await getMessages("c1");
    expect(back.generation).toBeUndefined();
    expect(back.content).toBe("Providence.");
  });

  it("a row written before the column existed still loads", async () => {
    // What an upgraded install actually has: the ALTER TABLE added the column
    // with no default, so every pre-existing message holds NULL there.
    await saveMessage(message({ id: "legacy" }));
    rows[0].generation_meta = null;

    const [back] = await getMessages("c1");
    expect(back.id).toBe("legacy");
    expect(back.generation).toBeUndefined();
  });

  it("a corrupt blob degrades to no metadata rather than failing the load", async () => {
    await saveMessage(message({ id: "bad" }));
    rows[0].generation_meta = "{not json";

    const [back] = await getMessages("c1");
    expect(back.content).toBe("Providence.");
    expect(back.generation).toBeUndefined();
  });

  it("never hands the raw column out — a Message has `generation`, never `generationMeta`", async () => {
    // The column name must not leak: an unparsed JSON string on a Message is a
    // string something upstream could treat as text, and text is what reaches
    // the model.
    await saveMessage(message({ generation: generationMetadataFromRun(run) }));
    const [back] = await getMessages("c1");

    expect("generationMeta" in back).toBe(false);
    expect(Object.keys(back)).toContain("generation");
  });

  it("carries no metadata on user messages, which never have any", async () => {
    await saveMessage(message({ id: "u1", role: "user", content: "hi" }));
    const [back] = await getMessages("c1");
    expect(back.role).toBe("user");
    expect(back.generation).toBeUndefined();
  });
});

describe("the migration that adds the column", () => {
  const v8 = MIGRATIONS.find((m) => m.version === 8);

  it("exists, and adds a nullable TEXT column to messages", () => {
    expect(v8).toBeDefined();
    expect(v8!.sql).toMatch(/ALTER TABLE messages ADD COLUMN generation_meta TEXT/i);
  });

  it("backfills nothing — an old message has no provenance, and saying so is correct", () => {
    // Deliberately no UPDATE: unlike the v4 `trust` migration, there is no
    // honest value to write into existing rows. NULL means "unknown", which is
    // exactly what is true of a turn taken before anything recorded this.
    expect(v8!.sql).not.toMatch(/UPDATE messages/i);
  });

  it("is in the chain, and nothing after it touches this column or any row", () => {
    // It was the newest migration when it was written and is not any more,
    // which is fine and is why this no longer asserts a position. A later
    // migration may ADD another nullable column to `messages` — v14 does, for
    // retained reasoning. What must stay true is narrower, and is the thing
    // that would actually break an upgraded install: no later migration may
    // name `generation_meta`, and none may rewrite or delete existing rows.
    expect(MIGRATIONS.some((m) => m.version === 8)).toBe(true);
    for (const later of MIGRATIONS.filter((m) => m.version > 8)) {
      expect({
        version: later.version,
        touchesTheColumn: /generation_meta/i.test(later.sql),
        rewritesRows: new RegExp("\\b(UPDATE|DELETE|DROP)\\b", "i").test(later.sql),
      }).toEqual({ version: later.version, touchesTheColumn: false, rewritesRows: false });
    }
  });
});
