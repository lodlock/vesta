// A ChatGPT-plan conversation through the chat store: the saved remote target decides the
// lane, the answer is filed with its remote metadata, a partial answer is kept and marked, a
// failure becomes a bubble with its recovery action, Stop aborts exactly this conversation's
// request, Retry re-runs the same user message, and nothing local is loaded for it.

import { useChatStore } from "../chat-store";
import { __resetThreadRoutingStoreForTests, useThreadRoutingStore } from "../thread-routing-store";
import { processMessage } from "../../orchestrator/orchestrator";
import { saveMessage, setConversationRoutingOverride } from "../../storage/database";
import { loadModel } from "../../llm/llm-engine";
import { prepareConversationTurn } from "../../llm/thread-target";
import { runPlanTurnOnDevice } from "../../chatgpt-plan/service";
import * as planProfiles from "../../chatgpt-plan/profiles";
import { __resetRemoteTurnsForTests, currentRemoteTurn } from "../../chatgpt-plan/remote-turn";
import type { PlanTurnArgs, PlanTurnResult } from "../../chatgpt-plan/plan-turn";
import type { ChatGptPlanThreadOverride } from "../../models/thread-routing";
import type { RemoteGenerationMetadata } from "../../llm/generation-metadata";

jest.mock("uuid", () => {
  let n = 0;
  return { v4: () => `id-${++n}` };
});

jest.mock("../../orchestrator/orchestrator", () => ({
  // Stands in for the orchestrator's branch: a remote runner, when given, IS the turn.
  processMessage: jest.fn(async (text: string, history: unknown[], _l: unknown, onToken: (t: string) => void, _r: unknown, _d: unknown, options: { remotePlan?: (t: unknown) => Promise<unknown> }) =>
    options?.remotePlan ? options.remotePlan({ userText: text, history, onToken }) : { type: "text", content: "local answer" }),
  executeToolCall: jest.fn(async () => ({ success: true, message: "done" })),
}));

const mockRouting = new Map<string, string | null>();
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  saveMessage: jest.fn(async () => {}),
  getMessages: jest.fn(async () => []),
  getConfig: jest.fn(async () => "en"),
  setConfig: jest.fn(async () => {}),
  saveFirstMessage: jest.fn(async (m: unknown) =>
    (jest.requireMock("../../storage/database") as { saveMessage: (m: unknown) => Promise<void> }).saveMessage(m)),
  getLatestConversation: jest.fn(async () => null),
  updateConversationTitle: jest.fn(async () => {}),
  touchConversation: jest.fn(async () => {}),
  deleteConversation: jest.fn(async () => {}),
  updateMessageToolResult: jest.fn(async () => {}),
  getConversationRoutingOverride: jest.fn(async (id: string) => mockRouting.get(id) ?? null),
  setConversationRoutingOverride: jest.fn(async (id: string, json: string | null) => {
    mockRouting.set(id, json);
  }),
}));

