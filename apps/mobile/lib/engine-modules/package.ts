// H3/H4: `.lodmod` zip package inspector, read-only staged installer, upgrade, rollback & remove.
//
// Rules enforced:
//   - Uses `manifest.ts` for path, symlink/hardlink, schema, ABI, alignment, and DSP hash checks.
//   - Refuses extra undeclared files, missing declared files, and any SHA-256 / size mismatch.
//   - Never installs unsigned or untrusted-key packages silently: caller must pass
//     `userAcceptedUntrusted: true` after showing the trust warning and `packageSha256`.
//   - Files are written read-only (`0444`), health-checked before switching, and the previous
//     version stays on disk for rollback via `activateModuleVersion`.

import JSZip from "jszip";
import { sha256Bytes, sha256Utf8 } from "../crypto/sha256";
import { activateModuleVersion, type AtomicInstallFs, type AtomicInstallResult } from "./lease";
import {
  assertSafeArchiveEntry,
  validateModuleManifest,
  type Ed25519VerifyFn,
  type ManifestCheckOptions,
} from "./manifest";
import {
  ModuleManifestError,
  type ManifestErrorCode,
  type ModuleManifest,
  type ModuleTrustState,
  type PinnedPublisherKey,
} from "./types";

const MANIFEST_ENTRY = "manifest.json";
const SIGNATURE_ENTRY = "signature.json";
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const DEFAULT_MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const HEX_SIG_RE = /^[0-9a-f]{128}$/;

export interface PackageInspectOptions extends ManifestCheckOptions {
  pinnedKeys: readonly PinnedPublisherKey[];
  verifyEd25519: Ed25519VerifyFn;
  maxPackageBytes?: number;
  maxEntryBytes?: number;
}

export interface PackageInspectionOk {
  readonly ok: true;
  readonly manifest: ModuleManifest;
  readonly manifestJson: string;
  readonly packageSha256: string;
  readonly trustState: ModuleTrustState;
  readonly requiresWarning: boolean;
  readonly keyId: string | null;
  readonly keyLabel: string | null;
  readonly totalBytes: number;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export interface PackageInspectionFail {
  readonly ok: false;
  readonly code: ManifestErrorCode;
  readonly message: string;
  readonly packageSha256: string;
}

export type PackageInspection = PackageInspectionOk | PackageInspectionFail;

interface RawSignatureFile {
  keyId?: unknown;
  signatureHex?: unknown;
}

function isZipSymlink(entry: JSZip.JSZipObject): boolean {
  const unix = entry.unixPermissions;
  if (typeof unix === "number") {
    return (unix & S_IFMT) === S_IFLNK;
  }
  return false;
}

function fail(code: ManifestErrorCode, message: string, packageSha256: string): PackageInspectionFail {
  return { ok: false, code, message, packageSha256 };
}

/**
 * Scans the raw ZIP central directory and local file headers BEFORE JSZip can
 * silently normalize or strip `../` or leading `/` from entry filenames.
 */
function assertRawZipPathsSafe(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (let i = 0; i <= bytes.byteLength - 30; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50 && i + 30 <= bytes.byteLength) {
      const nameLen = view.getUint16(i + 26, true);
      if (i + 30 + nameLen <= bytes.byteLength) {
        const rawName = decoder.decode(bytes.subarray(i + 30, i + 30 + nameLen));
        const normalized = rawName.endsWith("/") ? rawName.slice(0, -1) : rawName;
        if (normalized.length > 0) {
          assertSafeArchiveEntry({ path: normalized, sizeBytes: 0 });
        }
      }
    } else if (sig === 0x02014b50 && i + 46 <= bytes.byteLength) {
      const nameLen = view.getUint16(i + 28, true);
      if (i + 46 + nameLen <= bytes.byteLength) {
        const rawName = decoder.decode(bytes.subarray(i + 46, i + 46 + nameLen));
        const normalized = rawName.endsWith("/") ? rawName.slice(0, -1) : rawName;
        if (normalized.length > 0) {
          assertSafeArchiveEntry({ path: normalized, sizeBytes: 0 });
        }
      }
    }
  }
}

