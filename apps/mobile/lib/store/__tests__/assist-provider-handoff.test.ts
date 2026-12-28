// Explicit provider handoff from the assistant overlay ("Open ChatGPT Voice"): the overlay's
// own Confirm/Cancel step, owned by ONE invocation, cancelled by anything that ends it, and a
// launch that leaves without talking over the provider's app.

import { useAssistStore } from "../assist-store";
import { processDeterministic, executeToolCall } from "../../orchestrator/orchestrator";
import { finishAssistantActivity } from "../../native/assist";
import { speak } from "../../native/speech";
import {
  cancelHandoff,
  confirmHandoff,
  confirmHandoffAndStopAsking,
  transferHandoffToChat,
} from "../../frontier-handoff/service";
import { saveMessage } from "../../storage/database";
import type { HandoffResult } from "../../frontier-handoff/executor";

jest.mock("../../orchestrator/orchestrator", () => ({
  processMessage: jest.fn(),
  processDeterministic: jest.fn(),
  executeToolCall: jest.fn(),
}));
jest.mock("../../native/assist", () => ({
  startAssistCapture: jest.fn(async () => {}),
  finishAssistantActivity: jest.fn(),
  moveAssistantTaskToBack: jest.fn(),
}));
jest.mock("../../native/speech", () => ({ speak: jest.fn(async () => "done"), stopSpeaking: jest.fn(), setSpeechPowerButtonSilences: jest.fn() }));
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  getConfig: jest.fn(async () => null),
  createConversation: jest.fn(async () => {}),
  saveMessage: jest.fn(async () => {}),
  updateConversationTitle: jest.fn(async () => {}),
  touchConversation: jest.fn(async () => {}),
}));
jest.mock("uuid", () => {
  let n = 0;
  return { v4: () => `id-${++n}` };
});
jest.mock("../chat-store", () => ({
  useChatStore: { getState: () => ({ language: "en", ensureModelLoaded: jest.fn(async () => {}) }) },
}));
jest.mock("../../frontier-handoff/service", () => ({
  confirmHandoff: jest.fn(),
  cancelHandoff: jest.fn(),
  confirmHandoffAndStopAsking: jest.fn(),
  transferHandoffToChat: jest.fn(() => true),
}));

const mockDeterministic = processDeterministic as jest.MockedFunction<typeof processDeterministic>;
const mockConfirm = confirmHandoff as jest.MockedFunction<typeof confirmHandoff>;
const mockCancel = cancelHandoff as jest.MockedFunction<typeof cancelHandoff>;
const state = () => useAssistStore.getState();

const asking = (pendingId = "h1") => ({
  response: { type: "text", content: "Open ChatGPT Voice? ChatGPT takes over the conversation.",
    handoff: { status: "confirmation_required", pendingId, awaitingConfirmation: true } },
});
const result = (status: HandoffResult["status"], message: string): HandoffResult => ({
  status, message, pendingId: "h1", awaitingConfirmation: false, origin: null, providerId: "chatgpt",
  transportId: "app_voice", capability: "voice_handoff",
});

beforeEach(() => {
  jest.clearAllMocks();
  state().dismiss();
  mockCancel.mockReturnValue(result("cancelled", "Cancelled. Nothing was sent to ChatGPT."));
});

