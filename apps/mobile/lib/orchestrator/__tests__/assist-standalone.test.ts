// What an assist-mode turn is allowed to leave behind: nothing.
//
// A spoken assistant answer is a one-shot. It used to behave like a chat turn
// in two ways that both leaked into the NEXT invocation:
//
//   memories        a model answer was mined for facts, and memories are
//                   injected into the STABLE PREFIX of every later turn. Ask
//                   about D&D editions, then ask the time, and the second
//                   invocation's system prompt carried the first answer — which
//                   is exactly what the model then went on to recite.
//   prefix persist  that same changing prefix is the session cache's key, so
//                   every assistant turn invalidated the restored KV state and
//                   made the next one pay a full cold prefill (~30s) on top.
//
// Chat is unchanged: a conversation is where remembering belongs.

import { processMessage, processDeterministic } from "../orchestrator";
import { generate, isLoaded } from "../../llm/llm-engine";
import { queueMemoryExtraction, shouldExtractMemory } from "../memory-manager";
import { schedulePrefixPersist } from "../session-warmer";
import { parseSchedulingCommand } from "../../scheduling/parse";

jest.mock("../../llm/llm-engine", () => ({
  // The three engine readers the fallback executor needs for its ports. The
  // orchestrator's first generation now goes through `generateWithFallback`,
  // which reads the loaded SESSION before it calls `generate` — `null` here
  // means "no exact installed identity", so these suites exercise the real
  // executor and it terminates at the primary failure exactly as before.
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => true),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => null),
}));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => null) }));
jest.mock("../tool-dispatcher", () => ({ dispatchToolCall: jest.fn() }));
// Only the parse is scripted; what LODNARB derives from one (the clarification it
// would hold, the authority it would grant) stays the real code.
jest.mock("../../scheduling/parse", () => ({
  ...jest.requireActual("../../scheduling/parse"),
  parseSchedulingCommand: jest.fn(),
}));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockIsLoaded = isLoaded as jest.MockedFunction<typeof isLoaded>;
const mockExtract = queueMemoryExtraction as jest.MockedFunction<
  typeof queueMemoryExtraction
>;
const mockShouldExtract = shouldExtractMemory as jest.MockedFunction<
  typeof shouldExtractMemory
>;
const mockPersistPrefix = schedulePrefixPersist as jest.MockedFunction<
  typeof schedulePrefixPersist
>;
const mockParse = parseSchedulingCommand as jest.MockedFunction<
  typeof parseSchedulingCommand
>;

beforeEach(() => {
  jest.clearAllMocks();
  mockIsLoaded.mockReturnValue(true);
  mockShouldExtract.mockReturnValue(true);
  // Not a scheduling command, so everything below reaches the model.
  mockParse.mockReturnValue({ status: "unrecognized" } as never);
  mockGenerate.mockResolvedValue({
    text: "In original D&D, dwarves were a class.",
    content: "In original D&D, dwarves were a class.",
    reasoningContent: "",
    tokensPredicted: 12,
    tokensEvaluated: 40,
    timings: { promptMs: 100, predictedMs: 800, predictedPerSecond: 15 },
    stoppedByLimit: false,
    stoppedByUser: false,
  });
});

describe("assist mode leaves no trace in the model's long-term state", () => {
  it("extracts no memories from a spoken answer", async () => {
    await processMessage("how do dwarves differ across D&D editions", [], "en",
      undefined, undefined, undefined, { assistMode: true });

    expect(mockExtract).not.toHaveBeenCalled();
  });

  it("does not re-persist the prefix, so the session cache stays valid", async () => {
    await processMessage("how do dwarves differ across D&D editions", [], "en",
      undefined, undefined, undefined, { assistMode: true });

    expect(mockPersistPrefix).not.toHaveBeenCalled();
  });

  it("still does both for an ordinary chat turn", async () => {
    // A chat turn now identifies itself: the conversation the KV may continue,
    // and the message a queued extraction is filed under.
    await processMessage("how do dwarves differ across D&D editions", [], "en",
      undefined, undefined, undefined, { conversationId: "c1", messageId: "m1" });

    expect(mockExtract).toHaveBeenCalledTimes(1);
    expect(mockPersistPrefix).toHaveBeenCalledTimes(1);
  });
});

