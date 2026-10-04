// Read-only adapter. Never refresh the model store, prepare a backend, or load a model.
import { listInstalledForDiagnostics } from "../models/model-registry";
import { getDeviceCaps, type DeviceCaps } from "../models/device-caps";
import type { NpuReadiness } from "../models/npu-ready";
import { backendDiagnostics } from "../llm/backends/registry";
import type { BackendDiagnostics } from "../llm/backends/types";
import { useModelStore } from "../store/model-store";
import {
  planModelExecution, type PlannerInput, type ExecutionPlan, type ComputeCapability,
} from "../models/execution-planner";
import type { InstalledModel } from "../models/types";
import { installationIdentity } from "../models/installation-identity";
import { matchingComputeEvidence, computeEvidenceMismatches, parseComputeEvidence, validEnvironment,
  type ComputeEvidence, type ComputeEnvironment } from "../models/compute-evidence";
import { listComputeEvidenceForDiagnostics } from "../storage/compute-evidence-store";
import { npuRuntimeInfo } from "../native/npu";

export interface ExecutionPlanRuntimeState {
  /** Cached existing probe only; never initiate a probe from this reader. */
  geniexVersions?: { runtimeVersion: string | null; runtimePluginVersion: string | null; soc: string | null };
  npu: NpuReadiness;
  backends: BackendDiagnostics[];
  runtimeFault: string | null;
  activating: string | null;
  unloading: boolean;
  activationErrors: Record<string, string>;
}

/** Narrow read ports also make the side-effect boundary testable. */
export interface ExecutionPlanReaders {
  evidence?: () => Promise<ComputeEvidence[] | null>;
  installed: () => Promise<InstalledModel[] | null>;
  device: () => Promise<DeviceCaps>;
  runtime: () => ExecutionPlanRuntimeState;
}

export interface ModelExecutionSnapshot {
  computeEvidence?: { evidence: ComputeEvidence; current: boolean; origin: "durable" | "session"; mismatches: string[] }[];
  requested: { modelId: string; displayName: string; source: "active" | "selected" } | null;
  input: PlannerInput | null;
  plan: ExecutionPlan | null;
  device: DeviceCaps | null;
  runtime: ExecutionPlanRuntimeState;
  /** A failed read is distinct from a device with zero installed models. */
  unavailableReason: string | null;
  evidenceNotes: string[];
}

const defaults: ExecutionPlanReaders = {
  evidence: listComputeEvidenceForDiagnostics,
  installed: listInstalledForDiagnostics,
  device: getDeviceCaps,
  runtime: () => {
    const state = useModelStore.getState();
    const cached = npuRuntimeInfo();
    return { geniexVersions: { runtimeVersion: cached?.version ?? null,
      runtimePluginVersion: cached?.llamaCppVersion ?? null, soc: cached?.soc ?? null },
      npu: state.npu, backends: backendDiagnostics(), runtimeFault: state.runtimeFault,
      activating: state.activating, unloading: state.unloading, activationErrors: state.activationErrors };
  },
};

