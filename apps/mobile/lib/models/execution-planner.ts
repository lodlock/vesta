// Advisory only. No registry writes, runtime calls, setting changes or execution.
import { genieXUnitRefusal, isGenieXPathRegistration } from "./geniex-gguf-lane";
import { canActivate } from "./activation";
import { ramFit } from "./format";
import { t } from "../strings";
import { tooLargeForMemory } from "./memory-fit";
import { checkNpuCompatibility } from "./npu-compat";
import { plannerIdentity, type PlannerIdentity } from "./planner-identity";
import type { DeviceCaps } from "./device-caps";
import type { NpuReadiness } from "./npu-ready";
import type { GenieXComputeUnit } from "../native/npu";
import type { InstalledModel, ModelArtifact, ModelBackendId } from "./types";
import type { ObservedComputeEnvironment, ComputeEvidence } from "./compute-evidence";
import type { ThinkingObservation } from "./thinking-capability";

/**
 * `hybrid` is two processors together, and which two depends on the engine: NPU + CPU on the NPU
 * engine, GPU + CPU on llama.cpp. GenieX's own hybrid is not planned.
 */
export type PlanComputeUnit = GenieXComputeUnit;
export type CandidateRelation = "requested" | "alternate-representation" | "equivalent-model" | "weaker" | "unclassified";
export interface ComputeCapability {
  modelId: string;
  computeUnit: PlanComputeUnit;
  status: "available" | "unavailable" | "unknown";
  /** Provenance or the runtime's refusal, not a capability inferred by the planner. */
  reason: string;
  /** Successful exact execution; supplied by a scoped reader, never inferred from a name. */
  execution?: ComputeEvidence;
  /**
   * A successful exact run whose only unmatched scope fields are ones nothing
   * can read yet — historical confirmation, runtime validation pending.
   *
   * Reported so an advisory screen can say that rather than describing a
   * previously confirmed pairing as untested. The planner itself ignores it:
   * admission still needs the CURRENT scope, and a field that cannot be read
   * is not a field that agrees.
   */
  historical?: { evidence: ComputeEvidence; pending: string[] };
}
/** One way to run a GGUF: an engine and a unit, and why not when it cannot be used. */
export interface GgufWay {
  backend: "bigmoe" | "llama_cpp";
  computeUnit: PlanComputeUnit;
  reason: string | null;
  /** It can be used, but LODNARB advises against it: offered, never recommended. */
  warning?: string | null;
  /** A comparison with the CPU passed on this phone. */
  confirmed?: boolean;
  /** Nobody has tested this model on the NPU, so it is offered but not recommended. */
  untested?: boolean;
}
/** Every way for one GGUF, whichever engine its entry is on now (`lib/compute/all-ways.ts`). */
export interface GgufWays {
  expert: boolean;
  ways: readonly GgufWay[];
  /** What a load of the entry uses without a pin. */
  now: Pick<GgufWay, "backend" | "computeUnit"> | null;
}
export interface BackendBudget {
  backend: ModelBackendId;
  computeUnit: PlanComputeUnit;
  /** Caller-supplied practicality limit; no universal CPU parameter cutoff. */
  maxParamsB: number;
  reason: string;
}
export interface PlannerInput {
  installed: readonly InstalledModel[];
  requestedModelId: string | null;
  device: Pick<DeviceCaps, "totalRamMb">;
  npu: Pick<NpuReadiness, "inBuild" | "probed" | "available" | "reason" | "soc" | "runtimeVersion" | "chipsets">;
  /** Existing probe has no per-model/per-unit support matrix. Absent = unknown. */
  geniexCompute?: readonly ComputeCapability[];
  /** By entry id. Without it a GGUF has llama.cpp's CPU only. */
  gguf?: Readonly<Record<string, GgufWays>>;
  /** Current GenieX plugin scope as observed; an unreadable field is null. */
  geniexEnvironment?: ObservedComputeEnvironment;
  /** llama.rn is bundled/CPU-only; may be refused by supplied runtime evidence. */
  llamaCpp?: { available: boolean; reason: string | null };
  budgets?: readonly BackendBudget[];
  /**
   * Reasoning blocks real generations have produced, newest per artifact scope.
   *
   * Supplied so the profile layer can state a model's thinking capability
   * without a second async read, and so a future policy has it in hand.
   * `planModelExecution` DELIBERATELY NEVER READS IT: thinking capability is
   * not a quality or compatibility axis, and admitting or ranking a lane by it
   * would be a ranking change nobody asked for. Held by
   * `execution-planner-isolation`.
   */
  thinkingObservations?: readonly ThinkingObservation[];
}
export interface PlanCandidate {
  modelId: string;
  displayName: string;
  identity: PlannerIdentity;
  artifact: ModelArtifact;
  backend: ModelBackendId;
  computeUnit: PlanComputeUnit;
  relation: CandidateRelation;
  /** Parameter size is a proxy within a family, not a measured quality score. */
  relativeStrength: "same-logical-model" | "smaller-in-family" | "unknown";
  practicality: "practical" | "impractical" | "unknown";
  /** What the user is told before "Use anyway". Never a refusal. */
  risk?: string;
  compatibilityOverride: { required: boolean; recorded: boolean; reason: string | null };
  /** Lexicographic order, exposed for later diagnostics/policy composition. */
  ranking: readonly number[];
  reasons: string[];
}
export interface ExcludedPlan {
  candidate: PlanCandidate;
  code: string;
  reason: string;
}
export interface ExecutionPlan {
  requested: { modelId: string | null; identity: PlannerIdentity | null; found: boolean };
  candidates: PlanCandidate[];
  /** Includes requested/higher-preference refusals without hiding their identity. */
  excluded: ExcludedPlan[];
}

