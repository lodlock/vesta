// G22-M1: running an ALREADY INSTALLED GGUF on the GenieX llama.cpp lane.
//
// An installed llama.rn GGUF gets a second registry row — an "alternate
// registration" — that names the SAME bytes for the GenieX llama.cpp runtime:
//
//   original    backend llama_cpp,        file_path F            (untouched)
//   alternate   backend geniex_llama_cpp, file_path F,
//               runtime_model_name NULL,  shared_artifact_of = original.id
//
// No copy, no move, no second download, no GenieX model-manager import. The
// native side loads F by path (LodnarbNpuModule.loadLlamaCpp `modelPath`),
// confined to LODNARB's own models directory (GgufModelPathGuard.kt).
//
// Which compute units such a row may be offered is decided here, from the
// quantization the GGUF's OWN METADATA declares (`general.file_type`), never
// from the filename:
//
//   cpu     any readable GGUF llama.cpp can load.
//   gpu     same, EXPERIMENTAL. ggml-opencl schedules what it has kernels for
//           on the Adreno and leaves the rest on the CPU; for a K-quant how much
//           lands on the GPU is not attested by anything, and is exactly what a
//           device run has to establish.
//   npu     only where the Hexagon backend has kernels for the quantization.
//   hybrid  same rule as npu: without HTP kernels, "hybrid" is a CPU run
//           wearing an accelerated label.
//
// The manager-imported rows (`runtime_model_name` set) keep their existing
// behaviour: every unit, as before this milestone.

import type { GenieXComputeUnit } from "../native/npu";
import type { GgufMetadata } from "./gguf-header";
import type { InstalledModel, ModelArtifact, ModelBackendId } from "./types";

/** The fields lane decisions read: a registry row or a backend ref. */
export interface LaneRef {
  backend?: ModelBackendId;
  artifact: ModelArtifact;
  runtimeModelName?: string | null;
  quant?: string | null;
  sharedArtifactOf?: string | null;
}

/**
 * llama.cpp's `llama_ftype`, the value of `general.file_type`. Removed values
 * (4–6, 33–35) are absent on purpose: a file declaring one is reported as an
 * unknown quantization, never mapped to a neighbour.
 */
export const GGUF_FILE_TYPES: Readonly<Record<number, string>> = {
  0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1",
  10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S",
  15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 19: "IQ2_XXS",
  20: "IQ2_XS", 21: "Q2_K_S", 22: "IQ3_XS", 23: "IQ3_XXS", 24: "IQ1_S",
  25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M", 28: "IQ2_S", 29: "IQ2_M",
  30: "IQ4_XS", 31: "IQ1_M", 32: "BF16", 36: "TQ1_0", 37: "TQ2_0",
  38: "MXFP4_MOE",
};

/**
 * Quantizations the shipped `libggml-htp-v81.so` has matmul kernels for:
 * q4_0, q4_1, q8_0, iq4_nl and mxfp4 (see geniex-gguf-import.ts). No K-quant.
 */
export const HEXAGON_QUANTS: ReadonlySet<string> = new Set([
  "Q4_0", "Q4_1", "Q8_0", "IQ4_NL", "MXFP4_MOE",
]);

/** The label for a declared file type, or null when this build does not know it. */
export function ggufFileTypeLabel(fileType: number | null | undefined): string | null {
  if (fileType == null) return null;
  return GGUF_FILE_TYPES[fileType] ?? null;
}

/** A quant tag in a file name, as a HINT. Longest match first. */
export function filenameQuantHint(fileName: string | null | undefined): string | null {
  if (!fileName) return null;
  const labels = Object.values(GGUF_FILE_TYPES).sort((a, b) => b.length - a.length);
  for (const label of labels) {
    const re = new RegExp(`(^|[^a-z0-9])${label.replace(/_/g, "[_-]")}([^a-z0-9]|$)`, "i");
    if (re.test(fileName)) return label;
  }
  return null;
}

/**
 * An alternate registration: declared GenieX llama.cpp, a GGUF, no manager
 * name, AND the link written at registration. The link is required so that a
 * malformed row — a declared GenieX GGUF that simply lost its manager key —
 * stays a refusal (`manager-name-missing`) rather than becoming loadable by
 * path. The link may dangle once the original row is deleted; it is still the
 * record that this row was made by registration.
 */
