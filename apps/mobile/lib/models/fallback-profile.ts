// Advisory preferences only. No execution, activation or backend selection.
import { planModelExecution, type PlanCandidate, type PlannerInput } from "./execution-planner";
import type { InstalledModel } from "./types";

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

export function fallbackSelection(model: InstalledModel, candidate: PlanCandidate): FallbackSelection {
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
}
export interface FallbackChoices {
  options: Record<FallbackLane, FallbackOption[]>;
  recommended: FallbackSlots;
  primary: FallbackSelection | null;
  requestedName: string | null;
}

/**
 * Custom choices are independent of the primary's size/family. Reuse planner
 * admission with a null request, so its stronger-model fallback scope does not
 * hide a compatible installed model from a user's explicit custom selection.
 * Recommendation order comes from the unchanged planner with the real request.
 */
export function buildFallbackChoices(input: PlannerInput | null): FallbackChoices {
  const choices: FallbackChoices = {
    options: { qairt: [], htp: [], gpu: [], cpu: [] }, recommended: emptyFallbackSlots(),
    primary: null, requestedName: null,
  };
  if (!input) return choices;
  const requested = input.installed.find((m) => m.id === input.requestedModelId);
  choices.requestedName = requested?.displayName ?? null;
  const admitted = planModelExecution({ ...input, requestedModelId: null });
  for (const candidate of admitted.candidates) {
    const lane = fallbackLane(candidate);
    // Unlike planner's bundled-CPU default, the selectable UI needs a positive report.
    if (!lane || (candidate.backend === "llama_cpp" && input.llamaCpp?.available !== true)) continue;
    const model = input.installed.find((m) => m.id === candidate.modelId)!;
    choices.options[lane].push({ selection: fallbackSelection(model, candidate), candidate, recommended: false });
  }
  const preferred = planModelExecution(input);
  for (const candidate of preferred.candidates) {
    const lane = fallbackLane(candidate);
    if (!lane) continue;
    const option = choices.options[lane].find((o) => o.selection.model.id === candidate.modelId &&
      o.selection.model.backend === candidate.backend && o.selection.computeUnit === candidate.computeUnit);
    if (!option) continue;
    if (candidate.modelId === requested?.id && !choices.primary) choices.primary = option.selection;
    // Unknown relationships and known-impractical plans are not recommendations.
    if (!requested || candidate.relation === "unclassified" || candidate.practicality === "impractical" ||
        choices.recommended[lane]) continue;
    option.recommended = true;
    choices.recommended[lane] = option.selection;
  }
  for (const lane of FALLBACK_LANES) choices.options[lane].sort((a, b) => Number(b.recommended) - Number(a.recommended));
  return choices;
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
export function fallbackProvenance(selection: FallbackSelection): string {
  const m = selection.model;
  return [`Installed ID: ${m.id}`, `${m.backend} · ${m.artifact} · ${m.quant ?? "quant unknown"}`,
    `Source: ${m.hfRepo ?? "local/runtime managed"}${m.hfFile ? ` / ${m.hfFile}` : ""}`,
    `Path: ${m.filePath}`, `Manager key: ${m.runtimeModelName ?? "none"}`,
    `Target: ${m.targetSoc ?? "portable"} · runtime: ${m.runtimeVersion ?? "unspecified"}`,
    `Trust: ${m.trust} · SHA-256: ${m.sha256 ?? "not recorded"}`,
    `Recorded chipset override: ${m.chipsetOverride ? "yes" : "no"}`].join("\n");
}
