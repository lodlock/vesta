// The assistant surface's diagnostic events (G24-M1): what a retest of the 1212 incident would
// have recorded. Correlated by invocation and clarification chain, content-free by default.

import { useAssistStore } from "../assist-store";
import { processDeterministic, executeToolCall } from "../../orchestrator/orchestrator";
import { getConfig } from "../../storage/database";
import { presentResultCards } from "./assist-overlay-fixtures";
import type { EventInput } from "../../diagnostics/event-log";

const mockEvents: EventInput[] = [];
jest.mock("../../diagnostics/event-log", () => {
  const actual = jest.requireActual("../../diagnostics/event-log");
  return { ...actual, emit: (e: EventInput) => mockEvents.push(e) };
});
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
const state = () => useAssistStore.getState();
const names = () => mockEvents.map((e) => `${e.category}.${e.event}`);

let unpresent: () => void = () => {};
beforeEach(() => {
  jest.clearAllMocks();
  (getConfig as jest.Mock).mockResolvedValue(null);
  unpresent = presentResultCards();
  state().dismiss();
  mockEvents.length = 0;
});
afterEach(() => unpresent());

const clarify = {
  response: { type: "text", content: "What time should I set it for?" },
  resume: "Set an alarm for 701 p.m.",
  clarification: { family: "alarm", reason: "missing-time", resume: "Set an alarm for 701 p.m." },
  layer: "scheduling",
  scheduling: { basis: "new-request", status: "ambiguous", reason: "missing-time", family: "alarm", pendingOffered: false },
};

describe("assistant events", () => {
  it("records the incident's shape: invocation, transcript shape, parse, clarify, re-ask — no words", async () => {
    mockDet.mockResolvedValueOnce(clarify as never);
    await state().handle("Set an alarm for 701 p.m.", 41, { foreground: true, token: "tok-41" });
    mockDet.mockResolvedValueOnce({ ...clarify, scheduling: { ...clarify.scheduling, basis: "continuation", pendingOffered: true } } as never);
    await state().handle("7 o'clock", 42, { foreground: true, token: "tok-42" });

    expect(names()).toEqual([
      "assistant.invocation",
      "assistant.transcript",
      "assistant.deterministic",
      "scheduling.parse",
      "assistant.clarify",
      "assistant.invocation",
      "assistant.transcript",
      "assistant.deterministic",
      "scheduling.parse",
      "assistant.clarify",
    ]);
    const transcripts = mockEvents.filter((e) => e.event === "transcript");
    expect(transcripts[0].fields).toMatchObject({ shape: "W W W for N3 MER", length: 25 });
    expect(transcripts[1].fields).toMatchObject({ shape: "N1 o'clock" });
    // The words travel only as `content`, which the log drops unless the user opted in.
    expect(JSON.stringify(mockEvents.map((e) => e.fields))).not.toMatch(/701|set an|Set an/i);
    // One chain, two invocations.
    const clarifies = mockEvents.filter((e) => e.event === "clarify");
    expect(clarifies.map((e) => e.fields!.transition)).toEqual(["open", "reasked"]);
    expect(clarifies.map((e) => [e.invocationId, e.chainId])).toEqual([[41, 41], [42, 41]]);
    expect(mockEvents.find((e) => e.event === "invocation")!.fields).toMatchObject({ nativeOwner: "present" });
  });

  it("records a dispatch with its outcome and an action id, and how the interaction ended", async () => {
    mockDet.mockResolvedValueOnce({
      response: { type: "tool_call", tool: "set_alarm", parameters: {}, message: "Alarm set", result: { success: false, message: "no clock app", error: "ACTIVITY_NOT_FOUND" } },
      layer: "scheduling",
    } as never);
    await state().handle("set an alarm for 7:01 pm", 50);
    const d = mockEvents.find((e) => e.event === "dispatch")!;
    expect(d).toMatchObject({ outcome: "failed", invocationId: 50 });
    expect(d.actionId).toMatch(/^a\d+$/);
    // The free-text error is content (#126): a length in the fields, the words only in `content`,
    // which the log keeps only under the opt-in.
    expect(d.fields).toMatchObject({ tool: "set_alarm", attempted: true, success: false, errorCode: "unclassified", errorLength: 18, source: "deterministic" });
    expect(d.fields).not.toHaveProperty("error");
    expect(d.content).toBe("ACTIVITY_NOT_FOUND");
    state().close();
    expect(mockEvents.at(-1)).toMatchObject({ event: "end", fields: { reason: "done", phase: "done" } });
  });

  it("records a confirmation proposed, approved and dispatched", async () => {
    mockDet.mockResolvedValueOnce({
      response: { type: "pending_tool_call", tool: "create_calendar_event", parameters: {}, message: "Create it?" },
      layer: "scheduling",
    } as never);
    await state().handle("add lunch tomorrow at noon", 60);
    mockExecute.mockResolvedValueOnce({ success: true, message: "Created" });
    await state().confirm(true);
    const confirms = mockEvents.filter((e) => e.event === "confirm").map((e) => e.fields!.transition);
    expect(confirms).toEqual(["proposed", "approved"]);
    expect(mockEvents.find((e) => e.event === "dispatch")!.fields).toMatchObject({ source: "confirmed:parser", success: true });
  });

  it("records the native hand-over across the JS/native boundary when Open chat succeeds", async () => {
    mockDet.mockResolvedValueOnce({
      response: { type: "tool_call", tool: "set_timer", parameters: {}, message: "Timer set", result: { success: true, message: "ok" } },
      layer: "scheduling",
    } as never);
    await state().handle("set a five minute timer", 80, { foreground: true, token: "tok-80" });
    const opened = await state().openChat(async () => {}, 80);
    expect(opened).toBeTruthy();
    const tail = mockEvents.slice(-3).map((e) => [`${e.category}.${e.event}`, e.fields]);
    expect(tail).toEqual([
      ["assistant.native", { call: "transfer", result: "transferred" }],
      ["navigation.open_chat", { trigger: "tap", phase: "done", row: "completed", result: "opened_conversation" }],
      ["assistant.end", { reason: "open_chat", phase: "done" }],
    ]);
    expect(mockEvents.at(-2)!.conversationId).toBe(opened);
  });

  it("records a refused Open chat tap and a stale one", async () => {
    mockDet.mockResolvedValueOnce(null);
    (getConfig as jest.Mock).mockImplementation(async (k: string) => (k === "assist_auto_model" ? "false" : null));
    await state().handle("tell me a joke", 70);
    await state().openChat(undefined, 69);
    expect(mockEvents.at(-1)).toMatchObject({ category: "navigation", event: "open_chat", fields: { result: "refused_stale", trigger: "tap" } });
  });
});
