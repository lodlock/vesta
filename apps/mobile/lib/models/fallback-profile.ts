// Advisory preferences only. No execution, activation or backend selection.
import { planModelExecution, type PlanCandidate, type PlannerInput } from "./execution-planner";
import type { InstalledModel } from "./types";
import { matchingComputeEvidence } from "./compute-evidence";
import { upstreamVariantEvidence } from "./upstream-variants";
import {
  thinkingCapabilityFor,
  thinkingScopeKey,
  thinkingStateSummary,
  type ThinkingCapabilityReport,
  type ThinkingPreference,
} from "./thinking-capability";

export const FALLBACK_LANES = ["qairt", "htp", "gpu", "cpu"] as const;
export type FallbackLane = typeof FALLBACK_LANES[number];
export const FALLBACK_LANE_LABELS: Record<FallbackLane, string> = {
  qairt: "QAIRT / NPU", htp: "llama / HTP NPU", gpu: "GPU", cpu: "CPU",
};

/** Exact installed representation, not a logical name or interchangeable artifact. */
export type FallbackModelIdentity = Pick<InstalledModel,
  "id" | "displayName" | "backend" | "artifact" | "filePath" | "hfRepo" | "hfFile" |
  "sha256" | "quant" | "targetSoc" | "runtimeVersion" | "runtimeModelName" |
  "tokenizerPath" | "bundleFiles" | "trust" | "chipsetOverride" | "createdAt">;
export interface FallbackSelection {
  model: FallbackModelIdentity;
  computeUnit: PlanCandidate["computeUnit"];
}
export type FallbackSlots = Record<FallbackLane, FallbackSelection | null>;
export interface FallbackProfile {
  version: 1;
  mode: "recommended" | "custom";
  custom: FallbackSlots;
  /** Reserved consent policy; no executor reads this field yet. */
  askBeforeFallback: boolean;
}
export function emptyFallbackSlots(): FallbackSlots {
  return { qairt: null, htp: null, gpu: null, cpu: null };
}
export function defaultFallbackProfile(): FallbackProfile {
  return { version: 1, mode: "recommended", custom: emptyFallbackSlots(), askBeforeFallback: true };
}

export function fallbackLane(candidate: Pick<PlanCandidate, "backend" | "computeUnit">): FallbackLane | null {
  if (candidate.backend === "qualcomm_npu") return candidate.computeUnit === "npu" ? "qairt" : null;
  if (candidate.backend === "geniex_llama_cpp") {
    return candidate.computeUnit === "npu" ? "htp" : candidate.computeUnit === "gpu" ? "gpu"
      : candidate.computeUnit === "cpu" ? "cpu" : null;
  }
  return candidate.backend === "llama_cpp" && candidate.computeUnit === "cpu" ? "cpu" : null;
}

/**
 * `candidate` is narrowed to the one field this reads.
 *
 * It took a whole `PlanCandidate` and used `computeUnit` and nothing else,
 * which meant a caller holding a real (model, compute unit) pair — the fallback
 * executor, reading the primary's identity off the LOADED SESSION — had to
 * fabricate ten unrelated planner fields or cast. Narrowing the parameter is
 * the same function for every existing caller and removes the cast.
 */
export function fallbackSelection(model: InstalledModel,
  candidate: Pick<PlanCandidate, "computeUnit">): FallbackSelection {
  const { id, displayName, backend, artifact, filePath, hfRepo, hfFile, sha256, quant,
    targetSoc, runtimeVersion, runtimeModelName, tokenizerPath, trust, chipsetOverride, createdAt } = model;
  return { computeUnit: candidate.computeUnit, model: { id, displayName, backend, artifact,
    filePath, hfRepo, hfFile, sha256, quant, targetSoc, runtimeVersion, runtimeModelName,
    tokenizerPath, trust, chipsetOverride, createdAt, bundleFiles: model.bundleFiles.map((f) => ({ ...f })) } };
}

