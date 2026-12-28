// Tests the session-warmer glue: the ctx_shift guard on persist scheduling
// and the probe tails handed to the cache. prompt-builder runs for real so
// the probes are the production tail format.

jest.mock("../../llm/llm-engine", () => ({
  // The three engine readers the fallback executor needs for its ports. The
  // orchestrator's first generation now goes through `generateWithFallback`,
  // which reads the loaded SESSION before it calls `generate` — `null` here
  // means "no exact installed identity", so these suites exercise the real
  // executor and it terminates at the primary failure exactly as before.
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  // Real-shaped estimator: ~3 chars/token + 8/message (mirrors llm-engine).
  estimatePromptTokens: jest.fn((msgs: Array<{ content: string }>) =>
    msgs.reduce((n, m) => n + Math.ceil(m.content.length / 3) + 8, 0),
  ),
  getContextSize: jest.fn(() => 4096),
}));
jest.mock("../../llm/session-cache", () => ({
  persistPrefixSession: jest.fn(async () => 1456),
  restorePrefixSession: jest.fn(async () => null),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
}));
jest.mock("../knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => null),
}));
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async () => "it"),
}));

import { schedulePrefixPersist, warmSessionCache } from "../session-warmer";
import {
  persistPrefixSession,
  restorePrefixSession,
} from "../../llm/session-cache";
import { getContextSize } from "../../llm/llm-engine";

const mockPersist = persistPrefixSession as jest.MockedFunction<
  typeof persistPrefixSession
>;
const mockRestore = restorePrefixSession as jest.MockedFunction<
  typeof restorePrefixSession
>;
const mockCtx = getContextSize as jest.MockedFunction<typeof getContextSize>;

beforeEach(() => {
  jest.clearAllMocks();
  mockCtx.mockReturnValue(4096);
});

describe("schedulePrefixPersist", () => {
  const SMALL_TURN = [
    { role: "system" as const, content: "prefix + tail" },
    { role: "user" as const, content: "ciao" },
  ];

  test("persists with two probe user messages diverging at the FIRST character", () => {
    schedulePrefixPersist("STABLE PREFIX", SMALL_TURN, 50);

    expect(mockPersist).toHaveBeenCalledTimes(1);
    const [prefix, probeA, probeB] = mockPersist.mock.calls[0];
    expect(prefix).toBe("STABLE PREFIX");
    // The boundary search needs the probes to differ...
    expect(probeA).not.toBe(probeB);
    // ...and to differ IMMEDIATELY, so the boundary lands at the last token
    // every real turn shares: the end of the static system prompt plus the
    // template's user-role header. A user message no longer begins with a
    // predictable [Contesto temporale: ...] head — it carries one only when
    // the user said something temporal — so nothing past that header is
    // common to all turns, and probes that agreed for a while would save a
    // prefix real prompts cannot resume from.
    expect(probeA[0]).not.toBe(probeB[0]);
    // And carry no time context of their own, for the same reason.
    expect(probeA).not.toMatch(/Contesto temporale|Time context/);
    expect(probeB).not.toMatch(/Contesto temporale|Time context/);
  });

  test("skips when the turn may have ctx_shifted the prefix out", () => {
    // ~4000 estimated prompt tokens + 500 generated ≈ n_ctx → unsafe.
    const bigTurn = [
      { role: "system" as const, content: "x".repeat(12_000) },
      { role: "user" as const, content: "y".repeat(20) },
    ];
    schedulePrefixPersist("STABLE PREFIX", bigTurn, 500);
    expect(mockPersist).not.toHaveBeenCalled();
  });

  test("a rejected persist is swallowed (fire-and-forget must never throw)", async () => {
    mockPersist.mockRejectedValueOnce(new Error("disk full"));
    expect(() =>
      schedulePrefixPersist("STABLE PREFIX", SMALL_TURN, 50),
    ).not.toThrow();
    // Let the rejection propagate through the .catch handler.
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("warmSessionCache", () => {
  test("builds the production stable prefix and hands it to restore", async () => {
    await warmSessionCache();
    expect(mockRestore).toHaveBeenCalledTimes(1);
    const prefix = mockRestore.mock.calls[0][0];
    // Italian persona (language config mocked to "it"), as a new chat starts: without actions, and
    // strictly time-free — the same invariants prompt-builder.test.ts locks.
    expect(prefix).toContain("Sei LODNARB");
    expect(prefix).not.toContain("Strumenti disponibili:");
    expect(prefix).not.toContain("Contesto temporale corrente:");
  });

  test("restore failure is non-fatal (starts cold)", async () => {
    mockRestore.mockRejectedValueOnce(new Error("io error"));
    await expect(warmSessionCache()).resolves.toBeUndefined();
  });
});
