// A turn that returns to a conversation the user has left.
//
// `docs/BUGS.md` #42. `loadConversation` and `clearConversation` have no
// `isGenerating` guard, and deliberately still do not: navigation must not
// wait thirty seconds for a generation. What was wrong is what the turn did
// when it came back — it appended into whatever `s.messages` held, which was
// the NEW conversation's list, while `saveMessage` wrote the message against
// the OLD conversation id. An assistant reply shown under a chat it did not
// belong to, which then moved on the next reload.
//
// The native KV was never the problem: the shared GenieX scope sees
// `conversation-changed` and resets. It is the FILING that was wrong.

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

beforeEach(() => {
  jest.clearAllMocks();
  mockGetMessages.mockResolvedValue([]);
  useChatStore.setState({
    messages: [],
    conversationId: "conv-1",
    conversationTitle: null,
    language: "en",
    isGenerating: false,
    streamingText: "",
    error: null,
    notice: null,
    pendingConfirmation: null,
  });
});

// BUGS #133 triage: selection used to belong to whichever read finished last.
describe("the newest selection wins, whatever order the reads finish in", () => {
  const row = (conversationId: string) =>
    ({ id: `m-${conversationId}`, conversationId, role: "user", content: conversationId, createdAt: 1 }) as never;

  /** Reads that finish when told to. */
  function slowReads() {
    const finish: Record<string, () => void> = {};
    mockGetMessages.mockImplementation(
      (id: string) => new Promise((resolve) => { finish[id] = () => resolve([row(id)]); }) as never,
    );
    return finish;
  }

  it("a slow earlier thread does not replace the one opened after it", async () => {
    const finish = slowReads();
    const first = useChatStore.getState().loadConversation("slow", "Slow");
    const second = useChatStore.getState().loadConversation("fast", "Fast");
    finish.fast();
    await second;
    finish.slow();
    await first;
    const s = useChatStore.getState();
    expect([s.conversationId, s.conversationTitle, s.messages.map((m) => m.content)]).toEqual(["fast", "Fast", ["fast"]]);
  });

  it("a new chat started during a slow read stays the new chat", async () => {
    const finish = slowReads();
    const load = useChatStore.getState().loadConversation("slow", "Slow");
    useChatStore.getState().clearConversation();
    const fresh = useChatStore.getState().conversationId;
    finish.slow();
    await load;
    expect(useChatStore.getState().conversationId).toBe(fresh);
    expect(useChatStore.getState().messages).toEqual([]);
  });

  it("alternating between two threads always shows the stored messages of the one selected", async () => {
    mockGetMessages.mockImplementation((async (id: string) => [row(id)]) as never);
    for (const id of ["gpu", "cpu", "gpu", "cpu", "gpu"]) {
      await useChatStore.getState().loadConversation(id, id);
      expect(useChatStore.getState().messages.map((m) => m.conversationId)).toEqual([id]);
    }
  });
});

