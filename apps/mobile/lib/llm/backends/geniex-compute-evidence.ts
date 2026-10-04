import type { BackendModelRef } from "./types";
import type { NpuRuntimeInfo, NpuRawResult, GenieXComputeUnit } from "../../native/npu";
import { parseComputeEvidence, type ComputeEvidence } from "../../models/compute-evidence";
import { computeDeviceIdentity } from "../../models/compute-device-identity";
import type { NativeDeviceInfo } from "../../native/system-actions";

/** Capture only what the exact successful session reports; no pending selector reads. */
export function successfulComputeEvidence(model: BackendModelRef, runtime: NpuRuntimeInfo | null,
  unit: GenieXComputeUnit | null, result: NpuRawResult, device: NativeDeviceInfo | null,
  successAt: number): ComputeEvidence | null {
  const identity = computeDeviceIdentity(device);
  if (!identity || !model.id || !model.installationKey || !runtime || !unit ||
      result.canceled === true || !result.text || runtime.manifestRuntimeId !== "llama_cpp" ||
      runtime.runtimeId !== "llama_cpp" || runtime.computeUnit !== unit ||
      runtime.modelPath !== model.filePath || runtime.soc !== device?.soc ||
      runtime.deviceSelection?.sawNoValidDevices === true) return null;
  if (unit === "npu" && (runtime.deviceSelection?.scopedToThisLoad !== true ||
      runtime.deviceSelection.sawHtpDevice !== true)) return null;
  return parseComputeEvidence({ ...identity, modelId: model.id, installationKey: model.installationKey,
    backend: "geniex_llama_cpp", computeUnit: unit, soc: runtime.soc, runtime: "geniex/llama_cpp",
    runtimeVersion: runtime.version, runtimePluginVersion: runtime.llamaCppVersion,
    successAt, source: "successful-generation", contextSize: runtime.contextSize ?? model.contextSize,
    generatedTokens: result.generatedTokens,
    binding: { npu: "pinned-HTP0", gpu: "requested-GPUOpenCL", hybrid: "hybrid-scheduler", cpu: "cpu-zero-offload" }[unit],
    deviceLines: runtime.deviceSelection?.lines?.join("\n") ?? "" });
}
