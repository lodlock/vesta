// A user's sampling reaches the answer of a chat, and nothing else.

import fs from "fs";
import path from "path";
import { processMessage, type ProcessOptions } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import { dispatchToolCall } from "../tool-dispatcher";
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
const sampling = { temperature: 1.9, topK: 3, seed: 5, maxTokens: 100 };
const KEYS = ["topP", "topK", "minP", "seed", "penaltyRepeat", "penaltyLastN"];
const options = (call: number) => mockGenerate.mock.calls[call][1]!;
const expectOwnValues = (call: number, temperature: number) => {
  expect(options(call).temperature).toBe(temperature);
  expect(options(call).maxTokens).not.toBe(sampling.maxTokens);
  for (const key of KEYS) expect(options(call)).not.toHaveProperty(key);
};
const once = (text: string) => mockGenerate.mockResolvedValueOnce({
  text, content: "", reasoningContent: "", tokensPredicted: 2, tokensEvaluated: 5,
  timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 }, stoppedByLimit: false, stoppedByUser: false,
});
const TORCH = '{"tool":"toggle_flashlight","parameters":{"on":true},"message":"ok"}';

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockReset();
  answers("Prose.");
});

it("an answer is written with them, in one pass and with an unchanged prompt", async () => {
  await send("tell me something", "a1");
  await send("tell me something", "a2", { sampling });
  expect(mockGenerate).toHaveBeenCalledTimes(2);
  expect(options(1)).toMatchObject(sampling);
  expect(options(1)).not.toHaveProperty("renderFullHistory");
  expect(mockGenerate.mock.calls[1][0]).toEqual(mockGenerate.mock.calls[0][0]);
  expectOwnValues(0, 0.3);
});

it("an action is asked for again with LODNARB's own values, and only that answer counts", async () => {
  once(TORCH);
  expect(await send("switch the torch on", "b1", { sampling })).toMatchObject({ type: "text", content: "Prose." });
  expect(dispatchToolCall).not.toHaveBeenCalled();
  expectOwnValues(1, 0.3);
  expect(options(1).renderFullHistory).toBe(true);
  expect(mockGenerate.mock.calls[1][0]).toEqual(mockGenerate.mock.calls[0][0]);
});

it("a broken action, too: neither the second question nor the correction has them", async () => {
  once('{"tool":"toggle_flashlight","parameters":');
  once('{"tool":"toggle_flashlight","parameters":{');
  await send("switch the torch on", "b2", { sampling });
  expect(mockGenerate).toHaveBeenCalledTimes(3);
  expectOwnValues(1, 0.3);
  expectOwnValues(2, 0.2);
});

it("without values of the user an action is asked for once, as before", async () => {
  answers(TORCH);
  await send("switch the torch on", "b3");
  expect(mockGenerate).toHaveBeenCalledTimes(1);
});

it("a writing chat keeps its creativity and takes the other values", async () => {
  await send("a story", "w1", { writing: { temperature: 1.2 }, sampling: { topK: 3 } });
  expect(options(0)).toMatchObject({ temperature: 1.2, topK: 3 });
  await send("a story", "w2", { writing: { temperature: 1.2 }, sampling });
  expect(options(1).temperature).toBe(1.9);
});

it("the assistant surface ignores them", async () => {
  await send("tell me something", "s1", { assistMode: true, sampling });
  expectOwnValues(0, 0.3);
});

it("nothing but the chat store and the screens reads the user's values", () => {
  const root = path.join(__dirname, "..", "..", "..");
  const readers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "__tests__") walk(file);
      } else if (/\.tsx?$/.test(entry.name) && /sampling-store["']/.test(fs.readFileSync(path.join(root, file), "utf8"))) readers.push(file);
    }
  };
  for (const dir of ["lib", "app", "components"]) walk(dir);
  expect(readers.sort()).toEqual(["app/(shell)/index.tsx", "app/sampling.tsx", "lib/store/chat-store.ts"]);
});
