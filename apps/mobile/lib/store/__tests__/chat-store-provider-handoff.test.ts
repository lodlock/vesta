// The chat store's half of an explicit provider handoff: it holds only a POINTER to the
// service's pending request, answers it as its own conversation, and never lets the question
// follow the user into another conversation.

import { useChatStore } from "../chat-store";
import { processMessage } from "../../orchestrator/orchestrator";
import {
  attachHandoffPrompt,
  cancelHandoff,
  cancelHandoffsAwaitingUser,
  confirmHandoff,
  confirmHandoffAndStopAsking,
  openHandoffQuestionFor,
} from "../../frontier-handoff/service";
import { getMessages } from "../../storage/database";
import type { HandoffResult } from "../../frontier-handoff/executor";

jest.mock("uuid", () => {
  let n = 0;
  return { v4: () => `id-${++n}` };
});
jest.mock("../../orchestrator/orchestrator", () => ({
  processMessage: jest.fn(),
  executeToolCall: jest.fn(),
}));
jest.mock("../../frontier-handoff/service", () => ({
  attachHandoffPrompt: jest.fn(),
  cancelHandoff: jest.fn(),
  cancelHandoffsAwaitingUser: jest.fn(() => 0),
  confirmHandoff: jest.fn(),
  confirmHandoffAndStopAsking: jest.fn(),
  installHandoffDeviceObservers: jest.fn(),
  onHeldHandoffsSettled: jest.fn(() => () => {}),
  openHandoffQuestionFor: jest.fn(() => null),
}));
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  saveMessage: jest.fn(async () => {}),
  getMessages: jest.fn(async () => []),
  getConfig: jest.fn(async () => "en"),
  setConfig: jest.fn(async () => {}),
  saveFirstMessage: jest.fn(async () => {}),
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
jest.mock("../../llm/perf-config", () => ({ getPerfSettings: jest.fn(async () => ({})), perfToLlmOptions: jest.fn(() => ({})) }));
jest.mock("../../orchestrator/memory-manager", () => ({ runMemoryDecay: jest.fn(async () => {}) }));
jest.mock("../../orchestrator/session-warmer", () => ({ warmSessionCache: jest.fn(async () => {}) }));
jest.mock("../../orchestrator/background-work", () => ({
  scheduleBackgroundWork: jest.fn(),
  stopBackgroundWork: jest.fn(),
}));
jest.mock("../../llm/session-cache", () => ({ clearPrefixSessionCache: jest.fn(async () => {}) }));
jest.mock("../../native/lodnarb-service", () => ({ startLodnarbService: jest.fn(async () => {}) }));
jest.mock("../../models/model-registry", () => ({
  ensureLegacyMigration: jest.fn(async () => {}),
  getActiveModel: jest.fn(async () => null),
  setModelState: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
}));
jest.mock("../../models/thinking-observed", () => ({ recordThinkingObservation: jest.fn(async () => {}) }));

const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;

const asking = {
  type: "text" as const,
  content: "Send this request to ChatGPT? …",
  handoff: { status: "confirmation_required" as const, pendingId: "p1", awaitingConfirmation: true },
};
const launched: HandoffResult = {
  status: "launched", message: "Handed your request to the ChatGPT app.", pendingId: "p1", awaitingConfirmation: false,
  origin: { surface: "chat", conversationId: "conv-1", messageId: "id-1" }, providerId: "chatgpt",
  transportId: "app_text_send", capability: "text_handoff",
};

beforeEach(() => {
  jest.clearAllMocks();
  useChatStore.setState({
    messages: [], conversationId: "conv-1", conversationTitle: null, language: "en", isGenerating: false,
    streamingText: "", error: null, notice: null, pendingConfirmation: null, pendingHandoff: null,
  });
});

