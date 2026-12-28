// The chat Stop during a model load: acknowledged on the FIRST press.
//
// Build 1094: a thread-model load took several seconds, Stop was pressed about
// seven times because nothing acknowledged the first press, and only then did
// the turn end with "Stopped while the model was loading. Nothing was
// generated." The semantics were right; the screen said nothing.
//
// These cases drive the real engine-ownership module (the authority the engine
// applies to a Stop) through the chat store, with a load held open:
//
//   - the first press is accepted and acknowledged while the load is running;
//   - repeated presses change nothing about the request or its authority;
//   - a press in ANOTHER conversation is not accepted, and nothing is shown;
//   - the acknowledgement never claims the load itself stopped;
//   - the next message starts with no acknowledgement.

import { useChatStore } from "../chat-store";
import { __resetThreadRoutingStoreForTests } from "../thread-routing-store";
import { processMessage } from "../../orchestrator/orchestrator";
import { prepareConversationTurn } from "../../llm/thread-target";
import { stopGeneration } from "../../llm/llm-engine";
import {
  acquireEngine,
  currentEngineOwner,
  releaseEngine,
  __resetEngineOwnerForTests,
} from "../../llm/engine-owner";
import { stopAcknowledgement } from "../../chat/stop-acknowledgement";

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
  getConversationRoutingOverride: jest.fn(async () => null),
  setConversationRoutingOverride: jest.fn(async () => {}),
}));

jest.mock("../../llm/thread-target", () => ({
  prepareConversationTurn: jest.fn(),
  deviceThreadTargetPorts: jest.fn(() => ({})),
  admitThreadChoice: jest.fn(async (target: unknown) => ({ ok: true, target })),
}));

jest.mock("../../llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  isLoaded: jest.fn(() => true),
  loadedSession: jest.fn(() => null),
  getModelInfo: jest.fn(() => ({ loaded: true, path: "/m.gguf" })),
  stopGeneration: jest.fn(async () => {}),
}));
jest.mock("../../llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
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
  getActiveModel: jest.fn(async () => null),
  setActiveModel: jest.fn(async () => {}),
  setModelState: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
}));
jest.mock("../../models/thinking-observed", () => ({ recordThinkingObservation: jest.fn(async () => {}) }));

const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
const mockPrepare = prepareConversationTurn as jest.MockedFunction<typeof prepareConversationTurn>;
const mockStop = stopGeneration as jest.MockedFunction<typeof stopGeneration>;

/**
 * A turn in conversation A whose preparation is a load held open until the
 * test releases it — the orchestrator's shape: claim the engine, prepare under
 * the claim, then (in the real orchestrator) re-check the stop before any
 * generation. The generation is not modelled here; the orchestrator's own
 * test holds that half (thread-routing-turn.test.ts, M2).
 */
function heldLoadTurn() {
  let release!: () => void;
  const loadReturned = new Promise<void>((r) => (release = r));
  let loading!: () => void;
  const loadStarted = new Promise<void>((r) => (loading = r));
  mockPrepare.mockImplementationOnce(async (args) => {
    args.onLoading?.();
    loading();
    await loadReturned;
    return {
      ok: true,
      route: { requested: "thread-override", load: "load", basis: "override-not-loaded", attention: false, sentence: "" },
      requestedBy: "thread-override",
      threadTarget: null,
      loaded: true,
    } as never;
  });
  mockProcess.mockImplementationOnce(async (_t, _h, _l, _s, _r, _d, options) => {
    const acquisition = acquireEngine({ surface: "chat", conversationId: options!.conversationId! });
    if (!acquisition.acquired) throw new Error("unreachable");
    try {
      await options!.prepareEngine!(acquisition.claim);
      return { type: "error", error: "Stopped while the model was loading. Nothing was generated." };
    } finally {
      releaseEngine(acquisition.claim);
    }
  });
  return { loadStarted, release };
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetEngineOwnerForTests();
  __resetThreadRoutingStoreForTests();
  useChatStore.setState({
    messages: [],
    conversationId: "conv-A",
    conversationTitle: null,
    language: "en",
    isGenerating: false,
    generatingConversationId: null,
    stopRequested: null,
    streamingText: "",
    error: null,
    notice: null,
    pendingConfirmation: null,
  });
});