/** Stable field order also permits strict round-trip/provenance comparisons. */
export function sameFallbackSelection(a: FallbackSelection, b: FallbackSelection): boolean {
  if (a.computeUnit !== b.computeUnit) return false;
  const keys = Object.keys(a.model) as (keyof FallbackModelIdentity)[];
  return keys.every((key) => key === "bundleFiles"
    ? a.model.bundleFiles.length === b.model.bundleFiles.length && a.model.bundleFiles.every((f, i) => {
      const other = b.model.bundleFiles[i];
      return f.path === other.path && f.sha256 === other.sha256 && f.sizeBytes === other.sizeBytes;
    }) : a.model[key] === b.model[key]);
}
export interface FallbackOption {
  selection: FallbackSelection;
  candidate: PlanCandidate;
  recommended: boolean;
  capability: FallbackCapability;
  capabilityReason: string;
  /**
   * Whether this model has a distinct thinking/reasoning channel, and on what
   * evidence.
   *
   * DERIVED, never persisted: it is deliberately not a field of
   * `FallbackSelection`, whose every key participates in
   * `sameFallbackSelection`. A new key there would make every profile saved
   * before this change compare unequal and resolve as Unavailable.
   *
   * It takes part in no ordering. `recommendedCandidates` sorts on confirmation
   * and then on unchanged planner order, and nothing here reads it.
   */
  thinking: ThinkingCapabilityReport;
  /**
   * The user's stored ON/OFF choice for this model's reasoning channel, or
   * null for the model's own default.
   *
   * Derived from the installed row for the same reason `thinking` is: a key on
   * `FallbackSelection` would change what `sameFallbackSelection` compares, so
   * flipping a thinking toggle would make every saved profile resolve as
   * Unavailable. A preference describes a model, not which lane was chosen.
   */
  thinkingPreference: ThinkingPreference;
  /**
   * The planner's own exclusion code for this exact (row, backend, compute)
   * pairing, when it refused one — `runtime-missing`, `not-ready`,
   * `compute-unknown`, … — and null when it admitted it.
   *
   * Carried so an execution walk can say WHY a saved target cannot run this
   * turn (runtime absent, artifact not ready, admission refused) without
   * parsing `capabilityReason`. Derived, like `thinking`, and never part of a
   * saved selection.
   */
  exclusionCode?: string | null;
}
/**
 * Five answers, because "we have not looked" is not one of the other four.
 *
 * CONFIRMED_PREVIOUSLY and PENDING both describe a lane whose CURRENT scope is
 * not established. They exist because the alternative was UNAVAILABLE, and a
 * lane that has physically generated on this exact model, device and runtime
 * was being described as ineligible on a cold start purely because the GenieX
 * runtime had not been probed yet in that process. Neither claims a current
 * confirmation, and neither is ever recommended.
 */
export type FallbackCapability = "CONFIRMED" | "CONFIRMED_PREVIOUSLY" | "SUPPORTED"
  | "EXPERIMENTAL" | "PENDING" | "UNAVAILABLE";
export const FALLBACK_CAPABILITY_LABELS: Record<FallbackCapability, string> = {
  CONFIRMED: "Confirmed on this device", SUPPORTED: "Supported; not confirmed on this device",
  CONFIRMED_PREVIOUSLY: "Confirmed previously on this device; current runtime scope not yet observable",
  EXPERIMENTAL: "Experimental / YMMV — may fail or perform poorly",
  PENDING: "Not evaluated: Qualcomm runtime scope not established this launch",
  UNAVAILABLE: "Unavailable; cannot select",
};
export interface FallbackChoices {
  options: Record<FallbackLane, FallbackOption[]>;
  unavailable: Record<FallbackLane, FallbackOption[]>;
  recommended: FallbackSlots;
  primary: FallbackSelection | null;
  requestedName: string | null;
}

/**
 * Reuse strict planner admission without a primary-size constraint. Two codes
 * are relaxed for advisory Custom attemptability, and only because neither is
 * a statement about this device: `compute-unknown` (nothing has tested this
 * pairing) and `runtime-unprobed` (nothing has asked the runtime yet this
 * launch). Both remain refusals in the planner/execution contract; no
 * execution is enabled, and neither can be recommended.
 */
