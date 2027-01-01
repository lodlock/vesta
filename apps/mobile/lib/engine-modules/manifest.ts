// Manifest validation, safe archive path checking, and Ed25519 signature verification.
// Zero Node-only imports in pure validation functions so it runs cleanly in React Native
// and Jest; signature verification accepts an injected verifier function.

import {
  ModuleManifestError,
  type ModuleBackend,
  type ModuleFileEntry,
  type ModuleManifest,
  type ModuleModality,
  type PinnedPublisherKey,
  type SignedModuleEnvelope,
} from "./types";

export const SUPPORTED_ABI_MAJOR = 2;
export const MIN_REQUIRED_PT_LOAD_ALIGN = 16_384; // 16 KB page alignment

const ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const HEX_SIG_RE = /^[0-9a-f]{128}$/;

const VALID_MODALITIES = new Set<ModuleModality>([
  "text", "image", "audio", "video", "embedding", "custom",
]);
const VALID_BACKENDS = new Set<ModuleBackend>([
  "cpu", "vulkan", "opencl", "bestagon_htp",
]);

/**
 * Rejects any archive or manifest path that could escape the module directory:
 * absolute paths, Windows drive letters, backslashes, NUL bytes, `.`, `..`, or empty segments.
 */
export function isSafeRelativeModulePath(raw: string): boolean {
  if (!raw || raw.length > 240) return false;
  if (raw.includes("\0") || raw.includes("\\") || raw.includes(":")) return false;
  if (raw.startsWith("/") || raw.endsWith("/")) return false;
  const parts = raw.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

/** Validates an archive entry before extraction (including symlink/hardlink rejection). */
export function assertSafeArchiveEntry(entry: {
  path: string;
  isSymlink?: boolean;
  isHardlink?: boolean;
  sizeBytes: number;
  maxEntryBytes?: number;
}): void {
  if (entry.isSymlink || entry.isHardlink) {
    throw new ModuleManifestError("unsafe_path", `Archive link refused: ${entry.path}`);
  }
  if (!isSafeRelativeModulePath(entry.path)) {
    throw new ModuleManifestError("unsafe_path", `Unsafe archive path refused: ${entry.path}`);
  }
  const limit = entry.maxEntryBytes ?? 4 * 1024 * 1024 * 1024;
  if (!Number.isFinite(entry.sizeBytes) || entry.sizeBytes < 0 || entry.sizeBytes > limit) {
    throw new ModuleManifestError("unsafe_path", `Invalid archive entry size for ${entry.path}`);
  }
}

export interface ManifestCheckOptions {
  hostAbiMajor?: number;
  /** When set, modules using `bestagon_htp` MUST match this SHA-256 exactly. */
  hostDspInterfaceSha256?: string | null;
}

/**
 * X3: Extracts `needs.interface_sha256` from the app's pinned music/Bestagon
 * manifest when present and a valid 64-char lowercase hex SHA-256.
 */
export function resolveHostDspInterfaceSha256(pins: unknown): string | null {
  if (!pins || typeof pins !== "object") return null;
  const needs = (pins as { needs?: { interface_sha256?: unknown } }).needs;
  const value = needs?.interface_sha256;
  return typeof value === "string" && SHA256_RE.test(value) ? value : null;
}

export function validateModuleManifest(
  input: unknown,
  opts: ManifestCheckOptions = {},
): ModuleManifest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ModuleManifestError("invalid_json", "Manifest must be a JSON object.");
  }
  const m = input as Partial<ModuleManifest>;
  if (m.schemaVersion !== 1) {
    throw new ModuleManifestError("unsupported_schema", `Unsupported schemaVersion: ${String(m.schemaVersion)}`);
  }
  if (typeof m.id !== "string" || !ID_RE.test(m.id)) {
    throw new ModuleManifestError("invalid_id", `Invalid module id: ${String(m.id)}`);
  }
  if (typeof m.version !== "string" || !SEMVER_RE.test(m.version)) {
    throw new ModuleManifestError("invalid_version", `Invalid module version: ${String(m.version)}`);
  }
  const expectedMajor = opts.hostAbiMajor ?? SUPPORTED_ABI_MAJOR;
  if (m.abiMajor !== expectedMajor || typeof m.abiMinor !== "number" || m.abiMinor < 0) {
    throw new ModuleManifestError(
      "abi_mismatch",
      `Module ABI ${String(m.abiMajor)}.${String(m.abiMinor)} incompatible with host ABI ${expectedMajor}.x`,
    );
  }
  if (!Array.isArray(m.modalities) || m.modalities.length === 0 || !m.modalities.every((x) => VALID_MODALITIES.has(x))) {
    throw new ModuleManifestError("invalid_json", "Manifest modalities list is missing or invalid.");
  }
  if (!Array.isArray(m.backends) || m.backends.length === 0 || !m.backends.every((x) => VALID_BACKENDS.has(x))) {
    throw new ModuleManifestError("invalid_json", "Manifest backends list is missing or invalid.");
  }
  if (typeof m.licenseSpdx !== "string" || m.licenseSpdx.trim().length === 0) {
    throw new ModuleManifestError("missing_license_file", "Manifest must declare licenseSpdx.");
  }
  if (typeof m.licenseFile !== "string" || !isSafeRelativeModulePath(m.licenseFile)) {
    throw new ModuleManifestError("unsafe_path", `Invalid licenseFile path: ${String(m.licenseFile)}`);
  }
  if (m.noticeFile !== undefined && (typeof m.noticeFile !== "string" || !isSafeRelativeModulePath(m.noticeFile))) {
    throw new ModuleManifestError("unsafe_path", `Invalid noticeFile path: ${String(m.noticeFile)}`);
  }
  if (!Array.isArray(m.files) || m.files.length === 0) {
    throw new ModuleManifestError("invalid_json", "Manifest files list must be non-empty.");
  }

  const seen = new Map<string, ModuleFileEntry>();
  for (const f of m.files) {
    if (!f || typeof f.path !== "string" || !isSafeRelativeModulePath(f.path)) {
      throw new ModuleManifestError("unsafe_path", `Invalid file path: ${String(f?.path)}`);
    }
    if (seen.has(f.path)) {
      throw new ModuleManifestError("duplicate_file", `Duplicate file entry: ${f.path}`);
    }
    if (typeof f.sha256 !== "string" || !SHA256_RE.test(f.sha256)) {
      throw new ModuleManifestError("invalid_hash", `Invalid SHA-256 for ${f.path}`);
    }
    if (typeof f.sizeBytes !== "number" || !Number.isFinite(f.sizeBytes) || f.sizeBytes < 0) {
      throw new ModuleManifestError("invalid_json", `Invalid sizeBytes for ${f.path}`);
    }
    if (f.isLibrary) {
      if (f.ptLoadAlign !== undefined && f.ptLoadAlign < MIN_REQUIRED_PT_LOAD_ALIGN) {
        throw new ModuleManifestError(
          "alignment_too_small",
          `Library ${f.path} PT_LOAD align ${f.ptLoadAlign} < ${MIN_REQUIRED_PT_LOAD_ALIGN} (16 KB required).`,
        );
      }
    }
    seen.set(f.path, f);
  }

  if (!seen.has(m.licenseFile)) {
    throw new ModuleManifestError("missing_license_file", `licenseFile not listed in files[]: ${m.licenseFile}`);
  }
  if (m.noticeFile !== undefined && !seen.has(m.noticeFile)) {
    throw new ModuleManifestError("missing_license_file", `noticeFile not listed in files[]: ${m.noticeFile}`);
  }
  if (typeof m.entryLibrary !== "string" || !seen.has(m.entryLibrary) || !seen.get(m.entryLibrary)!.isLibrary) {
    throw new ModuleManifestError("missing_entry", `entryLibrary missing or not marked isLibrary: ${String(m.entryLibrary)}`);
  }
  if (!Array.isArray(m.loadOrder)) {
    throw new ModuleManifestError("invalid_json", "loadOrder must be an array.");
  }
  for (const dep of m.loadOrder) {
    const entry = seen.get(dep);
    if (!entry || !entry.isLibrary) {
      throw new ModuleManifestError("missing_load_order_file", `loadOrder entry missing or not a library: ${dep}`);
    }
  }

  if (m.kind !== undefined && !VALID_MODALITIES.has(m.kind)) {
    throw new ModuleManifestError("invalid_json", `Invalid module kind: ${String(m.kind)}`);
  }
  if (m.dspLibraryDir !== undefined && (typeof m.dspLibraryDir !== "string" || !isSafeRelativeModulePath(m.dspLibraryDir))) {
    throw new ModuleManifestError("unsafe_path", `Invalid dspLibraryDir path: ${String(m.dspLibraryDir)}`);
  }
  if (m.layoutFile !== undefined) {
    if (typeof m.layoutFile !== "string" || !isSafeRelativeModulePath(m.layoutFile)) {
      throw new ModuleManifestError("unsafe_path", `Invalid layoutFile path: ${String(m.layoutFile)}`);
    }
    const layoutEntry = seen.get(m.layoutFile);
    if (!layoutEntry || layoutEntry.isLibrary) {
      throw new ModuleManifestError("missing_entry", `layoutFile missing or marked isLibrary: ${m.layoutFile}`);
    }
  }
  if (m.modelsNeeded !== undefined) {
    if (!Array.isArray(m.modelsNeeded)) {
      throw new ModuleManifestError("invalid_json", "modelsNeeded must be an array.");
    }
    for (const model of m.modelsNeeded) {
      if (!model || typeof model.id !== "string" || !ID_RE.test(model.id)) {
        throw new ModuleManifestError("invalid_id", `Invalid model id: ${String(model?.id)}`);
      }
      if (typeof model.fileName !== "string" || !isSafeRelativeModulePath(model.fileName) || model.fileName.includes("/")) {
        throw new ModuleManifestError("unsafe_path", `Invalid model fileName: ${String(model.fileName)}`);
      }
      if (typeof model.sha256 !== "string" || !SHA256_RE.test(model.sha256)) {
        throw new ModuleManifestError("invalid_hash", `Invalid SHA-256 for model ${model.id}`);
      }
      if (typeof model.sizeBytes !== "number" || !Number.isFinite(model.sizeBytes) || model.sizeBytes < 0) {
        throw new ModuleManifestError("invalid_json", `Invalid sizeBytes for model ${model.id}`);
      }
      if (typeof model.sourceUrl !== "string" || model.sourceUrl.trim().length === 0) {
        throw new ModuleManifestError("invalid_json", `Model ${model.id} missing sourceUrl.`);
      }
      if (typeof model.licenseSpdx !== "string" || model.licenseSpdx.trim().length === 0) {
        throw new ModuleManifestError("missing_license_file", `Model ${model.id} missing licenseSpdx.`);
      }
    }
  }

  if (m.estPeakRamBytes !== undefined && (typeof m.estPeakRamBytes !== "number" || !Number.isFinite(m.estPeakRamBytes) || m.estPeakRamBytes < 0)) {
    throw new ModuleManifestError("invalid_json", `Invalid estPeakRamBytes: ${String(m.estPeakRamBytes)}`);
  }
  if (m.estDeviceMemBytes !== undefined && (typeof m.estDeviceMemBytes !== "number" || !Number.isFinite(m.estDeviceMemBytes) || m.estDeviceMemBytes < 0)) {
    throw new ModuleManifestError("invalid_json", `Invalid estDeviceMemBytes: ${String(m.estDeviceMemBytes)}`);
  }

  if (m.backends.includes("bestagon_htp")) {
    if (typeof m.dspInterfaceSha256 !== "string" || !SHA256_RE.test(m.dspInterfaceSha256)) {
      throw new ModuleManifestError("dsp_interface_mismatch", "bestagon_htp module must pin dspInterfaceSha256.");
    }
    if (m.dspLibraryPrivate === true) {
      // S6: Private DSP library must match a file declared inside this package; skip shared Bestagon check.
      const matched = m.files.some((f) => f.sha256 === m.dspInterfaceSha256);
      if (!matched) {
        throw new ModuleManifestError(
          "dsp_interface_mismatch",
          "Private DSP library dspInterfaceSha256 does not match any file declared in package.",
        );
      }
    } else if (opts.hostDspInterfaceSha256 && m.dspInterfaceSha256 !== opts.hostDspInterfaceSha256) {
      throw new ModuleManifestError(
        "dsp_interface_mismatch",
        `Module DSP interface ${m.dspInterfaceSha256} != host ${opts.hostDspInterfaceSha256}.`,
      );
    }
  }

  return m as ModuleManifest;
}

