// Editing and forgetting a memory, and the thing that makes either of them
// actually take effect.
//
// The storage test proves the row changes. That is not the same as LODNARB
// changing its mind, because a memory reaches the model through the SYSTEM
// PROMPT, and on the QAIRT backend the system prompt of a live conversation is
// whatever was prefilled when the conversation started — its incremental chat
// template renders only the tail of the message array for a continuation. Edit
// a memory and walk back into the same chat, and the old wording is still in
// the KV, unreachable and still being attended to.
//
// So the claim under test is not "the row changed" but "the next prompt is
// built from the new rows AND the retained one was dropped". The second half
// is a single call, and it is the one nothing else in the app would have made:
// the session boundary only fires on switching or starting a conversation, and
// a user coming back from fixing a memory is in the chat they left.

jest.mock("uuid", () => ({ v4: () => "test-uuid" }));

const mockReset = jest.fn(async () => {});
jest.mock("../../llm/llm-engine", () => ({
  // The three engine readers the fallback executor needs for its ports. The
  // orchestrator's first generation now goes through `generateWithFallback`,
  // which reads the loaded SESSION before it calls `generate` — `null` here
  // means "no exact installed identity", so these suites exercise the real
  // executor and it terminates at the primary failure exactly as before.
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
  stopGeneration: jest.fn(),
  resetConversationSession: (...a: unknown[]) => mockReset(...(a as [])),
}));

// A stand-in for the memories table, shared by the fake storage functions
// below so an edit made through `editMemory` is visible to the next
// `getMemoriesForPrompt` — which is the whole path being asserted.
// `mock`-prefixed because jest hoists module factories above the file and only
// such bindings may be referenced from one.
let mockRows: Memory[] = [];

jest.mock("../../storage/database", () => ({
  saveMemory: jest.fn(),
  getAllMemories: jest.fn(),
  getTopMemories: jest.fn(async () => mockRows),
  findMemoryByContent: jest.fn(),
  bumpMemoryAccess: jest.fn(),
  decayMemories: jest.fn(),
  deleteMemory: jest.fn(async (id: string) => {
    mockRows = mockRows.filter((r) => r.id !== id);
  }),
  listMemoriesWithSource: jest.fn(async () =>
    mockRows.map((r) => ({
      ...r,
      sourceConversationId: null,
      sourceConversationTitle: null,
      sourceText: null,
      sourceCreatedAt: null,
    })),
  ),
  updateMemoryContent: jest.fn(async (id: string, content: string) => {
    mockRows = mockRows.map((r) => (r.id === id ? { ...r, content } : r));
  }),
  enqueuePendingExtraction: jest.fn(),
  getPendingExtractions: jest.fn(async () => []),
  clearPendingExtractions: jest.fn(),
  bumpPendingExtractionAttempts: jest.fn(),
}));

import {
  listMemories,
  editMemory,
  forgetMemory,
  getMemoriesForPrompt,
  EmptyMemoryError,
  MemoryTooLongError,
  MEMORY_CONTENT_MAX,
} from "../memory-manager";
import { updateMemoryContent, deleteMemory } from "../../storage/database";
import type { Memory } from "../../storage/database";

function mem(id: string, content: string, createdAt: number): Memory {
  return {
    id,
    category: "topic_interest",
    content,
    sourceMessageId: null,
    confidence: 1,
    accessCount: 0,
    createdAt,
    lastAccessed: createdAt,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRows = [
    mem("m-badger", "the user is interested in badgers", 1000),
    mem("m-coffee", "the user drinks coffee black", 2000),
  ];
});

describe("listMemories", () => {
  test("returns the stored memories with their provenance fields", async () => {
    const listed = await listMemories();
    expect(listed.map((m) => m.id)).toEqual(["m-badger", "m-coffee"]);
    expect(listed[0]).toHaveProperty("sourceConversationTitle", null);
  });
});

describe("editMemory", () => {
  test("writes the trimmed content and returns what was stored", async () => {
    const stored = await editMemory("m-badger", "  the user is interested in beavers  ");
    expect(stored).toBe("the user is interested in beavers");
    expect(updateMemoryContent).toHaveBeenCalledWith(
      "m-badger",
      "the user is interested in beavers",
    );
  });

  test("the edited wording is what the NEXT prompt carries", async () => {
    const before = await getMemoriesForPrompt();
    expect(before).toContain("badgers");

    await editMemory("m-badger", "the user is interested in beavers");

    const after = await getMemoriesForPrompt();
    expect(after).toContain("beavers");
    // The correction is worthless if the mistake rides along beside it.
    expect(after).not.toContain("badgers");
  });

  test("unrelated memories still appear after an edit", async () => {
    await editMemory("m-badger", "the user is interested in beavers");
    expect(await getMemoriesForPrompt()).toContain("the user drinks coffee black");
  });

  test("drops the runtime's retained prompt, so a live chat cannot keep injecting the old value", async () => {
    await editMemory("m-badger", "the user is interested in beavers");
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  test("a failed session reset does not fail the edit that already landed", async () => {
    mockReset.mockRejectedValueOnce(new Error("runtime is busy"));
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      editMemory("m-badger", "the user is interested in beavers"),
    ).resolves.toBe("the user is interested in beavers");
    expect(await getMemoriesForPrompt()).toContain("beavers");
    warn.mockRestore();
  });

  describe("rejects content that must never be stored", () => {
    test.each([
      ["empty", ""],
      ["whitespace only", "   \n\t  "],
    ])("%s", async (_label, input) => {
      await expect(editMemory("m-badger", input)).rejects.toBeInstanceOf(
        EmptyMemoryError,
      );
    });

    test("longer than extraction would ever have written", async () => {
      await expect(
        editMemory("m-badger", "b".repeat(MEMORY_CONTENT_MAX)),
      ).rejects.toBeInstanceOf(MemoryTooLongError);
    });

    test("a rejected edit writes nothing and resets nothing", async () => {
      await expect(editMemory("m-badger", "  ")).rejects.toBeInstanceOf(
        EmptyMemoryError,
      );
      expect(updateMemoryContent).not.toHaveBeenCalled();
      expect(mockReset).not.toHaveBeenCalled();
      expect(await getMemoriesForPrompt()).toContain("badgers");
    });
  });
});

describe("forgetMemory", () => {
  test("deletes exactly the named memory", async () => {
    await forgetMemory("m-badger");
    expect(deleteMemory).toHaveBeenCalledWith("m-badger");
    expect((await listMemories()).map((m) => m.id)).toEqual(["m-coffee"]);
  });

  test("the deleted memory is absent from the next prompt", async () => {
    expect(await getMemoriesForPrompt()).toContain("badgers");
    await forgetMemory("m-badger");
    expect(await getMemoriesForPrompt()).not.toContain("badgers");
  });

  test("unrelated memories still appear after a delete", async () => {
    await forgetMemory("m-badger");
    expect(await getMemoriesForPrompt()).toContain("the user drinks coffee black");
  });

  test("drops the runtime's retained prompt", async () => {
    await forgetMemory("m-badger");
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  test("forgetting the last memory leaves no memories section at all", async () => {
    await forgetMemory("m-badger");
    await forgetMemory("m-coffee");
    // null, not an empty bullet list: buildStablePrefix omits the whole
    // section, so the prompt does not announce an empty thing it knows.
    expect(await getMemoriesForPrompt()).toBeNull();
  });
});
