/**
 * Where the next turn's model comes from — through `ensureModelLoaded`.
 *
 * `lib/llm/fallback-stickiness.ts` has the policy and its own exhaustive test;
 * what is pinned here is that the store ACTS on that decision and on nothing
 * else. The condition it replaced was `active && !isLoaded()`, which answered
 * the routing question by accident: after a one-hop fallback something is
 * resident, so the selection was never reconsidered again in the life of the
 * process, in any conversation, with nothing able to say so.
 *
 * The behaviour is deliberately unchanged in every reachable ordinary case.
 * What these tests hold is that it is now a decision with a name.
 */

import { useChatStore } from "../chat-store";
import { loadModel, isLoaded, loadedSession, getModelInfo } from "../../llm/llm-engine";
import { getActiveModel, setActiveModel } from "../../models/model-registry";
import {
  __resetFallbackSessionForTests,
  activeFallbackSession,
  markFallbackSession,
  type FallbackSessionClaim,
} from "../../llm/fallback-session";
import type { LoadedSessionIdentity } from "../../llm/cleanup-receipt";

// This suite describes a build that has GenieX.
jest.mock("../../native/npu", () => ({
  ...jest.requireActual("../../native/npu"),
  isNpuBuild: () => true,
}));
jest.mock("uuid", () => ({ v4: () => "test-uuid" }));
jest.mock("../../llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  isLoaded: jest.fn(() => false),
  loadedSession: jest.fn(() => null),
  getModelInfo: jest.fn(() => ({ loaded: false })),
  stopGeneration: jest.fn(async () => {}),
}));
jest.mock("../../models/model-registry", () => ({
  ensureLegacyMigration: jest.fn(async () => {}),
  getActiveModel: jest.fn(async () => null),
  setActiveModel: jest.fn(async () => {}),
  setModelState: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
}));
jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  getInfoAsync: jest.fn(async () => ({ exists: true, size: 10 })),
}));
jest.mock("../../orchestrator/orchestrator", () => ({
  processMessage: jest.fn(),
  executeToolCall: jest.fn(),
}));
jest.mock("../../orchestrator/memory-manager", () => ({ runMemoryDecay: jest.fn() }));
jest.mock("../../orchestrator/session-warmer", () => ({ warmSessionCache: jest.fn() }));
jest.mock("../../llm/session-cache", () => ({ clearPrefixSessionCache: jest.fn() }));
jest.mock("../../llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
jest.mock("../../native/lodnarb-service", () => ({ startLodnarbService: jest.fn(async () => {}) }));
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

const mockIsLoaded = isLoaded as jest.MockedFunction<typeof isLoaded>;
const mockSession = loadedSession as jest.MockedFunction<typeof loadedSession>;
const mockInfo = getModelInfo as jest.MockedFunction<typeof getModelInfo>;
const mockLoad = loadModel as jest.MockedFunction<typeof loadModel>;
const mockActive = getActiveModel as jest.MockedFunction<typeof getActiveModel>;
const mockSetActive = setActiveModel as jest.MockedFunction<typeof setActiveModel>;

const PRIMARY_PATH = "file:///docs/models/qwen3-4b/metadata.json";

const primaryRow = {
  id: "qairt-row",
  displayName: "QAIRT 4B",
  filePath: PRIMARY_PATH,
  artifact: "geniex_bundle",
  contextSize: 4096,
  chatTemplate: null,
} as never;

/** The session a fallback left loaded: another model, another lane. */
const fallbackLive: LoadedSessionIdentity = {
  serial: 7,
  modelId: "geniex-row",
  installationKey: null,
  filePath: "file:///docs/models/geniex.gguf",
  backend: "geniex_llama_cpp",
  computeUnit: "hybrid",
  loadFingerprint: null,
  loadedAt: 1_700_000_000_000,
};

const claim = (over: Partial<FallbackSessionClaim> = {}): FallbackSessionClaim => ({
  sessionSerial: 7,
  openedAt: 1_700_000_000_000,
  runId: "fb-abc",
  primaryModelId: "qairt-row",
  primaryModelName: "QAIRT 4B",
  primaryLane: "qairt",
  failureClass: "generation-failed-before-output",
  reason: "no tokens were produced",
  fallbackModelId: "geniex-row",
  fallbackModelName: "GenieX GGUF 4B",
  fallbackBackend: "geniex_llama_cpp",
  fallbackComputeUnit: "hybrid",
  generated: true,
  stoppedAtStall: null,
  originConversationId: "conv-a",
  ...over,
});

/** The engine state after a successful fallback: resident, and not the selection. */
function liveFallbackSession(): void {
  mockIsLoaded.mockReturnValue(true);
  mockSession.mockReturnValue(fallbackLive);
  mockInfo.mockReturnValue({ loaded: true, path: "file:///docs/geniex" });
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetFallbackSessionForTests();
  useChatStore.setState({ modelLoaded: false, modelPath: null, notice: null });
  mockIsLoaded.mockReturnValue(false);
  mockSession.mockReturnValue(null);
  mockInfo.mockReturnValue({ loaded: false });
  mockActive.mockResolvedValue(null);
});