describe("assistant-overlay provider handoff", () => {
  it("asks with the overlay's confirm step, owned by this invocation", async () => {
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Open chat GPT voice.", 7);
    expect(state().phase).toBe("confirm");
    expect(state().handoffPending).toEqual({ pendingId: "h1", sessionId: state().sessionId });
    expect(state().pending).toBeNull(); // not a tool call
    const owner = mockDeterministic.mock.calls[0][3];
    expect(owner).toBe(`assist-session:${state().sessionId}`);
    expect(speak).toHaveBeenCalledWith(expect.stringMatching(/Open ChatGPT Voice\?/), expect.anything());
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it("Confirm launches through the service as that owner, then leaves without speaking", async () => {
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Open ChatGPT Voice", 8);
    const owner = `assist-session:${state().sessionId}`;
    (speak as jest.Mock).mockClear();
    mockConfirm.mockResolvedValueOnce(result("launched", "Opened ChatGPT Voice."));
    await state().confirm(true);
    expect(mockConfirm).toHaveBeenCalledWith("h1", { surface: "assist", conversationId: owner }, "en");
    expect(executeToolCall).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect(finishAssistantActivity).toHaveBeenCalled();
    // A second tap does nothing.
    await state().confirm(true);
    expect(mockConfirm).toHaveBeenCalledTimes(1);
  });

  it("Cancel cancels through the service; nothing launches", async () => {
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Open ChatGPT Voice", 9);
    await state().confirm(false);
    expect(mockCancel).toHaveBeenCalledWith("h1", expect.objectContaining({ surface: "assist" }), "en");
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it("a refusal or a hold stays on screen and is spoken", async () => {
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Open ChatGPT Voice", 10);
    mockConfirm.mockResolvedValueOnce(result("app_unavailable", "The ChatGPT app isn't installed."));
    await state().confirm(true);
    expect(state()).toMatchObject({ phase: "done", failed: true, message: "The ChatGPT app isn't installed." });
    expect(finishAssistantActivity).not.toHaveBeenCalled();
  });

  it("a new invocation, Open Chat or dismissal cancels the waiting handoff", async () => {
    mockDeterministic.mockResolvedValueOnce(asking("a") as never);
    await state().handle("Open ChatGPT Voice", 11);
    mockDeterministic.mockResolvedValueOnce(null);
    await state().handle("what time is it", 12);
    expect(mockCancel).toHaveBeenCalledWith("a", expect.objectContaining({ surface: "assist" }), "en");

    mockDeterministic.mockResolvedValueOnce(asking("b") as never);
    await state().handle("Open ChatGPT Voice", 13);
    state().dismiss();
    expect(mockCancel).toHaveBeenCalledWith("b", expect.anything(), "en");
    expect(state().handoffPending).toBeNull();
    await state().confirm(true);
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it("a handoff that needs no confirmation and launched leaves at once", async () => {
    mockDeterministic.mockResolvedValueOnce({ response: { type: "text", content: "Opened ChatGPT Voice.",
      handoff: { status: "launched", pendingId: "x", awaitingConfirmation: false } } } as never);
    await state().handle("Open ChatGPT Voice", 14);
    expect(finishAssistantActivity).toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
  });

  // Physical 1098: an unanswered chat confirmation, then the assistant invoked from another app.
  // The invocation's own background → active transition dismissed its confirm step within
  // milliseconds (cancels at +4 ms / +13 ms in the trace), revealing the chat underneath.
  it("the foreground transition the invocation itself causes does not dismiss its confirm step", async () => {
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Ask ChatGPT. This is a LODNARB handoff test too.", 20);
    state().endIfSettled("active");
    expect(state()).toMatchObject({ active: true, phase: "confirm" });
    expect(state().handoffPending).not.toBeNull();
    expect(mockCancel).not.toHaveBeenCalled();
    // The user actually leaving still ends it — and declines it.
    state().endIfSettled("background");
    expect(state().active).toBe(false);
    expect(mockCancel).toHaveBeenCalledWith("h1", expect.objectContaining({ surface: "assist" }), "en");
  });

  it("an ordinary tool confirmation also survives the arrival of the foreground", async () => {
    mockDeterministic.mockResolvedValueOnce({ response: { type: "pending_tool_call", tool: "set_alarm",
      parameters: { time: "07:00" }, message: "Set an alarm for 07:00?" } } as never);
    await state().handle("set an alarm for 7", 21);
    state().endIfSettled("active");
    expect(state().phase).toBe("confirm");
  });

  it("Send · don't ask again goes through the catalog-policy path", async () => {
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Ask ChatGPT. hi", 22);
    (confirmHandoffAndStopAsking as jest.Mock).mockResolvedValueOnce(result("launched", "Handed over."));
    await state().confirm(true, { stopAsking: true });
    expect(confirmHandoffAndStopAsking).toHaveBeenCalledWith("h1", expect.objectContaining({ surface: "assist" }), "en");
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it("Open chat continues THIS request: a new conversation owns the same pending request", async () => {
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Ask chat GPT. Hey, how's it going?", 23);
    const owner = `assist-session:${state().sessionId}`;
    const chatId = await state().openChat();
    const saved = (saveMessage as jest.Mock).mock.calls.map((c) => c[0]);
    expect(saved.map((m) => [m.role, m.content])).toEqual([
      ["user", "Ask chat GPT. Hey, how's it going?"],
      ["assistant", "Open ChatGPT Voice? ChatGPT takes over the conversation."],
    ]);
    expect(chatId).toBe(saved[0].conversationId);
    expect(transferHandoffToChat).toHaveBeenCalledWith("h1", { surface: "assist", conversationId: owner },
      { surface: "chat", conversationId: chatId, messageId: saved[0].id }, saved[1].id);
    expect(mockCancel).not.toHaveBeenCalled();
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ active: false, handoffPending: null });
  });

  it("if the request cannot be handed over, Open chat declines it rather than orphaning it", async () => {
    (transferHandoffToChat as jest.Mock).mockReturnValueOnce(false);
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Ask ChatGPT. hi", 24);
    await state().openChat();
    expect(mockCancel).toHaveBeenCalledWith("h1", expect.objectContaining({ surface: "assist" }), "en");
  });
});

describe("confirm-step timeout", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("an unanswered handoff confirmation is declined and the overlay leaves after the idle window", async () => {
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Open ChatGPT Voice", 30);
    jest.advanceTimersByTime(119_000);
    expect(state().phase).toBe("confirm");
    expect(mockCancel).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1_000);
    expect(mockCancel).toHaveBeenCalledWith("h1", expect.objectContaining({ surface: "assist" }), "en");
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(finishAssistantActivity).toHaveBeenCalled();
    expect(state().active).toBe(false);
  });

  it("an unanswered tool confirmation leaves too, executing nothing", async () => {
    mockDeterministic.mockResolvedValueOnce({ response: { type: "pending_tool_call", tool: "set_alarm",
      parameters: { time: "07:00" }, message: "Set an alarm for 07:00?" } } as never);
    await state().handle("set an alarm for 7", 31);
    jest.advanceTimersByTime(120_000);
    expect(executeToolCall).not.toHaveBeenCalled();
    expect(state().active).toBe(false);
  });

  it("answering in time cancels the timeout", async () => {
    mockDeterministic.mockResolvedValueOnce(asking() as never);
    await state().handle("Open ChatGPT Voice", 32);
    mockConfirm.mockResolvedValueOnce(result("app_unavailable", "Not installed."));
    await state().confirm(true);
    jest.advanceTimersByTime(300_000);
    expect(mockCancel).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ phase: "done", message: "Not installed." });
  });
});
