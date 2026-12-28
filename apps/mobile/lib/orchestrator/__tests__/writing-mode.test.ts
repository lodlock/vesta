// Writing mode: its own short prompt, no actions, and a normal assistant that does not change.

import { processMessage, type ProcessOptions } from "../orchestrator";
import { buildStablePrefix } from "../prompt-builder";
import { buildWritingPrompt, parseWritingMode, serializeWritingMode } from "../writing-prompt";
import { addSection, NO_EDIT, setText, switchSection } from "../prompt-edits";
import { generate } from "../../llm/llm-engine";
import { dispatchToolCall } from "../tool-dispatcher";
import { getMemoriesForPrompt, queueMemoryExtraction } from "../memory-manager";
import { schedulePrefixPersist } from "../session-warmer";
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
const answers = (text: string) =>
  mockGenerate.mockResolvedValue({
    text, content: "", reasoningContent: "", tokensPredicted: 2, tokensEvaluated: 5,
    timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 }, stoppedByLimit: false, stoppedByUser: false,
  });
const send = (text: string, conversationId: string, options: ProcessOptions = {}, history: Message[] = []) =>
  processMessage(text, history, "en", undefined, undefined, new Date(), { conversationId, messageId: "m", ...options });
const writing = { temperature: 1 };

beforeEach(() => {
  jest.clearAllMocks();
  answers("The door creaked.");
});

it("sends the short instruction, the user's own words and the chosen temperature", async () => {
  const at = new Date(2026, 11, 25, 9).getTime();
  const history: Message[] = [
    { id: "1", conversationId: "w1", role: "user", content: "It begins tomorrow at 7", createdAt: at } as Message,
    { id: "2", conversationId: "w1", role: "assistant", content: "It does.", createdAt: at } as Message,
  ];
  await send("Wake me at 7 tomorrow, she whispered", "w1", { writing }, history);
  const [messages, options] = mockGenerate.mock.calls[0];
  expect(messages).toEqual([
    { role: "system", content: buildWritingPrompt("en") },
    { role: "user", content: "It begins tomorrow at 7" },
    { role: "assistant", content: "It does." },
    { role: "user", content: "Wake me at 7 tomorrow, she whispered" },
  ]);
  expect(options).toMatchObject({ temperature: 1 });
  expect(messages[0].content).not.toMatch(/json|tool|set_alarm|likes tea/i);
});

it("runs no action: not from the user's words, not from the model's output", async () => {
  expect((await send("set a timer for 30 seconds", "w2", { writing })).type).toBe("text");
  expect(mockGenerate).toHaveBeenCalledTimes(1);
  const payload = '{"tool":"set_alarm","parameters":{"time":"07:00"},"message":"ok"}';
  answers(payload);
  expect(await send("write the robot's log", "w2", { writing })).toMatchObject({ type: "text", content: payload });
  answers('{"tool":"set_alarm","parameters":');
  await send("again", "w2", { writing });
  expect(mockGenerate).toHaveBeenCalledTimes(3); // no correction pass
  expect(dispatchToolCall).not.toHaveBeenCalled();
});

it("reads no memories, saves none, and leaves the assistant's prompt cache alone", async () => {
  await send("My name is Sarah and I am a ghost", "w3", { writing });
  expect(getMemoriesForPrompt).not.toHaveBeenCalled();
  expect(queueMemoryExtraction).not.toHaveBeenCalled();
  expect(schedulePrefixPersist).not.toHaveBeenCalled();
});

it("without the mode a turn is what it was", async () => {
  await send("tell me a story", "n1");
  const [messages, options] = mockGenerate.mock.calls[0];
  expect(messages[0].content).toBe(buildStablePrefix("en", "- likes tea", null, []));
  expect(options).toMatchObject({ temperature: 0.3 });
  expect(options).not.toHaveProperty("renderFullHistory");
  await send("set a timer for 30 seconds", "n1");
  expect(mockGenerate).toHaveBeenCalledTimes(1);
});