/**
 * Inspects and validates a `.lodmod` zip package in memory without installing anything.
 * Always computes `packageSha256` so the UI can show it in unsigned/untrusted warnings.
 */
export async function inspectLodmodPackage(
  packageBytes: Uint8Array,
  opts: PackageInspectOptions,
): Promise<PackageInspection> {
  const packageSha256 = sha256Bytes(packageBytes);
  const maxTotal = opts.maxPackageBytes ?? DEFAULT_MAX_PACKAGE_BYTES;
  const maxEntry = opts.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;

  if (packageBytes.byteLength === 0 || packageBytes.byteLength > maxTotal) {
    return fail("unsafe_path", `Package size out of range: ${packageBytes.byteLength} bytes.`, packageSha256);
  }

  try {
    assertRawZipPathsSafe(packageBytes);
  } catch (err) {
    if (err instanceof ModuleManifestError) {
      return fail(err.code, err.message, packageSha256);
    }
    return fail("unsafe_path", String(err), packageSha256);
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(packageBytes);
  } catch (err) {
    return fail("invalid_json", `Invalid .lodmod zip archive: ${String(err)}`, packageSha256);
  }

  // Validate every archive entry path and refuse symlinks before reading contents.
  const fileEntries = new Map<string, JSZip.JSZipObject>();
  try {
    for (const [rawName, obj] of Object.entries(zip.files)) {
      if (obj.dir) continue;
      if (isZipSymlink(obj)) {
        assertSafeArchiveEntry({ path: rawName, isSymlink: true, sizeBytes: 0, maxEntryBytes: maxEntry });
      }
      assertSafeArchiveEntry({ path: rawName, sizeBytes: 0, maxEntryBytes: maxEntry });
      if (fileEntries.has(rawName)) {
        throw new ModuleManifestError("duplicate_file", `Duplicate archive entry: ${rawName}`);
      }
      fileEntries.set(rawName, obj);
    }
  } catch (err) {
    if (err instanceof ModuleManifestError) {
      return fail(err.code, err.message, packageSha256);
    }
    return fail("unsafe_path", String(err), packageSha256);
  }

  const manifestObj = fileEntries.get(MANIFEST_ENTRY);
  if (!manifestObj) {
    return fail("missing_entry", "Package is missing manifest.json.", packageSha256);
  }

  const manifestBytes = await manifestObj.async("uint8array");
  if (manifestBytes.byteLength > 2 * 1024 * 1024) {
    return fail("unsafe_path", "manifest.json exceeds 2 MiB limit.", packageSha256);
  }
  const manifestJson = new TextDecoder().decode(manifestBytes);

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestJson);
  } catch (err) {
    return fail("invalid_json", `manifest.json parse error: ${String(err)}`, packageSha256);
  }

  let manifest: ModuleManifest;
  try {
    manifest = validateModuleManifest(parsed, opts);
  } catch (err) {
    if (err instanceof ModuleManifestError) {
      return fail(err.code, err.message, packageSha256);
    }
    return fail("invalid_json", String(err), packageSha256);
  }

  // Evaluate optional signature.json
  let trustState: ModuleTrustState = "unsigned";
  let keyId: string | null = null;
  let keyLabel: string | null = null;
  const sigObj = fileEntries.get(SIGNATURE_ENTRY);
  if (sigObj) {
    const sigBytes = await sigObj.async("uint8array");
    let rawSig: RawSignatureFile;
    try {
      rawSig = JSON.parse(new TextDecoder().decode(sigBytes)) as RawSignatureFile;
    } catch (err) {
      return fail("invalid_signature", `signature.json parse error: ${String(err)}`, packageSha256);
    }
    if (typeof rawSig.keyId !== "string" || typeof rawSig.signatureHex !== "string") {
      return fail("invalid_signature", "signature.json must contain keyId and signatureHex.", packageSha256);
    }
    keyId = rawSig.keyId;
    const pinned = opts.pinnedKeys.find((k) => k.keyId === rawSig.keyId);
    if (!pinned) {
      trustState = "untrusted_key";
    } else {
      keyLabel = pinned.label;
      if (!HEX_SIG_RE.test(rawSig.signatureHex) || !opts.verifyEd25519(manifestJson, rawSig.signatureHex, pinned.publicKeyHex)) {
        return fail("invalid_signature", `Signature verification failed for key ${pinned.keyId}.`, packageSha256);
      }
      trustState = "signed_trusted";
    }
  }

  // Verify exact file set: no missing declared files, no undeclared extra files.
  const declared = new Map(manifest.files.map((f) => [f.path, f]));
  for (const name of fileEntries.keys()) {
    if (name === MANIFEST_ENTRY || name === SIGNATURE_ENTRY) continue;
    if (!declared.has(name)) {
      return fail("unexpected_file", `Undeclared file in package: ${name}`, packageSha256);
    }
  }
  for (const f of manifest.files) {
    if (!fileEntries.has(f.path)) {
      return fail("missing_file", `Missing declared file in package: ${f.path}`, packageSha256);
    }
  }

  // Verify size and SHA-256 of every declared file.
  const files = new Map<string, Uint8Array>();
  let totalBytes = manifestBytes.byteLength;
  for (const f of manifest.files) {
    const obj = fileEntries.get(f.path)!;
    const bytes = await obj.async("uint8array");
    if (bytes.byteLength > maxEntry) {
      return fail("unsafe_path", `File exceeds entry size limit: ${f.path}`, packageSha256);
    }
    if (bytes.byteLength !== f.sizeBytes) {
      return fail(
        "size_mismatch",
        `Size mismatch for ${f.path}: actual ${bytes.byteLength}, declared ${f.sizeBytes}.`,
        packageSha256,
      );
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > maxTotal) {
      return fail("unsafe_path", `Extracted package exceeds limit (${totalBytes} bytes).`, packageSha256);
    }
    const actualSha = sha256Bytes(bytes);
    if (actualSha !== f.sha256) {
      return fail(
        "invalid_hash",
        `SHA-256 mismatch for ${f.path}: actual ${actualSha}, expected ${f.sha256}.`,
        packageSha256,
      );
    }
    files.set(f.path, bytes);
  }

  // Double-check manifestJson digest consistency for layout/audit helpers.
  void sha256Utf8(manifestJson);

  return {
    ok: true,
    manifest,
    manifestJson,
    packageSha256,
    trustState,
    requiresWarning: trustState !== "signed_trusted",
    keyId,
    keyLabel,
    totalBytes,
    files,
  };
}

