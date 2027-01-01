// Types for LODNARB's downloadable native engine module system (ABI v2).
// Native modules are TRUSTED EXECUTABLE CODE running in a dedicated worker
// process for lifecycle/fault/accelerator isolation — NOT a security sandbox.

export type ModuleModality = "text" | "image" | "audio" | "video" | "embedding" | "custom";
export type ModuleBackend = "cpu" | "vulkan" | "opencl" | "bestagon_htp";

export interface ModuleFileEntry {
  /** Safe relative POSIX path inside the module version directory (no `..`, no leading `/`). */
  path: string;
  sha256: string;
  sizeBytes: number;
  /** True for ELF shared libraries loaded via `dlopen()`. Must be `chmod 0444` and >= 16 KB aligned. */
  isLibrary: boolean;
  /** ELF PT_LOAD alignment verified at import time; required >= 16384 when `isLibrary` is true. */
  ptLoadAlign?: number;
}

export interface ModuleModelSpec {
  id: string;
  /** Safe filename (no `..`, no `/`). */
  fileName: string;
  sizeBytes: number;
  sha256: string;
  sourceUrl: string;
  licenseSpdx: string;
  label?: string;
}

export interface ModuleManifest {
  schemaVersion: 1;
  id: string;
  version: string;
  /** Primary modality kind (optional; defaults to `modalities[0]`). */
  kind?: ModuleModality;
  abiMajor: number;
  abiMinor: number;
  minHostVersion: string;
  /** Optional target SoC / chip name, e.g. `"SM8850"`. */
  chip?: string;
  /** Optional target Hexagon arch version, e.g. `"v81"`. */
  hexagonVersion?: string;
  entryLibrary: string;
  /** Explicit preload order (`RTLD_GLOBAL`) before `dlopen(entryLibrary)`. */
  loadOrder: string[];
  /** Optional safe relative directory inside the module containing DSP libraries for `ADSP_LIBRARY_PATH`. */
  dspLibraryDir?: string;
  /** Optional safe relative path to a declarative PTE layout JSON inside the package. */
  layoutFile?: string;
  modalities: ModuleModality[];
  backends: ModuleBackend[];
  licenseSpdx: string;
  licenseFile: string;
  noticeFile?: string;
  sourceUrl?: string;
  sourceCommit?: string;
  /** Required when `backends` includes `"bestagon_htp"`. Must match host Bestagon manifest unless `dspLibraryPrivate` is true. */
  dspInterfaceSha256?: string;
  /** S6: When true, the module bundles its own private DSP library whose SHA-256 must match `files[]`. */
  dspLibraryPrivate?: boolean;
  minHexagonArch?: number;
  minRamBytes: number;
  /** S6: Optional peak host RAM estimate in bytes. */
  estPeakRamBytes?: number;
  /** S6: Optional peak device/DSP memory estimate in bytes. */
  estDeviceMemBytes?: number;
  requiresExclusiveHtp: boolean;
  /** Optional models required by this module (size, SHA-256, source, licence). */
  modelsNeeded?: ModuleModelSpec[];
  files: ModuleFileEntry[];
}

export type ModuleTrustState =
  | "signed_trusted"
  | "unsigned"
  | "untrusted_key"
  | "invalid_signature";

export interface SignedModuleEnvelope {
  /** Canonical UTF-8 JSON bytes of `ModuleManifest` (exact string that was signed). */
  manifestJson: string;
  /** Hex-encoded Ed25519 signature over `manifestJson`. */
  signatureHex: string;
  /** Key ID matching a pinned publisher key in `PinnedPublisherKey[]`. */
  keyId: string;
}

export interface PinnedPublisherKey {
  keyId: string;
  /** Hex-encoded 32-byte raw Ed25519 public key. */
  publicKeyHex: string;
  label: string;
}

export type ManifestErrorCode =
  | "invalid_json"
  | "unsupported_schema"
  | "invalid_id"
  | "invalid_version"
  | "abi_mismatch"
  | "unsafe_path"
  | "duplicate_file"
  | "invalid_hash"
  | "missing_entry"
  | "missing_load_order_file"
  | "alignment_too_small"
  | "dsp_interface_mismatch"
  | "missing_license_file"
  | "untrusted_key"
  | "invalid_signature"
  | "unexpected_file"
  | "missing_file"
  | "size_mismatch"
  | "untrusted_not_accepted"
  | "version_exists";

export class ModuleManifestError extends Error {
  constructor(
    readonly code: ManifestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ModuleManifestError";
  }
}

export type InstallPhase =
  | "idle"
  | "staged"
  | "verified"
  | "activated"
  | "rolled_back"
  | "failed";

export interface ModulePointerState {
  readonly id: string;
  readonly currentVersion: string | null;
  readonly previousVersion: string | null;
  readonly phase: InstallPhase;
}
