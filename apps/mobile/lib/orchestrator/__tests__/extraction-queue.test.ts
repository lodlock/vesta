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
  // The three engine readers the fallback executor needs for its ports. The
  // orchestrator's first generation now goes through `generateWithFallback`,
  // which reads the loaded SESSION before it calls `generate` — `null` here
  // means "no exact installed identity", so these suites exercise the real
  // executor and it terminates at the primary failure exactly as before.
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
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
  parseExtractionResult,
} from "../memory-manager";
import {
  acquireEngine,
  currentEngineOwner,
  releaseEngine,
  __resetEngineOwnerForTests,
} from "../../llm/engine-owner";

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
  });

  it("says nothing about time contexts — the queued text never has one", () => {
    // The queue stores the user's RAW message, not the annotated rendering the
    // orchestrator builds for the model, so the instruction to ignore
    // [Time context: ...] lines was telling the extractor about something it
    // would never see. Worse, it put the clock in front of a model whose one
    // job is to notice facts about the user: the same salience that made chat
    // answer "This is a new message." with the current date.
    for (const lang of ["en", "it"] as const) {
      const prompt = buildExtractionPrompt(
        [{ messageId: "m1", userText: "I bought a kayak" }],
        lang,
      )[0].content;
      expect(prompt).not.toMatch(/Time context|Contesto temporale/i);
    }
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

describe("category vocabulary is closed", () => {
  // Observed on device: asked for a favourite animal, Gemma replied with
  // category "favorite_animal" — a word it made up by describing the fact.
  // Two barriers already stopped it reaching storage (this filter, and the
  // SQL CHECK on memories.category), but the item was dropped silently and the
  // queue row cleared with it, so the capybara went unrecorded and unretried.
  const invented =
    '[{"turn":1,"category":"favorite_animal","content":"My favorite test animal is the capybara."}]';

  it("rejects an invented category rather than storing it", () => {
    const outcome = parseExtractionResult(invented);

    expect(outcome.items).toHaveLength(0);
    expect(outcome.rejected).toBe(1);
  });

  it("does not coerce an invented category to a plausible one", () => {
    const outcome = parseExtractionResult(invented);

    // "favorite_animal" is arguably preference and arguably topic_interest.
    // A wrong label outlives the mistake: memories are injected into the
    // system prompt of every later turn and never re-checked.
    expect(outcome.items).toEqual([]);
  });

  it("accepts every category LODNARB actually has", () => {
    for (const category of [
      "preference",
      "fact",
      "routine",
      "contact_note",
      "topic_interest",
    ]) {
      const outcome = parseExtractionResult(
        `[{"turn":1,"category":"${category}","content":"x"}]`,
      );

      expect(outcome.items).toHaveLength(1);
      expect(outcome.rejected).toBe(0);
    }
  });

  it("tells an empty answer apart from a discarded one", () => {
    const empty = parseExtractionResult("[]");
    const discarded = parseExtractionResult(invented);

    // Both yield zero memories and mean opposite things: the first is the
    // model saying "nothing here", the second is a fact we could not store.
    expect(empty.items).toHaveLength(0);
    expect(empty.rejected).toBe(0);
    expect(empty.parsed).toBe(true);

    expect(discarded.items).toHaveLength(0);
    expect(discarded.rejected).toBe(1);
    expect(discarded.parsed).toBe(true);
  });

  it("reports prose with no JSON as unparsed, not as an empty answer", () => {
    const outcome = parseExtractionResult("I could not find any facts.");

    expect(outcome.parsed).toBe(false);
    expect(outcome.items).toHaveLength(0);
  });

  it("keeps the valid items when only some of a batch are invented", () => {
    const outcome = parseExtractionResult(
      '[{"turn":1,"category":"preference","content":"Drinks tea"},' +
        '{"turn":2,"category":"favorite_animal","content":"Likes capybaras"}]',
    );

    expect(outcome.items).toHaveLength(1);
    expect(outcome.items[0].category).toBe("preference");
    expect(outcome.rejected).toBe(1);
  });

  it("rejects an item with no category at all", () => {
    const outcome = parseExtractionResult('[{"turn":1,"content":"x"}]');

    expect(outcome.items).toHaveLength(0);
    expect(outcome.rejected).toBe(1);
  });

  it("rejects empty and overlong content", () => {
    const blank = parseExtractionResult(
      '[{"turn":1,"category":"fact","content":"   "}]',
    );
    const huge = parseExtractionResult(
      `[{"turn":1,"category":"fact","content":"${"x".repeat(600)}"}]`,
    );

    expect(blank.rejected).toBe(1);
    expect(huge.rejected).toBe(1);
  });
});

describe("a discarded item keeps its turn queued", () => {
  it("does NOT clear the queue when an item was rejected", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    mockGenerate.mockResolvedValue(
      replied(
        '[{"turn":1,"category":"favorite_animal","content":"Likes capybaras"}]',
      ),
    );

    await drainPendingExtractions();

    // The fact is real and still unrecorded. Clearing here is what lost it.
    expect(mockDb.clear).not.toHaveBeenCalled();
    expect(mockDb.bump).toHaveBeenCalledWith(["p1"]);
  });

  it("does NOT clear the queue when the reply had no JSON at all", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    mockGenerate.mockResolvedValue(replied("Sorry, I cannot help with that."));

    await drainPendingExtractions();

    expect(mockDb.clear).not.toHaveBeenCalled();
    expect(mockDb.bump).toHaveBeenCalledWith(["p1"]);
  });

  it("still saves the valid items before keeping the row", async () => {
    mockDb.pending.mockResolvedValue([row(1), row(2)]);
    mockGenerate.mockResolvedValue(
      replied(
        '[{"turn":1,"category":"preference","content":"Drinks tea"},' +
          '{"turn":2,"category":"favorite_animal","content":"Likes capybaras"}]',
      ),
    );

    await drainPendingExtractions();

    // Retrying re-extracts the tea fact, which is harmless: saving dedupes by
    // content and bumps the existing memory instead of adding a second one.
    expect(mockDb.saveMemory).toHaveBeenCalledTimes(1);
    expect(mockDb.clear).not.toHaveBeenCalled();
  });

  it("gives up after the attempt bound rather than retrying forever", async () => {
    // The bound is applied in the query: a row at the limit stops being
    // selected, so a turn the model never gets right is retried a few times
    // and then left alone.
    mockDb.pending.mockResolvedValue([]);

    await drainPendingExtractions();

    const [maxAttempts] = mockDb.pending.mock.calls[0] as unknown as number[];
    expect(maxAttempts).toBe(3);
  });
});

