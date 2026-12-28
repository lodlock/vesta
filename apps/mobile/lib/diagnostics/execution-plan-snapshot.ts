// Read-only adapter. Never refresh the model store, prepare a backend, or load a model.
import { isGenieXPathRegistration } from "../models/geniex-gguf-lane";
import { listInstalledForDiagnostics } from "../models/model-registry";
import { getDeviceCaps, type DeviceCaps } from "../models/device-caps";
import { npuReadinessSnapshot, type NpuReadiness } from "../models/npu-ready";
import { backendDiagnostics } from "../llm/backends/registry";
import type { BackendDiagnostics } from "../llm/backends/types";
import { useModelStore } from "../store/model-store";
import {
  planModelExecution, type PlannerInput, type ExecutionPlan, type ComputeCapability,
} from "../models/execution-planner";
import type { InstalledModel } from "../models/types";
import { installationIdentity } from "../models/installation-identity";
import { compareComputeEvidence, parseComputeEvidence, knownScopeValue,
  type ComputeEvidence, type ObservedComputeEnvironment, type ComputeScopeStatus } from "../models/compute-evidence";
import { listComputeEvidenceForDiagnostics } from "../storage/compute-evidence-store";
import { listThinkingObservationsForDiagnostics } from "../storage/thinking-evidence-store";
import type { ThinkingObservation } from "../models/thinking-capability";
import { npuRuntimeInfo, npuProbeHasRun, isNpuBuild } from "../native/npu";
import { loadedSession, lastCleanupReceipts } from "../llm/llm-engine";
import type { BackendCleanupReceipt, LoadedSessionIdentity } from "../llm/cleanup-receipt";

export interface ExecutionPlanRuntimeState {
  /** Cached existing probe only; never initiate a probe from this reader. */
  geniexVersions?: { runtimeVersion: string | null; runtimePluginVersion: string | null; soc: string | null };
  /**
   * What the NATIVE module says about itself, beside the store's copy of it.
   *
   * Both are read-only and neither starts anything. They are reported
   * separately because they can legitimately disagree: `npu` is a zustand
   * field written by `prepareNpuBackend`, and its initial value is all-false —
   * which means "nobody has called it in this process", not "no runtime".
   * A caller that reads this snapshot without establishing readiness first
   * therefore gets the pessimistic reading of an unasked question, and that is
   * exactly the cold-start failure this field makes visible.
   */
  nativeNpu?: { inBuild: boolean; probed: boolean };
  npu: NpuReadiness;
  backends: BackendDiagnostics[];
  /**
   * The engine's live session and the last release's receipts.
   *
   * Read straight from the engine rather than from the backends' `loaded`
   * flags, because those are what a swallowed native failure used to falsify:
   * both GenieX lanes cleared their `loadedRef` in a `finally`, so a wrapper
   * that never let go was reported as an empty slot. The serial is what makes
   * a receipt matchable to the session it is about. Optional so a reader that
   * supplies its own runtime state need not fabricate one.
   */
  cleanup?: { live: LoadedSessionIdentity | null; receipts: readonly BackendCleanupReceipt[] };
  runtimeFault: string | null;
  activating: string | null;
  unloading: boolean;
  activationErrors: Record<string, string>;
}

/** Narrow read ports also make the side-effect boundary testable. */
export interface ExecutionPlanReaders {
  evidence?: () => Promise<ComputeEvidence[] | null>;
  /**
   * Observed thinking blocks, so the profile layer can state a model's
   * reasoning capability. Optional, and a failed read is simply no
   * observations — nothing in a plan depends on it.
   */
  thinking?: () => Promise<ThinkingObservation[] | null>;
  installed: () => Promise<InstalledModel[] | null>;
  /** Every engine and processor for the GGUF entries. Reads each file's header once. */
  gguf?: (installed: readonly InstalledModel[]) => Promise<PlannerInput["gguf"]>;
  device: () => Promise<DeviceCaps>;
  runtime: () => ExecutionPlanRuntimeState;
}

