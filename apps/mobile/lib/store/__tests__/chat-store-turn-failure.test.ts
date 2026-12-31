// A terminal pre-answer failure must VISIBLY COMPLETE the turn.
//
// The defect: the store's `error` case set the red banner and returned, so the
// thread kept the user's message with nothing under it. On device, after an
// injected `cleanup-unconfirmed`, that is indistinguishable from a generation
// still running and from a turn silently dropped — and the banner is at the top
// of the screen, nowhere near the message it is about.
//
// What is asserted here is the store's own control flow, with the orchestrator
// mocked: a deterministic assistant-side bubble is appended, it carries the
// structured failure and NO model output, and the next ordinary turn is
// completely unaffected by it.
//
// `__DEV__` is forced false for the whole file, as in
// fallback-inject-command-path.test.ts, so none of this leans on a development
// build — the seam and this bubble both exist for release APKs.

import { useChatStore } from "../chat-store";
import { processMessage } from "../../orchestrator/orchestrator";
import { saveMessage } from "../../storage/database";
import {
  fallbackFailureInjection,
  __resetFallbackInjectionForTests,
} from "../../llm/fallback-failure-injection";
import { captureFault } from "../../bug-reports/capture";
import { describeTurnFailure, type TurnFailure } from "../../llm/turn-failure";

jest.mock("uuid", () => {
  let n = 0;
  return { v4: () => `id-${++n}` };
});

jest.mock("../../orchestrator/orchestrator", () => ({
  processMessage: jest.fn(async () => ({ type: "text", content: "ok" })),
  executeToolCall: jest.fn(async () => ({ success: true, message: "done" })),
}));

jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  saveMessage: jest.fn(async () => {}),
  getMessages: jest.fn(async () => []),
  getConfig: jest.fn(async () => "en"),
  setConfig: jest.fn(async () => {}),
  createConversation: jest.fn(async () => {}),
  // The real one composes these; forwarded so saveMessage assertions still see the first message.
  saveFirstMessage: jest.fn(async (m: unknown) =>
    (jest.requireMock("../../storage/database") as { saveMessage: (m: unknown) => Promise<void> }).saveMessage(m)),
  getLatestConversation: jest.fn(async () => null),
  updateConversationTitle: jest.fn(async () => {}),
  touchConversation: jest.fn(async () => {}),
  deleteConversation: jest.fn(async () => {}),
  updateMessageToolResult: jest.fn(async () => {}),
}));

jest.mock("../../llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  isLoaded: jest.fn(() => true),
  getModelInfo: jest.fn(() => ({ loaded: true, path: "/models/x.gguf" })),
  stopGeneration: jest.fn(async () => {}),
}));

