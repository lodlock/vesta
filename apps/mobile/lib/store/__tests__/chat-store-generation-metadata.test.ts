// Per-message provenance, from the orchestrator's answer to the SQLite row.
//
// The property under test is immutability over time. A chat transcript is read
// long after the runtime that produced it is gone: the model may be switched,
// unloaded or deleted, the next turn may run on a different backend entirely,
// and the diagnostics screen will by then be describing something else. None of
// that may change what an old message says about itself.
//
// So metadata is attached once, at the moment the assistant message is created,
// from the record that turn's own generation returned — never re-derived, never
// refreshed, never looked up. These tests drive the real store with a mocked
// orchestrator and database and assert what is handed to `saveMessage`, which
// is the only thing that outlives the process.

import { useChatStore } from "../chat-store";
import { saveMessage, getConfig, getMessages } from "../../storage/database";
import { processMessage } from "../../orchestrator/orchestrator";
import { isLoaded, getModelInfo } from "../../llm/llm-engine";
import { generationMetadataFromRun } from "../../llm/generation-metadata";
import type { RunRecord } from "../../llm/run-record";
import type { Message } from "../../orchestrator/types";

jest.mock("uuid", () => {
  let n = 0;
  return { v4: () => `id-${++n}` };
});

jest.mock("../../orchestrator/orchestrator", () => ({
  processMessage: jest.fn(async () => ({ type: "text", content: "ok" })),
  executeToolCall: jest.fn(async () => ({ success: true, message: "done" })),
}));

jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  saveMessage: jest.fn(async () => {}),
  getMessages: jest.fn(async () => []),
  getConfig: jest.fn(async () => null),
  setConfig: jest.fn(async () => {}),
  createConversation: jest.fn(async () => {}),
  // The real one composes these; forwarded so saveMessage assertions still see the first message.
  saveFirstMessage: jest.fn(async (m: unknown) =>
    (jest.requireMock("../../storage/database") as { saveMessage: (m: unknown) => Promise<void> }).saveMessage(m)),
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

