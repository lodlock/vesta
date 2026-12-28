// A turn that THROWS out of `processMessage` must not soft-lock the composer.
//
// `runTurn` has its own catch, and it produces the structured `{ type: "error" }`
// the failure bubble is built from — but that try opens AFTER the deterministic
// layers, the router lane and the prompt build. A throw from any of those (the
// scheduling parser, world time, `buildStablePrefix`, `annotateUserMessage`)
// escapes `processMessage` as a rejection, and `sendMessage` awaited it with no
// catch at all.
//
// The consequence was not a visible error. `isGenerating` was set before the
// call and cleared only on the paths below it, so the rejection left it true —
// and `sendMessage`'s own `if (get().isGenerating) return` then refused every
// later message for the life of the process. The composer looked permanently
// busy, with no banner, no bubble and no way back except restarting the app.
//
// Asserted here against the store's control flow, with the orchestrator mocked
// to reject. Mocks mirror chat-store-turn-failure.test.ts; Jest module mocks
// are per-file, so the setup is repeated rather than shared.

import { useChatStore } from "../chat-store";
import { processMessage } from "../../orchestrator/orchestrator";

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
  getConfig: jest.fn(async () => "en"),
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
  getModelInfo: jest.fn(() => ({ loaded: true, path: "/models/x.gguf" })),
  stopGeneration: jest.fn(async () => {}),
}));

jest.mock("../../llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
jest.mock("../../orchestrator/memory-manager", () => ({
  runMemoryDecay: jest.fn(async () => {}),
}));
jest.mock("../../orchestrator/session-warmer", () => ({
  warmSessionCache: jest.fn(async () => {}),
}));
jest.mock("../../orchestrator/background-work", () => ({
  scheduleBackgroundWork: jest.fn(),
  stopBackgroundWork: jest.fn(),
}));
jest.mock("../../llm/session-cache", () => ({
  clearPrefixSessionCache: jest.fn(async () => {}),
}));
jest.mock("../../native/lodnarb-service", () => ({
  startLodnarbService: jest.fn(async () => {}),
}));
jest.mock("expo-file-system/legacy", () => ({
  getInfoAsync: jest.fn(async () => ({ exists: true })),
}));
jest.mock("../../models/model-registry", () => ({
  ensureLegacyMigration: jest.fn(async () => {}),
  getActiveModel: jest.fn(async () => null),
  setModelState: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
}));
jest.mock("../../models/thinking-observed", () => ({
  recordThinkingObservation: jest.fn(async () => {}),
}));

const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;

const realDev = (global as { __DEV__?: boolean }).__DEV__;
beforeAll(() => {
  (global as { __DEV__?: boolean }).__DEV__ = false;
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  (global as { __DEV__?: boolean }).__DEV__ = realDev;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockProcess.mockResolvedValue({ type: "text", content: "ok" });
  useChatStore.setState({
    messages: [],
    conversationId: "conv-1",
    conversationTitle: null,
    language: "en",
    isGenerating: false,
    streamingText: "",
    modelLoaded: true,
    modelPath: "/models/x.gguf",
    error: null,
    notice: null,
    pendingConfirmation: null,
  });
});

const store = () => useChatStore.getState();

describe("a throw out of processMessage ends the turn", () => {
  it("does not reject out of sendMessage", async () => {
    mockProcess.mockRejectedValue(new Error("the scheduling parser blew up"));
    await expect(store().submitUserInput("remind me friday")).resolves.toBeUndefined();
  });

  it("clears isGenerating, so the composer is not locked for the process", async () => {
    mockProcess.mockRejectedValue(new Error("the scheduling parser blew up"));
    await store().submitUserInput("remind me friday");

    expect(store().isGenerating).toBe(false);
    expect(store().streamingText).toBe("");
  });

  it("reports the error verbatim in the banner", async () => {
    mockProcess.mockRejectedValue(new Error("the scheduling parser blew up"));
    await store().submitUserInput("remind me friday");

    expect(store().error).toBe("the scheduling parser blew up");
  });

  it("reduces a non-Error rejection to a string rather than dropping it", async () => {
    mockProcess.mockRejectedValue("a bare string from somewhere");
    await store().submitUserInput("hello");

    expect(store().error).toBe("a bare string from somewhere");
    expect(store().isGenerating).toBe(false);
  });

  it("fabricates no assistant message and no failure bubble", async () => {
    mockProcess.mockRejectedValue(new Error("boom"));
    await store().submitUserInput("hello");

    // The user's message stands — it was persisted before the turn ran — and
    // nothing is appended under it: a throw that escaped `runTurn` reached no
    // executor record, so there is nothing to attribute and nothing is.
    const msgs = store().messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ role: "user", content: "hello" });
  });

  it("leaves the NEXT message free to run normally", async () => {
    mockProcess.mockRejectedValueOnce(new Error("boom"));
    await store().submitUserInput("hello");

    mockProcess.mockResolvedValue({ type: "text", content: "second answer" });
    await store().submitUserInput("again");

    // This is the assertion the defect actually failed: the second send used to
    // return immediately at the isGenerating guard and never reach the model.
    expect(mockProcess).toHaveBeenCalledTimes(2);
    const msgs = store().messages;
    expect(msgs.map((m) => m.content)).toEqual(["hello", "again", "second answer"]);
    expect(store().isGenerating).toBe(false);
  });
});

describe("Write only the final version", () => {
  it("ends the answer being written, then asks without thinking for that answer only", async () => {
    let finish!: (r: never) => void;
    mockProcess.mockReturnValueOnce(new Promise((r) => { finish = r as never; }));
    const first = store().submitUserInput("a song");
    while (mockProcess.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 1));
    mockProcess.mockResolvedValue({ type: "text", content: "the song" });
    const second = store().writeFinalVersion();
    expect(mockProcess).toHaveBeenCalledTimes(1);
    finish({ type: "text", content: "Wait, line 3" } as never);
    await Promise.all([first, second]);
    expect(store().messages.map((m) => m.content)).toEqual(["a song", "Wait, line 3", expect.stringContaining("only the final version"), "the song"]);
    expect(mockProcess.mock.calls[1][6]?.sampling).toMatchObject({ thinking: "off" });
    await store().submitUserInput("next");
    expect(mockProcess.mock.calls[2][6]?.sampling?.thinking).not.toBe("off");
  });
});

describe("Without thinking", () => {
  it("answers the same message again with thinking off, and adds no user message", async () => {
    const said = (role: "user" | "assistant", content: string, id: string) =>
      ({ id, conversationId: "conv-1", role, content, createdAt: 1 });
    useChatStore.setState({
      messages: [said("user", "first", "1"), said("assistant", "one", "2"), said("user", "why?", "3"), said("assistant", "<think>hm", "4")],
    });
    await store().answerWithoutThinking("4");
    const [text, history, , , , , options] = mockProcess.mock.calls[0];
    expect(text).toBe("why?");
    expect(history.map((m) => m.id)).toEqual(["1", "2"]);
    expect(options?.sampling).toMatchObject({ thinking: "off" });
    expect(store().messages.filter((m) => m.role === "user")).toHaveLength(2);
    expect(store().isGenerating).toBe(false);
  });
});
