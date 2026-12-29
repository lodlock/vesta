// The diagnostic report that a bug report keeps: the real sections, with words and a phone's name
// planted where they can really be.

import type { ModelExecutionSnapshot } from "../execution-plan-snapshot";

const SAID = "the words that were said";
const KEY = "0123456789abcdef0123456789abcdef";
const mockDevice = { evidenceDeviceKey: KEY, deviceName: "Inventor Phone-9X", freeBytes: 1, totalRamMb: 12_000, soc: "SM8550" };

jest.mock("../execution-plan-snapshot", () => ({
  gatherModelExecutionSnapshot: async () => ({
    requested: null, input: null, plan: null, device: mockDevice, unavailableReason: "none here", evidenceNotes: [],
    runtime: { backends: [{ id: "llama_cpp", available: true, loaded: false, details: { host: "Phone-9X", key: mockDevice.evidenceDeviceKey } }], npu: {}, cleanup: null },
  } as unknown as ModelExecutionSnapshot),
}));
jest.mock("../execution-plan-report", () => ({
  executionPlanSection: (s: ModelExecutionSnapshot) => ({ name: "plan", summary: `Device: ${s.device?.deviceName}; id ${s.device?.evidenceDeviceKey}` }),
}));
jest.mock("../../llm/session-cache", () => ({ getSessionCacheInfo: async () => ({ exists: false, sizeBytes: 0, tokenCount: null, savedAt: null, primed: false }) }));
jest.mock("../../storage/database", () => ({ getDatabaseSizeBytes: async () => 1 }));
jest.mock("../../llm/llm-engine", () => ({
  getModelInfo: () => ({ loaded: false, path: null }), getContextSize: () => 4096, getKvCacheType: () => "f16", loadedBackendId: () => null, loadedSession: () => null,
}));
jest.mock("../../chatgpt-plan/diagnostics", () => ({ loadChatGptPlanDiagnostics: async () => null, formatChatGptPlanSection: () => "no account" }));
jest.mock("../../native/chatgpt-auth", () => ({ chatGptAuthAvailable: () => false }));
jest.mock("../engines", () => ({ readEngines: async () => [], enginesText: () => "engines: none" }));
jest.mock("../app-ends", () => ({ appEnds: async () => null, appEndsLines: () => [] }));
jest.mock("../../low-memory/watch", () => ({ lowMemoryLines: () => [] }));
jest.mock("../../store/chat-store", () => ({ useChatStore: { getState: () => ({ conversationId: null }) } }));
jest.mock("../../store/thread-routing-store", () => ({
  threadRoutingFor: async () => ({ kind: "default" }), useThreadRoutingStore: { getState: () => ({ changes: [] }) },
}));
jest.mock("../../store/model-store", () => ({
  useModelStore: { getState: () => ({
    ensureNpuReadiness: async () => ({ inBuild: false, probed: true, available: false, reason: null }), loadCachedNpuHub: async () => undefined,
    npuHub: { snapshot: null, error: null }, npuPullability: [], npu: { soc: null, chipsets: null, canonicalSoc: null },
  }) },
}));
jest.mock("../current-model", () => ({ currentModelReportLines: () => [] }));
jest.mock("../event-log", () => {
  const real = jest.requireActual("../event-log");
  return { ...real, gatherEventLog: async () => ({
    settings: { enabled: true, contentUntil: Date.now() + 60_000 }, total: 1, health: real.eventLogHealth(), error: null,
    events: [{ id: 1, at: 1_000, processId: "p", seq: 1, category: "assist", event: "heard", outcome: null, durationMs: null, invocationId: null,
      conversationId: null, actionId: null, turnId: null, fields: { shape: "3 words" }, content: "the words that were said" }],
  }) };
});

import { __setEventLogSettingsForTests } from "../event-log";
import { beginTurn, finishTurn, turnTraces } from "../../orchestrator/turn-trace";
import { JS_STARTED_AT } from "../../dev/startup-trace";
import { collectForBugReport } from "../collect";

it("has every section, but neither what was said nor which phone it is", async () => {
  __setEventLogSettingsForTests({ enabled: true, contentUntil: Date.now() + 60_000 });
  beginTurn({ surface: "chat", conversationId: "c1", userMessageId: "m1", userText: SAID });
  finishTurn("chat", { kind: "text", content: SAID });
  expect(JSON.stringify(turnTraces())).toContain(SAID);

  const { at, startedAt, text } = await collectForBugReport();
  expect(startedAt).toBe(JS_STARTED_AT);
  expect(at).toBeGreaterThanOrEqual(startedAt);
  for (const part of ["engines: none", "Cache health", "RECENT TURNS", "heard", "shape", "no account"]) expect(text).toContain(part);
  expect(text).toContain("content: off");
  for (const secret of [SAID, "Phone-9X", "Inventor", KEY]) expect(text).not.toContain(secret);

  // The store itself keeps what the opt-in allows.
  expect(JSON.stringify(turnTraces())).toContain(SAID);
});