describe("explicit provider handoff in chat", () => {
  it("arms Confirm/Cancel on LODNARB's message, and confirms as THIS conversation", async () => {
    mockProcess.mockResolvedValueOnce(asking);
    await useChatStore.getState().sendMessage("Ask ChatGPT explain this error");
    const s = useChatStore.getState();
    const card = s.messages[s.messages.length - 1];
    expect(card).toMatchObject({ role: "assistant", content: asking.content });
    expect(card.toolCall).toBeUndefined(); // not a tool call: never replayed as one
    expect(s.pendingHandoff).toEqual({ pendingId: "p1", messageId: card.id, conversationId: "conv-1" });
    expect(attachHandoffPrompt).toHaveBeenCalledWith("p1", card.id);

    (confirmHandoff as jest.Mock).mockResolvedValueOnce(launched);
    await useChatStore.getState().resolveHandoffConfirmation(true);
    expect(confirmHandoff).toHaveBeenCalledWith("p1", { surface: "chat", conversationId: "conv-1" }, "en");
    const after = useChatStore.getState();
    expect(after.pendingHandoff).toBeNull();
    expect(after.messages[after.messages.length - 1].content).toBe(launched.message);
    // A second tap does nothing.
    await useChatStore.getState().resolveHandoffConfirmation(true);
    expect(confirmHandoff).toHaveBeenCalledTimes(1);
  });

  it("Cancel cancels through the service", async () => {
    mockProcess.mockResolvedValueOnce(asking);
    await useChatStore.getState().sendMessage("Ask ChatGPT hi");
    (cancelHandoff as jest.Mock).mockReturnValueOnce({ ...launched, status: "cancelled", message: "Cancelled." });
    await useChatStore.getState().resolveHandoffConfirmation(false);
    expect(cancelHandoff).toHaveBeenCalledWith("p1", { surface: "chat", conversationId: "conv-1" }, "en");
    expect(confirmHandoff).not.toHaveBeenCalled();
  });

  it("sending another message implicitly declines it", async () => {
    mockProcess.mockResolvedValueOnce(asking);
    await useChatStore.getState().sendMessage("Ask ChatGPT hi");
    (cancelHandoff as jest.Mock).mockReturnValueOnce({ ...launched, status: "cancelled", message: "Cancelled." });
    mockProcess.mockResolvedValueOnce({ type: "text", content: "ok" });
    await useChatStore.getState().sendMessage("never mind");
    expect(cancelHandoff).toHaveBeenCalledWith("p1", expect.anything(), "en");
    expect(confirmHandoff).not.toHaveBeenCalled();
  });

  it("leaving the conversation cancels its open question; the new one cannot answer it", async () => {
    mockProcess.mockResolvedValueOnce(asking);
    await useChatStore.getState().sendMessage("Ask ChatGPT hi");
    useChatStore.getState().clearConversation();
    expect(cancelHandoffsAwaitingUser).toHaveBeenCalledWith({ surface: "chat", conversationId: "conv-1" });
    expect(useChatStore.getState().pendingHandoff).toBeNull();
    await useChatStore.getState().resolveHandoffConfirmation(true);
    expect(confirmHandoff).not.toHaveBeenCalled();

    // Opening another conversation abandons the one being LEFT, not the one opened.
    const leaving = useChatStore.getState().conversationId;
    await useChatStore.getState().loadConversation("conv-9", null);
    expect(cancelHandoffsAwaitingUser).toHaveBeenLastCalledWith({ surface: "chat", conversationId: leaving });
  });

  it("a turn that returns after the user left cancels instead of arming a hidden card", async () => {
    let release!: (r: typeof asking) => void;
    mockProcess.mockReturnValueOnce(new Promise((r) => { release = r; }) as never);
    const turn = useChatStore.getState().sendMessage("Ask ChatGPT hi");
    await Promise.resolve();
    await Promise.resolve();
    useChatStore.getState().clearConversation();
    release(asking);
    await turn;
    expect(useChatStore.getState().pendingHandoff).toBeNull();
    expect(cancelHandoff).toHaveBeenCalledWith("p1", { surface: "chat", conversationId: "conv-1" }, "en");
  });

  it("a handoff answer with nothing to confirm arms nothing", async () => {
    mockProcess.mockResolvedValueOnce({ type: "text", content: "This build can't…",
      handoff: { status: "handoff_unavailable", pendingId: null, awaitingConfirmation: false } });
    await useChatStore.getState().sendMessage("Ask ChatGPT hi");
    expect(useChatStore.getState().pendingHandoff).toBeNull();
  });

  it("opening the conversation Open chat created shows the handed-over question with its card", async () => {
    (getMessages as jest.Mock).mockResolvedValueOnce([
      { id: "u1", conversationId: "conv-new", role: "user", content: "Ask chat GPT. Hey", createdAt: 1 },
      { id: "v1", conversationId: "conv-new", role: "assistant", content: "Send this request to ChatGPT?", createdAt: 2 },
    ]);
    (openHandoffQuestionFor as jest.Mock).mockReturnValueOnce({ pendingId: "p9", promptMessageId: "v1" });
    await useChatStore.getState().loadConversation("conv-new", null);
    expect(openHandoffQuestionFor).toHaveBeenCalledWith({ surface: "chat", conversationId: "conv-new" });
    expect(useChatStore.getState().pendingHandoff).toEqual({ pendingId: "p9", messageId: "v1", conversationId: "conv-new" });

    (confirmHandoff as jest.Mock).mockResolvedValueOnce(launched);
    await useChatStore.getState().resolveHandoffConfirmation(true);
    expect(confirmHandoff).toHaveBeenCalledWith("p9", { surface: "chat", conversationId: "conv-new" }, "en");
  });

  it("re-opening the conversation already restored keeps its question (lock-screen Open chat after init)", async () => {
    useChatStore.setState({ conversationId: "conv-lock" });
    (cancelHandoffsAwaitingUser as jest.Mock).mockClear();
    (getMessages as jest.Mock).mockResolvedValueOnce([
      { id: "u1", conversationId: "conv-lock", role: "user", content: "Ask ChatGPT explain this", createdAt: 1 },
      { id: "v1", conversationId: "conv-lock", role: "assistant", content: "Send this request to ChatGPT?", createdAt: 2 },
    ]);
    (openHandoffQuestionFor as jest.Mock).mockReturnValueOnce({ pendingId: "p7", promptMessageId: "v1" });
    await useChatStore.getState().loadConversation("conv-lock", null);
    expect(cancelHandoffsAwaitingUser).not.toHaveBeenCalled();
    expect(useChatStore.getState().pendingHandoff).toEqual({ pendingId: "p7", messageId: "v1", conversationId: "conv-lock" });
  });

  it("a question whose message is not in the conversation draws no card", async () => {
    (getMessages as jest.Mock).mockResolvedValueOnce([]);
    (openHandoffQuestionFor as jest.Mock).mockReturnValueOnce({ pendingId: "p9", promptMessageId: "gone" });
    await useChatStore.getState().loadConversation("conv-x", null);
    expect(useChatStore.getState().pendingHandoff).toBeNull();
  });

  it("\"Send and don't ask again\" goes through the catalog-policy path", async () => {
    mockProcess.mockResolvedValueOnce(asking);
    await useChatStore.getState().sendMessage("Ask ChatGPT hi");
    (confirmHandoffAndStopAsking as jest.Mock).mockResolvedValueOnce(launched);
    await useChatStore.getState().resolveHandoffConfirmation("always");
    expect(confirmHandoffAndStopAsking).toHaveBeenCalledWith("p1", { surface: "chat", conversationId: "conv-1" }, "en");
    expect(confirmHandoff).not.toHaveBeenCalled();
  });
});