jest.mock("../../llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
jest.mock("../../orchestrator/memory-manager", () => ({
  runMemoryDecay: jest.fn(async () => {}),
}));
jest.mock("../../orchestrator/background-work", () => ({
  scheduleBackgroundWork: jest.fn(),
  stopBackgroundWork: jest.fn(),
}));
jest.mock("../../orchestrator/session-warmer", () => ({
  warmSessionCache: jest.fn(async () => {}),
}));
jest.mock("../../llm/session-cache", () => ({
  clearPrefixSessionCache: jest.fn(async () => {}),
}));
jest.mock("../../native/lodnarb-service", () => ({
  startLodnarbService: jest.fn(async () => {}),
}));
jest.mock("../../models/npu-ready", () => ({
  prepareNpuBackend: jest.fn(async () => {}),
}));
jest.mock("expo-file-system/legacy", () => ({
  getInfoAsync: jest.fn(async () => ({ exists: true })),
  documentDirectory: "/docs/",
}));
jest.mock("../../models/model-registry", () => ({
  ensureLegacyMigration: jest.fn(async () => {}),
  getActiveModel: jest.fn(async () => null),
  setModelState: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
}));

const mockSaveMessage = saveMessage as jest.MockedFunction<typeof saveMessage>;
const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
const mockGetConfig = getConfig as jest.MockedFunction<typeof getConfig>;
const mockGetMessages = getMessages as jest.MockedFunction<typeof getMessages>;

const cpuRun: RunRecord = {
  purpose: "foreground",
  at: 1_700_000_000_000,
  backend: "llama_cpp",
  backendLabel: "llama.cpp",
  computeLabel: "CPU",
  modelName: "Qwen3 4B Instruct (2507)",
  modelId: "row-qwen",
  artifactLabel: "GGUF Q4_K_M",
  promptTokens: 1629,
  generatedTokens: 25,
  decodeTokensPerSecond: 9.2,
  totalMs: 49_400,
  stopReason: "eos",
};

const npuRun: RunRecord = {
  purpose: "foreground",
  at: 1_700_000_500_000,
  backend: "qualcomm_npu",
  backendLabel: "Qualcomm GenieX / QAIRT",
  computeLabel: "Hexagon HTP / NPU",
  modelName: "Gemma 3n E4B it",
  modelId: "row-gemma",
  artifactLabel: "w4a16 context bundle",
  ttftMs: 180,
  generatedTokens: 18,
  decodeTokensPerSecond: 13.9,
  totalMs: 3800,
};

function resetStore() {
  useChatStore.setState({
    messages: [],
    conversationId: "conv-1",
    conversationTitle: null,
    language: "en",
    isGenerating: false,
    streamingText: "",
    modelLoaded: true,
    modelPath: "/m.gguf",
    metadataVisibility: "compact",
    error: null,
    notice: null,
    pendingConfirmation: null,
  });
}

/** The assistant messages handed to saveMessage, in order. */
function savedAssistantMessages(): Message[] {
  return mockSaveMessage.mock.calls
    .map((c) => c[0])
    .filter((m) => m.role === "assistant");
}

beforeAll(() => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

beforeEach(() => {
  jest.clearAllMocks();
  (isLoaded as jest.Mock).mockReturnValue(true);
  (getModelInfo as jest.Mock).mockReturnValue({ loaded: true, path: "/m.gguf" });
  mockGetConfig.mockResolvedValue(null);
  mockGetMessages.mockResolvedValue([]);
  resetStore();
});

describe("an assistant message stores the metadata of the turn that produced it", () => {
  it("persists it alongside the reply, and puts it in state", async () => {
    mockProcess.mockResolvedValue({
      type: "text",
      content: "Providence.",
      generation: generationMetadataFromRun(cpuRun, { generations: 1 }),
    });

    await useChatStore.getState().sendMessage("capital of Rhode Island?");

    const [assistant] = savedAssistantMessages();
    expect(assistant.generation?.backend).toBe("llama_cpp");
    expect(assistant.generation?.modelName).toBe("Qwen3 4B Instruct (2507)");
    expect(assistant.generation?.totalMs).toBe(49_400);

    const inState = useChatStore.getState().messages.at(-1)!;
    expect(inState.role).toBe("assistant");
    expect(inState.generation).toEqual(assistant.generation);
  });

  it("attaches it to a tool-call reply too", async () => {
    mockProcess.mockResolvedValue({
      type: "tool_call",
      tool: "set_timer",
      parameters: { minutes: 5 },
      message: "Timer set.",
      result: { success: true, message: "ok" },
      generation: generationMetadataFromRun(npuRun),
    });

    await useChatStore.getState().sendMessage("five minute timer");

    expect(savedAssistantMessages()[0].generation?.backend).toBe("qualcomm_npu");
  });

  it("attaches it to a pending (confirmation-gated) reply too", async () => {
    mockProcess.mockResolvedValue({
      type: "pending_tool_call",
      tool: "set_alarm",
      parameters: { time: "07:30" },
      message: "Set an alarm for 07:30?",
      generation: generationMetadataFromRun(cpuRun),
    });

    await useChatStore.getState().sendMessage("alarm at half seven");

    expect(savedAssistantMessages()[0].generation?.computeLabel).toBe("CPU");
  });

  it("never attaches it to the USER message", async () => {
    mockProcess.mockResolvedValue({
      type: "text",
      content: "Providence.",
      generation: generationMetadataFromRun(cpuRun),
    });

    await useChatStore.getState().sendMessage("hi");

    const user = mockSaveMessage.mock.calls.map((c) => c[0]).find((m) => m.role === "user");
    expect(user).toBeDefined();
    expect(user!.generation).toBeUndefined();
  });

  it("a deterministic reply is persisted with no metadata rather than with empty metadata", async () => {
    // No `generation` on the response: no model ran.
    mockProcess.mockResolvedValue({ type: "text", content: "Timer set." });

    await useChatStore.getState().sendMessage("timer for five minutes");

    const [assistant] = savedAssistantMessages();
    expect(assistant.content).toBe("Timer set.");
    expect(assistant.generation).toBeUndefined();
  });

  it("a deterministic reply persists its producer record, with no generation beside it", async () => {
    const producer = {
      v: 1,
      kind: "deterministic" as const,
      layer: "scheduling" as const,
      router: { invoked: false as const },
      action: { tool: "set_timer", status: "executed" as const },
      visible: "tool_receipt" as const,
      startedAt: 1,
      finishedAt: 2,
    };
    for (const response of [
      { type: "tool_call" as const, tool: "set_timer", parameters: { minutes: 2 }, message: "Timer set.",
        result: { success: true, message: "Timer set." }, producer },
      { type: "pending_tool_call" as const, tool: "set_alarm", parameters: { time: "07:30" }, message: "Set an alarm?",
        producer: { ...producer, action: { tool: "set_alarm", status: "awaiting_confirmation" as const }, visible: "confirmation_card" as const } },
      { type: "text" as const, content: "Do you mean 4 AM or 4 PM?", producer: { ...producer, action: undefined, visible: "lodnarb_text" as const } },
    ]) {
      mockSaveMessage.mockClear();
      resetStore();
      mockProcess.mockResolvedValue(response);
      await useChatStore.getState().sendMessage("timer");
      const [assistant] = savedAssistantMessages();
      expect(assistant.producer).toEqual(response.producer);
      expect(assistant.generation).toBeUndefined();
      expect(useChatStore.getState().messages.at(-1)!.producer).toEqual(response.producer);
    }
  });

  it("a failed turn persists no assistant message at all, so no metadata either", async () => {
    mockProcess.mockResolvedValue({ type: "error", error: "input prompt too long" });

    await useChatStore.getState().sendMessage("hi");

    expect(savedAssistantMessages()).toHaveLength(0);
    expect(useChatStore.getState().error).toBe("input prompt too long");
    expect(useChatStore.getState().isGenerating).toBe(false);
  });
});

describe("old metadata is not rewritten by what happens later", () => {
  it("three turns across two runtimes keep three different records", async () => {
    // The exact sequence from the brief: Qwen CPU → Gemma QAIRT → Qwen CPU.
    mockProcess.mockResolvedValueOnce({
      type: "text",
      content: "one",
      generation: generationMetadataFromRun(cpuRun),
    });
    await useChatStore.getState().sendMessage("one");

    mockProcess.mockResolvedValueOnce({
      type: "text",
      content: "two",
      generation: generationMetadataFromRun(npuRun),
    });
    await useChatStore.getState().sendMessage("two");

    mockProcess.mockResolvedValueOnce({
      type: "text",
      content: "three",
      generation: generationMetadataFromRun(cpuRun),
    });
    await useChatStore.getState().sendMessage("three");

    const saved = savedAssistantMessages();
    expect(saved.map((m) => m.generation?.backend)).toEqual([
      "llama_cpp",
      "qualcomm_npu",
      "llama_cpp",
    ]);
    expect(saved.map((m) => m.generation?.modelName)).toEqual([
      "Qwen3 4B Instruct (2507)",
      "Gemma 3n E4B it",
      "Qwen3 4B Instruct (2507)",
    ]);

    // And in state, which is what the chat renders from.
    const assistants = useChatStore
      .getState()
      .messages.filter((m) => m.role === "assistant");
    expect(assistants.map((m) => m.generation?.computeLabel)).toEqual([
      "CPU",
      "Hexagon HTP / NPU",
      "CPU",
    ]);
  });

  it("a later turn on another backend does not touch the earlier message object", async () => {
    mockProcess.mockResolvedValueOnce({
      type: "text",
      content: "one",
      generation: generationMetadataFromRun(cpuRun),
    });
    await useChatStore.getState().sendMessage("one");
    const firstSnapshot = JSON.stringify(
      useChatStore.getState().messages.find((m) => m.role === "assistant")!.generation,
    );

    mockProcess.mockResolvedValueOnce({
      type: "text",
      content: "two",
      generation: generationMetadataFromRun(npuRun),
    });
    await useChatStore.getState().sendMessage("two");

    const firstNow = useChatStore
      .getState()
      .messages.filter((m) => m.role === "assistant")[0];
    expect(JSON.stringify(firstNow.generation)).toBe(firstSnapshot);
  });
});

describe("reading a conversation back", () => {
  it("restores whatever the database layer parsed, including nothing", async () => {
    // What getMessages returns after a restart: some rows carry metadata,
    // rows written before this feature existed carry none.
    mockGetMessages.mockResolvedValue([
      { id: "u1", conversationId: "c9", role: "user", content: "hi", createdAt: 1 },
      {
        id: "a1",
        conversationId: "c9",
        role: "assistant",
        content: "old reply",
        createdAt: 2,
      },
      {
        id: "a2",
        conversationId: "c9",
        role: "assistant",
        content: "new reply",
        createdAt: 3,
        generation: generationMetadataFromRun(npuRun),
      },
    ]);

    await useChatStore.getState().loadConversation("c9", "Old chat");

    const [, old, recent] = useChatStore.getState().messages;
    expect(old.generation).toBeUndefined();
    expect(recent.generation?.modelName).toBe("Gemma 3n E4B it");
    expect(recent.generation?.ttftMs).toBe(180);
  });
});

describe("the visibility setting", () => {
  it("defaults to compact when nothing has been stored", async () => {
    expect(useChatStore.getState().metadataVisibility).toBe("compact");
  });

  it("is read from config at init", async () => {
    mockGetConfig.mockImplementation(async (key: string) =>
      key === "chat_generation_metadata" ? "detailed" : null,
    );

    await useChatStore.getState().init({ loadModel: false });
    // The read is deliberately not awaited by init (presentation must not
    // block the boot), so let its microtask settle.
    await Promise.resolve();
    await Promise.resolve();

    expect(useChatStore.getState().metadataVisibility).toBe("detailed");
  });

  it("changes nothing about what is captured — only about what is shown", async () => {
    await useChatStore.getState().setMetadataVisibility("off");

    mockProcess.mockResolvedValue({
      type: "text",
      content: "Providence.",
      generation: generationMetadataFromRun(cpuRun),
    });
    await useChatStore.getState().sendMessage("hi");

    expect(useChatStore.getState().metadataVisibility).toBe("off");
    expect(savedAssistantMessages()[0].generation?.backend).toBe("llama_cpp");
  });
});