export function buildFallbackChoices(input: PlannerInput | null): FallbackChoices {
  const choices: FallbackChoices = {
    options: { qairt: [], htp: [], gpu: [], cpu: [] }, recommended: emptyFallbackSlots(),
    unavailable: { qairt: [], htp: [], gpu: [], cpu: [] },
    primary: null, requestedName: null,
  };
  if (!input) return choices;
  const requested = input.installed.find((m) => m.id === input.requestedModelId);
  choices.requestedName = requested?.displayName ?? null;
  const admitted = planModelExecution({ ...input, requestedModelId: null });
  const observations = new Map((input.thinkingObservations ?? []).map((o) => [o.scopeKey, o]));
  const entries = [...admitted.candidates.map((candidate) => ({ candidate, code: null, reason: null })),
    ...admitted.excluded];
  for (const { candidate, code, reason } of entries) {
    const lane = fallbackLane(candidate);
    if (!lane) continue;
    const model = input.installed.find((m) => m.id === candidate.modelId)!;
    const evidence = (input.geniexCompute ?? []).filter((e) => e.modelId === model.id && e.computeUnit === candidate.computeUnit);
    const confirmed = evidence.length > 0 && evidence.every((e) => e.status === "available") &&
      evidence.some((e) => e.execution && matchingComputeEvidence(e.execution, model,
        candidate.computeUnit, input.geniexEnvironment));
    // A successful exact run that is not a CURRENT confirmation: either its
    // only unmatched scope fields are unreadable ones (the reader says so), or
    // its scope matches and the runtime itself has not been evaluated this
    // launch. Both are supplied; nothing is inferred here.
    const recorded = evidence.find((e) => e.historical)?.historical
      ?? (confirmed ? { evidence: evidence.find((e) => e.execution)!.execution!, pending: [] } : undefined);
    // `runtime-unprobed` is "nobody has asked", which is not a refusal about
    // this device. Treated like the compute-unknown relaxation below: still not
    // admitted by the planner, still not recommended, but not presented as an
    // ineligible lane either — and a saved choice in it stays resolvable.
    const unprobed = code === "runtime-unprobed";
    // Order matters: a current confirmation outranks a historical one, and a
    // genuine refusal outranks both.
    const capability: FallbackCapability = code && code !== "compute-unknown" && !unprobed ? "UNAVAILABLE"
      : !code && confirmed ? "CONFIRMED"
      : recorded ? "CONFIRMED_PREVIOUSLY"
      : unprobed ? "PENDING"
      : code === "compute-unknown" ? "EXPERIMENTAL" : "SUPPORTED";
    const option: FallbackOption = { selection: fallbackSelection(model, candidate), candidate, recommended: false,
      // Scoped by ARTIFACT: an observation recorded against bytes that have
      // since been replaced does not reach the row that replaced them.
      thinking: thinkingCapabilityFor(model, model.thinking,
        observations.get(thinkingScopeKey(model) ?? "") ?? null,
        upstreamVariantEvidence(model, model.thinking?.provenance)),
      thinkingPreference: model.thinkingPreference,
      exclusionCode: code,
      capability, capabilityReason: reason ?? (confirmed ? evidence.map((e) => e.reason).join("; ")
        : candidate.backend === "llama_cpp" ? "Bundled llama.cpp CPU backend accepts installed GGUF; load success is not guaranteed."
        : candidate.backend === "qualcomm_npu" ? "Existing strict QAIRT artifact/runtime admission passes; execution is not confirmed."
        : evidence.map((e) => e.reason).join("; ")) };
    if (capability === "EXPERIMENTAL") option.capabilityReason =
      `GenieX llama.cpp can attempt ${candidate.computeUnit === "npu" ? "pinned HTP0" : candidate.computeUnit === "gpu" ? "GPUOpenCL" : "CPU with zero offloaded layers"}; exact model support is untested. ${reason ?? ""}`;
    if (capability === "PENDING") option.capabilityReason =
      `${reason ?? "Qualcomm runtime scope is not established."} No execution history for this exact pairing is currently readable either.`;
    if (capability === "CONFIRMED_PREVIOUSLY") option.capabilityReason = [
      `Successful ${recorded!.evidence.binding} generation for this exact installation on this device at ${new Date(recorded!.evidence.successAt).toISOString()}.`,
      recorded!.pending.length
        ? `Current confirmation is pending: ${recorded!.pending.join("; ")}.`
        : "The recorded scope still matches; what is unevaluated is the runtime itself this launch.",
      reason ?? "", "Per-operation placement is not attested.",
    ].filter(Boolean).join(" ");
    choices[capability === "UNAVAILABLE" ? "unavailable" : "options"][lane].push(option);
  }
  const preferred = planModelExecution(input);
  const recommendedCandidates: FallbackOption[] = [];
  for (const candidate of preferred.candidates) {
    const lane = fallbackLane(candidate);
    if (!lane) continue;
    const option = choices.options[lane].find((o) => o.selection.model.id === candidate.modelId &&
      o.selection.model.backend === candidate.backend && o.selection.computeUnit === candidate.computeUnit);
    if (!option) continue;
    if (candidate.modelId === requested?.id && !choices.primary) choices.primary = option.selection;
    // Unknown relationships and known-impractical plans are not recommendations.
    if (!requested || candidate.relation === "unclassified" || candidate.practicality === "impractical" ||
        option.capability === "EXPERIMENTAL" || option.capability === "PENDING" ||
        option.capability === "CONFIRMED_PREVIOUSLY") continue;
    recommendedCandidates.push(option);
  }
  // Confidence first, then unchanged planner order. Family/name is never proof.
  recommendedCandidates.sort((a, b) => Number(b.capability === "CONFIRMED") - Number(a.capability === "CONFIRMED"));
  for (const option of recommendedCandidates) {
    const lane = fallbackLane(option.candidate)!;
    if (choices.recommended[lane]) continue;
    option.recommended = true;
    choices.recommended[lane] = option.selection;
  }
  for (const lane of FALLBACK_LANES) {
    choices.options[lane].sort((a, b) => Number(b.recommended) - Number(a.recommended) ||
      Number(b.capability === "CONFIRMED") - Number(a.capability === "CONFIRMED") ||
      (a.selection.model.id < b.selection.model.id ? -1 : a.selection.model.id > b.selection.model.id ? 1 : 0));
  }
  return choices;
}