jest.mock("../../chatgpt-plan/service", () => ({ runPlanTurnOnDevice: jest.fn() }));
jest.mock("../../chatgpt-plan/profiles", () => ({
  getProfile: jest.fn(),
  identityConnected: jest.fn(() => true),
  planUsageEnabled: jest.fn(() => true),
  listCachedModels: jest.fn(async () => [
    { slug: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", visibility: "list" },
    { slug: "gpt-hidden", displayName: "Hidden", visibility: "hide" },
  ]),
  clearUsageLimited: jest.fn(async () => {}),
  getActiveProfileId: jest.fn(async () => "p2-the-other-account"),
}));
jest.mock("../../llm/thread-target", () => ({
  prepareConversationTurn: jest.fn(),
  deviceThreadTargetPorts: jest.fn(() => ({})),
  admitThreadChoice: jest.fn(),
}));
jest.mock("../../llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  isLoaded: jest.fn(() => false),
  loadedSession: jest.fn(() => null),
  getModelInfo: jest.fn(() => ({ loaded: false })),
  stopGeneration: jest.fn(async () => {}),
}));
jest.mock("../../llm/perf-config", () => ({ getPerfSettings: jest.fn(async () => ({})), perfToLlmOptions: jest.fn(() => ({})) }));
jest.mock("../../orchestrator/memory-manager", () => ({ runMemoryDecay: jest.fn(async () => {}) }));
jest.mock("../../orchestrator/session-warmer", () => ({ warmSessionCache: jest.fn(async () => {}) }));
jest.mock("../../orchestrator/background-work", () => ({
  scheduleBackgroundWork: jest.fn(),
  stopBackgroundWork: jest.fn(),
}));
jest.mock("../../llm/session-cache", () => ({ clearPrefixSessionCache: jest.fn(async () => {}) }));
jest.mock("../../native/lodnarb-service", () => ({ startLodnarbService: jest.fn(async () => {}) }));
jest.mock("../../models/model-registry", () => ({
  ensureLegacyMigration: jest.fn(async () => {}),
  getActiveModel: jest.fn(async () => ({ id: "gemma", displayName: "Gemma", filePath: "/g", artifact: "gguf", backend: "llama_cpp" })),
  setActiveModel: jest.fn(async () => {}),
  setModelState: jest.fn(async () => {}),
}));
jest.mock("../../models/thinking-observed", () => ({ recordThinkingObservation: jest.fn(async () => {}) }));

const mockRun = runPlanTurnOnDevice as jest.MockedFunction<typeof runPlanTurnOnDevice>;
const mockSave = saveMessage as jest.MockedFunction<typeof saveMessage>;

const PLAN: ChatGptPlanThreadOverride = {
  version: 2,
  kind: "chatgpt_plan",
  target: { profileId: "p1", modelSlug: "gpt-6.1-terra", modelDisplayName: "GPT-6.1 Terra" },
  setAt: 1,
  origin: { kind: "thread-picker" },
};

const remote = (over: Partial<RemoteGenerationMetadata> = {}): RemoteGenerationMetadata => ({
  provider: "chatgpt_plan", transport: "openai_responses", execution: "remote", profileId: "p1",
  requestedModel: "gpt-6.1-terra", requestedModelName: "GPT-6.1 Terra", terminal: "response.completed",
  requestStartedAt: 100, firstDeltaAt: 700, terminalAt: 2900, outputTokens: 312, ...over,
});

const failure = (kind: string, partial = false) => ({
  version: 1 as const, kind: kind as never, profileId: "p1", modelSlug: "gpt-6.1-terra", userMessageId: "", code: null,
  httpStatus: null, requestId: null, partial,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockRouting.clear();
  __resetThreadRoutingStoreForTests();
  __resetRemoteTurnsForTests();
  mockRouting.set("conv-P", JSON.stringify(PLAN));
  useChatStore.setState({
    messages: [], conversationId: "conv-P", conversationTitle: null, language: "en", isGenerating: false,
    generatingConversationId: null, stopRequested: null, streamingText: "", error: null, notice: null,
    pendingConfirmation: null, pendingHandoff: null,
  });
});

const savedAssistant = () => mockSave.mock.calls.map((c) => c[0]).filter((m) => m.role === "assistant");

