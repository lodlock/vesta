import JSZip from "jszip";
import { sha256Bytes, sha256Utf8 } from "../../crypto/sha256";
import {
  inspectLodmodPackage,
  installLodmodPackage,
  removeModuleVersion,
  rollbackModuleVersion,
  type ModuleInstallFs,
} from "../package";
import type { ModuleManifest, PinnedPublisherKey } from "../types";

const TRUSTED_PUB = "1".repeat(64);
const TRUSTED_KEY_ID = "lodnarb-release-1";
const PINNED_KEYS: PinnedPublisherKey[] = [
  { keyId: TRUSTED_KEY_ID, publicKeyHex: TRUSTED_PUB, label: "LODNARB Official" },
];
const GOOD_SIG = "a".repeat(128);
const FAKE_VERIFY = (msg: string, sig: string, pub: string) =>
  msg.length > 0 && sig === GOOD_SIG && pub === TRUSTED_PUB;

interface FileMeta {
  content: Uint8Array;
  isLibrary: boolean;
  ptLoadAlign?: number;
  unixMode?: number;
}

async function buildLodmod(
  files: Record<string, FileMeta>,
  manifestOver: Partial<ModuleManifest> = {},
  opts?: {
    signature?: { keyId: string; signatureHex: string } | null;
    extraFiles?: Record<string, Uint8Array>;
    rawManifestJson?: string;
    zipMode?: Record<string, number>;
  },
): Promise<{ bytes: Uint8Array; manifest: ModuleManifest }> {
  const zip = new JSZip();
  const entries = Object.entries(files).map(([path, f]) => ({
    path,
    sha256: sha256Bytes(f.content),
    sizeBytes: f.content.byteLength,
    isLibrary: f.isLibrary,
    ...(f.ptLoadAlign !== undefined ? { ptLoadAlign: f.ptLoadAlign } : {}),
  }));
  const manifest: ModuleManifest = {
    schemaVersion: 1,
    id: "lodnarb.test.pattern",
    version: "1.0.0",
    kind: "image",
    abiMajor: 2,
    abiMinor: 1,
    minHostVersion: "0.3.0",
    chip: "SM8850",
    hexagonVersion: "v81",
    entryLibrary: "lib/libtest.so",
    loadOrder: [],
    modalities: ["image"],
    backends: ["cpu"],
    licenseSpdx: "MIT",
    licenseFile: "LICENSE",
    minRamBytes: 64 * 1024 * 1024,
    requiresExclusiveHtp: false,
    modelsNeeded: [
      {
        id: "tiny-model",
        fileName: "tiny.bin",
        sizeBytes: 1024,
        sha256: "b".repeat(64),
        sourceUrl: "https://example.org/tiny.bin",
        licenseSpdx: "MIT",
      },
    ],
    files: entries,
    ...manifestOver,
  };
  const manifestJson = opts?.rawManifestJson ?? JSON.stringify(manifest, null, 2);
  zip.file("manifest.json", manifestJson);
  for (const [path, f] of Object.entries(files)) {
    zip.file(path, f.content, {
      unixPermissions: opts?.zipMode?.[path] ?? f.unixMode ?? 0o100644,
    });
  }
  if (opts?.extraFiles) {
    for (const [path, content] of Object.entries(opts.extraFiles)) {
      zip.file(path, content, {
        unixPermissions: opts?.zipMode?.[path] ?? 0o100644,
      });
    }
  }
  if (opts?.signature) {
    zip.file("signature.json", JSON.stringify(opts.signature));
  }
  const bytes = await zip.generateAsync({ type: "uint8array", platform: "UNIX" });
  return { bytes, manifest };
}