export function isGenieXPathRegistration(
  m: LaneRef,
): boolean {
  return m.backend === "geniex_llama_cpp" && m.artifact === "gguf" && !m.runtimeModelName &&
    !!m.sharedArtifactOf;
}

export interface ComputeOffer {
  unit: GenieXComputeUnit;
  offered: boolean;
  /** Why it is not offered; null when it is. */
  reason: string | null;
}

export const GENIEX_UNIT_ORDER: readonly GenieXComputeUnit[] = ["cpu", "gpu", "npu", "hybrid"];

/**
 * Which compute units a GenieX llama.cpp row may be offered, and why not.
 *
 * For a path registration `quant` is the metadata label written at
 * registration. A missing or unknown label offers CPU and GPU only.
 */
export function genieXComputeOffers(
  m: LaneRef,
): ComputeOffer[] {
  if (!isGenieXPathRegistration(m)) {
    return GENIEX_UNIT_ORDER.map((unit) => ({ unit, offered: true, reason: null }));
  }
  const quant = m.quant ?? null;
  const hexagon = !!quant && HEXAGON_QUANTS.has(quant);
  return GENIEX_UNIT_ORDER.map((unit) => {
    if (unit === "cpu" || unit === "gpu") return { unit, offered: true, reason: null };
    if (hexagon) return { unit, offered: true, reason: null };
    return {
      unit,
      offered: false,
      reason: quant
        ? `${quant} has no Hexagon (HTP) kernels; only Q4_0, Q4_1, Q8_0, IQ4_NL and MXFP4 do.`
        : "The quantization is not known, so no Hexagon (HTP) mode is offered.",
    };
  });
}

/**
 * The offers a path registration of a GGUF declaring `quant` would get. Pure.
 *
 * G22-M2: what the compute chooser shows BEFORE the registration row exists —
 * at download time (the catalog entry's declared quantization) and in M1's
 * "Run with GenieX" (the quantization the file's metadata declared). It asks
 * `genieXComputeOffers` about the row that registration would create, so the
 * chooser and the lane can never disagree about what is offered.
 */
export function genieXOffersForQuant(quant: string | null | undefined): ComputeOffer[] {
  return genieXComputeOffers({
    backend: "geniex_llama_cpp", artifact: "gguf", runtimeModelName: null,
    sharedArtifactOf: "(pending registration)", quant: quant ?? null,
  });
}

/** How each GenieX compute unit is named wherever the user chooses one. */
export const GENIEX_UNIT_LABELS: Readonly<Record<GenieXComputeUnit, string>> = {
  npu: "HTP / NPU only",
  hybrid: "HTP + CPU hybrid",
  gpu: "Adreno GPU (OpenCL)",
  cpu: "CPU (GenieX llama.cpp)",
};

/**
 * G22-M2: the runtime a catalog download is for, chosen explicitly by the
 * user before anything is fetched. `geniex_llama_cpp` downloads exactly as
 * `llama_cpp` does and then performs the M1 registration with `unit`.
 */
export type DownloadLane =
  | { runtime: "llama_cpp" }
  | { runtime: "geniex_llama_cpp"; unit: GenieXComputeUnit };

/** Whether `unit` may be loaded for this row; the refusal sentence when not. */
export function genieXUnitRefusal(
  m: LaneRef,
  unit: GenieXComputeUnit,
): string | null {
  const offer = genieXComputeOffers(m).find((o) => o.unit === unit);
  if (!offer) return `Unknown compute mode ${unit}.`;
  return offer.offered ? null : offer.reason;
}

export type AlternateEligibility =
  | { ok: true; quant: string | null; fileType: number | null; warnings: string[] }
  | { ok: false; reason: string };

/**
 * Whether `original` may get a GenieX llama.cpp alternate registration.
 *
 * Pure: the caller supplies the installed list, the metadata it read, and
 * whether this build has the GenieX runtime at all. Every refusal is a
 * sentence; nothing is repaired.
 */