function codepoint(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

/** Current loaded binding is evidence only for that exact manager key + path + unit. */
function computeEvidence(installed: InstalledModel[], backends: BackendDiagnostics[],
  successes: ComputeEvidence[], env: ComputeEnvironment | undefined): ComputeCapability[] {
  const backend = backends.find((b) => b.id === "geniex_llama_cpp");
  const d = backend?.details;
  return installed.filter((m) => m.backend === "geniex_llama_cpp").flatMap((model) => {
    const matches = backend?.available && backend.loaded && d?.runtimeModelName === model.runtimeModelName &&
      !!model.runtimeModelName && d?.modelPath === model.filePath && d?.manifestRuntime === "llama_cpp" &&
      (!d.installationKey || d.installationKey === installationIdentity(model));
    return (["npu", "gpu", "cpu"] as const).map((computeUnit): ComputeCapability => {
      if (matches && d?.requestedComputeUnit === computeUnit &&
          d.deviceEvidenceScoped === true && d.sawNoValidDevices === true) {
        return { modelId: model.id, computeUnit, status: "unavailable",
          reason: "Current exact GenieX load reported no valid devices for this pinned compute unit." };
      }
      const execution = successes.find((e) => matchingComputeEvidence(e, model, computeUnit, env));
      if (execution) {
        return { modelId: model.id, computeUnit, status: "available", execution,
          reason: `Successful generation (${execution.source}) at ${new Date(execution.successAt).toISOString()}; exact installation, device and runtime scope; ${execution.binding}. Per-operation placement is not attested.` };
      }
      if (matches && computeUnit === "npu" && d?.requestedComputeUnit === "npu" &&
          d.deviceEvidenceScoped === true && d.sawHtpDevice === true && d.sawNoValidDevices === false) {
        return { modelId: model.id, computeUnit, status: "available",
          reason: "Current matching GenieX load: scoped HTP0 binding with pinned npu; configuration evidence, compute not attested." };
      }
      if (matches && computeUnit === "cpu" && d?.requestedComputeUnit === "cpu") {
        return { modelId: model.id, computeUnit, status: "available",
          reason: "Current matching GenieX session loaded with pinned cpu; no claim about another model or unit." };
      }
      return { modelId: model.id, computeUnit, status: "unknown",
        reason: `No per-model ${computeUnit === "npu" ? "HTP" : computeUnit.toUpperCase()} support evidence. Runtime readiness, pending compute and hybrid/session labels alone are insufficient.` };
    });
  });
}

/**
 * Gather existing local facts, then call the synchronous pure planner once.
 * Does not start probes, initialise SQLite, restore compute settings, stat model
 * files, verify integrity, repair rows, download, activate, load or execute.
 * Diagnostics already establishes readiness; an unestablished snapshot stays unknown.
 */
export async function gatherModelExecutionSnapshot(
  readers: ExecutionPlanReaders = defaults,
): Promise<ModelExecutionSnapshot> {
  const [rows, caps, stored] = await Promise.allSettled([readers.installed(), readers.device(),
    readers.evidence ? readers.evidence() : Promise.resolve([])]);
  const observed = readers.runtime();
  const runtime: ExecutionPlanRuntimeState = {
    ...observed,
    ...(observed.geniexVersions ? { geniexVersions: { ...observed.geniexVersions } } : {}),
    npu: { ...observed.npu, chipsets: observed.npu.chipsets?.map((c) => ({ ...c, aliases: [...c.aliases] })) },
    backends: observed.backends.map((b) => ({ ...b, details: { ...b.details } })).sort((a, b) => codepoint(a.id, b.id)),
    activationErrors: Object.fromEntries(Object.entries(observed.activationErrors).sort(([a], [b]) => codepoint(a, b))),
  };
  const device = caps.status === "fulfilled" ? { ...caps.value } : null;
  const evidenceNotes = [
    "QAIRT/NPU candidates predict existing compatibility admission; load success and compute are not attested.",
    "GenieX exact successful session and local durable evidence share installation/device/SoC/runtime/mode scope. GPU evidence observes a successful requested GPUOpenCL session; hybrid has no fallback lane. Per-operation placement is not attested. Untested structurally plausible choices remain experimental.",
    "Practicality uses installed minRamMb and DeviceCaps.totalRamMb. No measured backend latency/size budgets are available; none are invented.",
    "Model files and integrity are not rechecked. Recorded row state/trust and activation errors are observations, not load guarantees.",
  ];
  if (stored.status === "rejected" || stored.value === null) evidenceNotes.push(
    "Durable compute evidence unavailable; no evidence is written or repaired by this read.");
  if (!device) evidenceNotes.push("DeviceCaps read failed; RAM practicality is unknown.");
  const unavailableReason = rows.status === "rejected" ? "Installed registry read failed; no plan available."
    : rows.value === null ? "Installed registry unavailable: database is not initialized; Diagnostics will not initialize or migrate it." : null;
  if (rows.status === "rejected" || rows.value === null) {
    return { requested: null, input: null, plan: null, device, runtime, unavailableReason, evidenceNotes };
  }

  const installed = rows.value.map((m) => ({ ...m,
    bundleFiles: m.bundleFiles.map((f) => ({ ...f })) })).sort((a, b) => codepoint(a.id, b.id));
  // Same ready predicate as getActiveModel. A selected errored row remains a
  // requested identity, with its existing canActivate refusal, rather than disappearing.
  const active = installed.find((m) => m.isActive && m.state === "ready");
  const selected = active ?? installed.find((m) => m.isActive);
  const requested = selected ? { modelId: selected.id, displayName: selected.displayName,
    source: active ? "active" as const : "selected" as const } : null;
  const llama = runtime.backends.find((b) => b.id === "llama_cpp" || b.id === "llama.cpp");
  const geniex = runtime.backends.find((b) => b.id === "geniex_llama_cpp")?.details;
  const loaded = runtime.backends.find((b) => b.id === "geniex_llama_cpp")?.loaded;
  const environment = { deviceKey: device?.evidenceDeviceKey, deviceName: device?.deviceName,
    soc: loaded ? geniex?.soc : runtime.geniexVersions?.soc,
    runtimeVersion: loaded ? geniex?.runtimeVersion : runtime.geniexVersions?.runtimeVersion,
    runtimePluginVersion: loaded ? geniex?.runtimePluginVersion : runtime.geniexVersions?.runtimePluginVersion } as ComputeEnvironment;
  const env = validEnvironment(environment) && device?.soc === environment.soc ? environment : undefined;
  const durable = stored.status === "fulfilled" ? stored.value ?? [] : [];
  let session: ComputeEvidence | null = null;
  if (loaded && geniex?.successfulGeneration === true && typeof geniex.successEvidence === "string" && geniex.successEvidence) {
    try { session = parseComputeEvidence(JSON.parse(geniex.successEvidence)); } catch { /* malformed observation is not proof */ }
    if (session && (session.computeUnit !== geniex.requestedComputeUnit ||
        session.installationKey !== geniex.installationKey || !installed.some((m) =>
          matchingComputeEvidence(session!, m, session!.computeUnit, env) &&
          geniex.modelPath === m.filePath && geniex.runtimeModelName === m.runtimeModelName))) session = null;
  }
  const observedEvidence = [...durable.map((evidence) => ({ evidence, origin: "durable" as const })),
    ...(session ? [{ evidence: session, origin: "session" as const }] : [])];
  const history = observedEvidence.map(({ evidence, origin }) => {
    const mismatches = computeEvidenceMismatches(evidence, installed.find((m) => m.id === evidence.modelId), evidence.computeUnit, env);
    return { evidence: { ...evidence }, origin, current: mismatches.length === 0, mismatches };
  });
  const input: PlannerInput = {
    installed, requestedModelId: requested?.modelId ?? null, device: { totalRamMb: device?.totalRamMb ?? null },
    npu: runtime.npu, geniexCompute: computeEvidence(installed, runtime.backends,
      history.filter((e) => e.current).map((e) => e.evidence), env),
    ...(env ? { geniexEnvironment: env } : {}),
    // Preserve the planner's existing bundled-CPU default when no report exists.
    ...(llama ? { llamaCpp: { available: llama.available, reason: llama.unavailableReason } } : {}),
  };
  return { requested, input, plan: planModelExecution(input), device, runtime, unavailableReason: null,
    evidenceNotes, computeEvidence: history };
}