/** One observed scope field: its value, where it came from, and whether it is readable. */
export interface ComputeScopeField {
  field: keyof ObservedComputeEnvironment;
  label: string;
  value: string | null;
  source: string;
}
/** Everything needed to say why a recorded success is or is not current. */
export interface ComputeScopeReport {
  environment: ObservedComputeEnvironment;
  fields: ComputeScopeField[];
  /** Fields nothing can read yet, named. Empty when the scope is complete. */
  unobservable: string[];
  /**
   * The readiness this read was given and the native module's own, side by
   * side. `established` is the one-time probe having COMPLETED - the fact that
   * makes the GenieX plugin versions readable at all - and is therefore the
   * same answer as `probed`, named for what depends on it. A build with no
   * bridge has nothing to establish, so read it together with `inBuild`.
   */
  readiness: { inBuild: boolean; probed: boolean; available: boolean;
    nativeInBuild: boolean | null; nativeProbed: boolean | null; established: boolean };
  /** Durable rows the read returned, or null when the read could not run. */
  durableRows: number | null;
}
export interface ModelExecutionSnapshot {
  computeEvidence?: { evidence: ComputeEvidence; current: boolean; origin: "durable" | "session";
    status: ComputeScopeStatus; mismatches: string[]; pending: string[] }[];
  /** The scope every confirmation is decided against, field by field. */
  computeScope?: ComputeScopeReport;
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
  thinking: listThinkingObservationsForDiagnostics,
  installed: listInstalledForDiagnostics,
  gguf: (installed) => (require("../compute/all-ways") as typeof import("../compute/all-ways")).ggufWays(installed),
  device: getDeviceCaps,
  runtime: () => {
    const state = useModelStore.getState();
    const cached = npuRuntimeInfo();
    return { geniexVersions: { runtimeVersion: cached?.version ?? null,
      runtimePluginVersion: cached?.llamaCppVersion ?? null, soc: cached?.soc ?? null },
      // Synchronous module reads: a linked-module check and the one-time
      // probe's completion flag. Neither probes, loads or initializes anything.
      nativeNpu: { inBuild: isNpuBuild(), probed: npuProbeHasRun() },
      // The readiness actually established in this process, preferred over the
      // store's copy of it. Both are caches of the same one-time probe and
      // neither is started here; the difference is that the store's copy is
      // written only for the caller that awaited `prepareNpuBackend`, so a
      // screen that never did reads its all-false initial value as a fact
      // about the device. Null means nothing has established readiness at all,
      // and then the store's value is the only answer there is.
      npu: npuReadinessSnapshot() ?? state.npu,
      // Synchronous engine reads of module state. Neither releases anything.
      cleanup: { live: loadedSession(), receipts: lastCleanupReceipts() },
      backends: backendDiagnostics(), runtimeFault: state.runtimeFault,
      activating: state.activating, unloading: state.unloading, activationErrors: state.activationErrors };
  },
};

