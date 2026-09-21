// The storage half of user-editable memory.
//
// Three claims, and each of them is a way the obvious implementation goes
// wrong:
//
//   • an edit is an UPDATE, not a REPLACE. `saveMemory` is INSERT OR REPLACE,
//     which is a delete plus an insert — reuse it to change a word and the row
//     keeps its id while silently losing `created_at`, `access_count` and
//     `source_message_id`, which is the provenance the screen is showing an
//     inch away from the field being edited.
//   • an edit touches exactly one row, and a delete deletes exactly one row.
//     Both are `WHERE id = ?`, and both are asserted against a store holding
//     several memories, because "it worked" on a single-row table proves
//     nothing about the WHERE clause.
//   • provenance is read, never invented. A memory whose source message is
//     gone reads back with null source fields rather than a filled-in guess.
//
// Driven against a small fake of the expo-sqlite surface `database.ts` uses —
// a real engine is not available in CI (see migrations.test.ts). The fake
// executes the UPDATE and DELETE against its own rows and performs the LEFT
// JOIN by hand, so what is asserted is the behaviour the SQL describes.

import {
  listMemoriesWithSource,
  updateMemoryContent,
  deleteMemory,
  type Memory,
} from "../database";

interface MemRow {
  id: string;
  category: Memory["category"];
  content: string;
  source_message_id: string | null;
  confidence: number;
  access_count: number;
  created_at: number;
  last_accessed: number;
}

interface MsgRow {
  id: string;
  conversation_id: string;
  content: string;
  created_at: number;
}

interface ConvRow {
  id: string;
  title: string | null;
}

const store = {
  memories: [] as MemRow[],
  messages: [] as MsgRow[],
  conversations: [] as ConvRow[],
};

jest.mock("expo-sqlite", () => ({
  openDatabaseAsync: jest.fn(async () => ({
    async execAsync() {},
    async getFirstAsync() {
      // Pretend the schema is already current so the fake need not run
      // migration SQL.
      return { user_version: 99 };
    },
    async withTransactionAsync(cb: () => Promise<void>) {
      await cb();
    },
    async runAsync(sql: string, ...params: unknown[]) {
      if (/^UPDATE memories SET content/i.test(sql.trim())) {
        const [content, id] = params as [string, string];
        for (const row of store.memories) {
          if (row.id === id) row.content = content;
        }
        return;
      }
      if (/^DELETE FROM memories WHERE id/i.test(sql.trim())) {
        const [id] = params as [string];
        store.memories = store.memories.filter((r) => r.id !== id);
        return;
      }
      throw new Error(`unexpected write: ${sql}`);
    },
    async getAllAsync(sql: string) {
      if (!/FROM memories m/i.test(sql)) return [];
      // The LEFT JOIN, by hand: a missing message (or a message whose
      // conversation is gone) contributes nulls rather than dropping the row.
      return [...store.memories]
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .map((m) => {
          const src =
            store.messages.find((x) => x.id === m.source_message_id) ?? null;
          const conv = src
            ? (store.conversations.find((c) => c.id === src.conversation_id) ??
              null)
            : null;
          return {
            ...m,
            source_conversation_id: src?.conversation_id ?? null,
            source_conversation_title: conv ? conv.title : null,
            source_text: src?.content ?? null,
            source_created_at: src?.created_at ?? null,
          };
        });
    },
  })),
}));

function mem(over: Partial<MemRow> & { id: string }): MemRow {
  return {
    category: "topic_interest",
    content: "likes badgers",
    source_message_id: null,
    confidence: 1,
    access_count: 3,
    created_at: 1000,
    last_accessed: 5000,
    ...over,
  };
}

beforeEach(() => {
  store.memories = [
    mem({ id: "m-badger", content: "likes badgers", source_message_id: "msg-1" }),
    mem({
      id: "m-coffee",
      category: "preference",
      content: "drinks coffee black",
      created_at: 2000,
      source_message_id: "msg-2",
    }),
    // No source at all: written before the extraction queue carried message
    // ids, or by a pass that could not attribute the turn.
    mem({ id: "m-orphan", category: "fact", content: "lives in Turin", created_at: 3000 }),
  ];
  store.messages = [
    { id: "msg-1", conversation_id: "c1", content: "badgers... I mean beavers", created_at: 900 },
    { id: "msg-2", conversation_id: "c2", content: "black, no sugar", created_at: 1900 },
  ];
  store.conversations = [
    { id: "c1", title: "Wildlife" },
    // Never named — a real state: titles are generated, not guaranteed.
    { id: "c2", title: null },
  ];
});

