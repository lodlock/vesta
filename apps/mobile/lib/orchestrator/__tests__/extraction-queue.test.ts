// Memory extraction, deferred without losing per-turn provenance.
//
// The old design ran extraction inline, as a second generation fired the moment
// the assistant finished. On llama.cpp that was nearly free — it shared the
// cached prefix. On QAIRT it was the bug: that backend keeps a real KV cache
// with an append-only write offset, so the extraction prompt and its "[]" reply
// were written INTO the conversation the model kept attending to, and the
// offset they added is what eventually refused an ordinary "hello there".
//
// The turn now records what it would have extracted and stops. The work runs at
// a boundary where the session is being discarded anyway. What must NOT be lost
// in that move is which turn each fact came from — so the queue carries message
// ids, and the batched prompt numbers its turns so answers can be mapped back.

jest.mock("uuid", () => ({ v4: () => "queued-id" }));

const mockGenerate = jest.fn();
const mockIsLoaded = jest.fn(() => true);
const mockStop = jest.fn(async () => {});

jest.mock("../../llm/llm-engine", () => ({
  generate: (...args: unknown[]) => mockGenerate(...(args as [])),
  isLoaded: () => mockIsLoaded(),
  stopGeneration: () => mockStop(),
}));

const mockDb = {
  enqueue: jest.fn(async (..._a: unknown[]) => {}),
  pending: jest.fn(async (..._a: unknown[]) => [] as unknown[]),
  clear: jest.fn(async (..._a: unknown[]) => {}),
  bump: jest.fn(async (..._a: unknown[]) => {}),
  saveMemory: jest.fn(async (..._a: unknown[]) => {}),
  allMemories: jest.fn(async (..._a: unknown[]) => [] as unknown[]),
};

jest.mock("../../storage/database", () => ({
  saveMemory: (...a: unknown[]) => mockDb.saveMemory(...(a as [])),
  getAllMemories: () => mockDb.allMemories(),
  getTopMemories: jest.fn(async () => []),
  findMemoryByContent: jest.fn(async () => null),
  bumpMemoryAccess: jest.fn(async () => {}),
  decayMemories: jest.fn(async () => {}),
  enqueuePendingExtraction: (...a: unknown[]) => mockDb.enqueue(...(a as [])),
  getPendingExtractions: (...a: unknown[]) => mockDb.pending(...(a as [])),
  clearPendingExtractions: (...a: unknown[]) => mockDb.clear(...(a as [])),
  bumpPendingExtractionAttempts: (...a: unknown[]) => mockDb.bump(...(a as [])),
}));

import {
  queueMemoryExtraction,
  buildExtractionPrompt,
  drainPendingExtractions,
} from "../memory-manager";

const row = (n: number) => ({
  id: `p${n}`,
  conversationId: "c1",
  messageId: `m${n}`,
  userText: `fact number ${n}`,
  lang: "en",
  attempts: 0,
  createdAt: n,
});

const replied = (text: string) => ({
  text,
  content: text,
  reasoningContent: "",
  tokensPredicted: 5,
  tokensEvaluated: 10,
  timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 10 },
  stoppedByLimit: false,
  stoppedByUser: false,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockIsLoaded.mockReturnValue(true);
  mockDb.pending.mockResolvedValue([]);
  mockDb.allMemories.mockResolvedValue([]);
});