describe("routing", () => {
  it("runs the SAVED profile and slug — not the account that is active elsewhere — and nothing local", async () => {
    let args: PlanTurnArgs | null = null;
    mockRun.mockImplementation(async (a) => {
      args = a;
      a.onDelta("Hi ");
      a.onDelta("there");
      return { text: "Hi there", completed: true, failure: null, remote: remote() };
    });
    await useChatStore.getState().sendMessage("hello");
    expect(args!.target).toEqual(PLAN.target);
    expect(args!.claim.conversationId).toBe("conv-P");
    expect(prepareConversationTurn).not.toHaveBeenCalled();
    expect(loadModel).not.toHaveBeenCalled();
    expect(currentRemoteTurn()).toBeNull(); // released
  });

  it("a local conversation passes no remote runner", async () => {
    useChatStore.setState({ conversationId: "conv-L" });
    await useChatStore.getState().sendMessage("hello");
    const options = (processMessage as jest.Mock).mock.calls[0][6];
    expect(options.remotePlan).toBeUndefined();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("opening a plan conversation loads no local model", async () => {
    await useThreadRoutingStore.getState().hydrate("conv-P");
    await useChatStore.getState().ensureModelLoaded();
    expect(loadModel).not.toHaveBeenCalled();
    expect(prepareConversationTurn).not.toHaveBeenCalled();
  });
});

describe("filing the answer", () => {
  it("a completed answer is persisted with its remote metadata", async () => {
    mockRun.mockResolvedValue({ text: "Answer", completed: true, failure: null, remote: remote() });
    await useChatStore.getState().sendMessage("hello");
    const [m] = savedAssistant();
    expect(m).toMatchObject({ content: "Answer", generation: { backend: "chatgpt_plan", remote: { terminal: "response.completed" } } });
    expect(m.planFailure).toBeUndefined();
    expect(useChatStore.getState()).toMatchObject({ isGenerating: false, error: null });
  });

  it("a partial answer is kept, persisted with its terminal state, and carries its recovery action in memory", async () => {
    mockRun.mockResolvedValue({
      text: "Half", completed: false, failure: failure("interrupted", true),
      remote: remote({ terminal: "transport_interrupted" }),
    } as PlanTurnResult);
    await useChatStore.getState().sendMessage("hello");
    const [m] = savedAssistant();
    expect(m).toMatchObject({ content: "Half", generation: { remote: { terminal: "transport_interrupted" } } });
    const shown = useChatStore.getState().messages.at(-1)!;
    expect(shown.planFailure?.kind).toBe("interrupted");
  });

  it("no text: an in-memory failure bubble (never persisted) and the banner; a usage limit says so", async () => {
    mockRun.mockResolvedValue({ text: "", completed: false, failure: failure("usage_limit"), remote: null } as PlanTurnResult);
    await useChatStore.getState().sendMessage("hello");
    expect(savedAssistant()).toEqual([]);
    const bubble = useChatStore.getState().messages.at(-1)!;
    expect(bubble).toMatchObject({ role: "assistant", content: "", planFailure: { kind: "usage_limit" } });
    expect(useChatStore.getState().error).toMatch(/usage limit reached/);
    expect(useChatStore.getState().isGenerating).toBe(false);
  });

  it("an answer that returns after the user left is persisted against its own conversation only", async () => {
    let release: () => void = () => undefined;
    mockRun.mockImplementation(
      () => new Promise((resolve) => {
        release = () => resolve({ text: "late", completed: true, failure: null, remote: remote() });
      }),
    );
    const sending = useChatStore.getState().sendMessage("hello");
    await new Promise((r) => setTimeout(r, 0));
    useChatStore.setState({ conversationId: "conv-other", messages: [] });
    release();
    await sending;
    expect(savedAssistant()[0]).toMatchObject({ conversationId: "conv-P", content: "late" });
    expect(useChatStore.getState().messages).toEqual([]);
  });
});

describe("Stop", () => {
  it("aborts this conversation's request once; a Stop elsewhere does not", async () => {
    let seenSignal: AbortSignal | null = null;
    mockRun.mockImplementation(
      (a) =>
        new Promise((resolve) => {
          seenSignal = a.claim.signal;
          a.claim.signal.addEventListener("abort", () =>
            resolve({ text: "", completed: false, failure: failure("stopped"), remote: null } as PlanTurnResult));
        }),
    );
    const sending = useChatStore.getState().sendMessage("hello");
    await new Promise((r) => setTimeout(r, 0));

    useChatStore.setState({ conversationId: "conv-other" });
    useChatStore.getState().stopGenerating();
    expect(seenSignal!.aborted).toBe(false);

    useChatStore.setState({ conversationId: "conv-P" });
    useChatStore.getState().stopGenerating();
    expect(seenSignal!.aborted).toBe(true);
    expect(useChatStore.getState().stopRequested).toMatchObject({ conversationId: "conv-P", whileLoading: false });
    await sending;
    // The user's own Stop raises no alarm banner.
    expect(useChatStore.getState().error).toBeNull();
    expect(useChatStore.getState().messages.at(-1)?.planFailure?.kind).toBe("stopped");
  });
});

describe("Retry", () => {
  it("re-runs the same user message without adding it again; Try again lifts the usage pause first", async () => {
    mockRun.mockResolvedValueOnce({ text: "", completed: false, failure: failure("usage_limit"), remote: null } as PlanTurnResult);
    await useChatStore.getState().sendMessage("hello");
    const bubble = useChatStore.getState().messages.at(-1)!;
    // The failure answers for the user message the runner was given.
    const userId = useChatStore.getState().messages[0].id;
    useChatStore.setState((s) => ({
      messages: s.messages.map((m) => (m.id === bubble.id ? { ...m, planFailure: { ...m.planFailure!, userMessageId: userId } } : m)),
    }));
    mockSave.mockClear();

    mockRun.mockResolvedValueOnce({ text: "Now it works", completed: true, failure: null, remote: remote() });
    await useChatStore.getState().retryPlanTurn(bubble.id, { clearUsageLimit: true });

    expect(planProfiles.clearUsageLimited).toHaveBeenCalledWith("p1", expect.any(Number));
    expect(mockRun).toHaveBeenCalledTimes(2);
    expect(mockRun.mock.calls[1][0].userText).toBe("hello");
    expect(mockSave.mock.calls.map((c) => c[0].role)).toEqual(["assistant"]); // no second user message
    const msgs = useChatStore.getState().messages;
    expect(msgs.map((m) => m.content)).toEqual(["hello", "Now it works"]); // the empty bubble is gone
  });
});

describe("choosing a plan model for a thread", () => {
  const profile = planProfiles.getProfile as jest.Mock;

  it("writes a version-2 remote target on this conversation only", async () => {
    profile.mockResolvedValue({ id: "p1" });
    useChatStore.setState({ conversationId: "conv-N" });
    const r = await useChatStore.getState().setThreadPlanModel({ profileId: "p1", modelSlug: "gpt-6.1-terra", modelDisplayName: "x" });
    expect(r).toEqual({ ok: true });
    expect(setConversationRoutingOverride).toHaveBeenCalledTimes(1);
    const [id, json] = (setConversationRoutingOverride as jest.Mock).mock.calls[0];
    expect(id).toBe("conv-N");
    expect(JSON.parse(json)).toMatchObject({
      version: 2, kind: "chatgpt_plan",
      target: { profileId: "p1", modelSlug: "gpt-6.1-terra", modelDisplayName: "GPT-6.1 Terra" },
    });
    expect(useThreadRoutingStore.getState().byConversation["conv-N"].kind).toBe("chatgpt_plan");
  });

  it("is refused, and nothing saved, for a slug the account does not list or a profile without plan usage", async () => {
    profile.mockResolvedValue({ id: "p1" });
    expect((await useChatStore.getState().setThreadPlanModel({ profileId: "p1", modelSlug: "gpt-hidden", modelDisplayName: "" })).ok).toBe(false);
    (planProfiles.planUsageEnabled as jest.Mock).mockReturnValueOnce(false);
    expect((await useChatStore.getState().setThreadPlanModel({ profileId: "p1", modelSlug: "gpt-6.1-terra", modelDisplayName: "" })).ok).toBe(false);
    profile.mockResolvedValue(null);
    expect((await useChatStore.getState().setThreadPlanModel({ profileId: "gone", modelSlug: "gpt-6.1-terra", modelDisplayName: "" })).ok).toBe(false);
    expect(setConversationRoutingOverride).not.toHaveBeenCalled();
  });

  it("selecting a local model afterwards returns the thread to the local route", async () => {
    await useThreadRoutingStore.getState().clearOverride("conv-P");
    await useChatStore.getState().sendMessage("hello");
    expect((processMessage as jest.Mock).mock.calls[0][6].remotePlan).toBeUndefined();
  });
});
