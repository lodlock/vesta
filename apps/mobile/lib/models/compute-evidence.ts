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

/**
 * The same scope as it can actually be OBSERVED right now, where a field
 * nothing has been able to read yet is null instead of absent.
 *
 * Distinct from {@link ComputeEnvironment}, which is what a RECORDED success
 * carries and where every field is known by construction. The distinction is
 * load-bearing: "known and different" and "not readable yet" are different
 * answers, and collapsing them is what turned an exact historical success into
 * an unavailable lane on a cold start. Both GenieX plugin versions are
 * unreadable until the one-time native runtime probe has run, so an all-or-
 * nothing environment check reads an unasked question as a scope mismatch.
 */
export interface ObservedComputeEnvironment {
  deviceKey: string | null;
  deviceName: string | null;
  soc: string | null;
  runtimeVersion: string | null;
  runtimePluginVersion: string | null;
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

/**
 * What a recorded success means against the scope observable right now.
 *
 *   confirmed — every field is known and every field agrees.
 *   pending   — nothing disagrees, and at least one field cannot be read yet.
 *               Historical confirmation awaiting runtime validation. NOT a
 *               current confirmation, and never admission on its own.
 *   mismatch  — a field that IS known differs. Confirmation is never inherited
 *               across one, and an unknown field elsewhere does not soften it.
 */
export type ComputeScopeStatus = "confirmed" | "pending" | "mismatch";
export interface ComputeScopeComparison {
  status: ComputeScopeStatus;
  /** Known now and different. Each entry names the field. */
  mismatches: string[];
  /** Not observable yet. Evidence of neither agreement nor difference. */
  pending: string[];
}

/**
 * Whether a path the RUNTIME reported and a path a ROW recorded name the same
 * file, across the one scheme difference the two sides legitimately have.
 *
 * LODNARB records the GenieX manager's model path as a `file://` URI, because
 * expo-file-system addresses files by URI and a bare path reads as a missing
 * file to `getInfoAsync()`. The native side hands the same path back with the
 * scheme stripped, because it uses it on the filesystem (`LodnarbNpuModule`'s
 * own `stripScheme`). Both conventions are deliberate; comparing them with
 * `===` is not, and it was true for every GenieX-managed GGUF.
 *
 * Only a leading `file://` is removed, matching the native side exactly.
 * Nothing else is normalized - no basename comparison, no case folding, no
 * link or `..` resolution - because this comparison is the attestation that
 * the session was created over THIS row's artifact, and every relaxation
 * beyond the scheme would weaken that into a resemblance.
 */
export function sameArtifactPath(a: string | null | undefined, b: string | null | undefined): boolean {
  const bare = (value: string | null | undefined) =>
    typeof value === "string" && value.length > 0
      ? (value.startsWith("file://") ? value.slice("file://".length) : value)
      : null;
  const left = bare(a);
  return left !== null && left === bare(b);
}

export function knownScopeValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 &&
    !["unknown", "n/a"].includes(value.toLowerCase());
}

/** A RECORDED scope: complete by construction, so every field must be known. */
export function validEnvironment(env: ComputeEnvironment | undefined): env is ComputeEnvironment {
  return !!env && [env.deviceKey, env.deviceName, env.soc, env.runtimeVersion,
    env.runtimePluginVersion].every(knownScopeValue);
}

/** Versioned composite key, never a confidence label. Exact version equality. */
export function computeEvidenceKey(e: ComputeEvidence): string {
  return JSON.stringify([1, e.modelId, e.installationKey, e.backend, e.computeUnit,
    e.deviceKey, e.deviceName, e.soc, e.runtime, e.runtimeVersion, e.runtimePluginVersion]);
}

/** Field order is also the diagnostics order; the labels name the source, not the column. */
const SCOPE_FIELDS: readonly [keyof ObservedComputeEnvironment, string][] = [
  ["deviceKey", "Local device identity"],
  ["deviceName", "Device manufacturer/model"],
  ["soc", "Device SoC"],
  ["runtimeVersion", "Reported runtime version (QAIRT plugin)"],
  ["runtimePluginVersion", "llama_cpp plugin version"],
];

/**
 * One comparison, three answers. Registry-derived fields can only match or
 * differ — they are read from the same database as the row itself — so they are
 * never pending. Only the device/runtime scope has fields that become readable
 * at different times, and they are compared one at a time.
 */
export function compareComputeEvidence(e: ComputeEvidence, model: InstalledModel | undefined,
  unit: GenieXComputeUnit, env: ObservedComputeEnvironment | undefined): ComputeScopeComparison {
  const mismatches: string[] = [];
  const pending: string[] = [];
  if (!model || e.modelId !== model.id) mismatches.push("Exact installed model ID is absent or different");
  else {
    if (e.backend !== model.backend) mismatches.push("Backend changed");
    if (e.installationKey !== installationIdentity(model)) mismatches.push("Recorded installation/artifact provenance changed or is incomplete");
  }
  if (e.computeUnit !== unit) mismatches.push("Compute mode differs");
  if (e.runtime !== "geniex/llama_cpp") mismatches.push("Runtime differs");
  for (const [field, label] of SCOPE_FIELDS) {
    const observed = env?.[field];
    if (!knownScopeValue(observed)) pending.push(`${label} is not observable yet`);
    else if (observed !== e[field]) mismatches.push(`${label} differs`);
  }
  return { status: mismatches.length ? "mismatch" : pending.length ? "pending" : "confirmed",
    mismatches, pending };
}

/** Current confirmation: exact scope, every field known. Unchanged semantics. */
export function matchingComputeEvidence(e: ComputeEvidence, model: InstalledModel,
  unit: GenieXComputeUnit, env: ObservedComputeEnvironment | undefined): boolean {
  return compareComputeEvidence(e, model, unit, env).status === "confirmed";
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
