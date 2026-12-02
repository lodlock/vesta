// Open chat's selection is PROVEN, not assumed: `loadConversation` does not reject on an id it
// cannot find — it selects an empty thread — so "it did not throw" is not "the user is now
// looking at this invocation's conversation".

import { selectAssistConversation, type AssistChatSelector } from "../open-chat";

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