const line = () => {
  const s = useChatStore.getState();
  const responding = s.isGenerating && s.generatingConversationId === s.conversationId;
  return stopAcknowledgement(s.stopRequested, s.conversationId, responding, s.language);
};

it("the first Stop during a load is accepted and acknowledged at once, while the load is still outstanding", async () => {
  const { loadStarted, release } = heldLoadTurn();
  const sent = useChatStore.getState().sendMessage("Trying to stop on model load");
  await loadStarted;
  expect(currentEngineOwner()?.state).toBe("loading");

  useChatStore.getState().stopGenerating();
  const first = useChatStore.getState().stopRequested;
  expect(first).toMatchObject({ conversationId: "conv-A", whileLoading: true });
  expect(first!.turnId).toBe(currentEngineOwner()!.turnId);
  // Shown NOW — the load has not returned.
  expect(line()).toBe(
    "Stopping… The model has to finish loading before the turn can stop. Nothing will be generated.",
  );
  // It never claims the load itself was stopped.
  expect(line()).not.toMatch(/load(ing)? (was )?(stopped|cancelled|interrupted)/i);
  expect(mockStop).toHaveBeenCalledWith({ surface: "chat", conversationId: "conv-A" });

  // Six more presses: the request, its turn and its authority are unchanged.
  for (let i = 0; i < 6; i++) useChatStore.getState().stopGenerating();
  expect(useChatStore.getState().stopRequested).toBe(first);
  expect(mockStop.mock.calls.every(([a]) => JSON.stringify(a) === JSON.stringify({ surface: "chat", conversationId: "conv-A" }))).toBe(true);

  release();
  await sent;
  // The turn has ended, so nothing is acknowledged any more.
  expect(useChatStore.getState().isGenerating).toBe(false);
  expect(line()).toBeNull();
});

it("a Stop pressed in ANOTHER conversation is not accepted for this turn, and nothing is acknowledged", async () => {
  const { loadStarted, release } = heldLoadTurn();
  const sent = useChatStore.getState().sendMessage("load please");
  await loadStarted;

  useChatStore.setState({ conversationId: "conv-B" });
  useChatStore.getState().stopGenerating();
  expect(useChatStore.getState().stopRequested).toBeNull();
  expect(line()).toBeNull();

  // Back in A: still nothing acknowledged — the press in B did not count.
  useChatStore.setState({ conversationId: "conv-A" });
  expect(line()).toBeNull();
  release();
  await sent;
});

it("an acknowledged Stop is shown only in the turn's own conversation", () => {
  const request = { conversationId: "conv-A", turnId: "chat-1", whileLoading: false };
  expect(stopAcknowledgement(request, "conv-A", true, "en")).toBe("Stopping…");
  expect(stopAcknowledgement(request, "conv-B", true, "en")).toBeNull();
  // Left over after its turn ended: not shown.
  expect(stopAcknowledgement(request, "conv-A", false, "en")).toBeNull();
  expect(stopAcknowledgement({ ...request, whileLoading: true }, "conv-A", true, "it")).toMatch(/^Interruzione…/);
});

it("the next message starts with no acknowledgement", async () => {
  useChatStore.setState({
    stopRequested: { conversationId: "conv-A", turnId: "chat-old", whileLoading: true },
  });
  mockPrepare.mockResolvedValue({
    ok: true,
    route: { requested: "global-primary", load: "none", basis: "default:selected-is-loaded", attention: false, sentence: "" },
    requestedBy: "selected",
    threadTarget: null,
    loaded: false,
  } as never);
  let seen: unknown = "unset";
  mockProcess.mockImplementationOnce(async () => {
    seen = useChatStore.getState().stopRequested;
    return { type: "text", content: "ok" };
  });
  await useChatStore.getState().sendMessage("hello");
  expect(seen).toBeNull();
});
