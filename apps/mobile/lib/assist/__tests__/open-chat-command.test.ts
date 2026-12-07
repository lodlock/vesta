// D-A3: the spoken "open chat" is a whole-utterance navigation command, never content.

import { isOpenChatCommand } from "../open-chat-command";

describe("isOpenChatCommand", () => {
  it.each([
    "open chat",
    "Open the chat.",
    "open it in chat",
    "open this in the chat please",
    "continue in chat",
    "go to the chat",
    "take me to the conversation",
    "please open chat",
    "apri la chat",
    "Apri chat per favore",
    "continua nella chat",
    "vai alla chat",
  ])("recognizes %p", (text) => {
    expect(isOpenChatCommand(text, "en")).toBe(true);
  });

  it.each([
    "open chat GPT and ask about the weather",
    "how do I open a chat",
    "set an alarm and open chat",
    "remind me to open the chat at 7",
    "chat",
    "open",
    "seven oh one PM",
    "",
    "don't open the chat",
  ])("does not treat %p as the command", (text) => {
    expect(isOpenChatCommand(text, "en")).toBe(false);
  });
});