describe("with no sticky fallback", () => {
  it("loads the selection when nothing is resident", async () => {
    mockActive.mockResolvedValue(primaryRow);

    await useChatStore.getState().ensureModelLoaded();

    expect(mockLoad).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the selection is already the live session", async () => {
    mockActive.mockResolvedValue(primaryRow);
    mockIsLoaded.mockReturnValue(true);
    mockSession.mockReturnValue({ ...fallbackLive, modelId: "qairt-row" });
    mockInfo.mockReturnValue({ loaded: true });

    await useChatStore.getState().ensureModelLoaded();

    expect(mockLoad).not.toHaveBeenCalled();
  });

  // `isLoaded()` is true for a resident session whose lane records no identity,
  // while `loadedSession()` is null. Deriving residency from the identity would
  // load a second model over a live one.
  it("never loads over a resident session the engine cannot name", async () => {
    mockActive.mockResolvedValue(primaryRow);
    mockIsLoaded.mockReturnValue(true);
    mockSession.mockReturnValue(null);
    mockInfo.mockReturnValue({ loaded: true });

    await useChatStore.getState().ensureModelLoaded();

    expect(mockLoad).not.toHaveBeenCalled();
  });
});

describe("with a sticky fallback", () => {
  it("routes the next turn to the fallback session and loads nothing", async () => {
    mockActive.mockResolvedValue(primaryRow);
    liveFallbackSession();
    markFallbackSession(claim());

    await useChatStore.getState().ensureModelLoaded();

    expect(mockLoad).not.toHaveBeenCalled();
    expect(useChatStore.getState().modelLoaded).toBe(true);
  });

  it("leaves the user's selection exactly where it was", async () => {
    mockActive.mockResolvedValue(primaryRow);
    liveFallbackSession();
    markFallbackSession(claim());

    await useChatStore.getState().ensureModelLoaded();

    expect(mockSetActive).not.toHaveBeenCalled();
  });

  // Called from a screen's focus effect as well as from a send, so a sticky
  // state must not accumulate work on every visit.
  it("stays put across repeated calls rather than retrying the primary", async () => {
    mockActive.mockResolvedValue(primaryRow);
    liveFallbackSession();
    markFallbackSession(claim());

    await useChatStore.getState().ensureModelLoaded();
    await useChatStore.getState().ensureModelLoaded();
    await useChatStore.getState().ensureModelLoaded();

    expect(mockLoad).not.toHaveBeenCalled();
  });

  // The claim is keyed by the session serial and by nothing else. A reload, an
  // activation or an unload mints another serial, and the next call then sees
  // an unexplained mismatch (or a clean load) rather than a sticky session.
  it("stops applying once the live serial changes", async () => {
    mockActive.mockResolvedValue(primaryRow);
    liveFallbackSession();
    markFallbackSession(claim({ sessionSerial: 99 }));
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    await useChatStore.getState().ensureModelLoaded();

    expect(mockLoad).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(" ")).toContain("no fallback claim accounts for it");
    warn.mockRestore();
  });

  // The session is sticky; the conversation is provenance. There is one native
  // session, so conversation B runs on it too — and each of its turns says so
  // in its own metadata. What must not happen is the claim being consumed,
  // rewritten or silently forgotten by a switch.
  it("is not consumed or altered by anything the store does per conversation", async () => {
    mockActive.mockResolvedValue(primaryRow);
    liveFallbackSession();
    markFallbackSession(claim({ originConversationId: "conv-a" }));

    useChatStore.setState({ conversationId: "conv-b", messages: [] });
    await useChatStore.getState().ensureModelLoaded();

    // `activeFallbackSession` is the claim's own staleness rule, taking the
    // live serial rather than reading one — so this asserts the claim itself,
    // not a re-description of it. Intact, and still naming conversation A.
    expect(activeFallbackSession(fallbackLive.serial)).toMatchObject({
      runId: "fb-abc",
      originConversationId: "conv-a",
    });
    expect(mockLoad).not.toHaveBeenCalled();
  });
});

describe("a fresh process", () => {
  // Nothing is persisted: no session, no claim. So the first turn after a
  // restart loads the selection, which is the primary — the one recovery path
  // that needs no user action and no monitoring.
  it("starts from the selected model with no sticky claim to inherit", async () => {
    mockActive.mockResolvedValue(primaryRow);
    // A restart is exactly this: module state fresh, engine empty.
    __resetFallbackSessionForTests();

    await useChatStore.getState().ensureModelLoaded();

    expect(mockLoad).toHaveBeenCalledTimes(1);
    expect(mockLoad.mock.calls[0][0]).toBe(PRIMARY_PATH);
  });
});