export function alternateEligibility(
  original: InstalledModel | null | undefined,
  installed: readonly InstalledModel[],
  meta: GgufMetadata | null,
  ctx: { genieXInBuild: boolean; modelsDir: string },
): AlternateEligibility {
  if (!ctx.genieXInBuild) return { ok: false, reason: "This build has no Qualcomm GenieX runtime." };
  if (!original) return { ok: false, reason: "That model is no longer installed." };
  if (original.state !== "ready") return { ok: false, reason: `${original.displayName} is not ready.` };
  if (original.backend !== "llama_cpp" || original.artifact !== "gguf" || original.runtimeModelName) {
    return { ok: false, reason: `${original.displayName} is not an installed llama.cpp GGUF.` };
  }
  if (original.sharedArtifactOf) {
    return { ok: false, reason: `${original.displayName} is itself an alternate registration.` };
  }
  // A chat lane, for chat models. Embeddings stay on llama.cpp in their own
  // context; router models have their own inventory and lifecycle.
  if (original.role !== "primary") {
    return { ok: false, reason: `${original.displayName} is a ${original.role} model; only chat models can run with GenieX.` };
  }
  if (!original.filePath.startsWith(ctx.modelsDir) || original.filePath.slice(ctx.modelsDir.length).includes("/")) {
    return { ok: false, reason: `${original.displayName} is not stored in LODNARB's own model directory.` };
  }
  const existing = installed.find((m) =>
    m.id !== original.id && m.backend === "geniex_llama_cpp" &&
    (m.sharedArtifactOf === original.id || m.filePath === original.filePath));
  if (existing) {
    return { ok: false, reason: `${original.displayName} already has a GenieX registration (${existing.displayName}).` };
  }
  if (!meta || !meta.ok) {
    return { ok: false, reason: `The GGUF metadata could not be read: ${meta?.error ?? "no result"}.` };
  }
  if (!meta.architecture) {
    return { ok: false, reason: "The GGUF metadata declares no general.architecture." };
  }
  const quant = ggufFileTypeLabel(meta.fileType);
  const warnings: string[] = [];
  if (meta.fileType != null && !quant) {
    warnings.push(`general.file_type ${meta.fileType} is not a quantization this build knows; only CPU and GPU are offered.`);
  }
  if (meta.fileType == null) {
    warnings.push("The GGUF declares no general.file_type; only CPU and GPU are offered.");
  }
  // The name is a hint that may disagree. A disagreement is a refusal, not a
  // choice between the two: a mislabelled file is not something to register.
  const hint = filenameQuantHint(original.hfFile ?? original.filePath.split("/").pop());
  if (hint && quant && hint !== quant) {
    return {
      ok: false,
      reason: `The file name says ${hint} but its metadata declares ${quant}. Not registered.`,
    };
  }
  return { ok: true, quant, fileType: meta.fileType ?? null, warnings };
}

/**
 * The alternate registration's row. Pure.
 *
 * Copied from the original, because they are facts about the same bytes: the
 * path, size, digest and the trust that digest earned, the source repository
 * and file, the chat template and context size. Set fresh: its own id, the
 * declared lane, the quantization the metadata declares (never the original's
 * catalog label), and the link back. Not copied: `thinking` (re-derived for
 * this row by the normal refresh), `isActive`, `chipsetOverride` (a GGUF has no
 * chipset), `runtimeModelName` (there is no manager entry — that absence is
 * what marks a path registration).
 */
export function alternateRow(
  original: InstalledModel,
  verdict: Extract<AlternateEligibility, { ok: true }>,
): import("./model-registry").NewModel {
  return {
    displayName: `${original.displayName} (GenieX)`,
    hfRepo: original.hfRepo,
    hfFile: original.hfFile,
    filePath: original.filePath,
    quant: verdict.quant,
    sizeBytes: original.sizeBytes,
    minRamMb: original.minRamMb,
    chatTemplate: original.chatTemplate,
    contextSize: original.contextSize,
    role: original.role,
    state: "ready",
    sha256: original.sha256,
    trust: original.trust,
    backend: "geniex_llama_cpp",
    artifact: "gguf",
    targetSoc: null,
    runtimeVersion: null,
    runtimeModelName: null,
    tokenizerPath: null,
    bundleFiles: [],
    chipsetOverride: false,
    sharedArtifactOf: original.id,
    ggufFileType: verdict.fileType,
  };
}
