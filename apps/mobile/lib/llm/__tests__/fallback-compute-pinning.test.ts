// The one engine change the fallback executor needed: a PINNED compute unit.
//
// A fallback target is an exact (model, backend, compute unit) triple that the
// profile selected and the planner admitted. The GenieX llama.cpp lane chooses
// its compute unit per load, and `loadModel` hydrated it from the model's
// PERSISTED preference — so a fallback admitted for the GPU lane would have
// been loaded on whatever that model's stored preference happened to be, run
// there, and then been labelled with the lane the fallback decision chose.
//
// What is pinned here is both halves of that: the pin is honoured and the
// stored preference is not even read, and without a pin the stored preference
// still decides, exactly as it did for the Models screen and the startup
// restore.

const mockLlamaContext = {
  completion: jest.fn(async () => ({
    text: "x",
    content: "x",
    tokens_predicted: 1,
    tokens_evaluated: 1,
    timings: { prompt_ms: 1, predicted_ms: 1, predicted_per_second: 1, cache_n: 0 },
    stopped_limit: 0,
  })),
  release: jest.fn(async () => {}),
  stopCompletion: jest.fn(async () => {}),
};
const mockInitLlama = jest.fn(async () => mockLlamaContext);
jest.mock("../../storage/database", () => ({ getConfig: async () => null, setConfig: async () => {} }));
jest.mock("llama.rn", () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...(args as [])),
  loadLlamaModelInfo: jest.fn(),
}));

const mockNpuLoadLlamaCpp = jest.fn(async (config?: { computeUnit?: string }) => ({
  version: "0.4.0",
  computeUnit: config?.computeUnit ?? "hybrid",
  runtimeId: "llama_cpp",
  soc: "SM8850",
  manifestRuntimeId: "llama_cpp",
  contextSize: 4096,
  deviceSelection: { sawHtpDevice: true, scopedToThisLoad: true },
}));
const mockNpuUnload = jest.fn(async () =>
  (require("./teardown-fixtures") as typeof import("./teardown-fixtures")).releasedTeardown());

jest.mock("../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuRuntimeInfo: jest.fn(() => ({ version: "0.4.0", computeUnit: "npu", soc: "SM8850" })),
  npuLoad: jest.fn(),
  npuLoadLlamaCpp: (...args: unknown[]) =>
    mockNpuLoadLlamaCpp(...(args as [{ computeUnit?: string }])),
  npuGenerate: jest.fn(),
  npuUnload: () => mockNpuUnload(),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

// The persisted per-model preference. Mocked so the test can assert it is NOT
// consulted when a load pins its own unit — "the stored value happened to
// agree" would prove nothing.
const mockStoredPreference = jest.fn(async () => "npu");
jest.mock("../../models/geniex-compute", () => ({
  chosenGenieXUnit: () => mockStoredPreference(),
  saveGenieXModelComputeUnit: jest.fn(),
  genieXModelComputeKey: (id: string) => `geniex_compute_unit:${id}`,
}));

import { loadModel, unloadModel } from "../llm-engine";
import { backendModelRef, genieXLlamaCpp, setDeviceSoc } from "../backends/registry";

const PATH = "file:///data/geniex/models/local/hifi/model-q4_0.gguf";
const row = () =>
  backendModelRef({
    id: "hifi",
    filePath: PATH,
    artifact: "gguf",
    backend: "geniex_llama_cpp",
    contextSize: 4096,
    displayName: "Qwen3-4B HiFi",
    quant: "Q4_0",
    runtimeModelName: "local/hifi",
  });

beforeEach(async () => {
  await unloadModel();
  setDeviceSoc("SM8850");
  genieXLlamaCpp().setComputeUnit("hybrid");
  genieXLlamaCpp().setModelComputeUnit("hifi", null);
  jest.clearAllMocks();
});

it("loads the pinned compute unit and never reads the stored preference", async () => {
  await loadModel(PATH, { backendModel: row(), contextSize: 4096, computeUnit: "gpu" });

  expect(mockNpuLoadLlamaCpp).toHaveBeenCalledWith(expect.objectContaining({ computeUnit: "gpu" }));
  expect(mockStoredPreference).not.toHaveBeenCalled();
  expect(genieXLlamaCpp().getLoadedComputeUnit()).toBe("gpu");
});

it("still honours the stored preference when nothing is pinned", async () => {
  await loadModel(PATH, { backendModel: row(), contextSize: 4096 });

  expect(mockStoredPreference).toHaveBeenCalledTimes(1);
  expect(mockNpuLoadLlamaCpp).toHaveBeenCalledWith(expect.objectContaining({ computeUnit: "npu" }));
});

it("does not let a previous session's compute unit leak into the next pinned load", async () => {
  await loadModel(PATH, { backendModel: row(), contextSize: 4096, computeUnit: "npu" });
  expect(genieXLlamaCpp().getLoadedComputeUnit()).toBe("npu");

  // The same file, a different pinned unit. The fingerprint folds the compute
  // unit in, so this is a different session and must be rebuilt rather than
  // matched as "already loaded".
  await loadModel(PATH, { backendModel: row(), contextSize: 4096, computeUnit: "cpu" });

  expect(mockNpuLoadLlamaCpp).toHaveBeenCalledTimes(2);
  expect(mockNpuLoadLlamaCpp).toHaveBeenLastCalledWith(
    expect.objectContaining({ computeUnit: "cpu" }),
  );
  expect(genieXLlamaCpp().getLoadedComputeUnit()).toBe("cpu");
  expect(mockStoredPreference).not.toHaveBeenCalled();
});

it("writes nothing: a pinned load is one load, not a change of preference", async () => {
  const geniexCompute = require("../../models/geniex-compute") as {
    saveGenieXModelComputeUnit: jest.Mock;
  };
  await loadModel(PATH, { backendModel: row(), contextSize: 4096, computeUnit: "gpu" });
  expect(geniexCompute.saveGenieXModelComputeUnit).not.toHaveBeenCalled();
});
