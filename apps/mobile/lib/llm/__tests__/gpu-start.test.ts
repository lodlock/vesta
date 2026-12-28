// A model on the graphics chip, through the engine: checked against the CPU once, never replaced in
// silence, and not started again after it ended the app.

import { Alert } from "react-native";

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: async (k: string) => mockConfig[k] ?? null,
  setConfig: async (k: string, v: string) => { mockConfig[k] = v; },
}));
let mockGpu = true;
let mockWrong = 0;
let mockGpuMib = "2300.00";
let mockInitError: string | null = null;
const mockLog: ((level: string, text: string) => void)[] = [];
const mockOpened: { n_gpu_layers: number; devices?: string[]; cache_type_k?: string }[] = [];
let mockAlive = 0;
let mockMost = 0;
const mockLoggingOn = jest.fn(async () => {});
jest.mock("llama.rn", () => ({
  BuildInfo: { number: "1", commit: "x" },
  getBackendDevicesInfo: async () => (mockGpu ? [{ backend: "OpenCL", type: "gpu", deviceName: "GPUOpenCL" }] : []),
  addNativeLogListener: (l: (level: string, text: string) => void) => { mockLog.push(l); return { remove: () => mockLog.pop() }; },
  toggleNativeLog: (on: boolean) => (mockLoggingOn as jest.Mock)(on),
  loadLlamaModelInfo: jest.fn(),
  initLlama: async (params: { n_gpu_layers: number }) => {
    const gpu = params.n_gpu_layers > 0;
    if (gpu && mockInitError) throw mockInitError;
    mockOpened.push(params);
    mockMost = Math.max(mockMost, ++mockAlive);
    if (gpu) mockLog.forEach((l) => l("info", `load_tensors: OpenCL model buffer size = ${mockGpuMib} MiB`));
    mockLog.forEach((l) => l("info", "load_tensors: CPU_Mapped model buffer size = 100.00 MiB"));
    let place = 0;
    return {
      gpu,
      completion: async (p: { n_predict?: number; prompt?: string }) => ({
        text: p.prompt && gpu && place++ < mockWrong ? "odd" : "word", content: "word",
        tokens_predicted: 1, tokens_evaluated: 4, timings: {},
      }),
      clearCache: async () => {},
      release: async () => { mockAlive--; },
    };
  },
}));
let mockVulkan: string[] | null = null;
let mockVulkanEnds = false;
const mockVulkanOpened = jest.fn();
jest.mock("../../native/vulkan", () => ({
  vulkanNative: () => mockVulkan && ({ devices: async () => ({ engineFile: true, cpuSupported: true, lines: mockVulkan }) }),
}));
jest.mock("../../vulkan/context", () => ({
  openVulkan: async (options: unknown) => {
    mockVulkanOpened(options);
    if (mockVulkanEnds) throw Object.assign(new Error("The engine stopped."), { engineEnded: true });
    return {
      gpu: true, log: ["load_tensors: Vulkan0 model buffer size = 900.00 MiB", "load_tensors: Vulkan_Host model buffer size = 5.00 MiB"],
      completion: async () => ({ text: "word", content: "word", tokens_predicted: 1, tokens_evaluated: 4, timings: {}, historyTrimmed: true }),
      clearCache: async () => {}, release: async () => {},
    };
  },
}));
const mockActivate = jest.fn(async () => {});
jest.mock("../../store/model-store", () => ({ useModelStore: { getState: () => ({ activate: mockActivate }) } }));
let mockFacts: { layers: number; fileType: number; expert: boolean } | null;
let mockSystem = "A1";
jest.mock("../../compute/device", () => ({
  ...jest.requireActual("../../compute/device"),
  fileFacts: async () => mockFacts,
  checkScope: async (file: string) => ({ phone: "SM8750", system: mockSystem, app: "1", file }),
}));

import { resetGpuStateForTest } from "../../compute/device";
import { forgetLlamaCheck, loadChecks, saveLlamaCompute } from "../../compute/store";
import { getLastRun } from "../run-record";
import { classifyAttemptFailure } from "../attempt-failure";
import { backendModelRef } from "../backends/registry";
import { generate, getKvCacheType, isLoaded, loadedSession, loadModel, loadSessionFile, noteLlamaCompute, sessionMatches, unloadModel } from "../llm-engine";

const PATH = "file:///data/models/a.gguf";
const model = backendModelRef({ id: "m", filePath: PATH, artifact: "gguf", backend: "llama_cpp", contextSize: 2048, displayName: "Qwen", quant: "Q4_0" });
const load = (more = {}) => loadModel(PATH, { backendModel: model, contextSize: 2048, kvCacheType: "q8_0", ...more });
const layers = () => mockOpened.map((o) => o.n_gpu_layers);
const caught = (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error("it did not fail"); }, (e) => e);
const buttons = () => (Alert.alert as jest.Mock).mock.calls.at(-1)![2] as { text: string; onPress: () => void }[];

