// Shared types for the in-app model manager (discovery, download, selection).
// Android-first, but all pure TypeScript so it carries to iOS later.

export type ModelRole = "primary" | "router" | "embedding";
export type RecommendedFor = "phone" | "tablet" | "any";

// A curated, bundled catalog entry. Static — works fully offline for browsing.
// The exact downloadable file is resolved live against the HF repo tree at
// download time, so a drifted `preferredFile` never blocks the user.
export interface CatalogModel {
  id: string; // stable catalog id, e.g. "qwen3-4b"
  displayName: string;
  description: string;
  hfRepo: string; // e.g. "Qwen/Qwen3-4B-GGUF"
  preferredFile: string; // best-known .gguf filename (verified live)
  quant: string; // e.g. "Q4_K_M"
  sizeBytesApprox: number;
  minRamMb: number; // RAM the device should have to run this comfortably
  paramsB: number; // billions of parameters
  contextSize: number; // default n_ctx to load with
  role: ModelRole;
  recommendedFor: RecommendedFor;
  supportsTools: boolean;
  license: string;
  licenseUrl?: string;
  /**
   * G22-M2. A quantization-specific entry: only `preferredFile` itself, from
   * a live listing that publishes its SHA-256, may be downloaded. No
   * quant-substring or first-file fallback, and no download without a
   * digest. After download the file's own GGUF metadata must declare `quant`.
   * Absent on the legacy entries, which keep their lenient pick.
   */
  strictFile?: boolean;
}

// How much is actually known about the bytes on disk. Three different things
// get called "verified" in a model manager, and conflating them is how an
// unchecked file ends up looking trustworthy:
//
//   verified_upstream       the file hashes to the digest its source repo
//                           published (HuggingFace's LFS oid). Provenance and
//                           integrity.
//   verified_user_checksum  the file hashes to a digest the USER supplied at
//                           import. Integrity, with provenance vouched for by
//                           the user.
//   user_supplied_baseline  a local file the user explicitly chose, with no
//                           external digest to check. We hash it at import and
//                           keep that as a baseline, so a later unexpected
//                           change is detectable. Integrity FROM import
//                           onwards; it proves nothing about where it came
//                           from.
//   unverified              no digest at all — hashing was unavailable when it
//                           was imported, or the row predates this field.
export type ModelTrust =
  | "verified_upstream"
  | "verified_user_checksum"
  | "user_supplied_baseline"
  | "unverified";

// Which runtime a model belongs to. Not a preference — a fact about the file.
//
// `geniex_llama_cpp` is a GGUF the GenieX model manager owns and runs through
// its own llama.cpp plugin on Hexagon. Same file format as `llama_cpp`,
// different owner — which is why the pair are two values and not one.
// `bigmoe` is an expert (MoE) GGUF run by the BigMoE engine, a process of its own.
export type ModelBackendId = "llama_cpp" | "qualcomm_npu" | "geniex_llama_cpp" | "bigmoe";

// The on-disk shape. `gguf` is one portable file; the Qualcomm formats are
// compiled for a specific SoC and usually arrive as a directory of files.
export type ModelArtifact = "gguf" | "qairt_context" | "geniex_bundle";

// One file of a multi-file model bundle. A bundle is verified as a single
// integrity unit: every listed file must match, or the model is not loadable.
export interface BundleFile {
  // Path relative to the model directory — "weights.bin", "tokenizer.json".
  path: string;
  sha256: string | null;
  sizeBytes?: number;
}

export type DownloadStatus =
  | "idle"
  | "checking"
  | "downloading"
  | "paused"
  | "verifying"
  | "ready"
  | "error"
  | "canceled";