describe("the prompt spells the category vocabulary as a closed set", () => {
  it("names all five words", () => {
    const prompt = buildExtractionPrompt(
      [{ messageId: "m1", userText: "x" }],
      "en",
    )[0].content;

    for (const category of [
      "preference",
      "fact",
      "routine",
      "contact_note",
      "topic_interest",
    ]) {
      expect(prompt).toContain(category);
    }
  });

  it("says an invented category loses the fact", () => {
    const prompt = buildExtractionPrompt(
      [{ messageId: "m1", userText: "x" }],
      "en",
    )[0].content;

    // The old wording listed the categories as prose one line below the
    // placeholder, and Gemma described the fact instead of choosing one.
    expect(prompt).toMatch(/Never invent a category/i);
    expect(prompt).toMatch(/discarded/i);
  });

  it("gives the same closed set in Italian", () => {
    const prompt = buildExtractionPrompt(
      [{ messageId: "m1", userText: "x" }],
      "it",
    )[0].content;

    expect(prompt).toMatch(/Non inventare mai una categoria/i);
    expect(prompt).toContain("topic_interest");
  });
});

describe("background work has an owner of its own", () => {
  beforeEach(() => {
    __resetEngineOwnerForTests();
  });

  it("takes a background claim for the drain and gives it back", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    let ownerDuringPass!: ReturnType<typeof currentEngineOwner>;
    mockGenerate.mockImplementation(async () => {
      ownerDuringPass = currentEngineOwner();
      return replied("[]");
    });

    await drainPendingExtractions();
    expect(ownerDuringPass?.surface).toBe("background");
    // And NOT assist, which is the other surface with no conversation of its
    // own — the only thing the old `conversationId: null` could say.
    expect(ownerDuringPass?.conversationId).toBeNull();
    expect(currentEngineOwner()).toBeNull();
  });

  it("REFUSES to run while a turn owns the engine, and keeps the queue", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");

    expect(await drainPendingExtractions()).toBe(0);
    // No generation, and — the part that matters — the rows are neither
    // cleared nor counted as a failed attempt. The queue is durable, so the
    // next boundary runs them.
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockDb.clear).not.toHaveBeenCalled();
    expect(mockDb.bump).not.toHaveBeenCalled();
    // The turn still owns the engine: a refused drain takes nothing.
    expect(currentEngineOwner()?.turnId).toBe(chat.claim.turnId);
  });

  it("runs on the next drain once the turn has released the engine", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");
    expect(await drainPendingExtractions()).toBe(0);

    releaseEngine(chat.claim);
    mockGenerate.mockResolvedValue(
      replied('[{"turn":1,"category":"fact","content":"a fact"}]'),
    );
    expect(await drainPendingExtractions()).toBe(1);
    expect(mockDb.clear).toHaveBeenCalled();
  });

  it("releases the claim when the pass THREW", async () => {
    mockDb.pending.mockResolvedValue([row(1)]);
    mockGenerate.mockRejectedValue(new Error("the runtime fell over"));
    expect(await drainPendingExtractions()).toBe(0);
    expect(currentEngineOwner()).toBeNull();
  });

  it("does not clear a foreground turn's claim when it was pre-empted", async () => {
    // The real sequence: a drain starts, the user sends a message, the
    // orchestrator pre-empts the drain and takes the engine, and the drain's
    // own generate then unwinds behind the engine lock. Its release must not
    // hand the engine away from the turn that is now generating.
    mockDb.pending.mockResolvedValue([row(1)]);
    let preempting!: ReturnType<typeof acquireEngine>;
    mockGenerate.mockImplementation(async () => {
      preempting = acquireEngine({ surface: "chat", conversationId: "c1" });
      return replied("[]");
    });

    await drainPendingExtractions();
    if (!preempting.acquired) throw new Error("the pre-emption should have succeeded");
    expect(currentEngineOwner()?.turnId).toBe(preempting.claim.turnId);
    releaseEngine(preempting.claim);
  });
});
