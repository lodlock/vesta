// A conversation's own model — the thread routing override — through the chat
// store and the routing store, against an in-memory conversation table.
//
// What is asserted is where the choice LIVES and what it does NOT touch: it is
// written on one conversation row, read back on hydration (including after a
// "restart" of the in-memory cache), removed for that conversation only, never
// inherited by a new chat — and the global selection, the config table (where
// the fallback profile lives) and the engine are not written by any of it.

import { useChatStore } from "../chat-store";
import {
  __resetThreadRoutingStoreForTests,
  threadRoutingFor,
  useThreadRoutingStore,
} from "../thread-routing-store";
import { processMessage } from "../../orchestrator/orchestrator";
import { setConfig, setConversationRoutingOverride } from "../../storage/database";
import { admitThreadChoice, prepareConversationTurn } from "../../llm/thread-target";
import { useFallbackConsentStore, requestFallbackConsent } from "../fallback-consent-store";
import { getConversationRoutingOverride } from "../../storage/database";
import { loadModel } from "../../llm/llm-engine";
import { buildFallbackChoices } from "../../models/fallback-profile";
import { optionTarget } from "../../models/thread-routing";
import type { PlannerInput } from "../../models/execution-planner";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";

jest.mock("uuid", () => {
  let n = 0;
  return { v4: () => `id-${++n}` };
});

jest.mock("../../orchestrator/orchestrator", () => ({
  processMessage: jest.fn(async () => ({ type: "text", content: "ok" })),
  executeToolCall: jest.fn(async () => ({ success: true, message: "done" })),
}));

// The conversation table's routing column, in memory.
const mockRouting = new Map<string, string | null>();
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
  getConversationRoutingOverride: jest.fn(async (id: string) => mockRouting.get(id) ?? null),
  setConversationRoutingOverride: jest.fn(async (id: string, json: string | null) => {
    mockRouting.set(id, json);
  }),
}));

