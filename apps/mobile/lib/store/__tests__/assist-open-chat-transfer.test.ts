// G23 / BUGS #110–#113, owner decisions D-A2 and D-A3: what Open chat carries, per card, and
// the spoken "open chat". Navigation never authorizes or repeats an action.

import { useAssistStore } from "../assist-store";
import { processDeterministic, executeToolCall } from "../../orchestrator/orchestrator";
import { getConfig, saveMessage } from "../../storage/database";
import { transferAssistInvocation } from "../../native/assist";
import { peekClarification, resetPendingClarifications } from "../../orchestrator/pending-clarification";
import { presentResultCards } from "./assist-overlay-fixtures";

jest.mock("../../orchestrator/orchestrator", () => ({
  processMessage: jest.fn(),
  processDeterministic: jest.fn(),
  executeToolCall: jest.fn(),
}));
jest.mock("../../native/assist", () => ({
  startAssistCapture: jest.fn(async () => {}),
  finishAssistantActivity: jest.fn(),
  moveAssistantTaskToBack: jest.fn(),
  finishAssistInvocation: jest.fn(async () => "finished"),
  transferAssistInvocation: jest.fn(async () => "transferred"),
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

const mockDet = processDeterministic as jest.MockedFunction<typeof processDeterministic>;
const mockExecute = executeToolCall as jest.MockedFunction<typeof executeToolCall>;
const mockSave = saveMessage as jest.Mock;
const mockTransfer = transferAssistInvocation as jest.Mock;
const state = () => useAssistStore.getState();
const saved = () => mockSave.mock.calls.map((c) => c[0] as { role: string; content: string; toolCall?: string; toolResult?: string; conversationId: string; id: string });

let unpresent: () => void = () => {};
beforeEach(() => {
  jest.clearAllMocks();
  resetPendingClarifications();
  (getConfig as jest.Mock).mockResolvedValue(null);
  unpresent = presentResultCards();
  state().dismiss();
});
afterEach(() => unpresent());

const question = { family: "alarm", reason: "missing-time", resume: "set an alarm" };
const clarifyResult = {
  response: { type: "text", content: "What time should I set it for?" },
  resume: "set an alarm",
  clarification: question,
  layer: "scheduling",
  input: "set an alarm",
};
const proposal = {
  response: {
    type: "pending_tool_call",
    tool: "set_alarm",
    parameters: { time: "19:01" },
    message: "Set an alarm for 19:01?",
  },
  layer: "scheduling",
  input: "set an alarm for 701 pm",
};

describe("#110: a spoken answer goes to the parser's answer reader", () => {
  it("passes the raw reply and the structured question, never a concatenation", async () => {
    mockDet.mockResolvedValueOnce(clarifyResult as never);
    await state().handle("set an alarm", 1, { foreground: true, token: "t1" });
    expect(state()).toMatchObject({ phase: "clarify", clarification: question });

    mockDet.mockResolvedValueOnce(null);
    await state().handle("7:01 PM", 2, { foreground: true, token: "t2" });
    const [text, , , , , pending] = mockDet.mock.calls[1];
    expect(text).toBe("7:01 PM");
    expect(pending).toEqual(question);
  });
});

describe("Open chat carries what each card can safely carry", () => {
  it("clarify: writes the request and question, and re-holds the question for that chat once", async () => {
    mockDet.mockResolvedValueOnce(clarifyResult as never);
    await state().handle("set an alarm", 3, { foreground: true, token: "t3" });
    const select = jest.fn(async () => {});
    const chatId = await state().openChat(select, 3);

    expect(chatId).toBeTruthy();
    expect(saved().map((m) => [m.role, m.content])).toEqual([
      ["user", "set an alarm"],
      ["assistant", "What time should I set it for?"],
    ]);
    const held = peekClarification(chatId!);
    expect(held).toMatchObject({ ...question, conversationId: chatId });
    expect(held?.userMessageId).toBe(saved()[0].id);
    expect(select).toHaveBeenCalledWith(chatId, { notice: expect.stringMatching(/Answer here/) });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("confirm (D-A2): invalidates the card's confirmation and carries the proposal unexecuted", async () => {
    mockDet.mockResolvedValueOnce(proposal as never);
    await state().handle("set an alarm for 701 pm", 4, { foreground: true, token: "t4" });
    expect(state().phase).toBe("confirm");
    const select = jest.fn(async () => {});
    const chatId = await state().openChat(select, 4);

    const [user, assistant] = saved();
    expect(user.content).toBe("set an alarm for 701 pm");
    expect(JSON.parse(assistant.toolCall!)).toEqual({ tool: "set_alarm", parameters: { time: "19:01" } });
    expect(assistant.toolResult).toBeUndefined();
    expect(select).toHaveBeenCalledWith(chatId, {
      proposal: expect.objectContaining({ messageId: assistant.id, tool: "set_alarm" }),
      notice: expect.stringMatching(/Not done yet/),
    });
    // Navigation authorized nothing, and the old card cannot confirm it any more.
    await state().confirm(true);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("a native owner that is not this invocation fails closed on the card", async () => {
    mockDet.mockResolvedValueOnce(proposal as never);
    await state().handle("set an alarm for 701 pm", 5, { foreground: true, token: "t5" });
    mockTransfer.mockResolvedValueOnce("not_owner");
    expect(await state().openChat(jest.fn(async () => {}), 5)).toBeNull();
    expect(state()).toMatchObject({ active: true, sessionId: 5 });
    expect(state().openChatError).toMatch(/Couldn't open/);
    // Still invalidated: the card cannot run it either.
    expect(state().pending).toBeNull();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("a tap from an earlier card is refused and writes nothing", async () => {
    mockDet.mockResolvedValueOnce(clarifyResult as never);
    await state().handle("set an alarm", 6, { foreground: true, token: "t6" });
    const select = jest.fn(async () => {});
    expect(await state().openChat(select, 99)).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });
});

describe("D-A3: the spoken \"open chat\"", () => {
  it("is never sent to the parser, and continues the card on screen", async () => {
    const select = jest.fn(async () => {});
    state().setOpenChatSelector(select);
    mockDet.mockResolvedValueOnce(clarifyResult as never);
    await state().handle("set an alarm", 7, { foreground: true, token: "t7" });
    await state().listenAgain();

    await state().handle("open chat", 8, { foreground: true, token: "t8" });

    expect(mockDet).toHaveBeenCalledTimes(1);
    const chatId = (select.mock.calls[0] as unknown[])[0];
    expect(chatId).toBeTruthy();
    expect(peekClarification(chatId as unknown as string)).toMatchObject(question);
    expect(mockTransfer).toHaveBeenLastCalledWith("t8");
    expect(state().active).toBe(false);
  });

  it("with no card, opens an empty chat with no notice", async () => {
    const select = jest.fn(async () => {});
    state().setOpenChatSelector(select);
    await state().handle("apri la chat", 9, { foreground: true, token: "t9" });
    expect(mockDet).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledWith(null, {});
    expect(mockSave).not.toHaveBeenCalled();
  });
});