describe("queueMemoryExtraction", () => {
  it("persists the turn and runs NO generation", async () => {
    await queueMemoryExtraction({
      conversationId: "c1",
      messageId: "m1",
      userText: "I drink tea at 7am",
      lang: "en",
    });

    expect(mockDb.enqueue).toHaveBeenCalledTimes(1);
    // The whole point: the turn must not touch the model, because touching it
    // is what advanced the KV offset and contaminated the conversation.
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("carries the provenance a later batched pass needs", async () => {
    await queueMemoryExtraction({
      conversationId: "c1",
      messageId: "m7",
      userText: "I drink tea at 7am",
      lang: "en",
    });

    const entry = mockDb.enqueue.mock.calls[0][0] as Record<string, unknown>;
    expect(entry.conversationId).toBe("c1");
    expect(entry.messageId).toBe("m7");
    expect(entry.userText).toBe("I drink tea at 7am");
    expect(entry.lang).toBe("en");
  });
});

describe("buildExtractionPrompt", () => {
  it("numbers the turns so a fact can be traced back to one", () => {
    const messages = buildExtractionPrompt(
      [
        { messageId: "m1", userText: "I drink tea" },
        { messageId: "m2", userText: "I live in Turin" },
      ],
      "en",
    );

    expect(messages[0].content).toContain("[1] I drink tea");
    expect(messages[0].content).toContain("[2] I live in Turin");
  });

  it("is standalone — it does not replay the conversation", () => {
    const messages = buildExtractionPrompt(
      [{ messageId: "m1", userText: "I drink tea" }],
      "en",
    );

    // One user message, no chat history appended. Sharing the chat's prefix is
    // exactly what used to contaminate it, and is pointless here because the
    // session is about to be reset anyway.
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("user");
  });

  it("keeps the safeguards that stop invented or duplicated facts", () => {
    const en = buildExtractionPrompt(
      [{ messageId: "m1", userText: "x" }],
      "en",
    )[0].content;

    expect(en).toMatch(/Do not invent anything/i);
    expect(en).toMatch(/already known/i);
    expect(en).toMatch(/Time context/i);
  });

  it("asks in Italian when the user's language is Italian", () => {
    const it = buildExtractionPrompt(
      [{ messageId: "m1", userText: "x" }],
      "it",
    )[0].content;

    expect(it).toMatch(/Non inventare nulla/i);
  });
});

describe("drainPendingExtractions", () => {
  it("does nothing when the queue is empty", async () => {
    await drainPendingExtractions();

    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("does nothing when no model is loaded", async () => {
    mockIsLoaded.mockReturnValue(false);
    mockDb.pending.mockResolvedValue([row(1)]);

    await drainPendingExtractions();

    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("declares no conversation, so it cannot continue a live chat's KV", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    mockGenerate.mockResolvedValue(replied("[]"));

    await drainPendingExtractions();

    const options = mockGenerate.mock.calls[0][1] as Record<string, unknown>;
    expect(options.conversationId).toBeNull();
    expect(options.purpose).toBe("extraction");
  });

  it("runs ONE pass for several pending turns", async () => {
    mockDb.pending.mockResolvedValue([row(1), row(2), row(3)]);
    mockGenerate.mockResolvedValue(replied("[]"));

    await drainPendingExtractions();

    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it("files each fact under the turn that stated it", async () => {
    mockDb.pending.mockResolvedValue([row(1), row(2)]);
    mockGenerate.mockResolvedValue(
      replied(
        '[{"turn": 2, "category": "fact", "content": "Lives in Turin"}]',
      ),
    );

    await drainPendingExtractions();

    const saved = mockDb.saveMemory.mock.calls[0][0] as Record<string, unknown>;
    // Turn 2 is row(2), whose message id is m2 — the per-turn provenance the
    // batching had to preserve.
    expect(saved.sourceMessageId).toBe("m2");
  });

  it("keeps a fact whose turn number is missing, filed under the newest turn", async () => {
    mockDb.pending.mockResolvedValue([row(1), row(2)]);
    mockGenerate.mockResolvedValue(
      replied('[{"category": "fact", "content": "Drinks tea"}]'),
    );

    await drainPendingExtractions();

    // The fact was still stated; a slightly wrong source id is a smaller loss
    // than dropping the memory over a missing index.
    const saved = mockDb.saveMemory.mock.calls[0][0] as Record<string, unknown>;
    expect(saved.sourceMessageId).toBe("m2");
  });

  it("clears the queue only after the memories are stored", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    mockGenerate.mockResolvedValue(
      replied('[{"turn": 1, "category": "fact", "content": "Drinks tea"}]'),
    );
    const order: string[] = [];
    mockDb.saveMemory.mockImplementation(async () => {
      order.push("save");
    });
    mockDb.clear.mockImplementation(async () => {
      order.push("clear");
    });

    await drainPendingExtractions();

    expect(order).toEqual(["save", "clear"]);
  });

  it("leaves the queue alone when the pass fails, and counts the attempt", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    mockGenerate.mockRejectedValue(new Error("Input prompt too long"));

    await drainPendingExtractions();

    // Deleting on failure would silently lose the turn; retrying forever would
    // block the queue on one bad row. So: keep it, and count.
    expect(mockDb.clear).not.toHaveBeenCalled();
    expect(mockDb.bump).toHaveBeenCalledWith(["p1"]);
  });

  it("clears the queue for an empty result, which is a real answer", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    mockGenerate.mockResolvedValue(replied("[]"));

    await drainPendingExtractions();

    // "[]" means the model looked and found nothing worth remembering. Leaving
    // the row would re-ask the same question forever.
    expect(mockDb.clear).toHaveBeenCalledWith(["p1"]);
  });

  it("skips rows that have already failed too often", async () => {
    mockDb.pending.mockResolvedValue([]);

    await drainPendingExtractions();

    // The bound is applied in the query, so a poison row stops being selected
    // rather than being re-read and re-skipped every boundary.
    const [maxAttempts] = mockDb.pending.mock.calls[0] as unknown as number[];
    expect(maxAttempts).toBeGreaterThan(0);
  });
});