describe("an answer whose conversation the user has left", () => {
  it("is PERSISTED against its own conversation and not shown in the new one", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);

    const turn = useChatStore.getState().sendMessage("tell me about capybaras");
    await Promise.resolve();
    await Promise.resolve();

    // The user taps "new chat" while the answer is still coming.
    useChatStore.getState().clearConversation();
    const newConversation = useChatStore.getState().conversationId;
    expect(newConversation).not.toBe("conv-1");

    hold.release({ type: "text", content: "Capybaras are large rodents." });
    await turn;

    // Nothing was appended to the new conversation's list.
    expect(useChatStore.getState().messages).toEqual([]);
    expect(useChatStore.getState().conversationId).toBe(newConversation);
    // But the answer IS written, against the conversation it answers — so
    // opening that chat shows it in the right place.
    const written = mockSaveMessage.mock.calls.map(([m]) => m);
    const assistant = written.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("Capybaras are large rodents.");
    expect(assistant?.conversationId).toBe("conv-1");
  });

  it("stops being in flight, so the composer is not left busy", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);
    const turn = useChatStore.getState().sendMessage("tell me about capybaras");
    await Promise.resolve();
    await Promise.resolve();
    useChatStore.getState().clearConversation();
    hold.release({ type: "text", content: "Capybaras are large rodents." });
    await turn;
    expect(useChatStore.getState().isGenerating).toBe(false);
  });

  it("does not arm a confirm card for a chat that is no longer on screen", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);
    const turn = useChatStore.getState().sendMessage("delete everything");
    await Promise.resolve();
    await Promise.resolve();
    useChatStore.getState().clearConversation();

    hold.release({
      type: "pending_tool_call",
      tool: "send_sms",
      parameters: { contact: "Kenji", message: "hi" },
      message: "Send a message to Kenji?",
    });
    await turn;

    expect(useChatStore.getState().pendingConfirmation).toBeNull();
    expect(useChatStore.getState().messages).toEqual([]);
  });

  it("drops the failure bubble too, rather than filing it under the new chat", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);
    const turn = useChatStore.getState().sendMessage("tell me about capybaras");
    await Promise.resolve();
    await Promise.resolve();
    useChatStore.getState().clearConversation();

    hold.release({
      type: "error",
      error: "the runtime fell over",
      failure: {
        kind: "generation-failed-before-output",
        reason: "the runtime fell over",
        userMessageId: "id-1",
        output: "none",
        stage: "primary-failed",
        attempts: [],
      } as never,
    });
    await turn;

    expect(useChatStore.getState().messages).toEqual([]);
    // The banner still carries the error: it is current-state, not a message
    // filed under a conversation.
    expect(useChatStore.getState().error).toBe("the runtime fell over");
  });

  it("shows the answer normally when the conversation did NOT change", async () => {
    mockProcess.mockResolvedValueOnce({
      type: "text",
      content: "Capybaras are large rodents.",
    });
    await useChatStore.getState().sendMessage("tell me about capybaras");

    const messages = useChatStore.getState().messages;
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[1].content).toBe("Capybaras are large rodents.");
  });

  it("drops it after a switch to ANOTHER existing chat, not only a new one", async () => {
    const hold = parked();
    mockProcess.mockReturnValueOnce(hold.promise);
    const turn = useChatStore.getState().sendMessage("tell me about capybaras");
    await Promise.resolve();
    await Promise.resolve();

    await useChatStore.getState().loadConversation("conv-2", "Another chat");
    hold.release({ type: "text", content: "Capybaras are large rodents." });
    await turn;

    expect(useChatStore.getState().conversationId).toBe("conv-2");
    expect(useChatStore.getState().messages).toEqual([]);
    const assistant = mockSaveMessage.mock.calls
      .map(([m]) => m)
      .find((m) => m.role === "assistant");
    expect(assistant?.conversationId).toBe("conv-1");
  });
});

// #143: Open chat knows only the conversation's id.
describe("the title of a conversation opened by id only", () => {
  const db = jest.requireMock("../../storage/database") as Record<string, jest.Mock>;
  afterEach(() => {
    delete db.getConversationTitle;
  });

  it("is the saved one", async () => {
    db.getConversationTitle = jest.fn(async () => "Tell me a story");
    await useChatStore.getState().loadConversation("c-1", null);
    expect(useChatStore.getState().conversationTitle).toBe("Tell me a story");
  });
  it("a title that is passed is used as it is", async () => {
    db.getConversationTitle = jest.fn(async () => "other");
    await useChatStore.getState().loadConversation("c-1", "From history");
    expect(useChatStore.getState().conversationTitle).toBe("From history");
    expect(db.getConversationTitle).not.toHaveBeenCalled();
  });
  it("an unreadable title still opens the chat", async () => {
    db.getConversationTitle = jest.fn(async () => { throw new Error("SQLITE_BUSY"); });
    await useChatStore.getState().loadConversation("c-2", null);
    expect(useChatStore.getState()).toMatchObject({ conversationId: "c-2", conversationTitle: null });
  });
});