const RELATION_ORDER: Record<CandidateRelation, number> = {
  requested: 0, "alternate-representation": 1, "equivalent-model": 1, weaker: 2, unclassified: 3,
};
function backendRank(backend: ModelBackendId, unit: PlanComputeUnit): number {
  if (backend === "qualcomm_npu") return 0;
  if (backend === "bigmoe" && unit === "hybrid") return 1.5;
  return unit === "npu" ? 1 : unit === "gpu" ? 2 : unit === "hybrid" ? 2.5 : 3;
}
/**
 * Why a Qualcomm lane cannot be evaluated — distinguishing "nobody has asked"
 * from "the runtime did not start".
 *
 * `runtime-unprobed` is not a fact about the device. The one-time native probe
 * is what makes the GenieX plugin versions and the runtime's chipset table
 * readable at all, so a reader that has not established readiness is reporting
 * the pessimistic reading of an unasked question. It is a separate code
 * precisely so an advisory screen can say so, instead of printing "this build
 * has no Qualcomm runtime" on a build that has one — and so a lane with an
 * exact historical success is not described as unavailable because of it.
 *
 * It is still an exclusion: nothing is admitted on an unestablished scope.
 */
function qualcommReadinessRefusal(
  npu: PlannerInput["npu"],
): { code: string; reason: string } | null {
  if (!npu.inBuild) {
    return { code: "runtime-missing",
      reason: npu.reason ?? "It needs GenieX, which is not included in this version of the app." };
  }
  if (!npu.probed) {
    return { code: "runtime-unprobed",
      reason: "The Qualcomm runtime has not been probed in this process, so this lane has not been evaluated. No claim either way." };
  }
  if (!npu.available) {
    return { code: "runtime-missing",
      reason: npu.reason ?? "The Qualcomm runtime did not start on this device." };
  }
  return null;
}

function compare(a: PlanCandidate, b: PlanCandidate): number {
  for (let i = 0; i < a.ranking.length; i++) {
    if (a.ranking[i] !== b.ranking[i]) return a.ranking[i] - b.ranking[i];
  }
  // Codepoint ordering is stable across locale, input/database order and boot.
  const ak = `${a.modelId}/${a.backend}/${a.computeUnit}`;
  const bk = `${b.modelId}/${b.backend}/${b.computeUnit}`;
  return ak < bk ? -1 : ak > bk ? 1 : 0;
}