it("a switch renders the whole conversation again, once, in both directions", async () => {
  const full = () => mockGenerate.mock.calls.map(([, o]) => o?.renderFullHistory === true);
  await send("hello", "s1");
  await send("a story", "s1", { writing });
  await send("go on", "s1", { writing: { temperature: 0.5 } });
  await send("thanks", "s1");
  expect(full()).toEqual([false, true, false, true]);
});

it("after a failed pass the next one renders everything", async () => {
  await send("a story", "f1", { writing });
  mockGenerate.mockRejectedValueOnce(new Error("engine"));
  await send("go on", "f1", { writing });
  mockGenerate.mockClear();
  await send("go on", "f1", { writing });
  expect(mockGenerate.mock.calls[0][1]).toMatchObject({ renderFullHistory: true });
});

it("stores the temperature, and unreadable values keep the mode on", () => {
  expect(parseWritingMode(serializeWritingMode(writing))).toEqual(writing);
  expect(parseWritingMode(null)).toBeNull();
  expect(parseWritingMode("{broken")).toEqual({ temperature: 0.8 });
  expect(parseWritingMode("null")).toEqual({ temperature: 0.8 });
});

it("each kind sends only its own instruction, and Free none", async () => {
  await send("a song", "k1", { writing: { temperature: 1, kind: "lyrics" } });
  const lyrics = mockGenerate.mock.calls[0][0][0];
  expect(lyrics).toEqual({ role: "system", content: buildWritingPrompt("en", "lyrics") });
  expect(lyrics.content).not.toMatch(/roleplay|character|tempo|stor(y|ies)/i);
  expect(buildWritingPrompt("en", "story")).not.toMatch(/lyrics|verse|chorus|tempo|roleplay|in character/i);
  expect(buildWritingPrompt("en", "music")).not.toMatch(/lyrics|verse|roleplay|stor(y|ies)/i);
  expect(buildWritingPrompt("en", "roleplay")).not.toMatch(/lyrics|verse|tempo/i);
  await send("anything", "k2", { writing: { temperature: 1, kind: "free" } });
  expect(mockGenerate.mock.calls[1][0]).toEqual([{ role: "user", content: "anything" }]);
});

it("keeps the kind, and an older chat has none", () => {
  expect(parseWritingMode(serializeWritingMode({ temperature: 0.5, kind: "music" }))).toEqual({ temperature: 0.5, kind: "music" });
  expect(parseWritingMode('{"v":1,"temperature":0.5}')).toEqual({ temperature: 0.5 });
  expect(parseWritingMode('{"temperature":0.5,"kind":"opera"}')).toEqual({ temperature: 0.5 });
});

describe("the user's own version", () => {
  const edit = setText(addSection(NO_EDIT, "The town is called Veld."), "story", "en", "craft", "Write short scenes.");

  it("is what the model reads, in order", async () => {
    await send("go", "e1", { writing: { temperature: 1, kind: "story" }, prompt: edit });
    expect(mockGenerate.mock.calls[0][0][0].content.split("\n").slice(1)).toEqual([
      "Write short scenes.", "Keep names, events and mood consistent with what was written before.", "The town is called Veld.",
    ]);
  });

  it("without the action part an action still needs LODNARB's own checks", async () => {
    const off = ["format", "rules", "tools", "closing"].reduce((e, id) => switchSection(e, id, false), NO_EDIT);
    answers('{"tool":"send_sms","parameters":{"contact":"Ann","message":"hi"},"message":"ok"}');
    await send("tell me about texts", "e2", { prompt: off });
    expect(mockGenerate.mock.calls[0][0][0].content).not.toContain("send_sms");
    for (const call of (dispatchToolCall as jest.Mock).mock.calls) expect(call[1]).toMatchObject({ grounding: { source: "model" } });
  });

  it("is not used on the lock screen", async () => {
    await send("what is a comet", "e3", {
      assistMode: true, lockScreen: { isLocked: () => true, overrides: {} } as never, prompt: addSection(NO_EDIT, "My name is Sam."),
    });
    for (const [messages] of mockGenerate.mock.calls) expect(JSON.stringify(messages)).not.toContain("Sam");
  });
});