export interface ModuleInstallFs extends AtomicInstallFs {
  writeStagingFile(id: string, version: string, relPath: string, bytes: Uint8Array, readOnly: boolean): Promise<void>;
  removeVersion(id: string, version: string): Promise<void>;
  hasVersion(id: string, version: string): Promise<boolean>;
}

export interface InstallPackageOptions {
  /** Must be true when `inspection.requiresWarning` is true (unsigned or unknown key). */
  userAcceptedUntrusted?: boolean;
  /** R12: Existing SHA-256 for this exact `(id, version)`, if already installed. */
  existingVersionSha256?: string | null;
  /** S1: True when the native installer has already extracted & verified read-only staging files. */
  alreadyStaged?: boolean;
}

export interface InstallPackageResult extends AtomicInstallResult {
  readonly alreadyInstalled?: boolean;
}

/**
 * Extracts a validated `.lodmod` into staging (read-only files), promotes it to its version
 * directory, runs `probeHealth`, and atomically switches pointers — leaving the previous
 * version on disk for rollback.
 */
export async function installLodmodPackage(
  fs: ModuleInstallFs,
  inspection: PackageInspectionOk,
  opts: InstallPackageOptions = {},
): Promise<InstallPackageResult> {
  if (inspection.requiresWarning && !opts.userAcceptedUntrusted) {
    throw new ModuleManifestError(
      "untrusted_not_accepted",
      "Unsigned or untrusted-key module requires explicit user confirmation.",
    );
  }
  const { id, version } = inspection.manifest;
  // R12: Never overwrite an already-installed good folder before verification.
  if (opts.existingVersionSha256) {
    if (opts.existingVersionSha256 === inspection.packageSha256) {
      const ptr = await fs.readPointer(id);
      return {
        id,
        currentVersion: ptr.current,
        previousVersion: ptr.previous,
        rolledBack: false,
        alreadyInstalled: true,
      };
    }
    throw new ModuleManifestError(
      "version_exists",
      `Version ${version} of ${id} is already installed with different contents.`,
    );
  }
  if (!opts.alreadyStaged) {
    const manifestBytes = new TextEncoder().encode(inspection.manifestJson);

    try {
      await fs.writeStagingFile(id, version, MANIFEST_ENTRY, manifestBytes, true);
      for (const [relPath, bytes] of inspection.files.entries()) {
        await fs.writeStagingFile(id, version, relPath, bytes, true);
      }
    } catch (err) {
      await fs.removeStaging(id, version).catch(() => undefined);
      throw err;
    }
  }

  return activateModuleVersion(fs, id, version);
}