beforeEach(async () => {
  await unloadModel();
  noteLlamaCompute(null, null);
  resetGpuStateForTest();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockVulkan = null; mockVulkanEnds = false;
  mockGpu = true; mockWrong = 0; mockGpuMib = "2300.00"; mockInitError = null; mockSystem = "A1";
  mockFacts = { layers: 36, fileType: 2, expert: false };
  mockOpened.length = 0; mockAlive = 0; mockMost = 0;
  jest.clearAllMocks();
  jest.spyOn(Alert, "alert").mockImplementation(() => {});
});
afterEach(() => { (Alert.alert as jest.Mock).mock.calls.at(-1)?.[2]?.[0].onPress(); });

it("without a choice the CPU runs it, as before", async () => {
  await load();
  expect(mockOpened).toEqual([expect.objectContaining({ n_gpu_layers: 0, cache_type_k: "q8_0" })]);
  expect(mockOpened[0].devices).toBeUndefined();
  expect(loadedSession()).toMatchObject({ computeUnit: "cpu", loadFingerprint: null });
});

it("GPU only: compared with the CPU once, then loaded directly", async () => {
  await saveLlamaCompute("m", "gpu");
  await load();
  expect(layers()).toEqual([0, 999]);
  expect(mockOpened[1]).toMatchObject({ devices: ["GPUOpenCL"] });
  expect(mockOpened[1].cache_type_k).toBeUndefined();
  expect(mockMost).toBe(1);
  expect(loadedSession()).toMatchObject({ computeUnit: "gpu", modelId: "m" });
  expect(getKvCacheType()).toBe("f16+gpu");
  expect(mockLoggingOn).toHaveBeenLastCalledWith(false);
  expect(await loadSessionFile("file:///s.bin")).toBeNull();
  const run = (await generate([{ role: "user", content: "Hi" }], { purpose: "foreground" })).run!;
  expect(run.computeLabel).toBe("GPU");
  await unloadModel();
  await load();
  expect(layers()).toEqual([0, 999, 999]);
  // A system update brings another driver: the old result says nothing about it.
  mockSystem = "A2";
  await unloadModel();
  await load();
  expect(layers()).toEqual([0, 999, 999, 0, 999]);
});

it("some layers on the GPU, and a change of the choice loads again", async () => {
  await saveLlamaCompute("m", "gpu_layers:12");
  await load();
  expect(layers()).toEqual([0, 12]);
  expect(loadedSession()).toMatchObject({ computeUnit: "hybrid" });
  expect(sessionMatches(model)).toBe(true);
  await saveLlamaCompute("m", "cpu");
  noteLlamaCompute("m", "cpu");
  expect(sessionMatches(model)).toBe(false);
  await load();
  expect(loadedSession()).toMatchObject({ computeUnit: "cpu" });
});

it("wrong results: nothing stays loaded, the user is asked, and it is not tried again by itself", async () => {
  mockWrong = 7;
  await saveLlamaCompute("m", "gpu");
  const error = await caught(load());
  expect(error.message).toContain("33 of 40");
  expect(classifyAttemptFailure(error).kind).toBe("policy-guard-refused");
  expect(isLoaded()).toBe(false);
  expect(mockAlive).toBe(0);
  expect(buttons().map((b) => b.text)).toEqual(["Not now", "Use anyway", "CPU only"]);
  mockOpened.length = 0;
  await caught(load());
  expect(mockOpened).toEqual([]);
  // The user picks another one: it is saved and loaded, and nothing before that.
  expect(mockActivate).not.toHaveBeenCalled();
  buttons()[2].onPress();
  await new Promise((r) => setTimeout(r, 0));
  expect(mockConfig["llama_compute:m"]).toBe("cpu");
  expect(mockActivate).toHaveBeenCalledWith("m");
  // Choosing the GPU again is a new try.
  mockWrong = 6;
  await saveLlamaCompute("m", "gpu");
  await load();
  expect(loadedSession()).toMatchObject({ computeUnit: "gpu" });
});

it("after a start that ended the app, the next start does not try it again", async () => {
  await saveLlamaCompute("m", "gpu");
  mockConfig["llama_compute_starting:m"] = "gpu";
  expect((await caught(load())).message).toContain("ended while this mode was starting");
  expect((await caught(load())).message).toContain("The app or its engine ended");
  expect(mockOpened).toEqual([]);
  await saveLlamaCompute("m", "gpu");
  await load();
  expect(mockConfig["llama_compute_starting:m"]).toBe("");
});

it("the mark is there while it starts, and gone after an ordinary error", async () => {
  await saveLlamaCompute("m", "gpu");
  mockInitError = "Failed to load model";
  let during: string | undefined;
  mockLoggingOn.mockImplementation(async () => { during ??= mockConfig["llama_compute_starting:m"]; });
  expect((await caught(load())).message).toContain("Failed to load model");
  mockLoggingOn.mockImplementation(async () => {});
  expect(during).toBe("gpu");
  expect(mockConfig["llama_compute_starting:m"]).toBe("");
  expect(isLoaded()).toBe(false);
});

it.each([
  ["no graphics part for this phone", () => { mockGpu = false; }, "does not support this phone"],
  ["nothing on the GPU", () => { mockGpuMib = "0.00"; }, "no part of it was on the GPU"],
])("%s: said, and not run on the CPU instead", async (_name, set, message) => {
  await saveLlamaCompute("m", "gpu");
  set();
  expect((await caught(load())).message).toContain(message);
  expect(isLoaded()).toBe(false);
  expect(Alert.alert).toHaveBeenCalledTimes(1);
});

