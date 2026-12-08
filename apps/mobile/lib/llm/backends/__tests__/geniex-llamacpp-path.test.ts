// G22-M1: the GenieX llama.cpp lane loading an INSTALLED GGUF by path.
//
// What is pinned:
//   • only a declared path registration is claimed; an undeclared GGUF stays llama.rn's;
//   • the native call carries `modelPath` and no `modelName`, and the manager row
//     still carries `modelName` and no `modelPath`;
//   • a compute mode the declared quantization does not support is refused BEFORE
//     the runtime is called — never substituted;
//   • a path registration with no chosen mode is refused, not loaded on the global default;
//   • a runtime that does not echo `registry-path` is refused and its session released;
//   • the session label is what the runtime echoed.

const mockLoadLlamaCpp = jest.fn(async (config: { computeUnit?: string; modelPath?: string }) => ({
  version: "0.4.0",
  llamaCppVersion: "b6000",
  computeUnit: config?.computeUnit ?? "hybrid",
  runtimeId: "llama_cpp",
  soc: "SM8850",
  manifestRuntimeId: config.modelPath ? null : "llama_cpp",
  loadSource: config.modelPath ? "registry-path" : "manager",
  modelPath: config.modelPath?.replace("file://", "") ?? "/x",
  contextSize: 4096,
  deviceSelection: { lines: [], scopedToThisLoad: true, sawNoValidDevices: false },
}));
const mockUnload = jest.fn(async () =>
  (require("../../__tests__/teardown-fixtures") as typeof import("../../__tests__/teardown-fixtures")).releasedTeardown());