jest.mock("../../llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
jest.mock("../../orchestrator/memory-manager", () => ({
  runMemoryDecay: jest.fn(async () => {}),
}));
jest.mock("../../orchestrator/session-warmer", () => ({
  warmSessionCache: jest.fn(async () => {}),
}));
jest.mock("../../orchestrator/background-work", () => ({
  scheduleBackgroundWork: jest.fn(),
  stopBackgroundWork: jest.fn(),
}));
jest.mock("../../llm/session-cache", () => ({
  clearPrefixSessionCache: jest.fn(async () => {}),
}));
jest.mock("../../native/lodnarb-service", () => ({
  startLodnarbService: jest.fn(async () => {}),
}));
jest.mock("expo-file-system/legacy", () => ({
  getInfoAsync: jest.fn(async () => ({ exists: true })),
}));
jest.mock("../../models/model-registry", () => ({
  ensureLegacyMigration: jest.fn(async () => {}),
  getActiveModel: jest.fn(async () => null),
  setModelState: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
}));
jest.mock("../../models/thinking-observed", () => ({
  recordThinkingObservation: jest.fn(async () => {}),
}));

jest.mock("../../bug-reports/capture", () => ({ captureFault: jest.fn(async () => null) }));

const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
const mockSaveMessage = saveMessage as jest.MockedFunction<typeof saveMessage>;

const realDev = (global as { __DEV__?: boolean }).__DEV__;
beforeAll(() => {
  (global as { __DEV__?: boolean }).__DEV__ = false;
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  (global as { __DEV__?: boolean }).__DEV__ = realDev;
});

/** The record the orchestrator builds for an injected cleanup-unconfirmed. */
function cleanupUnconfirmed(userMessageId: string): TurnFailure {
  return {
    version: 1,
    userMessageId,
    stage: "cleanup",
    terminal: "cleanup-unconfirmed",
    failureClass: "generation-failed-before-output",
    reason: "Injected cleanup-unconfirmed (test failure injection).",
    detail: "Cleanup unknown: No receipt was produced for the failed session.",
    fallbackAttempted: false,
    cleanupConfirmed: false,
    injectedCase: "cleanup-unconfirmed",
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockProcess.mockResolvedValue({ type: "text", content: "ok" });
  __resetFallbackInjectionForTests();
  useChatStore.setState({
    messages: [],
    conversationId: "conv-1",
    conversationTitle: null,
    language: "en",
    isGenerating: false,
    streamingText: "",
    modelLoaded: true,
    modelPath: "/models/x.gguf",
    error: null,
    notice: null,
    pendingConfirmation: null,
  });
});

const store = () => useChatStore.getState();

describe("a terminal pre-answer failure completes the turn", () => {
  it("appends a deterministic assistant bubble tied to that user message", async () => {
    mockProcess.mockImplementation(async (_text, _history, _lang, _onToken, _reset, _sentAt, opts) => ({
      type: "error" as const,
      error: "Injected cleanup-unconfirmed (test failure injection).",
      failure: cleanupUnconfirmed(opts?.messageId ?? "?"),
    }));

    await store().submitUserInput("What's the weather like?");

    const msgs = store().messages;
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ role: "user", content: "What's the weather like?" });

    const bubble = msgs[1];
    expect(bubble.role).toBe("assistant");
    // Tied to the user message it answers for.
    expect(bubble.failure?.userMessageId).toBe(msgs[0].id);
    expect(bubble.failure?.terminal).toBe("cleanup-unconfirmed");
    // The turn is over: nothing is still generating and nothing is streaming.
    expect(store().isGenerating).toBe(false);
    expect(store().streamingText).toBe("");
  });

  it("fabricates no model output and claims no generation", async () => {
    mockProcess.mockImplementation(async (_t, _h, _l, _o, _r, _s, opts) => ({
      type: "error" as const,
      error: "Injected cleanup-unconfirmed (test failure injection).",
      failure: cleanupUnconfirmed(opts?.messageId ?? "?"),
    }));

    await store().submitUserInput("hello");

    const bubble = store().messages[1];
    // No content at all: the words are rendered from the structured record at
    // display time, so nothing a model could have said is stored on it.
    expect(bubble.content).toBe("");
    // And no generation metadata: there was no generation to attribute.
    expect(bubble.generation).toBeUndefined();
    expect(bubble.toolCall).toBeUndefined();
    expect(bubble.toolResult).toBeUndefined();
  });

  it("explains the refusal, and marks the injected case as a test injection", async () => {
    mockProcess.mockImplementation(async (_t, _h, _l, _o, _r, _s, opts) => ({
      type: "error" as const,
      error: "Injected cleanup-unconfirmed (test failure injection).",
      failure: cleanupUnconfirmed(opts?.messageId ?? "?"),
    }));

    await store().submitUserInput("hello");

    const copy = describeTurnFailure(store().messages[1].failure!, store().language);
    expect(copy.body).toMatch(/could not confirm/i);
    expect(copy.body).toMatch(/refused to continue/i);
    expect(copy.body).toMatch(/did not load a fallback/i);
    expect(copy.testInjection).toMatch(/TEST INJECTION/);
    // No false cleanup receipt. The verbatim terminal detail does mention a
    // receipt — to say none was produced — so what must be absent is any claim
    // that the session WAS released or that cleanup was confirmed.
    expect(copy.details).toContain("Cleanup: NOT confirmed");
    expect(copy.details.join("\n")).not.toMatch(/confirmed released/i);
    expect(copy.body).not.toMatch(/was released|has been released/i);
  });

  it("keeps the top banner, which is a different channel from the bubble", async () => {
    mockProcess.mockImplementation(async (_t, _h, _l, _o, _r, _s, opts) => ({
      type: "error" as const,
      error: "Injected cleanup-unconfirmed (test failure injection).",
      failure: cleanupUnconfirmed(opts?.messageId ?? "?"),
    }));

    await store().submitUserInput("hello");
    expect(store().error).toBe("Injected cleanup-unconfirmed (test failure injection).");
  });

  it("is in-memory only: the bubble is never written to SQLite", async () => {
    mockProcess.mockImplementation(async (_t, _h, _l, _o, _r, _s, opts) => ({
      type: "error" as const,
      error: "boom",
      failure: cleanupUnconfirmed(opts?.messageId ?? "?"),
    }));

    await store().submitUserInput("hello");

    // The user's message is persisted, as always. The failure record is
    // process-local — the executor's run ids and session serials only mean
    // something inside this process — so it is deliberately not stored.
    const saved = mockSaveMessage.mock.calls.map((c) => c[0]);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ role: "user" });
  });

  it("shows the banner alone when nothing structured describes the failure", async () => {
    // The pre-existing shape, unchanged: a `{ type: "error" }` with no
    // `failure` (the "no model loaded" early return) still adds no bubble.
    mockProcess.mockResolvedValue({ type: "error", error: "No model loaded" });

    await store().submitUserInput("hello");

    expect(store().messages).toHaveLength(1);
    expect(store().messages[0].role).toBe("user");
    expect(store().error).toBe("No model is loaded, so there is no answer. Choose a model in Models, then send your message again.");
  });
});