jest.mock("../../llm/thread-target", () => ({
  prepareConversationTurn: jest.fn(async () => ({
    ok: true,
    route: { requested: "thread-override", load: "none", basis: "override-is-loaded", attention: false, sentence: "" },
    requestedBy: "thread-override",
    threadTarget: null,
    loaded: false,
  })),
  deviceThreadTargetPorts: jest.fn(() => ({})),
  // Admits by default; a case that needs a refusal says so.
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
const mockSetActiveModel = jest.fn(async () => {});
jest.mock("../../models/model-registry", () => ({
  ensureLegacyMigration: jest.fn(async () => {}),
  getActiveModel: jest.fn(async () => null),
  setActiveModel: (...a: unknown[]) => mockSetActiveModel(...(a as [])),
  setModelState: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
}));
jest.mock("../../models/thinking-observed", () => ({ recordThinkingObservation: jest.fn(async () => {}) }));

const input: PlannerInput = {
  installed: [
    model("qairt", { backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850", quant: "w4a16" }),
    model("hifi", { backend: "geniex_llama_cpp", runtimeModelName: "local/hifi", displayName: "Qwen3 4B HiFi" }),
    model("gemma", { displayName: "Gemma-2B" }),
  ],
  requestedModelId: "qairt",
  device: { totalRamMb: 16384 },
  npu: runtime().npu,
  llamaCpp: { available: true, reason: null },
  geniexCompute: [{ modelId: "hifi", computeUnit: "gpu", status: "available", reason: "t" }],
};
const choices = buildFallbackChoices(input);
const GPU = optionTarget(choices.options.gpu.find((o) => o.selection.model.id === "hifi")!);
// A model no fallback profile would ever propose for a Qwen primary.
const GEMMA = optionTarget(choices.options.cpu.find((o) => o.selection.model.id === "gemma")!);

const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
const mockPrepare = prepareConversationTurn as jest.MockedFunction<typeof prepareConversationTurn>;
const mockAdmit = admitThreadChoice as jest.MockedFunction<typeof admitThreadChoice>;
const mockReadRouting = getConversationRoutingOverride as jest.MockedFunction<typeof getConversationRoutingOverride>;

beforeEach(() => {
  jest.clearAllMocks();
  mockRouting.clear();
  __resetThreadRoutingStoreForTests();
  useChatStore.setState({
    messages: [],
    conversationId: "conv-A",
    conversationTitle: null,
    language: "en",
    isGenerating: false,
    generatingConversationId: null,
    streamingText: "",
    error: null,
    notice: null,
    pendingConfirmation: null,
  });
});

describe("setting a thread model", () => {
  it("persists the exact target on THIS conversation's row and nowhere else", async () => {
    await useChatStore.getState().setThreadModel(GPU);

    expect(setConversationRoutingOverride).toHaveBeenCalledTimes(1);
    const [id, json] = (setConversationRoutingOverride as jest.Mock).mock.calls[0];
    expect(id).toBe("conv-A");
    const stored = JSON.parse(json);
    expect(stored.target.selection.model.id).toBe("hifi");
    expect(stored.target.selection.computeUnit).toBe("gpu");
    expect(stored.target.lane).toBe("gpu");
    expect(stored.origin).toEqual({ kind: "thread-picker" });
    // The global selection, the config table (fallback profile) and the
    // engine are untouched.
    expect(mockSetActiveModel).not.toHaveBeenCalled();
    expect(setConfig).not.toHaveBeenCalled();
    expect(loadModel).not.toHaveBeenCalled();
  });

  it("may name a model outside any fallback relation", async () => {
    await useChatStore.getState().setThreadModel(GEMMA);
    expect(JSON.parse(mockRouting.get("conv-A")!).target.selection.model.id).toBe("gemma");
  });

  it("leaves another conversation on default routing", async () => {
    await useChatStore.getState().setThreadModel(GPU);
    await useChatStore.getState().loadConversation("conv-B", null);
    expect(useThreadRoutingStore.getState().byConversation["conv-B"]).toEqual({ kind: "default" });
  });

  it("survives a restart: a cold cache hydrates the override from the row", async () => {
    await useChatStore.getState().setThreadModel(GPU);
    __resetThreadRoutingStoreForTests(); // the process is gone; the row is not
    await useChatStore.getState().loadConversation("conv-A", null);
    const state = useThreadRoutingStore.getState().byConversation["conv-A"];
    expect(state.kind).toBe("override");
    if (state.kind === "override") expect(state.override.target).toEqual(GPU);
  });

  it("a new chat starts on default routing and never inherits the one being left", async () => {
    await useChatStore.getState().setThreadModel(GPU);
    useChatStore.getState().clearConversation();
    const fresh = useChatStore.getState().conversationId;
    expect(useThreadRoutingStore.getState().byConversation[fresh]).toEqual({ kind: "default" });
  });
});

describe("returning a thread to default", () => {
  it("removes only that conversation's override", async () => {
    await useChatStore.getState().setThreadModel(GPU);
    await useChatStore.getState().loadConversation("conv-B", null);
    await useChatStore.getState().setThreadModel(GEMMA);

    await useChatStore.getState().clearThreadModel(); // conv-B
    expect(mockRouting.get("conv-B")).toBeNull();
    expect(JSON.parse(mockRouting.get("conv-A")!).target.selection.model.id).toBe("hifi");
    expect(mockSetActiveModel).not.toHaveBeenCalled();
    expect(setConfig).not.toHaveBeenCalled();

    const changes = useThreadRoutingStore.getState().changes;
    expect(changes[0]).toMatchObject({ kind: "cleared", conversationId: "conv-B", label: "Gemma-2B · CPU" });
  });
});

describe("a turn requests the conversation's own routing", () => {
  it("hands the orchestrator a preparation that reads THIS conversation's routing", async () => {
    await useChatStore.getState().setThreadModel(GPU);
    await useChatStore.getState().sendMessage("hi");

    const options = mockProcess.mock.calls[0][6]!;
    expect(options.conversationId).toBe("conv-A");
    expect(typeof options.prepareEngine).toBe("function");

    const owner = { surface: "chat" as const, turnId: "chat-1", conversationId: "conv-A" };
    const prepared = await options.prepareEngine!(owner);
    expect(prepared).toMatchObject({ ok: true, requestedBy: "thread-override" });
    const [args] = mockPrepare.mock.calls[0];
    expect(args.conversationId).toBe("conv-A");
    expect(args.routing.kind).toBe("override");
  });

  it("a conversation with no override prepares default routing", async () => {
    await useChatStore.getState().sendMessage("hi");
    const options = mockProcess.mock.calls[0][6]!;
    await options.prepareEngine!({ surface: "chat", turnId: "chat-2", conversationId: "conv-A" });
    expect(mockPrepare.mock.calls[0][0].routing).toEqual({ kind: "default" });
  });

  it("a preparation refusal is returned as the turn's error, with nothing substituted", async () => {
    mockPrepare.mockResolvedValueOnce({
      ok: false,
      route: { requested: "thread-override", load: "override", basis: "override-not-loaded", attention: false, sentence: "" },
      error: "This conversation is set to use X, which is unavailable. Nothing was substituted.",
    });
    await useChatStore.getState().setThreadModel(GPU);
    await useChatStore.getState().sendMessage("hi");
    const options = mockProcess.mock.calls[0][6]!;
    const prepared = await options.prepareEngine!({ surface: "chat", turnId: "chat-3", conversationId: "conv-A" });
    expect(prepared).toEqual({ ok: false, error: expect.stringMatching(/Nothing was substituted/) });
  });
});

describe("the routing store on its own", () => {
  it("reads a malformed row as unreadable, never as default", async () => {
    mockRouting.set("conv-X", "{broken");
    const state = await useThreadRoutingStore.getState().hydrate("conv-X");
    expect(state.kind).toBe("unreadable");
  });

  it("records where a choice came from, including a fallback confirmation", async () => {
    await useThreadRoutingStore.getState().setOverride("conv-F", {
      version: 1,
      target: GPU,
      setAt: 1,
      origin: {
        kind: "fallback-consent",
        choice: "alternate",
        runId: "fb-1",
        failed: { modelName: "Qwen3 4B QAIRT", lane: "qairt", failureClass: "generation-failed-before-output" },
        proposed: { modelName: "Qwen3 4B HiFi", lane: "htp" },
      },
    });
    const [change] = useThreadRoutingStore.getState().changes;
    expect(change).toMatchObject({ kind: "set", conversationId: "conv-F", label: "Qwen3 4B HiFi · GPU" });
    expect(change.origin).toMatchObject({ kind: "fallback-consent", choice: "alternate", proposed: { lane: "htp" } });
  });
});

// ── L6: a choice already known to be unusable is refused, not saved ────────

describe("choosing a model the device already knows it cannot use", () => {
  it("is refused with the reason and nothing is saved", async () => {
    mockAdmit.mockResolvedValueOnce({ ok: false, reason: "Qwen3 4B HiFi · GPU cannot be used: The model file is gone" });
    const out = await useChatStore.getState().setThreadModel(GPU);
    expect(out).toEqual({ ok: false, reason: expect.stringMatching(/The model file is gone/) });
    expect(setConversationRoutingOverride).not.toHaveBeenCalled();
    expect(useThreadRoutingStore.getState().byConversation["conv-A"]).toBeUndefined();
  });

  it("a usable choice is admitted first, then saved", async () => {
    const out = await useChatStore.getState().setThreadModel(GPU);
    expect(out).toMatchObject({ ok: true });
    expect(mockAdmit).toHaveBeenCalledTimes(1);
    expect(setConversationRoutingOverride).toHaveBeenCalledTimes(1);
  });
});

// ── M3: a failed routing read never becomes "no override" ──────────────────

describe("a routing read that FAILS", () => {
  /** The real preparation, over ports that record any load. */
  function realPreparation() {
    const loads: string[] = [];
    const actual = jest.requireActual("../../llm/thread-target") as typeof import("../../llm/thread-target");
    mockPrepare.mockImplementationOnce((args) =>
      actual.prepareConversationTurn(args, {
        selected: async () => input.installed[0],
        resident: () => true,
        live: () => ({ serial: 1, backend: "llama_cpp", modelId: "gemma", installationKey: null, filePath: "/g", computeUnit: "cpu", loadFingerprint: null, loadedAt: 1 }),
        fallbackClaim: () => null,
        threadSession: () => null,
        plannerInput: async () => input,
        prepareRuntime: async () => {},
        payloadCheck: async () => ({ status: "pass", reason: "present" }),
        loadPinned: async (row) => void loads.push(`pinned:${row.id}`),
        loadSelected: async (row) => void loads.push(`selected:${row.id}`),
        markThreadSession: () => {},
        now: () => 1,
      }),
    );
    return loads;
  }

  it("refuses the turn, loads nothing — the global primary never runs in the thread's place", async () => {
    mockRouting.set("conv-A", JSON.stringify({ stored: "an override the read never saw" }));
    mockReadRouting.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    const loads = realPreparation();

    await useChatStore.getState().sendMessage("hi");
    const options = mockProcess.mock.calls[0][6]!;
    const prepared = await options.prepareEngine!({ surface: "chat", turnId: "chat-9", conversationId: "conv-A" });

    expect(mockPrepare.mock.calls[0][0].routing).toMatchObject({ kind: "unreadable", readFailed: true });
    expect(prepared).toEqual({ ok: false, error: expect.stringMatching(/storage read failed: SQLITE_BUSY/) });
    expect(prepared.ok ? "" : prepared.error).toMatch(/Nothing was substituted/);
    expect(loads).toEqual([]);
    // The stored value is untouched; nothing cleared it.
    expect(setConversationRoutingOverride).not.toHaveBeenCalled();
    expect(mockRouting.get("conv-A")).toMatch(/an override the read never saw/);
  });

  it("is re-read on the next turn rather than trusted", async () => {
    mockReadRouting.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    await useThreadRoutingStore.getState().hydrate("conv-A");
    expect(useThreadRoutingStore.getState().byConversation["conv-A"]).toMatchObject({ kind: "unreadable" });

    await useThreadRoutingStore.getState().setOverride("conv-B", {
      version: 1, target: GPU, setAt: 1, origin: { kind: "thread-picker" },
    });
    mockRouting.set("conv-A", mockRouting.get("conv-B")!);
    const again = await threadRoutingFor("conv-A");
    expect(again.kind).toBe("override");
  });
});

// ── L8: Stop in ANOTHER conversation does not decline this one's question ──

describe("the chat Stop and a pending fallback confirmation", () => {
  afterEach(() => useFallbackConsentStore.getState().cancel());

  const proposal = {
    runId: "run-A",
    conversationId: "conv-A",
    primary: { modelName: "Qwen3 4B QAIRT", lane: "qairt" as const, laneLabel: "QAIRT / NPU" },
    fallback: {
      modelName: "Qwen3 4B HiFi", lane: "htp" as const, laneLabel: "llama / HTP NPU", capability: "CONFIRMED" as const,
      capabilityLabel: "Confirmed", capabilityReason: "r", thinking: null, warnings: [],
    },
    reason: "failed",
  };

  it("a Stop pressed in conversation B leaves A's confirmation pending; a Stop in A declines it", async () => {
    let answer: unknown = "unsettled";
    void requestFallbackConsent(proposal, true).then((v) => (answer = v));

    useChatStore.setState({ conversationId: "conv-B" });
    useChatStore.getState().stopGenerating();
    await Promise.resolve();
    expect(answer).toBe("unsettled");
    expect(useFallbackConsentStore.getState().pending).toMatchObject({ runId: "run-A" });

    useChatStore.setState({ conversationId: "conv-A" });
    useChatStore.getState().stopGenerating();
    await Promise.resolve();
    expect(answer).toBe(false);
    expect(useFallbackConsentStore.getState().pending).toBeNull();
  });
});
