// Ordinary thread chat in the persistent diagnostic event log (G24, BUGS #125).
//
// Drives the real chat store with a mocked orchestrator and database, captures every `emit`, and
// asserts the turn's record: start → deterministic/router/model → action proposal → confirmation
// → dispatch → end, all correlated by conversation, turn and action id, with no user words in
// any field (they travel only as `content`, kept under the opt-in).

import { useChatStore } from "../chat-store";
import { getConfig, getMessages } from "../../storage/database";
import { processMessage, executeToolCall } from "../../orchestrator/orchestrator";
import type { EventInput } from "../../diagnostics/event-log";
import type { MessageProducer } from "../../orchestrator/message-producer";

const mockEvents: EventInput[] = [];
jest.mock("../../diagnostics/event-log", () => {
  const actual = jest.requireActual("../../diagnostics/event-log");
  return { ...actual, emit: (e: EventInput) => mockEvents.push(e), startEventLog: async () => {} };
});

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

const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
const mockExecute = executeToolCall as jest.MockedFunction<typeof executeToolCall>;

const SECRET_WORDS = "CANARY-CHAT-2207 remind Ottoline";

function producer(over: Partial<MessageProducer>): MessageProducer {
  return {
    v: 1,
    kind: "local_model",
    router: { invoked: false },
    visible: "model_prose",
    startedAt: 1,
    finishedAt: 2,
    ...over,
  } as MessageProducer;
}

function resetStore() {
  useChatStore.setState({
    conversationId: "conv-A",
    conversationTitle: null,
    messages: [],
    language: "en",
    isGenerating: false,
    streamingText: "",
    modelLoaded: true,
    modelPath: "/m.gguf",
    metadataVisibility: "compact",
    error: null,
    notice: null,
    pendingConfirmation: null,
    dispatchingMessageId: null,
  });
}

const names = () => mockEvents.map((e) => `${e.category}.${e.event}`);
const find = (n: string) => mockEvents.filter((e) => `${e.category}.${e.event}` === n);