// A model the user has installed (downloaded or imported). Backed by the
// `models` SQLite table — the single source of truth, replacing the old
// bare `model_path` config key.
export interface InstalledModel {
  id: string; // uuid
  displayName: string;
  hfRepo: string | null;
  hfFile: string | null;
  filePath: string;
  quant: string | null;
  sizeBytes: number;
  minRamMb: number | null;
  chatTemplate: string | null;
  contextSize: number;
  role: ModelRole;
  state: DownloadStatus;
  resumeToken: string | null;
  // The digest RECORDED for this file. While a download runs it is the expected
  // one; afterwards it is whatever `trust` says it is. Null when unknown.
  sha256: string | null;
  trust: ModelTrust;
  // Runtime and compatibility. Rows written before these existed read as a
  // GGUF on llama.cpp, which is what they are.
  backend: ModelBackendId;
  artifact: ModelArtifact;
  // The chipset this artifact was compiled for ("SM8850"). Null means portable
  // — true of every GGUF, and never true of a Qualcomm bundle.
  targetSoc: string | null;
  // The runtime version the artifact expects, when it declares one.
  runtimeVersion: string | null;
  // How a runtime that owns its own files addresses this model — GenieX's
  // "ai-hub-models/Qwen3-4B-Instruct-2507". Null for everything LODNARB stores
  // itself, which is every GGUF.
  runtimeModelName: string | null;
  // Where the tokenizer is, for a bundle that keeps it apart from the weights.
  // Null for a GGUF, which embeds its own.
  tokenizerPath: string | null;
  // Files that make up a bundle, verified together. Empty for single-file models.
  bundleFiles: BundleFile[];
  // The user imported this LOCAL Qualcomm bundle although `targetSoc` is not
  // this device's chipset, and asked for it to be tried anyway. False for
  // everything else, including every hub download and every curated import.
  //
  // It does not change `targetSoc` — the declared target stays what the bundle
  // said — it records that one specific refusal was waived for this row.
  chipsetOverride: boolean;
  // What the ARTIFACT's own metadata says about a distinct thinking/reasoning
  // channel, derived without running the model. Null when nothing has derived
  // it yet, and ignored when it was derived for different bytes — see
  // `thinkingScopeKey` in thinking-capability.ts.
  //
  // Deliberately only the pre-run half. A reasoning block an actual generation
  // produced is not re-derivable, so it lives in `thinking_evidence` where a
  // re-derivation of this row cannot overwrite it.
  thinking: import("./thinking-capability").ThinkingStructuralRecord | null;
  // The user's own ON/OFF choice for a model whose reasoning is switchable, or
  // null for the model's own default — which is what LODNARB sends when nothing
  // was chosen, rather than restating a default as if it were a decision.
  //
  // Stored per installed row and deliberately NOT scoped by artifact bytes
  // like `thinking` is: it is a preference about a model, not a fact about a
  // file, so a re-download keeps it. It reaches a generation only where the
  // artifact's own chat template was read to carry a switch and the lane
  // forwards one — see `thinkingSwitchControl`.
  thinkingPreference: import("./thinking-capability").ThinkingPreference;
  // G22-M1. Set on an ALTERNATE registration: a `geniex_llama_cpp` row that
  // names the same bytes as the installed llama.cpp row with this id, loaded by
  // path rather than through the GenieX model manager. Provenance only: whether
  // a file may be deleted is decided by every row that names it, not by this
  // link (see `deleteModel`). Null/absent on every other row.
  sharedArtifactOf?: string | null;
  // G22-M1. `general.file_type` as the GGUF's own metadata declared it when an
  // alternate registration read it. Null when nothing read it.
  ggufFileType?: number | null;
  isActive: boolean;
  createdAt: number;
}

/**
 * What the UI is told while an automatic retry is pending. Never a fake byte
 * count — the policy that produces it lives in download-retry.ts.
 */
export interface RetryState {
  /** 1-based: the attempt about to be made. */
  attempt: number;
  /** The cap, or null when the user asked for unlimited. */
  max: number | null;
  /** Whole seconds left in the wait, for the countdown. */
  secondsRemaining: number;
  /** What actually failed, in the runtime's own terms. */
  reason: string;
}

// Live download progress, surfaced to the UI via the model store.
export interface DownloadProgress {
  modelId: string;
  status: DownloadStatus;
  bytesWritten: number;
  bytesTotal: number;
  bytesPerSec: number;
  etaSeconds: number | null;
  error?: string;
  /**
   * Set only while an automatic retry is waiting to start.
   *
   * Its presence is the signal that the byte counts above are STALE — they are
   * whatever the failed attempt last reported, and nothing is transferring. The
   * UI shows the retry line instead of a progress bar for exactly as long as
   * this is here, and the bar comes back when the next attempt does.
   */
  retry?: RetryState;
}
