// G22-M1 in the engine: an alternate GenieX registration and the llama.cpp row
// it shares a file with have the SAME path. The engine must keep their sessions
// apart by lane and by row id, never by path alone.

const mockInitLlama = jest.fn(async () => mockLlamaContext);
const mockLlamaContext = {
  completion: jest.fn(async () => ({
    text: "Tallahassee.",
    content: "Tallahassee.",
    tokens_predicted: 3,
    tokens_evaluated: 40,
    timings: { prompt_ms: 90, predicted_ms: 300, predicted_per_second: 10.1, cache_n: 0 },
    stopped_limit: 0,
  })),
  release: jest.fn(async () => {}),
  stopCompletion: jest.fn(async () => {}),
};

// These are about the CPU; the choice itself is in gpu-start.test.ts.
jest.mock("../../storage/database", () => ({ getConfig: async () => null, setConfig: async () => {} }));
jest.mock("../../compute/current", () => ({ currentLlamaCompute: async () => "cpu" }));
jest.mock("llama.rn", () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...(args as [])),
  loadLlamaModelInfo: jest.fn(),
}));

// The probe's answer, flipped per test. `available: false` is the cold-start
// state: the bridge is compiled in, nothing has probed it yet. Named with the
// `mock` prefix because a jest.mock factory may reference nothing else.
const mockRuntime = { available: true, reason: null as string | null };

const mockNpuLoad = jest.fn(async () => ({
  version: "0.4.0",
  computeUnit: "npu",
  runtimeId: "qairt",
  soc: "SM8850",
  manifestRuntimeId: "qairt",
}));
const mockNpuLoadLlamaCpp = jest.fn(async (config?: { computeUnit?: string; modelPath?: string }) => ({
  version: "0.4.0",
  computeUnit: config?.computeUnit ?? "hybrid",
  runtimeId: "llama_cpp",
  soc: "SM8850",
  manifestRuntimeId: config?.modelPath ? null : "llama_cpp",
  loadSource: config?.modelPath ? "registry-path" : "manager",
  contextSize: 4096,
  deviceSelection: { sawHtpDevice: true, scopedToThisLoad: true },
}));
// Resolves the native teardown report the module really returns: an
// `ownershipEmpty: true` slot answer. A bare `undefined` here would make
// every unload in this suite UNCONFIRMED, which is the correct reading of
// a layer that said nothing - see lib/llm/cleanup-receipt.ts.
const mockNpuUnload = jest.fn(async () =>
  (require("./teardown-fixtures") as typeof import("./teardown-fixtures")).releasedTeardown());

jest.mock("../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => mockRuntime.available),
  npuUnavailableReason: jest.fn(() => mockRuntime.reason),
  npuRuntimeInfo: jest.fn(() => ({ version: "0.4.0", computeUnit: "npu", soc: "SM8850" })),
  npuLoad: (...args: unknown[]) => mockNpuLoad(...(args as [])),
  npuLoadLlamaCpp: (...args: unknown[]) =>
    mockNpuLoadLlamaCpp(...(args as [{ computeUnit?: string }])),
  npuGenerate: jest.fn(async () => ({
    text: "Tallahassee.",
    generatedTokens: 3,
    promptTokens: 40,
    decodeSpeed: 31.4,
    prefillSpeed: 520,
    ttftMs: 180,
    stopReason: "eos",
  })),
  npuUnload: () => mockNpuUnload(),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

jest.mock("../../models/geniex-compute", () => ({
  chosenGenieXUnit: jest.fn(async () => "gpu"),
}));

import { loadModel, unloadModel, loadedBackendId, loadedSession, sessionMatches } from "../llm-engine";
import { backendModelRef, setDeviceSoc } from "../backends/registry";

const PATH = "file:///data/user/0/com.postcog.lodnarb/files/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf";
const orig = () => backendModelRef({ id: "orig", filePath: PATH, artifact: "gguf", backend: "llama_cpp",
  contextSize: 4096, displayName: "Qwen3", quant: "Q4_K_M" });
const alt = (id = "alt") => backendModelRef({ id, filePath: PATH, artifact: "gguf", backend: "geniex_llama_cpp",
  contextSize: 4096, displayName: "Qwen3 (GenieX)", quant: "Q4_K_M", runtimeModelName: null, sharedArtifactOf: "orig" });

beforeEach(async () => {
  mockRuntime.available = true;
  await unloadModel();
  setDeviceSoc("SM8850");
  jest.clearAllMocks();
});

it("loads the alternate on GenieX by path, with the row's saved mode", async () => {
  await loadModel(PATH, { backendModel: alt(), contextSize: 4096 });
  expect(mockNpuLoadLlamaCpp).toHaveBeenCalledWith(expect.objectContaining({ modelPath: PATH, computeUnit: "gpu" }));
  expect(mockNpuLoadLlamaCpp.mock.calls[0][0]).not.toHaveProperty("modelName");
  expect(mockInitLlama).not.toHaveBeenCalled();
  expect(loadedBackendId()).toBe("geniex_llama_cpp");
  expect(loadedSession()).toMatchObject({ modelId: "alt", backend: "geniex_llama_cpp", computeUnit: "gpu" });
  expect(sessionMatches(alt())).toBe(true);
  // Same path, other row: not this session.
  expect(sessionMatches(orig())).toBe(false);
  expect(sessionMatches(alt("someone-else"))).toBe(false);
});

it("switching to the original row is a real switch to llama.rn, not a same-path no-op", async () => {
  await loadModel(PATH, { backendModel: alt() });
  await loadModel(PATH, { backendModel: orig() });
  expect(mockNpuUnload).toHaveBeenCalled();
  expect(mockInitLlama).toHaveBeenCalledTimes(1);
  expect(loadedBackendId()).toBe("llama_cpp");
  expect(sessionMatches(alt())).toBe(false);
});

it("switching back to the alternate rebuilds the GenieX session", async () => {
  await loadModel(PATH, { backendModel: orig() });
  await loadModel(PATH, { backendModel: alt() });
  expect(mockNpuLoadLlamaCpp).toHaveBeenCalledTimes(1);
  expect(loadedBackendId()).toBe("geniex_llama_cpp");
});

it("another GenieX row over the same path is not short-circuited onto this session", async () => {
  await loadModel(PATH, { backendModel: alt("a1") });
  await loadModel(PATH, { backendModel: alt("a2") });
  expect(mockNpuLoadLlamaCpp).toHaveBeenCalledTimes(2);
  expect(loadedSession()).toMatchObject({ modelId: "a2" });
});