/**
 * The (row, backend, compute) keys the planner RELATES to the requested model:
 * the requested row on another lane, another representation of the same
 * logical model, or a known smaller member of its family — everything it
 * admits except an `unclassified` relationship.
 *
 * What a fallback confirmation calls an "eligible fallback" when it offers
 * alternatives to the profile's proposal. Composed here, where the profile
 * layer already asks the planner, so the executor holds no relation or
 * ranking rule of its own. Keys are `modelId/backend/computeUnit`.
 */
export function plannerRelatedKeys(input: PlannerInput | null): Set<string> {
  if (!input) return new Set();
  return new Set(planModelExecution(input).candidates
    .filter((c) => c.relation !== "unclassified")
    .map((c) => `${c.modelId}/${c.backend}/${c.computeUnit}`));
}

/**
 * The (row, backend, compute) keys of the targets the user's fallback profile
 * itself NAMES — its saved choice per lane in Custom mode, its recommendation
 * per lane otherwise — in profile lane order, each resolved exactly against
 * `choices`. A slot that is empty or no longer resolves contributes nothing.
 *
 * A fallback confirmation offers these as "another fallback" whatever the
 * planner's relation says: a target the user configured as a fallback is one,
 * even when its name gives the planner no proof that it is the same logical
 * model (`Qwen3-4B-Instruct-2507-fraQtl-HiFi` beside a QAIRT
 * `Qwen3-4B-Instruct-2507` is `unclassified`). Keys are exact lanes, so one
 * installed row on HTP, GPU and CPU is three keys.
 */
export function profileConfiguredKeys(profile: FallbackProfile, choices: FallbackChoices): string[] {
  const keys: string[] = [];
  for (const lane of FALLBACK_LANES) {
    const selection = profile.mode === "custom" ? profile.custom[lane] : choices.recommended[lane];
    const option = resolveFallbackSelection(lane, selection, choices);
    if (!option) continue;
    const s = option.selection;
    const key = `${s.model.id}/${s.model.backend}/${s.computeUnit}`;
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** Missing or changed evidence never clears or replaces a saved custom choice. */
export function resolveFallbackSelection(lane: FallbackLane, selection: FallbackSelection | null,
  choices: FallbackChoices): FallbackOption | null {
  if (!selection) return null;
  return choices.options[lane].find((o) => sameFallbackSelection(o.selection, selection)) ?? null;
}

export function fallbackSelectionLabel(selection: FallbackSelection): string {
  const lane = fallbackLane({ backend: selection.model.backend, computeUnit: selection.computeUnit });
  return `${selection.model.displayName} / ${lane ? FALLBACK_LANE_LABELS[lane] : "Unconfirmed lane"}`;
}
/**
 * The thinking line for a saved selection in the read-only Preview.
 *
 * The Preview prints `FallbackSelection`s, which deliberately carry no
 * capability — so the report is looked up from the resolved OPTION for that
 * lane, exactly as the candidate rows above do, and the summary comes from the
 * one shared formatter. A selection that no longer resolves has no report to
 * read, and says that instead of guessing: a profile whose saved choice has
 * become ineligible must not also start claiming a reasoning property for it.
 */
export function fallbackThinkingSummary(
  lane: FallbackLane,
  selection: FallbackSelection | null,
  choices: FallbackChoices,
): string | null {
  if (!selection) return null;
  const option = resolveFallbackSelection(lane, selection, choices);
  if (!option) return null;
  return thinkingStateSummary(
    option.thinking,
    option.thinkingPreference,
    option.selection.model.backend,
  );
}

export function fallbackProvenance(selection: FallbackSelection): string {
  const m = selection.model;
  return [`Installed ID: ${m.id}`, `${m.backend} · ${m.artifact} · ${m.quant ?? "quant unknown"}`,
    `Source: ${m.hfRepo ?? "local/runtime managed"}${m.hfFile ? ` / ${m.hfFile}` : ""}`,
    `Path: ${m.filePath}`, `Manager key: ${m.runtimeModelName ?? "none"}`,
    `Target: ${m.targetSoc ?? "portable"} · runtime: ${m.runtimeVersion ?? "unspecified"}`,
    `Trust: ${m.trust} · SHA-256: ${m.sha256 ?? "not recorded"}`,
    `Recorded chipset override: ${m.chipsetOverride ? "yes" : "no"}`].join("\n");
}
