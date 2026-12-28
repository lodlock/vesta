// Which store action recognizes `/fallback-inject`, in a release build.
//
// The companion to lib/llm/__tests__/fallback-inject-command.test.ts, which
// owns the recognition rule itself. What is under test here is the SEAM's
// reachability: the command must be honoured from the chat composer in a
// release APK, and must not be honoured from any path that forwards text the
// app did not watch a person type.
//
// `__DEV__` is forced false for the whole file, so none of this leans on a
// development build. The store pulls in the whole native stack (orchestrator,
// SQLite, llama.rn engine, model registry, file system); all of it is mocked,
// mirroring chat-store-persistence.test.ts, so the store's own control flow is
// what is observed.

import { useChatStore } from "../chat-store";
import { processMessage } from "../../orchestrator/orchestrator";
import { saveMessage } from "../../storage/database";
import {
  fallbackFailureInjection,
  __resetFallbackInjectionForTests,
} from "../../llm/fallback-failure-injection";

jest.mock("../../orchestrator/background-work", () => ({
  scheduleBackgroundWork: jest.fn(),
  stopBackgroundWork: jest.fn(),
}));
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
  getConfig: jest.fn(async () => "it"),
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
  isLoaded: jest.fn(() => false),
  getModelInfo: jest.fn(() => ({ loaded: false, path: undefined })),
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

const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
const mockSaveMessage = saveMessage as jest.MockedFunction<typeof saveMessage>;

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
  __resetFallbackInjectionForTests();
  useChatStore.setState({
    messages: [],
    conversationId: "conv-1",
    conversationTitle: null,
    language: "it",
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

describe("submitUserInput — the composer's submit handler", () => {
  it("arms the seam in a release build and never sends the command to the model", async () => {
    await store().submitUserInput("/fallback-inject fail-before-output");

    expect(fallbackFailureInjection()).toEqual({
      case: "fail-before-output",
      oneShot: true,
    });
    // The command is a control line, not a turn: no generation, no persisted
    // message, and nothing added to the visible transcript — so it cannot end
    // up in history and be replayed later as content.
    expect(mockProcess).not.toHaveBeenCalled();
    expect(mockSaveMessage).not.toHaveBeenCalled();
    expect(store().messages).toEqual([]);
    expect(store().error).toMatch(/armed: fail-before-output/);
  });

  it("clears the seam on `off`", async () => {
    await store().submitUserInput("/fallback-inject cleanup-unconfirmed");
    expect(fallbackFailureInjection()).not.toBeNull();

    await store().submitUserInput("/fallback-inject off");
    expect(fallbackFailureInjection()).toBeNull();
    expect(store().error).toMatch(/disarmed/i);
  });

  it("passes ordinary text straight through to a normal turn, arming nothing", async () => {
    await store().submitUserInput("remind me Friday at 3");

    expect(fallbackFailureInjection()).toBeNull();
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(store().messages[0]).toMatchObject({
      role: "user",
      content: "remind me Friday at 3",
    });
  });
});

describe("sendMessage recognizes no commands at all", () => {
  // The structural half of "only from the real user input path". Every caller
  // that forwards text the app did not watch a person type — a resend, a
  // replayed conversation, an import, a model- or tool-produced string — uses
  // sendMessage, and sendMessage treats the command as prose.
  it("treats the command as an ordinary message when it arrives programmatically", async () => {
    await store().sendMessage("/fallback-inject fail-before-output");

    expect(fallbackFailureInjection()).toBeNull();
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(mockProcess.mock.calls[0][0]).toBe("/fallback-inject fail-before-output");
    // It became a real user message, which is the honest outcome: replayed
    // content is content.
    expect(store().messages[0]).toMatchObject({
      role: "user",
      content: "/fallback-inject fail-before-output",
    });
  });

  it("cannot be used to disarm an injection either", async () => {
    await store().submitUserInput("/fallback-inject fail-after-output");
    await store().sendMessage("/fallback-inject off");

    expect(fallbackFailureInjection()).toEqual({
      case: "fail-after-output",
      oneShot: true,
    });
  });
});
