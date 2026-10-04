// Shared identity rules for successful sessions and durable local observations.
// No ranking, execution, storage or inference by model name.
import { installationIdentity } from "./installation-identity";
import type { InstalledModel } from "./types";
import type { GenieXComputeUnit } from "../native/npu";

export interface ComputeEnvironment {
  deviceKey: string;
  deviceName: string;
  soc: string;
  /** Legacy bridge version (QAIRT); retained as an additional drift boundary. */
  runtimeVersion: string;
  /** Actual llama_cpp plugin version, independently reported by GenieX. */
  runtimePluginVersion: string;
}
export interface ComputeEvidence extends ComputeEnvironment {
  modelId: string;
  installationKey: string;
  backend: "geniex_llama_cpp";
  computeUnit: GenieXComputeUnit;
  runtime: "geniex/llama_cpp";
  successAt: number;
  source: "successful-generation";
  binding: "pinned-HTP0" | "requested-GPUOpenCL" | "hybrid-scheduler" | "cpu-zero-offload";
  contextSize: number;
  generatedTokens: number;
  deviceLines: string;
}

export function knownScopeValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 &&
    !["unknown", "n/a"].includes(value.toLowerCase());
}

export function validEnvironment(env: ComputeEnvironment | undefined): env is ComputeEnvironment {
  return !!env && [env.deviceKey, env.deviceName, env.soc, env.runtimeVersion,
    env.runtimePluginVersion].every(knownScopeValue);
}

/** Versioned composite key, never a confidence label. Exact version equality. */
export function computeEvidenceKey(e: ComputeEvidence): string {
  return JSON.stringify([1, e.modelId, e.installationKey, e.backend, e.computeUnit,
    e.deviceKey, e.deviceName, e.soc, e.runtime, e.runtimeVersion, e.runtimePluginVersion]);
}

export function matchingComputeEvidence(e: ComputeEvidence, model: InstalledModel,
  unit: GenieXComputeUnit, env: ComputeEnvironment | undefined): boolean {
  return computeEvidenceMismatches(e, model, unit, env).length === 0;
}

export function computeEvidenceMismatches(e: ComputeEvidence, model: InstalledModel | undefined,
  unit: GenieXComputeUnit, env: ComputeEnvironment | undefined): string[] {
  const reasons: string[] = [];
  if (!model || e.modelId !== model.id) reasons.push("Exact installed model ID is absent or different");
  else {
    if (e.backend !== model.backend) reasons.push("Backend changed");
    if (e.installationKey !== installationIdentity(model)) reasons.push("Recorded installation/artifact provenance changed or is incomplete");
  }
  if (e.computeUnit !== unit) reasons.push("Compute mode differs");
  if (e.runtime !== "geniex/llama_cpp") reasons.push("Runtime differs");
  if (!validEnvironment(env)) reasons.push("Current device/runtime scope is incomplete or inconsistent");
  else {
    if (e.deviceKey !== env.deviceKey) reasons.push("Local device identity differs");
    if (e.deviceName !== env.deviceName) reasons.push("Device manufacturer/model differs");
    if (e.soc !== env.soc) reasons.push("Device SoC differs");
    if (e.runtimeVersion !== env.runtimeVersion) reasons.push("Reported runtime version differs");
    if (e.runtimePluginVersion !== env.runtimePluginVersion) reasons.push("llama_cpp plugin version differs");
  }
  return reasons;
}

/** Decline malformed/unknown observations, including older incomplete scopes. */
export function parseComputeEvidence(value: unknown): ComputeEvidence | null {
  if (!value || typeof value !== "object") return null;
  const e = value as ComputeEvidence;
  const bindings = { npu: "pinned-HTP0", gpu: "requested-GPUOpenCL",
    hybrid: "hybrid-scheduler", cpu: "cpu-zero-offload" };
  return validEnvironment(e) && knownScopeValue(e.modelId) && knownScopeValue(e.installationKey) &&
    e.backend === "geniex_llama_cpp" && e.runtime === "geniex/llama_cpp" &&
    Object.prototype.hasOwnProperty.call(bindings, e.computeUnit) && bindings[e.computeUnit] === e.binding &&
    e.source === "successful-generation" && Number.isSafeInteger(e.successAt) && e.successAt > 0 && e.successAt <= 8.64e15 &&
    Number.isInteger(e.contextSize) && e.contextSize > 0 && Number.isInteger(e.generatedTokens) &&
    e.generatedTokens > 0 && typeof e.deviceLines === "string" ? { ...e } : null;
}