function makeMemoryInstallFs(opts?: {
  probeFn?: (id: string, version: string) => Promise<{ ok: boolean; error?: string }>;
}): ModuleInstallFs & {
  readonly files: Map<string, Uint8Array>;
  readonly modes: Map<string, number>;
  readonly pointers: Map<string, { current: string | null; previous: string | null }>;
  readonly staged: Set<string>;
} {
  const files = new Map<string, Uint8Array>();
  const modes = new Map<string, number>();
  const pointers = new Map<string, { current: string | null; previous: string | null }>();
  const staged = new Set<string>();
  const key = (id: string, v: string, rel: string) => `${id}@${v}:${rel}`;
  return {
    files,
    modes,
    pointers,
    staged,
    async writeStagingFile(id, version, relPath, bytes, readOnly) {
      staged.add(`${id}@${version}`);
      files.set(key(id, version, relPath), new Uint8Array(bytes));
      modes.set(key(id, version, relPath), readOnly ? 0o444 : 0o644);
    },
    async promoteStaging(id, version) {
      staged.delete(`${id}@${version}`);
    },
    async probeHealth(id, version) {
      if (opts?.probeFn) return opts.probeFn(id, version);
      return { ok: true };
    },
    async writePointerAtomic(id, current, previous) {
      pointers.set(id, { current, previous });
    },
    async readPointer(id) {
      return pointers.get(id) ?? { current: null, previous: null };
    },
    async removeStaging(id, version) {
      staged.delete(`${id}@${version}`);
      const prefix = `${id}@${version}:`;
      for (const k of Array.from(files.keys())) {
        if (k.startsWith(prefix)) {
          files.delete(k);
          modes.delete(k);
        }
      }
    },
    async removeVersion(id, version) {
      const prefix = `${id}@${version}:`;
      for (const k of Array.from(files.keys())) {
        if (k.startsWith(prefix)) {
          files.delete(k);
          modes.delete(k);
        }
      }
    },
    async hasVersion(id, version) {
      const prefix = `${id}@${version}:`;
      for (const k of files.keys()) {
        if (k.startsWith(prefix)) return true;
      }
      return false;
    },
  };
}