it("a quantization without GPU code runs when the user wants it", async () => {
  mockFacts = { layers: 36, fileType: 17, expert: false };
  await saveLlamaCompute("m", "gpu");
  await load();
  expect(loadedSession()).toMatchObject({ computeUnit: "gpu" });
});

it("wrong results can be used anyway: no other check, and the answers say so", async () => {
  mockWrong = 7;
  await saveLlamaCompute("m", "gpu");
  await caught(load());
  buttons()[1].onPress();
  await new Promise((r) => setTimeout(r, 0));
  expect(mockActivate).toHaveBeenCalledWith("m");
  mockOpened.length = 0;
  await load();
  expect(layers()).toEqual([999]);
  await generate([{ role: "user", content: "Hi" }], { purpose: "foreground" } as never);
  expect(getLastRun()?.computeLabel).toBe("GPU, not checked");
  // The same choice again keeps it; "Check again" does not.
  await saveLlamaCompute("m", "gpu");
  expect((await loadChecks("m")).gpu?.accepted).toBe(true);
  await forgetLlamaCheck("m", "gpu");
  mockWrong = 0;
  await unloadModel();
  await load();
  await generate([{ role: "user", content: "Hi" }], { purpose: "foreground" } as never);
  expect(getLastRun()?.computeLabel).toBe("GPU");
});

it("a fallback or a conversation's own model stays on the CPU it names", async () => {
  await saveLlamaCompute("m", "gpu");
  await load({ computeUnit: "cpu" });
  expect(layers()).toEqual([0]);
  await load();
  expect(loadedSession()).toMatchObject({ computeUnit: "gpu" });
});

it("a fallback or a conversation's own model can name the GPU, and the saved choice stays", async () => {
  await load({ computeUnit: "gpu" });
  expect(loadedSession()).toMatchObject({ computeUnit: "gpu" });
  expect(sessionMatches(model)).toBe(false);
  await load({ computeUnit: "hybrid" });
  expect(loadedSession()).toMatchObject({ computeUnit: "hybrid" });
  expect(mockConfig["llama_compute:m"]).toBeUndefined();
  await load();
  expect(loadedSession()).toMatchObject({ computeUnit: "cpu" });
  expect(mockMost).toBe(1);
});

it("a GPU that fails for a named load asks nothing: the list goes on", async () => {
  mockWrong = 7;
  const error = await caught(load({ computeUnit: "gpu" }));
  expect(classifyAttemptFailure(error).kind).toBe("compute-unavailable");
  expect([isLoaded(), mockAlive]).toEqual([false, 0]);
  expect(Alert.alert).not.toHaveBeenCalled();
});

it("the default from the settings applies where it can, and the own choice comes first", async () => {
  mockConfig.compute_default = "gpu_cpu";
  await load();
  expect(layers()).toEqual([0, 18]);
  mockFacts = { layers: 36, fileType: 17, expert: false };
  await unloadModel();
  mockOpened.length = 0;
  await load();
  expect(layers()).toEqual([0]);
  expect(Alert.alert).not.toHaveBeenCalled();
});

describe("a phone whose graphics chip only the Vulkan engine can use", () => {
  beforeEach(async () => {
    mockGpu = false;
    mockVulkan = ["  Vulkan0: Mali-G715 (7500 MiB, 7000 MiB free)"];
    await saveLlamaCompute("m", "gpu_layers:12");
  });

  it("compares with llama.rn's CPU, runs there and names the engine", async () => {
    await load();
    expect(layers()).toEqual([0]);
    expect(mockVulkanOpened).toHaveBeenCalledWith(expect.objectContaining({ device: "Vulkan0", gpuLayers: 12, contextSize: 2048 }));
    expect((await loadChecks("m"))["gpu_layers:12"]).toMatchObject({ verdict: "passed" });
    const run = (await generate([{ role: "user", content: "Hi" }], { purpose: "foreground" })).run!;
    expect(run).toMatchObject({ backendLabel: "llama.cpp (Vulkan)", historyTrimmed: true });
    await unloadModel();
    await loadModel(PATH, { backendModel: model, contextSize: 2048, computeUnit: "cpu" });
    expect((await generate([{ role: "user", content: "Hi" }], { purpose: "foreground" })).run!.backendLabel).toBe("llama.cpp");
  });

  it("does not start a mode again that ended the engine, until the user chooses it anew", async () => {
    mockVulkanEnds = true;
    await caught(load());
    buttons()[0].onPress();
    expect((await loadChecks("m"))["gpu_layers:12"]).toMatchObject({ verdict: "ended" });
    expect((await caught(load())).message).toContain("not tried again");
    buttons()[0].onPress();
    expect(mockVulkanOpened).toHaveBeenCalledTimes(1);
    mockVulkanEnds = false;
    await saveLlamaCompute("m", "gpu_layers:12");
    await load();
    expect(isLoaded()).toBe(true);
  });
});