function codepoint(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

/** A scope value, or null when nothing readable was reported. "n/a" is not a value. */
function known(value: unknown): string | null {
  return knownScopeValue(value) ? value : null;
}

/** Current loaded binding is evidence only for that exact manager key + path + unit. */
function computeEvidence(installed: InstalledModel[], backends: BackendDiagnostics[],
  successes: ComputeEvidence[], env: ObservedComputeEnvironment | undefined): ComputeCapability[] {
  const backend = backends.find((b) => b.id === "geniex_llama_cpp");
  const d = backend?.details;
  return installed.filter((m) => m.backend === "geniex_llama_cpp").flatMap((model) => {
    // A manager row is matched by its key and manifest; a path registration
    // (G22-M1) by its declaration and the native side's own "registry-path".
    const addressed = model.runtimeModelName
      ? d?.runtimeModelName === model.runtimeModelName && d?.manifestRuntime === "llama_cpp"
      : isGenieXPathRegistration(model) && d?.runtimeModelName === "" && d?.loadSource === "registry-path";
    const matches = backend?.available && backend.loaded && addressed &&
      d?.modelPath === model.filePath &&
      (!d.installationKey || d.installationKey === installationIdentity(model));
    return (["npu", "gpu", "cpu"] as const).map((computeUnit): ComputeCapability => {
      if (matches && d?.requestedComputeUnit === computeUnit &&
          d.deviceEvidenceScoped === true && d.sawNoValidDevices === true) {
        return { modelId: model.id, computeUnit, status: "unavailable",
          reason: "Current exact GenieX load reported no valid devices for this pinned compute unit." };
      }
      const scoped = successes.map((e) => ({ e, scope: compareComputeEvidence(e, model, computeUnit, env) }));
      const execution = scoped.find((c) => c.scope.status === "confirmed")?.e;
      if (execution) {
        return { modelId: model.id, computeUnit, status: "available", execution,
          reason: `Successful generation (${execution.source}) at ${new Date(execution.successAt).toISOString()}; exact installation, device and runtime scope; ${execution.binding}. Per-operation placement is not attested.` };
      }
      // Nothing disagrees, and something cannot be read. Reported as HISTORY,
      // and the status stays `unknown`: admission is a question about the
      // current scope, and a field nobody can read is not a field that agrees.
      // Carried so the advisory screen can say "confirmed previously" rather
      // than describing a physically proven pairing as untested or ineligible.
      const pendingMatch = scoped.filter((c) => c.scope.status === "pending")
        .sort((a, b) => b.e.successAt - a.e.successAt)[0];
      if (matches && computeUnit === "npu" && d?.requestedComputeUnit === "npu" &&
          d.deviceEvidenceScoped === true && d.sawHtpDevice === true && d.sawNoValidDevices === false) {
        return { modelId: model.id, computeUnit, status: "available",
          reason: "Current matching GenieX load: scoped HTP0 binding with pinned npu; configuration evidence, compute not attested." };
      }
      if (matches && computeUnit === "cpu" && d?.requestedComputeUnit === "cpu") {
        return { modelId: model.id, computeUnit, status: "available",
          reason: "Current matching GenieX session loaded with pinned cpu; no claim about another model or unit." };
      }
      const label = computeUnit === "npu" ? "HTP" : computeUnit.toUpperCase();
      if (pendingMatch) {
        return { modelId: model.id, computeUnit, status: "unknown",
          historical: { evidence: pendingMatch.e, pending: pendingMatch.scope.pending },
          reason: `Successful ${label} generation recorded for this exact installation and device at ${new Date(pendingMatch.e.successAt).toISOString()} (${pendingMatch.e.binding}); current confirmation pending because ${pendingMatch.scope.pending.join("; ")}. Not a current confirmation and not admission.` };
      }
      return { modelId: model.id, computeUnit, status: "unknown",
        reason: `No per-model ${label} support evidence. Runtime readiness, pending compute and hybrid/session labels alone are insufficient.` };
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
  const [rows, caps, stored, thinking] = await Promise.allSettled([readers.installed(), readers.device(),
    readers.evidence ? readers.evidence() : Promise.resolve([]),
    readers.thinking ? readers.thinking() : Promise.resolve([])]);
  const observed = readers.runtime();
  const runtime: ExecutionPlanRuntimeState = {
    ...observed,
    ...(observed.geniexVersions ? { geniexVersions: { ...observed.geniexVersions } } : {}),
    npu: { ...observed.npu, chipsets: observed.npu.chipsets?.map((c) => ({ ...c, aliases: [...c.aliases] })) },
    backends: observed.backends.map((b) => ({ ...b, details: { ...b.details } })).sort((a, b) => codepoint(a.id, b.id)),
    activationErrors: Object.fromEntries(Object.entries(observed.activationErrors).sort(([a], [b]) => codepoint(a, b))),
  };
  const device = caps.status === "fulfilled" ? { ...caps.value } : null;
  const plannerNpu = runtime.nativeNpu?.inBuild && !runtime.npu.inBuild
    ? { ...runtime.npu, inBuild: true } : runtime.npu;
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
  const gguf = await readers.gguf?.(installed).catch(() => undefined);
  const active = installed.find((m) => m.isActive && m.state === "ready");
  const selected = active ?? installed.find((m) => m.isActive);
  const requested = selected ? { modelId: selected.id, displayName: selected.displayName,
    source: active ? "active" as const : "selected" as const } : null;
  const llama = runtime.backends.find((b) => b.id === "llama_cpp" || b.id === "llama.cpp");
  const geniex = runtime.backends.find((b) => b.id === "geniex_llama_cpp")?.details;
  const loaded = runtime.backends.find((b) => b.id === "geniex_llama_cpp")?.loaded;
  // One scope, field by field, each with where it came from and whether it can
  // be read at all. An unreadable field is null — never dropped, and never
  // allowed to discard the fields beside it, which is what the previous
  // all-or-nothing environment check did: one null plugin version turned every
  // recorded success into "scope mismatch or unknown" on a cold start.
  //
  // The runtime's own word wins when there is one, because that is the value a
  // success was recorded from. The OS-reported SoC is the FALLBACK, and it is
  // readable without GenieX, so a cold start compares a real SoC rather than
  // nothing. A GenieX/OS disagreement is kept as a disagreement: the runtime's
  // value is used and the difference is reported, not averaged away.
  const geniexSoc = known(loaded ? geniex?.soc : runtime.geniexVersions?.soc);
  const scopeFields: ComputeScopeField[] = [
    { field: "deviceKey", label: "Local device identity", value: known(device?.evidenceDeviceKey),
      source: "Android device info bridge (hashed; readable without GenieX)" },
    { field: "deviceName", label: "Device manufacturer/model", value: known(device?.deviceName),
      source: "Android device info bridge (readable without GenieX)" },
    { field: "soc", label: "Device SoC", value: geniexSoc ?? known(device?.soc),
      source: geniexSoc ? (loaded ? "loaded GenieX session" : "cached GenieX runtime probe")
        : known(device?.soc) ? "Android Build.SOC_MODEL (GenieX has not reported one)"
        : "not reported by GenieX or Android" },
    { field: "runtimeVersion", label: "Reported runtime version (QAIRT plugin)",
      value: known(loaded ? geniex?.runtimeVersion : runtime.geniexVersions?.runtimeVersion),
      source: loaded ? "loaded GenieX session" : "cached GenieX runtime probe (requires a completed probe)" },
    { field: "runtimePluginVersion", label: "llama_cpp plugin version",
      value: known(loaded ? geniex?.runtimePluginVersion : runtime.geniexVersions?.runtimePluginVersion),
      source: loaded ? "loaded GenieX session" : "cached GenieX runtime probe (requires a completed probe)" },
  ];
  const environment: ObservedComputeEnvironment = {
    deviceKey: null, deviceName: null, soc: null, runtimeVersion: null, runtimePluginVersion: null,
  };
  for (const f of scopeFields) environment[f.field] = f.value;
  // Still the one place a scope can be refused outright: when GenieX and
  // Android both name a SoC and disagree, nothing here can say which describes
  // the hardware a success ran on, so no field is treated as established.
  const socConflict = !!geniexSoc && !!known(device?.soc) && geniexSoc !== known(device?.soc);
  const env: ObservedComputeEnvironment | undefined = socConflict ? undefined : environment;
  const computeScope: ComputeScopeReport = {
    environment, fields: scopeFields,
    unobservable: scopeFields.filter((f) => f.value === null).map((f) => `${f.label} (${f.source})`),
    readiness: { inBuild: plannerNpu.inBuild, probed: runtime.npu.probed, available: runtime.npu.available,
      nativeInBuild: runtime.nativeNpu?.inBuild ?? null, nativeProbed: runtime.nativeNpu?.probed ?? null,
      established: runtime.npu.probed },
    durableRows: stored.status === "fulfilled" ? (stored.value?.length ?? null) : null,
  };
  if (socConflict) evidenceNotes.push(
    `GenieX reports SoC ${geniexSoc} and Android reports ${known(device?.soc)}; no scope field is treated as established while they disagree.`);
  // The cold-start failure, named where it happens rather than inferred from a
  // screenful of all-false flags. The caller — not this read — is responsible
  // for establishing readiness; this read refuses to start a probe.
  if (!computeScope.readiness.probed && runtime.nativeNpu?.inBuild) evidenceNotes.push(
    "Qualcomm runtime readiness has NOT been established in this process although this build links the bridge, so every Qualcomm lane is unevaluated and no durable evidence can be confirmed. The caller must establish readiness (prepareNpuBackend/ensureNpuReadiness) before reading this snapshot; this read never probes.");
  else if (runtime.npu.inBuild && !runtime.npu.probed) evidenceNotes.push(
    "The Qualcomm runtime probe has not completed, so the GenieX plugin versions are unreadable and durable evidence can only be historical.");
  // Reported where it is decided, so the reconciliation is never silent.
  if (plannerNpu !== runtime.npu) evidenceNotes.push(
    "The supplied readiness did not record that this build links the Qualcomm bridge; the native module does, and that one field was corrected for the planner. Probe and availability were not.");
  const durable = stored.status === "fulfilled" ? stored.value ?? [] : [];
  let session: ComputeEvidence | null = null;
  if (loaded && geniex?.successfulGeneration === true && typeof geniex.successEvidence === "string" && geniex.successEvidence) {
    try { session = parseComputeEvidence(JSON.parse(geniex.successEvidence)); } catch { /* malformed observation is not proof */ }
    if (session && (session.computeUnit !== geniex.requestedComputeUnit ||
        session.installationKey !== geniex.installationKey || !installed.some((m) =>
          compareComputeEvidence(session!, m, session!.computeUnit, env).status === "confirmed" &&
          geniex.modelPath === m.filePath && geniex.runtimeModelName === (m.runtimeModelName ?? "")))) session = null;
  }
  const observedEvidence = [...durable.map((evidence) => ({ evidence, origin: "durable" as const })),
    ...(session ? [{ evidence: session, origin: "session" as const }] : [])];
  const history = observedEvidence.map(({ evidence, origin }) => {
    const scope = compareComputeEvidence(evidence, installed.find((m) => m.id === evidence.modelId), evidence.computeUnit, env);
    return { evidence: { ...evidence }, origin, current: scope.status === "confirmed",
      status: scope.status, mismatches: scope.mismatches, pending: scope.pending };
  });
  const input: PlannerInput = {
    installed, requestedModelId: requested?.modelId ?? null, device: { totalRamMb: device?.totalRamMb ?? null },
    // `inBuild` is "the bridge was compiled into this APK", and the native
    // module answers it directly and cannot be stale. The supplied readiness is
    // a cache whose unestablished value is all-false, so correcting it here is
    // reconciling a copy with its source - not an optimistic guess. `probed`
    // and `available` are NOT reconciled: those are about this device and only
    // a completed probe can answer them.
    npu: plannerNpu,
    // Every row the current scope does not CONTRADICT. A confirmed row becomes
    // current capability; a pending one becomes history, which the reader
    // labels and the planner still refuses. Filtering to `current` alone is
    // what made an unreadable plugin version indistinguishable from no
    // evidence at all.
    geniexCompute: computeEvidence(installed, runtime.backends,
      history.filter((e) => e.status !== "mismatch").map((e) => e.evidence), env),
    ...(gguf ? { gguf } : {}),
    ...(env ? { geniexEnvironment: env } : {}),
    // Preserve the planner's existing bundled-CPU default when no report exists.
    ...(llama ? { llamaCpp: { available: llama.available, reason: llama.unavailableReason } } : {}),
    // Carried for the profile layer and read by no planner rule. See the field
    // comment on PlannerInput.
    thinkingObservations: thinking.status === "fulfilled" ? thinking.value ?? [] : [],
  };
  return { requested, input, plan: planModelExecution(input), device, runtime, unavailableReason: null,
    evidenceNotes, computeEvidence: history, computeScope };
}
