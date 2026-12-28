// What a chat turn asks of the engine: thinking, the maker's sampling, and a prompt that stays the same.

import { processMessage, type ProcessOptions } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import type { Message } from "../types";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  loadedBackendId: jest.fn(() => "llama_cpp"),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  stopRequestedBy: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
  estimatePromptTokens: jest.fn(() => 0),
  getContextSize: jest.fn(() => 4096),
}));
jest.mock("../tool-dispatcher", () => ({
  dispatchToolCall: jest.fn(async () => ({ success: true, message: "Done!" })),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => "- likes tea"),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => true),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({ getKnowledgeForPrompt: jest.fn(async () => null) }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => "true") }));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockResolvedValue({
    text: "Prose.", content: "", reasoningContent: "", tokensPredicted: 2, tokensEvaluated: 5,
    timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 }, stoppedByLimit: false, stoppedByUser: false,
  });
});
const send = (text: string, options: ProcessOptions = {}, history: Message[] = []) =>
  processMessage(text, history, "en", undefined, undefined, new Date(), { conversationId: "t", messageId: "m", ...options });
const said = (role: "user" | "assistant", content: string, id: string): Message =>
  ({ id, conversationId: "t", role, content, createdAt: 1 }) as Message;
const sent = (call = 0) => ({ messages: mockGenerate.mock.calls[call][0], options: mockGenerate.mock.calls[call][1]! });

it("without a choice the model's default stands, with a limit", async () => {
  await send("Tell me about foxes");
  expect(sent().options.thinkingLimit).toBe(2048);
});

it.each([
  ["off", { enableThinking: false }],
  ["on", { enableThinking: true, thinkingLimit: null }],
  [512, { enableThinking: true, thinkingLimit: 512 }],
] as const)("thinking %s reaches the engine, and is no sampling value", async (thinking, expected) => {
  await send("Tell me about foxes", { sampling: { thinking } });
  expect(sent().options).toMatchObject(expected);
  expect(sent().options).not.toHaveProperty("thinking");
  if (thinking === "off") expect(sent().options).not.toHaveProperty("thinkingLimit");
});

it("the maker's sampling applies to a chat without actions, except for the user's own values", async () => {
  await send("Tell me about foxes", { sampling: { topK: 7 } });
  expect(sent().options.makerSampling).toEqual({ except: ["topK"] });
  await send("Remind me to call Mario");
  if (mockGenerate.mock.calls.length > 1) expect(sent(1).options).not.toHaveProperty("makerSampling");
});

it("a writing chat keeps its own temperature", async () => {
  await send("A story", { writing: { temperature: 0.9 } });
  expect(sent().options).toMatchObject({ temperature: 0.9, makerSampling: { except: ["temperature"] } });
});

it("earlier thinking is not sent again, and an answer that was only thinking is left out", async () => {
  await send("And bears?", {}, [
    said("user", "Tell me about foxes", "1"), said("assistant", "<think>secret plan</think>\nFoxes are clever.", "2"),
    said("user", "More", "3"), said("assistant", "<think>going round in circles", "4"),
  ]);
  const text = JSON.stringify(sent().messages);
  expect(text).toContain("Foxes are clever.");
  expect(text).not.toMatch(/secret plan|circles|<think>/);
});

it("the first part stays the same from turn to turn, and grows only when an action is asked for", async () => {
  const history = [said("user", "Tell me about foxes", "1"), said("assistant", "Clever.", "2")];
  await send("Tell me about foxes", { conversationId: "p" });
  await send("And bears?", { conversationId: "p" }, history);
  expect(sent(1).messages[0]).toEqual(sent(0).messages[0]);
  await send("What does the contract say about bears?", { conversationId: "p" }, history);
  expect(sent(2).messages[0].content).toContain("query_document");
  // An engine that holds the chat must read the new instructions, once.
  expect([0, 1, 2].map((n) => sent(n).options.renderFullHistory === true)).toEqual([false, false, true]);
  await send("Thanks", { conversationId: "p" }, [...history, said("user", "What does the contract say about bears?", "3"), said("assistant", "Nothing.", "4")]);
  expect(sent(3).messages[0]).toEqual(sent(2).messages[0]);
  expect(sent(3).options).not.toHaveProperty("renderFullHistory");
});