describe("listMemoriesWithSource", () => {
  test("lists every stored memory, newest first", async () => {
    const rows = await listMemoriesWithSource();
    expect(rows.map((r) => r.id)).toEqual(["m-orphan", "m-coffee", "m-badger"]);
  });

  test("carries the source conversation, its title, and the turn's own text", async () => {
    const rows = await listMemoriesWithSource();
    const badger = rows.find((r) => r.id === "m-badger")!;
    expect(badger).toMatchObject({
      sourceMessageId: "msg-1",
      sourceConversationId: "c1",
      sourceConversationTitle: "Wildlife",
      sourceText: "badgers... I mean beavers",
      sourceCreatedAt: 900,
    });
  });

  test("an untitled source conversation reports null, not a stand-in", async () => {
    const rows = await listMemoriesWithSource();
    const coffee = rows.find((r) => r.id === "m-coffee")!;
    expect(coffee.sourceConversationId).toBe("c2");
    expect(coffee.sourceConversationTitle).toBeNull();
    expect(coffee.sourceCreatedAt).toBe(1900);
  });

  test("a memory with no source reads back with every source field null", async () => {
    const rows = await listMemoriesWithSource();
    const orphan = rows.find((r) => r.id === "m-orphan")!;
    expect(orphan.sourceMessageId).toBeNull();
    expect(orphan.sourceConversationId).toBeNull();
    expect(orphan.sourceConversationTitle).toBeNull();
    expect(orphan.sourceText).toBeNull();
    expect(orphan.sourceCreatedAt).toBeNull();
    // ...and it is still a whole memory, with its own timestamp to fall back on.
    expect(orphan.content).toBe("lives in Turin");
    expect(orphan.createdAt).toBe(3000);
  });

  test("a source message deleted with its conversation leaves the memory intact", async () => {
    store.messages = [];
    store.conversations = [];
    const rows = await listMemoriesWithSource();
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.sourceCreatedAt === null)).toBe(true);
    // The id the memory was written with is still the truth about it, even
    // though the message it points at is gone.
    expect(rows.find((r) => r.id === "m-badger")!.sourceMessageId).toBe("msg-1");
  });
});

describe("updateMemoryContent", () => {
  test("changes the content of the named memory", async () => {
    await updateMemoryContent("m-badger", "likes beavers");
    const rows = await listMemoriesWithSource();
    expect(rows.find((r) => r.id === "m-badger")!.content).toBe("likes beavers");
  });

  test("preserves the id — the edit is the same row, not a replacement", async () => {
    const before = await listMemoriesWithSource();
    await updateMemoryContent("m-badger", "likes beavers");
    const after = await listMemoriesWithSource();
    expect(after.map((r) => r.id).sort()).toEqual(before.map((r) => r.id).sort());
  });

  test("does not duplicate: the row count is unchanged", async () => {
    await updateMemoryContent("m-badger", "likes beavers");
    expect(await listMemoriesWithSource()).toHaveLength(3);
  });

  test("leaves provenance, category and the ranking columns untouched", async () => {
    await updateMemoryContent("m-badger", "likes beavers");
    const row = store.memories.find((r) => r.id === "m-badger")!;
    expect(row).toMatchObject({
      category: "topic_interest",
      source_message_id: "msg-1",
      created_at: 1000,
      access_count: 3,
      confidence: 1,
      last_accessed: 5000,
    });
  });

  test("touches no other memory", async () => {
    await updateMemoryContent("m-badger", "likes beavers");
    expect(store.memories.find((r) => r.id === "m-coffee")!.content).toBe(
      "drinks coffee black",
    );
    expect(store.memories.find((r) => r.id === "m-orphan")!.content).toBe(
      "lives in Turin",
    );
  });
});

describe("deleteMemory", () => {
  test("removes only the target memory", async () => {
    await deleteMemory("m-coffee");
    const rows = await listMemoriesWithSource();
    expect(rows.map((r) => r.id)).toEqual(["m-orphan", "m-badger"]);
  });

  test("leaves the originating message and conversation alone", async () => {
    await deleteMemory("m-coffee");
    expect(store.messages.map((m) => m.id)).toEqual(["msg-1", "msg-2"]);
    expect(store.conversations.map((c) => c.id)).toEqual(["c1", "c2"]);
  });

  test("deleting an id that is not there changes nothing", async () => {
    await deleteMemory("m-nope");
    expect(await listMemoriesWithSource()).toHaveLength(3);
  });
});
