// The "assistant is responding" placeholder is the CONVERSATION's, not the
// process's.
//
// Engine ownership is deliberately process-global and `isGenerating` with it:
// a second send must be refused and the Stop button must be reachable
// whichever thread is on screen. What was wrong is that the thread UI drew its
// placeholder bubble from that global flag alone, so switching conversations
// mid-turn showed the OTHER conversation an assistant response in progress
// that it was never going to receive. Physically observed while a fallback
// turn was stranded, which is only the case that held the flag long enough to
// notice.
//
// What these cases hold is the pairing: `generatingConversationId` is set with
// `isGenerating` and cleared with it on every terminal path, so the derived
// "is this thread responding" predicate — the one `app/(shell)/index.tsx` passes to
// StreamingFooter — is true in exactly one conversation at a time.

import { useChatStore } from "../chat-store";
import { saveMessage, getMessages } from "../../storage/database";
import { processMessage } from "../../orchestrator/orchestrator";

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
  getModelInfo: jest.fn(() => ({ loaded: true, path: "/m.gguf" })),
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
jest.mock("../../models/model-registry", () => ({
  ensureLegacyMigration: jest.fn(async () => {}),
  getActiveModel: jest.fn(async () => null),
  setModelState: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
}));
jest.mock("../../models/thinking-observed", () => ({
  recordThinkingObservation: jest.fn(async () => {}),
}));

const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
const mockSaveMessage = saveMessage as jest.MockedFunction<typeof saveMessage>;
const mockGetMessages = getMessages as jest.MockedFunction<typeof getMessages>;

/** A `processMessage` the test releases by hand. */
function parked() {
  let release!: (response: Awaited<ReturnType<typeof processMessage>>) => void;
  const promise = new Promise<Awaited<ReturnType<typeof processMessage>>>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}


/**
 * Exactly the selector `app/(shell)/index.tsx` passes to StreamingFooter.
 *
 * Written once here so the test cannot drift from the screen: if the screen's
 * rule changes, this is what has to change with it.
 */
const respondingHere = (): boolean => {
  const s = useChatStore.getState();
  return s.isGenerating && s.generatingConversationId === s.conversationId;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetMessages.mockResolvedValue([]);
  useChatStore.setState({
    messages: [],
    conversationId: "conv-1",
    conversationTitle: null,
    language: "en",
    isGenerating: false,
    generatingConversationId: null,
    streamingText: "",
    error: null,
    notice: null,
    pendingConfirmation: null,
  });
});

describe("two conversations, one active chat owner", () => {
  it("claims a response in the owning thread and in no other", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);

    const turn = useChatStore.getState().sendMessage("tell me about capybaras");
    await Promise.resolve();
    await Promise.resolve();

    // conv-1 owns the turn, and says so.
    expect(useChatStore.getState().isGenerating).toBe(true);
    expect(useChatStore.getState().generatingConversationId).toBe("conv-1");
    expect(respondingHere()).toBe(true);

    // The user opens another thread while the answer is still coming.
    await useChatStore.getState().loadConversation("conv-2", "Another chat");
    expect(useChatStore.getState().conversationId).toBe("conv-2");
    // The engine is still busy — the composer must still refuse a send...
    expect(useChatStore.getState().isGenerating).toBe(true);
    // ...but conv-2 has no response in progress and must not look like it has.
    expect(respondingHere()).toBe(false);
    // The claim still names the thread that owns it, unchanged.
    expect(useChatStore.getState().generatingConversationId).toBe("conv-1");

    // Back to the owning thread: the placeholder is its own again.
    await useChatStore.getState().loadConversation("conv-1", "Capybaras");
    expect(respondingHere()).toBe(true);

    hold.release({ type: "text", content: "Capybaras are large rodents." });
    await turn;
  });

  it("releases the claim when the turn finishes, wherever the user is", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);
    const turn = useChatStore.getState().sendMessage("hello");
    await Promise.resolve();
    await Promise.resolve();

    await useChatStore.getState().loadConversation("conv-2", "Another chat");
    hold.release({ type: "text", content: "Hi." });
    await turn;

    // Nothing is generating and nothing claims to be — in either thread.
    expect(useChatStore.getState().isGenerating).toBe(false);
    expect(useChatStore.getState().generatingConversationId).toBeNull();
    expect(respondingHere()).toBe(false);
    await useChatStore.getState().loadConversation("conv-1", "Capybaras");
    expect(respondingHere()).toBe(false);
  });

  it("releases it on a NEW chat too, which is the other way out of a thread", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);
    const turn = useChatStore.getState().sendMessage("hello");
    await Promise.resolve();
    await Promise.resolve();

    useChatStore.getState().clearConversation();
    const fresh = useChatStore.getState().conversationId;
    expect(fresh).not.toBe("conv-1");
    expect(respondingHere()).toBe(false);

    hold.release({ type: "text", content: "Hi." });
    await turn;
    expect(useChatStore.getState().generatingConversationId).toBeNull();
  });

  it("releases it when the turn ends in an error, not only on success", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);
    const turn = useChatStore.getState().sendMessage("hello");
    await Promise.resolve();
    await Promise.resolve();
    expect(respondingHere()).toBe(true);

    hold.release({ type: "error", error: "the primary failed and so did the fallback" });
    await turn;
    expect(useChatStore.getState().isGenerating).toBe(false);
    expect(useChatStore.getState().generatingConversationId).toBeNull();
    expect(respondingHere()).toBe(false);
  });

  it("releases it when the turn throws outside the orchestrator", async () => {
    mockProcess.mockRejectedValueOnce(new Error("something escaped processMessage"));
    await useChatStore.getState().sendMessage("hello");
    // The soft-locked composer of `docs/BUGS.md` #41 must not come back by way
    // of a claim nobody clears.
    expect(useChatStore.getState().isGenerating).toBe(false);
    expect(useChatStore.getState().generatingConversationId).toBeNull();
    expect(respondingHere()).toBe(false);
  });

  it("parks a confirm card without leaving the thread claiming a response", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);
    const turn = useChatStore.getState().sendMessage("text Noemi on my way");
    await Promise.resolve();
    await Promise.resolve();

    hold.release({
      type: "pending_tool_call",
      tool: "send_sms",
      parameters: { contact: "Noemi", message: "on my way" },
      message: 'Send "on my way" to Noemi?',
    });
    await turn;
    expect(useChatStore.getState().isGenerating).toBe(false);
    expect(useChatStore.getState().generatingConversationId).toBeNull();
  });
});

it("says what to do when no model is there to answer, and is free for the next message (#177)", async () => {
  mockProcess.mockResolvedValueOnce({ type: "error", error: "No model loaded" });
  await useChatStore.getState().sendMessage("Hello");
  expect(useChatStore.getState().error).toContain("Choose a model in Models");
  expect(useChatStore.getState().isGenerating).toBe(false);
});