jest.mock("../../../storage/compute-evidence-store", () => ({ saveComputeEvidence: jest.fn() }));
jest.mock("../../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuLoadLlamaCpp: (...args: unknown[]) => mockLoadLlamaCpp(...(args as [{ computeUnit?: string }])),
  npuGenerate: jest.fn(),
  npuUnload: () => mockUnload(),
  npuResetSession: jest.fn(async () => {}),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

import { GenieXLlamaCppBackend } from "../geniex-llamacpp-backend";
import { backendModelRef } from "../registry";
import { routeModel } from "../routing";
import { successfulComputeEvidence } from "../geniex-compute-evidence";

const PATH = "file:///data/user/0/com.postcog.lodnarb/files/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf";

const pathRow = (quant: string | null = "Q4_K_M", over: Partial<Parameters<typeof backendModelRef>[0]> = {}) =>
  backendModelRef({
    id: "alt", filePath: PATH, artifact: "gguf", backend: "geniex_llama_cpp", contextSize: 4096,
    displayName: "Qwen3 (GenieX)", quant, runtimeModelName: null, sharedArtifactOf: "orig", ...over,
  });

beforeEach(() => jest.clearAllMocks());

describe("what the lane claims", () => {
  it("claims a declared path registration and routes it as declared", () => {
    expect(new GenieXLlamaCppBackend().supports(pathRow())).toBe(true);
    expect(routeModel(pathRow())).toEqual({ lane: "geniex_llama_cpp", declared: true });
  });

  it("does not claim a declared GenieX GGUF with neither a manager name nor a registration link", () => {
    const malformed = pathRow("Q4_0", { sharedArtifactOf: null });
    expect(new GenieXLlamaCppBackend().refusalFor(malformed)).toMatch(/not registered with the GenieX model manager/);
  });

  it("does not claim an undeclared GGUF with the same path", () => {
    const undeclared = pathRow("Q4_K_M", { backend: undefined });
    expect(new GenieXLlamaCppBackend().supports(undeclared)).toBe(false);
    expect(routeModel(undeclared).lane).toBe("llama_cpp");
    expect(routeModel(pathRow("Q4_K_M", { backend: "llama_cpp" })).lane).toBe("llama_cpp");
  });
});

describe("load", () => {
  it.each(["cpu", "gpu"] as const)("Q4_K_M in %s: loads by path, with no manager name", async (unit) => {
    const backend = new GenieXLlamaCppBackend();
    backend.setModelComputeUnit("alt", unit);
    await backend.load(pathRow());
    expect(mockLoadLlamaCpp).toHaveBeenCalledTimes(1);
    const sent = mockLoadLlamaCpp.mock.calls[0][0] as Record<string, unknown>;
    expect(sent).toEqual({ modelPath: PATH, computeUnit: unit, contextSize: 4096 });
    expect(sent).not.toHaveProperty("modelName");
    expect(backend.getLoadedComputeUnit()).toBe(unit);
    expect(backend.loadedSession?.()).toMatchObject({ modelId: "alt", backend: "geniex_llama_cpp", computeUnit: unit });
  });

  it.each(["npu", "hybrid"] as const)("Q4_K_M in %s: refused before the runtime is called", async (unit) => {
    const backend = new GenieXLlamaCppBackend();
    backend.setModelComputeUnit("alt", unit);
    await expect(backend.load(pathRow())).rejects.toThrow(/no Hexagon \(HTP\) kernels/);
    expect(mockLoadLlamaCpp).not.toHaveBeenCalled();
    expect(backend.isLoaded()).toBe(false);
  });

  it.each(["npu", "hybrid", "gpu", "cpu"] as const)("Q4_0 in %s: loads", async (unit) => {
    const backend = new GenieXLlamaCppBackend();
    backend.setModelComputeUnit("alt", unit);
    await backend.load(pathRow("Q4_0"));
    expect(mockLoadLlamaCpp.mock.calls[0][0]).toMatchObject({ modelPath: PATH, computeUnit: unit });
  });

  it("refuses a path registration with no chosen mode, instead of the global default", async () => {
    const backend = new GenieXLlamaCppBackend();
    backend.setComputeUnit("hybrid");
    await expect(backend.load(pathRow("Q4_0"))).rejects.toThrow(/no compute mode has been chosen/);
    expect(mockLoadLlamaCpp).not.toHaveBeenCalled();
  });

  it("keeps the manager-imported row on the name path, with the global default as before", async () => {
    const backend = new GenieXLlamaCppBackend();
    await backend.load(pathRow("Q4_0", { runtimeModelName: "local/x", id: "managed" }));
    const sent = mockLoadLlamaCpp.mock.calls[0][0] as Record<string, unknown>;
    expect(sent).toEqual({ modelName: "local/x", computeUnit: "hybrid", contextSize: 4096 });
  });

  it("refuses, and releases, a session the runtime did not confirm as a path load", async () => {
    mockLoadLlamaCpp.mockImplementationOnce(async (c) => ({
      version: "0.4.0", computeUnit: c.computeUnit ?? "cpu", runtimeId: "llama_cpp", soc: "SM8850",
      manifestRuntimeId: null, contextSize: 4096,
    }) as never);
    const backend = new GenieXLlamaCppBackend();
    backend.setModelComputeUnit("alt", "cpu");
    await expect(backend.load(pathRow())).rejects.toThrow(/did not confirm a path load/);
    expect(mockUnload).toHaveBeenCalledTimes(1);
    expect(backend.isLoaded()).toBe(false);
  });
});

describe("compute evidence for a path load", () => {
  const device = { soc: "SM8850", evidenceDeviceId: "a", manufacturer: "OnePlus", model: "CPH2747" } as never;
  const result = { text: "hi", generatedTokens: 3 } as never;
  const runtime = (over: object = {}) => ({
    version: "0.4.0", llamaCppVersion: "b6000", computeUnit: "gpu", runtimeId: "llama_cpp", soc: "SM8850",
    manifestRuntimeId: null, loadSource: "registry-path" as const, modelPath: PATH.replace("file://", ""),
    contextSize: 4096, deviceSelection: { lines: [], scopedToThisLoad: true }, ...over,
  });
  const ref = () => ({ ...pathRow(), installationKey: "key" });

  it("does not decline a registry-path load for want of a manifest", () => {
    const attempt = successfulComputeEvidence(ref(), runtime(), "gpu", result, device, 1);
    expect(attempt.declined).toBeNull();
    expect(attempt.evidence).toMatchObject({ modelId: "alt", computeUnit: "gpu", binding: "requested-GPUOpenCL" });
  });

  it("declines a registry-path load reported for a manager row", () => {
    const attempt = successfulComputeEvidence({ ...ref(), runtimeModelName: "local/x" }, runtime(), "gpu", result, device, 1);
    expect(attempt.declined).toMatch(/not a GenieX path registration/);
  });

  it("still requires the llama_cpp manifest for a manager load", () => {
    const attempt = successfulComputeEvidence({ ...ref(), runtimeModelName: "local/x" },
      runtime({ loadSource: "manager", manifestRuntimeId: "qairt" }), "gpu", result, device, 1);
    expect(attempt.declined).toMatch(/manifest declares runtime "qairt"/);
  });
});