/** Pure snapshot → ordered advisory plans. Does not invoke or alter routeModel. */
export function planModelExecution(input: PlannerInput): ExecutionPlan {
  const requested = input.installed.find((m) => m.id === input.requestedModelId);
  const preferred = requested ? plannerIdentity(requested) : null;
  const result: ExecutionPlan = {
    requested: { modelId: input.requestedModelId, identity: preferred, found: !!requested },
    candidates: [], excluded: [],
  };
  for (const model of input.installed) {
    const identity = plannerIdentity(model);
    const equivalent = !!preferred?.logicalId && preferred.logicalId === identity.logicalId;
    const comparable = !!preferred?.family && preferred.family === identity.family &&
      preferred.paramsB !== null && identity.paramsB !== null;
    const relation: CandidateRelation = model.id === input.requestedModelId ? "requested"
      : equivalent ? model.artifact !== requested!.artifact || model.quant !== requested!.quant
        ? "alternate-representation" : "equivalent-model"
      : comparable && identity.paramsB! < preferred!.paramsB! ? "weaker" : "unclassified";
    // Honor existing installed ownership. QAIRT never acquires a llama plan;
    // a portable GGUF never acquires a GenieX name or registration here. It has every way of the
    // app's own two engines that was read for it.
    const units: PlanComputeUnit[] = model.backend === "geniex_llama_cpp"
      ? ["npu", "gpu", "cpu"] : [model.backend === "qualcomm_npu" ? "npu" : "cpu"];
    const own = model.backend === "llama_cpp" || model.backend === "bigmoe" ? input.gguf?.[model.id] : undefined;
    const ways: readonly (Omit<GgufWay, "backend"> & { backend: ModelBackendId })[] =
      own?.ways ?? units.map((computeUnit) => ({ backend: model.backend, computeUnit, reason: null }));
    for (const { backend, computeUnit, reason: refusal, warning } of ways) {
      const fit = ramFit(model.minRamMb && model.minRamMb > 0 ? model.minRamMb : null,
        input.device.totalRamMb);
      const applicableBudgets = (input.budgets ?? []).filter((b) => b.backend === backend &&
        b.computeUnit === computeUnit && Number.isFinite(b.maxParamsB) && b.maxParamsB > 0);
      const overBudget = applicableBudgets.filter((b) =>
        identity.paramsB !== null && identity.paramsB > b.maxParamsB);
      const tooLarge = tooLargeForMemory({ ...model, backend }, input.installed, input.device.totalRamMb);
      const practicality = tooLarge || fit === "insufficient" || overBudget.length ? "impractical"
        : fit === "unknown" || (applicableBudgets.length > 0 && identity.paramsB === null) ? "unknown" : "practical";
      const candidate: PlanCandidate = {
        modelId: model.id, displayName: model.displayName, identity, artifact: model.artifact,
        backend, computeUnit, relation,
        relativeStrength: equivalent ? "same-logical-model" : relation === "weaker" ? "smaller-in-family" : "unknown",
        practicality,
        compatibilityOverride: { required: false, recorded: model.chipsetOverride, reason: null },
        // Practicality outranks requested/equivalent/strength. Size only orders
        // known smaller members of the requested family, never unknown families.
        ranking: [practicality === "impractical" ? 1 : 0, RELATION_ORDER[relation],
          relation === "weaker" ? -identity.paramsB! : 0, backendRank(backend, computeUnit)],
        reasons: [relation, `RAM fit: ${fit}`, ...overBudget.map((b) => b.reason).sort()],
      };
      if (identity.paramsB === null) candidate.reasons.push("Model strength unknown; no size inferred.");
      if (relation === "unclassified") candidate.reasons.push("Equivalence/weaker capability is unconfirmed.");
      const exclude = (code: string, reason: string) => result.excluded.push({ candidate, code, reason });
      const activation = canActivate(model);
      if (!activation.ok) { exclude(activation.reason, activation.message); continue; }
      if (comparable && identity.paramsB! > preferred!.paramsB!) {
        exclude("stronger-model", "Larger member of the requested family, outside fallback scope."); continue;
      }
      // An expert model on the NPU engine reads its experts from storage as needed.
      const streams = backend === "bigmoe" && !!own?.expert;
      const risks = [warning, practicality === "impractical" && !streams ? t("models.fit.risk") : null].filter(Boolean);
      if (risks.length) candidate.risk = risks.join(" ");
      if (refusal !== null) { exclude("mode-unavailable", refusal); continue; }
      if (backend === "bigmoe") {
        if (!own) { exclude("modes-unread", "What the NPU engine can do with this model was not read."); continue; }
      } else if (model.backend === "qualcomm_npu") {
        // Before the compatibility check, which takes one boolean and therefore
        // cannot tell an unprobed runtime from an absent one: it answers
        // "runtime-missing" for both, and said so about an NPU build whose
        // probe simply had not run yet.
        const readiness = qualcommReadinessRefusal(input.npu);
        if (readiness) { exclude(readiness.code, readiness.reason); continue; }
        const device = { soc: input.npu.soc, runtimeAvailable: input.npu.inBuild && input.npu.probed && input.npu.available,
          runtimeVersion: input.npu.runtimeVersion, chipsets: input.npu.chipsets };
        const strict = checkNpuCompatibility(model, device, { installed: true });
        if (!strict.ok && (strict.reason === "soc-mismatch" || strict.reason === "chipset-unrecognised")) {
          candidate.compatibilityOverride = { required: true, recorded: model.chipsetOverride, reason: strict.message };
        }
        const admitted = checkNpuCompatibility(model, device, { installed: true, chipsetOverride: model.chipsetOverride });
        if (!admitted.ok) { exclude(admitted.reason, input.npu.reason ?? admitted.message); continue; }
      } else if (model.artifact !== "gguf") {
        exclude("artifact-mismatch", "A llama backend requires a separate installed GGUF."); continue;
      } else if (model.backend === "geniex_llama_cpp") {
        if (!model.runtimeModelName && !isGenieXPathRegistration(model)) {
          exclude("manager-name-missing", "GGUF is not registered with the GenieX model manager."); continue;
        }
        // A path registration (G22-M1) is offered only the units its declared
        // quantization supports; the rest are refusals, not untested pairings.
        const unitRefusal = genieXUnitRefusal(model, computeUnit);
        if (unitRefusal) { exclude("quant-unsupported", unitRefusal); continue; }
        const readiness = qualcommReadinessRefusal(input.npu);
        if (readiness) { exclude(readiness.code, readiness.reason); continue; }
        const evidence = (input.geniexCompute ?? []).filter((c) => c.modelId === model.id && c.computeUnit === computeUnit);
        // A conflicting/unknown report cannot be erased by an optimistic one.
        if (!evidence.length || evidence.some((c) => c.status !== "available")) {
          const reasons = evidence.map((c) => c.reason).sort();
          exclude(evidence.some((c) => c.status === "unavailable") ? "compute-unavailable" : "compute-unknown",
            reasons.join("; ") || "No per-model compute capability evidence."); continue;
        }
        candidate.reasons.push(...evidence.map((c) => c.reason).sort());
      } else if (input.llamaCpp?.available === false) {
        exclude("runtime-missing", input.llamaCpp.reason ?? "llama.cpp CPU runtime unavailable."); continue;
      }
      if (candidate.compatibilityOverride.required) candidate.reasons.push("Uses this row's recorded local chipset override.");
      candidate.reasons.push("Order: practicality, requested/equivalent/weaker, known family size, backend/compute, stable id.");
      result.candidates.push(candidate);
    }
  }
  result.candidates.sort(compare);
  result.excluded.sort((a, b) => compare(a.candidate, b.candidate));
  return result;
}
