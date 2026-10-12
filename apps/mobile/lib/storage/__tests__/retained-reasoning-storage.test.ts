// A tool turn's Thinking block survives a conversation RELOAD.
//
// `lib/orchestrator/__tests__/retained-reasoning.test.ts` holds the live half:
// a turn whose visible answer is the tool's own sentence carries the reasoning
// it streamed as a sibling of `content`. That fix was in-memory only, and the
// device showed the gap it left: QAIRT Qwen3 0.6B produced 986 characters of
// reasoning, `general_chat` ran, the Thinking block was there — and leaving the
// conversation and coming back lost it, because `saveMessage` wrote no column
// for it.
//
// So these cases are about SQLite, not about the renderer:
//
//   • a tool turn's reasoning is written and reads back identically;
//   • a PROSE turn stores NULL, because its reasoning is already inside
//     `content` and a second copy would be drawn twice;
//   • a row written before the column existed still loads, with no reasoning
//     and no error;
//   • the hydrated message carries `reasoning`, and a hydrated message changes
//     not one byte of the next turn's prompt — the column must not become a
//     new way for chain-of-thought to re-enter model history (`docs/BUGS.md`
//     #54).
//
// Driven against the same small fake of the expo-sqlite surface
// `database.ts` uses as generation-metadata-storage.test.ts, so what is
// asserted is what would have gone into SQLite.

import { saveMessage, getMessages, MIGRATIONS } from "../database";
import { MAX_RETAINED_REASONING_CHARS, type Message } from "../../orchestrator/types";

type Row = Record<string, unknown>;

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

/** The device's own shape: the tool's sentence, with the block beside it. */
const REASONING =
  "The user is greeting me and asking how I am. This is small talk, not an " +
  "action, so general_chat is the right tool.";

const toolTurn = (over: Partial<Message> = {}): Message => ({
  id: "m-tool",
  conversationId: "c1",
  role: "assistant",
  content: "Doing well, thanks for asking!",
  toolCall: JSON.stringify({ tool: "general_chat", parameters: {} }),
  toolResult: JSON.stringify({ success: true }),
  reasoning: REASONING,
  createdAt: 1,
  ...over,
});

beforeEach(() => {
  rows.length = 0;
});

describe("the messages table round-trip", () => {
  it("writes a tool turn's reasoning and reads back the same block", async () => {
    await saveMessage(toolTurn());

    expect(rows[0].reasoning).toBe(REASONING);

    const [back] = await getMessages("c1");
    expect(back.reasoning).toBe(REASONING);
    // The markers are not stored: this is the presentation value a collapsible
    // block renders, exactly as the orchestrator produced it.
    expect(back.reasoning).not.toContain("<think>");
    // And the visible answer is still the tool's own sentence.
    expect(back.content).toBe("Doing well, thanks for asking!");
  });

  it("writes NULL for a prose turn, whose reasoning is already in `content`", async () => {
    await saveMessage({
      id: "m-prose",
      conversationId: "c1",
      role: "assistant",
      content: "<think>Just a friendly reply.</think>I'm doing well, thank you!",
      createdAt: 2,
    });

    expect(rows[0].reasoning).toBeNull();

    const [back] = await getMessages("c1");
    // Absent, not empty: a renderer must not draw an empty Thinking block, and
    // the one in `content` is the block to show.
    expect(back.reasoning).toBeUndefined();
    expect(back.content).toContain("<think>");
  });

  it("stores an empty block as NULL, so `nothing to show` has one shape", async () => {
    await saveMessage(toolTurn({ id: "m-empty", reasoning: "" }));
    expect(rows[0].reasoning).toBeNull();
    const [back] = await getMessages("c1");
    expect("reasoning" in back).toBe(false);
  });

  it("a row written before the column existed still loads", async () => {
    await saveMessage(toolTurn({ id: "legacy" }));
    rows[0].reasoning = null;

    const [back] = await getMessages("c1");
    expect(back.id).toBe("legacy");
    expect(back.reasoning).toBeUndefined();
    expect(back.content).toBe("Doing well, thanks for asking!");
  });

  it("keeps a bounded block whole — the cap is applied upstream, not here", async () => {
    // The orchestrator caps at MAX_RETAINED_REASONING_CHARS; storage stores
    // what it is given. A second truncation here would silently disagree with
    // what the live turn showed.
    const capped = "x".repeat(MAX_RETAINED_REASONING_CHARS);
    await saveMessage(toolTurn({ id: "m-capped", reasoning: capped }));
    const [back] = await getMessages("c1");
    expect(back.reasoning).toHaveLength(MAX_RETAINED_REASONING_CHARS);
  });

  it("survives several reloads of the same conversation", async () => {
    await saveMessage(toolTurn());
    const first = await getMessages("c1");
    const second = await getMessages("c1");
    expect(second[0].reasoning).toBe(first[0].reasoning);
  });
});

describe("a hydrated block still cannot reach the model", () => {
  /**
   * The chain, in two halves that meet here.
   *
   * This half: hydration adds EXACTLY one key to the message, `reasoning`, and
   * puts the text in no field a prompt is ever built from. The other half is
   * `lib/orchestrator/__tests__/retained-reasoning.test.ts`, which drives
   * `processMessage` over a message of this exact shape and asserts the next
   * turn's prompt is byte-identical with and without the sibling. Neither test
   * can make the claim alone: one knows what SQLite returns, the other knows
   * what reaches a lane.
   */
  it("adds exactly one key, and it is not one a prompt reads", async () => {
    await saveMessage(toolTurn());
    const [hydrated] = await getMessages("c1");

    const { reasoning, ...rest } = hydrated;
    expect(reasoning).toBe(REASONING);
    // `generationMeta` must not leak either — the SELECT aliases it and the
    // mapper consumes it, exactly as it did before this column existed.
    expect(Object.keys(rest).sort()).toEqual(
      [
        "content",
        "conversationId",
        "createdAt",
        "id",
        "latencyMs",
        "modelUsed",
        "role",
        "toolCall",
        "toolResult",
      ].sort(),
    );
    // Every field a prompt is built from, flattened: the reasoning is in none
    // of them.
    const promptVisible = [
      hydrated.content,
      hydrated.toolCall ?? "",
      hydrated.toolResult ?? "",
    ].join("\n");
    expect(promptVisible).not.toMatch(/small talk/i);
    expect(promptVisible).toContain("Doing well, thanks for asking!");
  });
});

describe("the migration that adds the column", () => {
  const v14 = MIGRATIONS.find((m) => m.version === 14);

  it("exists, and adds a nullable TEXT column to messages", () => {
    expect(v14).toBeDefined();
    expect(v14!.sql).toMatch(/ALTER TABLE messages ADD COLUMN reasoning TEXT/i);
  });

  it("backfills nothing — an old turn retained no reasoning, and NULL says so", () => {
    expect(v14!.sql).not.toMatch(/UPDATE messages/i);
  });
});
