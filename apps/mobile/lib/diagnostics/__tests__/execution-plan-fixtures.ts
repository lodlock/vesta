import type { InstalledModel } from "../../models/types";
import type { DeviceCaps } from "../../models/device-caps";
import type { ExecutionPlanRuntimeState } from "../execution-plan-snapshot";
import type { ComputeEvidence } from "../../models/compute-evidence";
import { installationIdentity } from "../../models/installation-identity";

export function model(id: string, over: Partial<InstalledModel> = {}): InstalledModel {
  return { id, displayName: "Qwen3-4B-Instruct-2507", hfRepo: null, hfFile: null,
    filePath: `/models/${id}.gguf`, quant: "Q4_0", sizeBytes: 2_500_000_000,
    minRamMb: 4096, chatTemplate: null, contextSize: 4096, role: "primary", state: "ready",
    resumeToken: null, sha256: null, trust: "unverified", backend: "llama_cpp", artifact: "gguf",
    targetSoc: null, runtimeVersion: null, runtimeModelName: null, tokenizerPath: null,
    bundleFiles: [], chipsetOverride: false, thinking: null, thinkingPreference: null, isActive: false, createdAt: 1, ...over };
}
export const device: DeviceCaps = { evidenceDeviceKey: "device-a", freeBytes: 500e9, totalRamMb: 16384, deviceName: "OnePlus 15", soc: "SM8850" };
export const environment = { deviceKey: "device-a", deviceName: "OnePlus 15", soc: "SM8850",
  runtimeVersion: "2.45", runtimePluginVersion: "llama-test-build-1" };
export function evidence(model: InstalledModel, computeUnit: ComputeEvidence["computeUnit"] = "npu",
  over: Partial<ComputeEvidence> = {}): ComputeEvidence {
  return { ...environment, modelId: model.id, installationKey: installationIdentity(model)!,
    backend: "geniex_llama_cpp", computeUnit, runtime: "geniex/llama_cpp", successAt: 1791100000000,
    source: "successful-generation", contextSize: 4096, generatedTokens: 3, deviceLines: "",
    binding: ({ npu: "pinned-HTP0", gpu: "requested-GPUOpenCL", hybrid: "hybrid-scheduler", cpu: "cpu-zero-offload" } as const)[computeUnit], ...over };
}
export function runtime(): ExecutionPlanRuntimeState {
  return { geniexVersions: { ...environment },
    // What the production reader also supplies: the native module's own answer
    // beside the store's cached one.
    nativeNpu: { inBuild: true, probed: true },
    npu: { inBuild: true, probed: true, available: true, reason: null,
    soc: "SM8850", canonicalSoc: "SM8850", runtimeVersion: "2.45", chipsets: [], runtimeChipset: null },
    backends: [
      { id: "llama_cpp", displayName: "llama.cpp", available: true, loaded: false, unavailableReason: null, details: {} },
      { id: "geniex_llama_cpp", displayName: "GenieX llama.cpp", available: true, loaded: false,
        unavailableReason: null, details: { pendingComputeUnit: "npu", computeAttested: false } },
    ], runtimeFault: null, activating: null, unloading: false, activationErrors: {} };
}
export function installed(): InstalledModel[] {
  return [model("cpu"), model("small", { displayName: "Qwen3-1.7B", minRamMb: 2048 }),
    model("geniex", { backend: "geniex_llama_cpp", runtimeModelName: "local/Qwen3-4B-Instruct-2507" }),
    model("generic", { isActive: true, backend: "qualcomm_npu", artifact: "qairt_context",
      targetSoc: "SM8850", runtimeModelName: "qualcomm/Qwen3-4B-Instruct-2507", quant: "w4a16" }),
    model("galaxy", { displayName: "Qwen3-4B-Instruct-2507 (SM8850-AD) (NPU, chipset override)",
      backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850-AD", quant: "w4a16",
      runtimeModelName: "imported/qwen3-4b-instruct-2507-w4a16-sm8850-ad", chipsetOverride: true }),
    model("error", { state: "error" })];
}