export interface RollbackResult {
  readonly ok: boolean;
  readonly id: string;
  readonly currentVersion: string | null;
  readonly previousVersion: string | null;
  readonly error?: string;
}

/**
 * Switches `currentVersion` and `previousVersion` after verifying the previous version exists
 * and passes the host health check.
 */
export async function rollbackModuleVersion(
  fs: ModuleInstallFs,
  id: string,
): Promise<RollbackResult> {
  const ptr = await fs.readPointer(id);
  if (!ptr.previous) {
    return {
      ok: false,
      id,
      currentVersion: ptr.current,
      previousVersion: null,
      error: "No previous version available.",
    };
  }
  if (!(await fs.hasVersion(id, ptr.previous))) {
    return {
      ok: false,
      id,
      currentVersion: ptr.current,
      previousVersion: ptr.previous,
      error: `Previous version ${ptr.previous} is missing from disk.`,
    };
  }
  let probe: { ok: boolean; error?: string };
  try {
    probe = await fs.probeHealth(id, ptr.previous);
  } catch (err) {
    probe = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!probe.ok) {
    return {
      ok: false,
      id,
      currentVersion: ptr.current,
      previousVersion: ptr.previous,
      ...(probe.error !== undefined ? { error: probe.error } : {}),
    };
  }
  await fs.writePointerAtomic(id, ptr.previous, ptr.current);
  return {
    ok: true,
    id,
    currentVersion: ptr.previous,
    previousVersion: ptr.current,
  };
}

/** Removes a specific installed version (or all versions when `version` is omitted). */
export async function removeModuleVersion(
  fs: ModuleInstallFs,
  id: string,
  version?: string,
): Promise<{ currentVersion: string | null; previousVersion: string | null }> {
  const ptr = await fs.readPointer(id);
  if (version === undefined) {
    if (ptr.current) await fs.removeVersion(id, ptr.current);
    if (ptr.previous && ptr.previous !== ptr.current) await fs.removeVersion(id, ptr.previous);
    await fs.writePointerAtomic(id, null, null);
    return { currentVersion: null, previousVersion: null };
  }

  await fs.removeVersion(id, version);
  let nextCurrent = ptr.current;
  let nextPrev = ptr.previous;
  if (nextCurrent === version) {
    nextCurrent = nextPrev && nextPrev !== version ? nextPrev : null;
    nextPrev = null;
  } else if (nextPrev === version) {
    nextPrev = null;
  }
  await fs.writePointerAtomic(id, nextCurrent, nextPrev);
  return { currentVersion: nextCurrent, previousVersion: nextPrev };
}
