// Open chat's selection is PROVEN, not assumed: `loadConversation` does not reject on an id it
// cannot find — it selects an empty thread — so "it did not throw" is not "the user is now
// looking at this invocation's conversation".

import { selectAssistConversation, openAssistChat, type AssistChatSelector, type AssistChatTarget } from "../open-chat";

function chat(shown: { conversationId: string; messageCount: number }) {
  const selector: AssistChatSelector & { loadConversation: jest.Mock; ensureModelLoaded: jest.Mock } = {
    loadConversation: jest.fn(async () => {}),
    ensureModelLoaded: jest.fn(async () => {}),
  };
  return { selector, current: () => shown };
}

describe("selectAssistConversation", () => {
  it("resolves once the exact conversation is selected with its messages", async () => {
    const { selector, current } = chat({ conversationId: "c-1", messageCount: 2 });
    await expect(selectAssistConversation(selector, current, "c-1")).resolves.toBeUndefined();
    expect(selector.loadConversation).toHaveBeenCalledWith("c-1", null);
    expect(selector.ensureModelLoaded).toHaveBeenCalledTimes(1);
  });

  it("rejects when a different conversation ended up selected", async () => {
    const { selector, current } = chat({ conversationId: "older-chat", messageCount: 9 });
    await expect(selectAssistConversation(selector, current, "c-1")).rejects.toThrow(/different conversation/);
    expect(selector.ensureModelLoaded).not.toHaveBeenCalled();
  });

  it("rejects an empty thread: the written turn is not there", async () => {
    const { selector, current } = chat({ conversationId: "c-1", messageCount: 0 });
    await expect(selectAssistConversation(selector, current, "c-1")).rejects.toThrow(/no messages/);
  });

  it("rejects when the load itself fails", async () => {
    const { selector, current } = chat({ conversationId: "c-1", messageCount: 2 });
    selector.loadConversation.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    await expect(selectAssistConversation(selector, current, "c-1")).rejects.toThrow("SQLITE_BUSY");
  });

  it("a model that will not load does not undo the selection", async () => {
    const { selector, current } = chat({ conversationId: "c-1", messageCount: 2 });
    selector.ensureModelLoaded.mockRejectedValueOnce(new Error("no model"));
    await expect(selectAssistConversation(selector, current, "c-1")).resolves.toBeUndefined();
  });
});


function target(shown: { conversationId: string | null; messageCount: number }, armed = true) {
  const t: AssistChatTarget & Record<string, jest.Mock> = {
    loadConversation: jest.fn(async () => {}),
    ensureModelLoaded: jest.fn(async () => {}),
    clearConversation: jest.fn(),
    showNotice: jest.fn(),
    armTransferredProposal: jest.fn(() => armed),
  };
  return { t, current: () => shown as { conversationId: string; messageCount: number } };
}

describe("openAssistChat (BUGS #113)", () => {
  it("null opens a NEW empty chat with the explanation — never the chat open before", async () => {
    const { t, current } = target({ conversationId: "older", messageCount: 4 });
    await openAssistChat(t, current, null, { notice: "wasn't finished" });
    expect(t.clearConversation).toHaveBeenCalledTimes(1);
    expect(t.loadConversation).not.toHaveBeenCalled();
    expect(t.showNotice).toHaveBeenCalledWith("wasn't finished");
  });

  it("arms a carried proposal on the exact conversation, then explains", async () => {
    const { t, current } = target({ conversationId: "c-1", messageCount: 2 });
    const proposal = { messageId: "m-2", tool: "set_alarm", parameters: { time: "19:01" }, grounding: { source: "parser" } as never };
    await openAssistChat(t, current, "c-1", { proposal, notice: "Not done yet" });
    expect(t.armTransferredProposal).toHaveBeenCalledWith("c-1", proposal);
    expect(t.showNotice).toHaveBeenCalledWith("Not done yet");
  });

  it("throws when the proposal could not be armed", async () => {
    const { t, current } = target({ conversationId: "c-1", messageCount: 2 }, false);
    const proposal = { messageId: "m-2", tool: "set_alarm", parameters: {}, grounding: {} as never };
    await expect(openAssistChat(t, current, "c-1", { proposal })).rejects.toThrow(/could not be armed/);
  });
});