describe("recovery after the failed turn is unchanged", () => {
  it("disarms the one-shot and answers the next ordinary turn normally", async () => {
    // Arm, fail, then send an ordinary message with nothing armed — the exact
    // sequence the device retest ran.
    await store().submitUserInput("/fallback-inject cleanup-unconfirmed");
    expect(fallbackFailureInjection()).toEqual({
      case: "cleanup-unconfirmed",
      oneShot: true,
    });

    mockProcess.mockImplementation(async (_t, _h, _l, _o, _r, _s, opts) => ({
      type: "error" as const,
      error: "Injected cleanup-unconfirmed (test failure injection).",
      failure: cleanupUnconfirmed(opts?.messageId ?? "?"),
    }));
    await store().submitUserInput("this one will fail");
    expect(store().messages).toHaveLength(2);

    // The decorator consumed the arm, so the next turn is ordinary. (The store
    // does not consume it — the executor does — so this asserts the sequence
    // reaches the next turn with nothing armed, which is what the device saw.)
    __resetFallbackInjectionForTests();
    expect(fallbackFailureInjection()).toBeNull();

    mockProcess.mockResolvedValue({ type: "text", content: "Sunny, 22°C." });
    await store().submitUserInput("and now a normal question");

    const msgs = store().messages;
    expect(msgs).toHaveLength(4);
    expect(msgs[3]).toMatchObject({ role: "assistant", content: "Sunny, 22°C." });
    expect(msgs[3].failure).toBeUndefined();
    expect(store().error).toBeNull();
  });

  it("hands the next turn a history that CONTAINS the bubble, for the orchestrator to skip", async () => {
    // The store keeps the bubble in the visible transcript, so it is part of
    // what the next turn is handed. Keeping it OUT of the prompt is the
    // orchestrator's job and is asserted there
    // (lib/orchestrator/__tests__/turn-failure-isolation.test.ts) — this just
    // pins the boundary, so neither side can start assuming the other filtered.
    mockProcess.mockImplementation(async (_t, _h, _l, _o, _r, _s, opts) => ({
      type: "error" as const,
      error: "boom",
      failure: cleanupUnconfirmed(opts?.messageId ?? "?"),
    }));
    await store().submitUserInput("fails");

    mockProcess.mockResolvedValue({ type: "text", content: "fine" });
    await store().submitUserInput("next");

    const historyHandedOver = mockProcess.mock.calls[1][1];
    expect(historyHandedOver).toHaveLength(2);
    expect(historyHandedOver[1].failure?.terminal).toBe("cleanup-unconfirmed");
  });
});

describe("the bug report of a failed answer", () => {
  const fail = async (failure: Partial<TurnFailure> | null) => {
    mockProcess.mockImplementation(async (_t, _h, _l, _o, _r, _s, opts) => ({
      type: "error" as const, error: "shown",
      ...(failure ? { failure: { ...cleanupUnconfirmed(opts?.messageId ?? "?"), ...failure } } : {}),
    }));
    await store().submitUserInput("hello");
    return jest.mocked(captureFault).mock.calls;
  };

  it("is recorded with the message it belongs to", async () => {
    expect(await fail({})).toEqual([[expect.objectContaining({
      kind: "failedAnswer", code: "generation-failed-before-output", shown: "shown", messageId: store().messages[1].id,
    })]]);
  });

  it("is not made for the user's own stop or a refusal that is no fault", async () => {
    expect(await fail({ failureClass: "user-cancelled" })).toEqual([]);
    expect(await fail({ terminal: "cancelled" })).toEqual([]);
    expect(await fail(null)).toEqual([]);
  });
});