describe("inspectLodmodPackage (.lodmod H3/H4)", () => {
  const baseFiles = (): Record<string, FileMeta> => ({
    "lib/libtest.so": { content: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 4]), isLibrary: true, ptLoadAlign: 16384 },
    LICENSE: { content: new TextEncoder().encode("MIT License\n"), isLibrary: false },
  });

  it("accepts a signed trusted .lodmod and validates hashes and metadata", async () => {
    const { bytes } = await buildLodmod(baseFiles(), {}, {
      signature: { keyId: TRUSTED_KEY_ID, signatureHex: GOOD_SIG },
    });
    const res = await inspectLodmodPackage(bytes, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.trustState).toBe("signed_trusted");
    expect(res.requiresWarning).toBe(false);
    expect(res.packageSha256).toBe(sha256Bytes(bytes));
    expect(res.manifest.id).toBe("lodnarb.test.pattern");
    expect(res.manifest.chip).toBe("SM8850");
    expect(res.manifest.hexagonVersion).toBe("v81");
    expect(res.manifest.modelsNeeded).toHaveLength(1);
    expect(res.totalBytes).toBeGreaterThan(0);
  });

  it("marks unsigned packages as requiring explicit warning with SHA-256", async () => {
    const { bytes } = await buildLodmod(baseFiles());
    const res = await inspectLodmodPackage(bytes, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.trustState).toBe("unsigned");
    expect(res.requiresWarning).toBe(true);
    expect(res.packageSha256).toBe(sha256Bytes(bytes));
  });

  it("marks packages with an unknown key as untrusted_key requiring warning", async () => {
    const { bytes } = await buildLodmod(baseFiles(), {}, {
      signature: { keyId: "someone-else", signatureHex: GOOD_SIG },
    });
    const res = await inspectLodmodPackage(bytes, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.trustState).toBe("untrusted_key");
    expect(res.requiresWarning).toBe(true);
    expect(res.keyId).toBe("someone-else");
  });

  it("refuses a package signed by a known key with a bad signature", async () => {
    const { bytes } = await buildLodmod(baseFiles(), {}, {
      signature: { keyId: TRUSTED_KEY_ID, signatureHex: "f".repeat(128) },
    });
    const res = await inspectLodmodPackage(bytes, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("invalid_signature");
  });

  it("rejects corrupted file content (SHA-256 mismatch)", async () => {
    const files = baseFiles();
    const { bytes } = await buildLodmod(files);
    const zip = await JSZip.loadAsync(bytes);
    zip.file("LICENSE", "TAMPERED!!!\n"); // same length (12 bytes) to trigger SHA-256 check
    const tampered = await zip.generateAsync({ type: "uint8array" });
    const res = await inspectLodmodPackage(tampered, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("invalid_hash");

    // Different length triggers size_mismatch
    const zip2 = await JSZip.loadAsync(bytes);
    zip2.file("LICENSE", "SHORT");
    const resized = await zip2.generateAsync({ type: "uint8array" });
    const res2 = await inspectLodmodPackage(resized, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.code).toBe("size_mismatch");
  });

  it("rejects symlink entries and path traversal entries", async () => {
    const { bytes: symBytes } = await buildLodmod(baseFiles(), {}, {
      extraFiles: { "lib/link.so": new TextEncoder().encode("/etc/passwd") },
      zipMode: { "lib/link.so": 0o120777 },
    });
    const symRes = await inspectLodmodPackage(symBytes, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) expect(symRes.code).toBe("unsafe_path");

    const zip = new JSZip();
    zip.file("manifest.json", "{}");
    zip.file("ZZ_evil.so", new Uint8Array([1, 2, 3]));
    const raw = await zip.generateAsync({ type: "uint8array" });
    // Patch the filename bytes in both local header and central directory to "../evil.so"
    // so JSZip cannot silently strip traversal before inspectLodmodPackage sees it.
    const needle = new TextEncoder().encode("ZZ_evil.so");
    const evil = new TextEncoder().encode("../evil.so");
    for (let i = 0; i <= raw.length - needle.length; i++) {
      let match = true;
      for (let j = 0; j < needle.length; j++) {
        if (raw[i + j] !== needle[j]) { match = false; break; }
      }
      if (match) raw.set(evil, i);
    }
    const travRes = await inspectLodmodPackage(raw, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(travRes.ok).toBe(false);
    if (!travRes.ok) expect(travRes.code).toBe("unsafe_path");
  });

  it("rejects unexpected extra files not declared in manifest", async () => {
    const { bytes } = await buildLodmod(baseFiles(), {}, {
      extraFiles: { "sneaky.bin": new Uint8Array([9, 9, 9]) },
    });
    const res = await inspectLodmodPackage(bytes, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("unexpected_file");
  });

  it("validates optional layoutFile inside package", async () => {
    const files = baseFiles();
    const layoutJson = new TextEncoder().encode(JSON.stringify({ schemaVersion: "1.1.0", id: "test.layout" }));
    files["layout.json"] = { content: layoutJson, isLibrary: false };
    const { bytes } = await buildLodmod(files, { layoutFile: "layout.json" });
    const res = await inspectLodmodPackage(bytes, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.manifest.layoutFile).toBe("layout.json");
    expect(sha256Utf8(new TextDecoder().decode(res.files.get("layout.json")!))).toBe(sha256Bytes(layoutJson));
  });
});

describe("install / upgrade / rollback / remove lifecycle (H3)", () => {
  const makePkg = (version: string, marker: number) =>
    buildLodmod(
      {
        "lib/libtest.so": { content: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, marker]), isLibrary: true, ptLoadAlign: 16384 },
        LICENSE: { content: new TextEncoder().encode(`MIT v${version}\n`), isLibrary: false },
      },
      { version },
    );

  it("refuses unsigned install without explicit user acceptance", async () => {
    const { bytes } = await makePkg("1.0.0", 1);
    const inspected = await inspectLodmodPackage(bytes, {
      pinnedKeys: PINNED_KEYS,
      verifyEd25519: FAKE_VERIFY,
    });
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) return;
    const fs = makeMemoryInstallFs();
    await expect(
      installLodmodPackage(fs, inspected, { userAcceptedUntrusted: false }),
    ).rejects.toThrow(/confirmation/i);
    expect(fs.pointers.get("lodnarb.test.pattern")).toBeUndefined();
  });

  it("installs v1 read-only, replaces with v2 keeping v1, rolls back to v1, and removes cleanly", async () => {
    const fs = makeMemoryInstallFs();

    const pkg1 = await makePkg("1.0.0", 1);
    const ins1 = await inspectLodmodPackage(pkg1.bytes, { pinnedKeys: PINNED_KEYS, verifyEd25519: FAKE_VERIFY });
    if (!ins1.ok) throw new Error(ins1.message);
    const r1 = await installLodmodPackage(fs, ins1, { userAcceptedUntrusted: true });
    expect(r1.rolledBack).toBe(false);
    expect(r1.currentVersion).toBe("1.0.0");
    expect(r1.previousVersion).toBeNull();
    expect(fs.modes.get("lodnarb.test.pattern@1.0.0:lib/libtest.so")).toBe(0o444);
    expect(fs.modes.get("lodnarb.test.pattern@1.0.0:manifest.json")).toBe(0o444);

    // Upgrade to v2
    const pkg2 = await makePkg("2.0.0", 2);
    const ins2 = await inspectLodmodPackage(pkg2.bytes, { pinnedKeys: PINNED_KEYS, verifyEd25519: FAKE_VERIFY });
    if (!ins2.ok) throw new Error(ins2.message);
    const r2 = await installLodmodPackage(fs, ins2, { userAcceptedUntrusted: true });
    expect(r2.rolledBack).toBe(false);
    expect(r2.currentVersion).toBe("2.0.0");
    expect(r2.previousVersion).toBe("1.0.0");
    expect(await fs.hasVersion("lodnarb.test.pattern", "1.0.0")).toBe(true);
    expect(await fs.hasVersion("lodnarb.test.pattern", "2.0.0")).toBe(true);

    // Roll back to v1
    const rb = await rollbackModuleVersion(fs, "lodnarb.test.pattern");
    expect(rb.ok).toBe(true);
    expect(rb.currentVersion).toBe("1.0.0");
    expect(rb.previousVersion).toBe("2.0.0");

    // Remove v2
    await removeModuleVersion(fs, "lodnarb.test.pattern", "2.0.0");
    expect(await fs.hasVersion("lodnarb.test.pattern", "2.0.0")).toBe(false);
    expect(fs.pointers.get("lodnarb.test.pattern")).toEqual({ current: "1.0.0", previous: null });
  });

  it("rolls back failed v2 upgrade when health check crashes, keeping v1 active", async () => {
    const fs = makeMemoryInstallFs({
      probeFn: async (_id, version) =>
        version === "2.0.0"
          ? { ok: false, error: "worker exited with SIGSEGV" }
          : { ok: true },
    });

    const pkg1 = await makePkg("1.0.0", 1);
    const ins1 = await inspectLodmodPackage(pkg1.bytes, { pinnedKeys: PINNED_KEYS, verifyEd25519: FAKE_VERIFY });
    if (!ins1.ok) throw new Error(ins1.message);
    await installLodmodPackage(fs, ins1, { userAcceptedUntrusted: true });

    const pkg2 = await makePkg("2.0.0", 2);
    const ins2 = await inspectLodmodPackage(pkg2.bytes, { pinnedKeys: PINNED_KEYS, verifyEd25519: FAKE_VERIFY });
    if (!ins2.ok) throw new Error(ins2.message);
    const r2 = await installLodmodPackage(fs, ins2, { userAcceptedUntrusted: true });

    expect(r2.rolledBack).toBe(true);
    expect(r2.currentVersion).toBe("1.0.0");
    expect(r2.error).toContain("SIGSEGV");
    expect(await fs.hasVersion("lodnarb.test.pattern", "2.0.0")).toBe(false);
    expect(await fs.hasVersion("lodnarb.test.pattern", "1.0.0")).toBe(true);
  });
});
