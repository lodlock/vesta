import type { BackendModelRef } from "./types";
import type { NpuRuntimeInfo, NpuRawResult, GenieXComputeUnit } from "../../native/npu";
import { parseComputeEvidence, sameArtifactPath, type ComputeEvidence } from "../../models/compute-evidence";
import { computeDeviceIdentity } from "../../models/compute-device-identity";
import type { NativeDeviceInfo } from "../../native/system-actions";

/**
 * What one successful generation did or did not establish.
 *
 * A reason rather than a bare null, because the two outcomes a caller needs to
 * tell apart are "could not record a confirmation" and "recorded one". Returning
 * null for every refusal made the first invisible: a GPU run generated text,
 * recorded nothing, raised no error, and the profile then showed the pairing as
 * untested with no way to find out which condition had declined it.
 *
 * `declined` names the exact condition and, where it is a comparison, both
 * values. It is diagnostic text, never a confirmation.
 */
export interface ComputeEvidenceAttempt {
  evidence: ComputeEvidence | null;
  declined: string | null;
}

const declined = (reason: string): ComputeEvidenceAttempt => ({ evidence: null, declined: reason });

/** Capture only what the exact successful session reports; no pending selector reads. */
export function successfulComputeEvidence(model: BackendModelRef, runtime: NpuRuntimeInfo | null,
  unit: GenieXComputeUnit | null, result: NpuRawResult, device: NativeDeviceInfo | null,
  successAt: number): ComputeEvidenceAttempt {
  const identity = computeDeviceIdentity(device);
  if (!identity) return declined("This device bridge reported no usable identity (Android ID, manufacturer and model are all required).");
  if (!model.id) return declined("The generation ran from a bare path, not an installed row.");
  if (!model.installationKey) return declined("The caller's row carries incomplete recorded provenance, so no installation identity could be formed.");
  if (!runtime) return declined("The loaded session reported no runtime information.");
  if (!unit) return declined("The loaded session reported no compute mode.");
  if (result.canceled === true) return declined("The generation was cancelled.");
  if (!result.text) return declined("The generation produced no text.");
  // Two ways to establish that the artifact is a llama.cpp model. A manager
  // load has a manifest, which must say llama_cpp. A registry-path load
  // (G22-M1) has no manifest by construction: the row must be the declared
  // path registration and the native side must report that it loaded by path,
  // after its own confinement and GGUF check. Neither substitutes for the other.
  if (runtime.loadSource === "registry-path") {
    if (model.runtimeModelName || model.backend !== "geniex_llama_cpp" || model.artifact !== "gguf") {
      return declined("The session was loaded by path, but this row is not a GenieX path registration.");
    }
  } else if (runtime.manifestRuntimeId !== "llama_cpp") {
    return declined(`The manifest declares runtime "${runtime.manifestRuntimeId ?? "none"}", not llama_cpp.`);
  }
  if (runtime.runtimeId !== "llama_cpp") return declined(`The session was created on runtime "${runtime.runtimeId ?? "none"}", not llama_cpp.`);
  if (runtime.computeUnit !== unit) return declined(`The runtime echoed compute mode "${runtime.computeUnit ?? "none"}" for a session loaded as "${unit}".`);
  // Scheme-insensitive, because the two sides store the same path by two
  // conventions ON PURPOSE and this is the one place they met. LODNARB records
  // the GenieX manager's path as a `file://` URI (expo-file-system addresses
  // files by URI), and the native side hands back the same path with the scheme
  // stripped (it uses it on the filesystem). A raw `!==` was therefore true for
  // EVERY GenieX-managed GGUF, which declined every successful HTP, GPU, CPU
  // and hybrid generation silently. Nothing else is normalized: no basename
  // match, no case folding, no link resolution. See sameArtifactPath.
  if (!sameArtifactPath(runtime.modelPath, model.filePath)) {
    return declined(`The session was created over "${runtime.modelPath ?? "none"}" but this row records "${model.filePath}".`);
  }
  if (runtime.soc !== device?.soc) return declined(`The runtime reports SoC "${runtime.soc ?? "none"}" and the device bridge reports "${device?.soc ?? "none"}".`);
  if (runtime.deviceSelection?.sawNoValidDevices === true) {
    return declined("The load reported no valid devices for the requested compute mode.");
  }
  // Pinned NPU is the one mode whose binding GenieX states explicitly, so it is
  // the one mode that must show the sentence rather than be taken on trust.
  if (unit === "npu" && (runtime.deviceSelection?.scopedToThisLoad !== true ||
      runtime.deviceSelection.sawHtpDevice !== true)) {
    return declined("Pinned HTP needs a scoped HTP0 binding line from this load; none was captured.");
  }
  const evidence = parseComputeEvidence({ ...identity, modelId: model.id, installationKey: model.installationKey,
    backend: "geniex_llama_cpp", computeUnit: unit, soc: runtime.soc, runtime: "geniex/llama_cpp",
    runtimeVersion: runtime.version, runtimePluginVersion: runtime.llamaCppVersion,
    successAt, source: "successful-generation", contextSize: runtime.contextSize ?? model.contextSize,
    generatedTokens: result.generatedTokens,
    binding: { npu: "pinned-HTP0", gpu: "requested-GPUOpenCL", hybrid: "hybrid-scheduler", cpu: "cpu-zero-offload" }[unit],
    deviceLines: runtime.deviceSelection?.lines?.join("\n") ?? "" });
  if (evidence) return { evidence, declined: null };
  // The remaining refusal is a scope that cannot be compared later. A recorded
  // row whose runtime version is unknown could never be confirmed OR refuted
  // against a future launch: exact version equality is what keeps confirmation
  // from being inherited across a runtime upgrade, and a row with a hole in it
  // either matches nothing forever or has to be matched loosely. So it is
  // declined rather than stored, and the missing field is named instead.
  const missing = [
    !runtime.version && "QAIRT plugin version",
    !runtime.llamaCppVersion && "llama_cpp plugin version",
    !runtime.soc && "SoC",
    !(runtime.contextSize ?? model.contextSize) && "context size",
    !result.generatedTokens && "positive generated-token count",
  ].filter(Boolean);
  return declined(missing.length
    ? `The run is successful but its scope is incomplete: the runtime reported no ${missing.join(", no ")}. A row with an unreadable scope field could never be confirmed or refuted later, so nothing was recorded.`
    : "The observation did not form a complete, well-shaped scope.");
}