describe("processDeterministic", () => {
  it("returns null when the parser declines, whatever the model is doing", async () => {
    mockIsLoaded.mockReturnValue(true);

    const result = await processDeterministic("what is the capital of rhode island", "en");

    // The decisive property: a resident model must not turn a scheduling
    // check into a chat answer. That conflation is what made an answer look
    // like a clarification question everywhere downstream.
    expect(result).toBeNull();
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("carries the same producer record thread chat files: deterministic, router not invoked", async () => {
    // The real parser, and the dispatcher's receipt. This record is what Open chat on the
    // assistant overlay writes into the conversation, so it must say what actually ran.
    mockParse.mockImplementation(jest.requireActual("../../scheduling/parse").parseSchedulingCommand);
    const { dispatchToolCall } = jest.requireMock("../tool-dispatcher") as {
      dispatchToolCall: jest.Mock;
    };
    dispatchToolCall.mockResolvedValue({ success: true, message: "Timer set for 30 seconds" });

    const result = await processDeterministic("set a timer for 30 seconds", "en");

    expect(result?.response.type).toBe("tool_call");
    expect(dispatchToolCall).toHaveBeenCalledTimes(1);
    const producer = result?.response.type === "tool_call" ? result.response.producer : undefined;
    expect(producer).toMatchObject({
      kind: "deterministic",
      layer: "scheduling",
      router: { invoked: false },
      action: { tool: "set_timer", status: "executed" },
      visible: "tool_receipt",
    });
    expect(producer!.finishedAt).toBeGreaterThanOrEqual(producer!.startedAt);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("returns the parser's clarification when it has one", async () => {
    mockParse.mockReturnValue({
      status: "ambiguous",
      reason: "missing_time",
    } as never);

    const result = await processDeterministic("set an alarm tomorrow", "en");

    expect(result?.response.type).toBe("text");
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});

// Build 1206: the assistant's 320-token cap was a constant. It is now the user's
// `assist_max_output_tokens`, read once per turn and sent to the engine; chat keeps 4096.
describe("the assistant output limit setting reaches generation", () => {
  const { getConfig } = jest.requireMock("../../storage/database") as { getConfig: jest.Mock };
  const sentMaxTokens = () => (mockGenerate.mock.calls.at(-1)![1] as { maxTokens?: number }).maxTokens;

  it("defaults to 320 when unset", async () => {
    await processMessage("tell me about dwarves", [], "en", undefined, undefined, undefined, { assistMode: true });
    expect(sentMaxTokens()).toBe(320);
  });

  it("sends the stored shorter or longer value", async () => {
    for (const v of ["128", "1536"]) {
      getConfig.mockImplementation(async (k: string) => (k === "assist_max_output_tokens" ? v : null));
      await processMessage("tell me about Florida", [], "en", undefined, undefined, undefined, { assistMode: true });
      expect(sentMaxTokens()).toBe(Number(v));
    }
  });

  it("a corrupt stored value is the default, never sent as-is", async () => {
    getConfig.mockImplementation(async (k: string) => (k === "assist_max_output_tokens" ? "-1" : null));
    await processMessage("tell me about Florida", [], "en", undefined, undefined, undefined, { assistMode: true });
    expect(sentMaxTokens()).toBe(320);
  });

  it("thread chat is unchanged (4096) whatever the assistant setting is", async () => {
    getConfig.mockImplementation(async (k: string) => (k === "assist_max_output_tokens" ? "128" : null));
    await processMessage("tell me about Florida", [], "en", undefined, undefined, undefined, { conversationId: "c1" });
    expect(sentMaxTokens()).toBe(4096);
  });
});