export type Ed25519VerifyFn = (
  messageUtf8: string,
  signatureHex: string,
  publicKeyHex: string,
) => boolean;

/**
 * Verifies the publisher key pin, Ed25519 signature over the exact raw `manifestJson`
 * bytes, and then validates the parsed manifest schema and constraints.
 */
export function verifySignedModuleManifest(
  envelope: SignedModuleEnvelope,
  pinnedKeys: readonly PinnedPublisherKey[],
  verifyEd25519: Ed25519VerifyFn,
  opts: ManifestCheckOptions = {},
): ModuleManifest {
  const key = pinnedKeys.find((k) => k.keyId === envelope.keyId);
  if (!key) {
    throw new ModuleManifestError("untrusted_key", `Publisher key not pinned: ${envelope.keyId}`);
  }
  if (!HEX_SIG_RE.test(envelope.signatureHex)) {
    throw new ModuleManifestError("invalid_signature", "Malformed Ed25519 signature hex.");
  }
  if (!verifyEd25519(envelope.manifestJson, envelope.signatureHex, key.publicKeyHex)) {
    throw new ModuleManifestError("invalid_signature", `Signature verification failed for key ${key.keyId}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope.manifestJson);
  } catch (err) {
    throw new ModuleManifestError("invalid_json", `Manifest JSON parse error: ${String(err)}`);
  }
  return validateModuleManifest(parsed, opts);
}