beforeAll(() => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

beforeEach(() => {
  jest.clearAllMocks();
  (getConfig as jest.Mock).mockResolvedValue(null);
  (getMessages as jest.Mock).mockResolvedValue([]);
  mockEvents.length = 0;
  resetStore();
});

describe("ordinary chat turns are in the persistent event log", () => {
  it("a model answer: start, deterministic skipped, router, model, end — one turn id", async () => {
    mockProcess.mockResolvedValue({
      type: "text",
      content: "Hello.",
      generation: { v: 1, generatedAt: 1, backend: "llama_cpp", backendLabel: "llama.cpp", computeLabel: "CPU", modelId: "row-q", totalMs: 420, generatedTokens: 3 },
      producer: producer({
        router: { invoked: true, backend: "test-router", outcome: "chat", durationMs: 12 },
      }),
    } as never);

    await useChatStore.getState().sendMessage(SECRET_WORDS);

    expect(names()).toEqual([
      "chat.turn_start",
      "chat.deterministic",
      "chat.router",
      "chat.model",
      "chat.turn_end",
    ]);
    const turnIds = new Set(mockEvents.map((e) => e.invocationId));
    expect(turnIds.size).toBe(1);
    expect(mockEvents.every((e) => e.conversationId === "conv-A")).toBe(true);
    expect(find("chat.deterministic")[0]).toMatchObject({ outcome: "skipped", fields: { handled: false } });
    expect(find("chat.router")[0]).toMatchObject({ durationMs: 12, fields: { backend: "test-router", outcome: "chat" } });
    expect(find("chat.model")[0]).toMatchObject({ durationMs: 420, fields: { backend: "llama_cpp", modelId: "row-q" } });
    expect(find("chat.turn_end")[0]).toMatchObject({ outcome: "ok", fields: { responseType: "text", visible: "model_prose" } });
    // The words travel only as `content`; no field carries them.
    expect(JSON.stringify(mockEvents.map((e) => e.fields))).not.toMatch(/CANARY|Ottoline/);
    expect(find("chat.turn_start")[0]).toMatchObject({ content: SECRET_WORDS, fields: { length: SECRET_WORDS.length } });
  });

  it("a deterministic proposal awaiting confirmation, then approved and dispatched, shares one action id", async () => {
    mockProcess.mockResolvedValue({
      type: "pending_tool_call",
      tool: "set_alarm",
      parameters: { time: "20:00" },
      message: "Set an alarm for 20:00 today?",
      producer: producer({
        kind: "deterministic",
        layer: "scheduling",
        visible: "confirmation_card",
        action: { tool: "set_alarm", status: "awaiting_confirmation" },
      }),
    } as never);
    mockExecute.mockResolvedValue({ success: true, message: "Alarm set for 20:00 today." });

    await useChatStore.getState().sendMessage("set an alarm for 8 pm");
    await useChatStore.getState().resolveConfirmation(true);

    expect(names()).toEqual([
      "chat.turn_start",
      "chat.deterministic",
      "action.proposal",
      "chat.confirm",
      "chat.turn_end",
      "chat.confirm",
      "action.dispatch",
    ]);
    const proposal = find("action.proposal")[0];
    expect(proposal).toMatchObject({ outcome: "ok", fields: { tool: "set_alarm", status: "awaiting_confirmation", proposer: "deterministic" } });
    const actionIds = new Set(mockEvents.filter((e) => e.actionId).map((e) => e.actionId));
    expect(actionIds.size).toBe(1);
    expect(find("chat.confirm").map((e) => e.fields!.transition)).toEqual(["proposed", "approved"]);
    expect(find("action.dispatch")[0]).toMatchObject({ outcome: "ok", fields: { phase: "confirmed", attempted: true, success: true } });
    // The confirmation belongs to the same turn as the proposal.
    expect(new Set(mockEvents.map((e) => e.invocationId)).size).toBe(1);
  });

  it("a guard refusal records the rule and basis, not the reason text, and nothing is dispatched", async () => {
    mockProcess.mockResolvedValue({
      type: "text",
      content: "I didn't set anything.",
      producer: producer({
        visible: "lodnarb_text",
        action: { tool: "set_alarm", status: "refused", refusal: { rule: "unrequested-action", basis: "no-request" } },
      }),
    } as never);

    await useChatStore.getState().sendMessage("the timer said 10 minutes");

    expect(find("action.proposal")[0]).toMatchObject({
      outcome: "refused",
      fields: { status: "refused", refusalRule: "unrequested-action", refusalBasis: "no-request", proposer: "local_model" },
    });
    expect(find("action.dispatch")).toEqual([]);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("declining by sending a new message is recorded as such, and the next turn is a new turn id", async () => {
    mockProcess.mockResolvedValueOnce({
      type: "pending_tool_call",
      tool: "send_sms",
      parameters: { contact: "Ottoline", body: "hi" },
      message: "Text Ottoline “hi”?",
      producer: producer({ visible: "confirmation_card", action: { tool: "send_sms", status: "awaiting_confirmation" } }),
    } as never);
    mockProcess.mockResolvedValueOnce({ type: "text", content: "ok", producer: producer({}) } as never);

    await useChatStore.getState().sendMessage("text Ottoline hi");
    await useChatStore.getState().sendMessage("never mind");

    const declined = find("chat.confirm").find((e) => e.fields!.transition === "declined")!;
    expect(declined).toMatchObject({ outcome: "cancelled", fields: { reason: "new_message" } });
    expect(find("action.dispatch")).toEqual([]);
    const starts = find("chat.turn_start");
    expect(starts).toHaveLength(2);
    expect(starts[0].invocationId).not.toBe(starts[1].invocationId);
    expect(declined.invocationId).toBe(starts[0].invocationId);
  });

  it("leaving the conversation drops the card as invalidated", async () => {
    mockProcess.mockResolvedValue({
      type: "pending_tool_call",
      tool: "set_alarm",
      parameters: { time: "20:00" },
      message: "Set an alarm for 20:00 today?",
      producer: producer({ kind: "deterministic", layer: "scheduling", visible: "confirmation_card", action: { tool: "set_alarm", status: "awaiting_confirmation" } }),
    } as never);
    await useChatStore.getState().sendMessage("set an alarm for 8 pm");
    useChatStore.getState().clearConversation();
    expect(find("chat.confirm").map((e) => [e.fields!.transition, e.fields!.reason])).toEqual([
      ["proposed", null],
      ["invalidated", "navigation"],
    ]);
  });

  it("a dispatch inside the turn that fails records the error code; the words only as content", async () => {
    mockProcess.mockResolvedValue({
      type: "tool_call",
      tool: "set_alarm",
      parameters: {},
      message: "Couldn't set the alarm.",
      result: { success: false, message: "no clock", error: "CANARY no clock app for Ottoline", errorCode: "permission_denied" },
      producer: producer({ kind: "deterministic", layer: "scheduling", visible: "tool_receipt", action: { tool: "set_alarm", status: "failed", failure: "permission_denied" } }),
    } as never);
    await useChatStore.getState().sendMessage("set an alarm for 7");
    const d = find("action.dispatch")[0];
    expect(d).toMatchObject({ outcome: "failed", fields: { phase: "in_turn", errorCode: "permission_denied" } });
    expect(JSON.stringify(d.fields)).not.toMatch(/CANARY|Ottoline/);
    expect(d.content).toBe("CANARY no clock app for Ottoline");
  });

  it("an orchestrator failure ends the turn failed with its class", async () => {
    mockProcess.mockResolvedValue({
      type: "error",
      error: "load failed",
      failure: { version: 1, userMessageId: null, stage: null, terminal: null, failureClass: "load-failed", reason: "x", detail: null, fallbackAttempted: false, cleanupConfirmed: null, injectedCase: null },
    } as never);
    await useChatStore.getState().sendMessage("hello");
    expect(find("chat.turn_end")[0]).toMatchObject({ outcome: "failed", fields: { responseType: "error", failureClass: "load-failed" } });
  });

  it("a throw outside the orchestrator still ends the turn", async () => {
    mockProcess.mockRejectedValue(new Error("boom"));
    await useChatStore.getState().sendMessage("hello");
    expect(names()).toEqual(["chat.turn_start", "chat.turn_end"]);
    expect(find("chat.turn_end")[0]).toMatchObject({ outcome: "failed", fields: { responseType: "threw" } });
  });
});

// BUGS #123: the stored card keeps LODNARB's lifecycle wording, and between Confirm and the
// result the card is "dispatching", never already done.
describe("chat proposal lifecycle state", () => {
  const WORDING = {
    pending: "Set an alarm for 20:00 today?",
    completed: "Alarm set for 20:00 today",
    failed: "The alarm for 20:00 today was not set.",
    cancelled: "Cancelled: no alarm was set.",
    successState: "completed" as const,
  };

  it("stores the wording with the call and marks the message dispatching until the result", async () => {
    mockProcess.mockResolvedValue({
      type: "pending_tool_call",
      tool: "set_alarm",
      parameters: { time: "20:00" },
      message: WORDING.pending,
      wording: WORDING,
    } as never);
    let release!: (r: { success: boolean; message: string }) => void;
    mockExecute.mockImplementation(() => new Promise((r) => (release = r)));

    await useChatStore.getState().sendMessage("set an alarm for 8 pm");
    const card = useChatStore.getState().messages.find((m) => m.toolCall)!;
    expect(card.content).toBe(WORDING.pending);
    expect(JSON.parse(card.toolCall!)).toEqual({ tool: "set_alarm", parameters: { time: "20:00" }, wording: WORDING });

    const resolving = useChatStore.getState().resolveConfirmation(true);
    await Promise.resolve();
    expect(useChatStore.getState().dispatchingMessageId).toBe(card.id);
    expect(useChatStore.getState().messages.find((m) => m.id === card.id)!.toolResult ?? null).toBeNull();

    release({ success: true, message: "Alarm set for 20:00" });
    await resolving;
    expect(useChatStore.getState().dispatchingMessageId).toBeNull();
    expect(JSON.parse(useChatStore.getState().messages.find((m) => m.id === card.id)!.toolResult!)).toMatchObject({ success: true });
  });

  it("a decline never enters the dispatching state", async () => {
    mockProcess.mockResolvedValue({
      type: "pending_tool_call", tool: "set_alarm", parameters: { time: "20:00" }, message: WORDING.pending, wording: WORDING,
    } as never);
    const seen: (string | null)[] = [];
    const unsubscribe = useChatStore.subscribe((s) => seen.push(s.dispatchingMessageId));
    await useChatStore.getState().sendMessage("set an alarm for 8 pm");
    await useChatStore.getState().resolveConfirmation(false);
    unsubscribe();
    expect(seen.every((v) => v === null)).toBe(true);
    expect(mockExecute).not.toHaveBeenCalled();
  });
});
