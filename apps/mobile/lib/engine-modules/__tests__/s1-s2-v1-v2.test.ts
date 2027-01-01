import { validateModuleManifest } from "../manifest";
import { installLodmodPackage, type ModuleInstallFs, type PackageInspectionOk } from "../package";
import type { ModuleManifest } from "../types";

function baseManifest(over: Partial<ModuleManifest> = {}): ModuleManifest {
  return {
    schemaVersion: 1,
    id: "lodnarb.test.safe",
    version: "1.0.0",
    abiMajor: 2,
    abiMinor: 1,
    minHostVersion: "0.3.0",
    entryLibrary: "lib/libtest.so",
    loadOrder: [],
    modalities: ["image"],
    backends: ["cpu"],
    licenseSpdx: "MIT",
    licenseFile: "LICENSE",
    minRamBytes: 16 * 1024 * 1024,
    requiresExclusiveHtp: false,
    files: [
      { path: "lib/libtest.so", sha256: "a".repeat(64), sizeBytes: 10, isLibrary: true, ptLoadAlign: 16384 },
      { path: "LICENSE", sha256: "b".repeat(64), sizeBytes: 4, isLibrary: false },
    ],
    ...over,
  };
}

describe("V1 hostile model ids rejected by validateModuleManifest", () => {
  it.each([
    "",
    "   ",
    ".",
    "..",
    "../modules",
    "a/../../evil",
    "/etc/passwd",
    "C:\\evil",
    "a\\b",
    "UPPER",
    "ab", // shorter than ID_RE minimum (3 chars)
  ])("rejects hostile model id %j", (badId) => {
    const m = baseManifest({
      modelsNeeded: [
        {
          id: badId,
          fileName: "model.bin",
          sizeBytes: 100,
          sha256: "c".repeat(64),
          sourceUrl: "https://example.org/model.bin",
          licenseSpdx: "MIT",
        },
      ],
    });
    expect(() => validateModuleManifest(m)).toThrow();
  });

  it("accepts a valid model id matching the module id pattern", () => {
    const m = baseManifest({
      modelsNeeded: [
        {
          id: "klein-4b.q8_0",
          fileName: "model.bin",
          sizeBytes: 100,
          sha256: "c".repeat(64),
          sourceUrl: "https://example.org/model.bin",
          licenseSpdx: "MIT",
        },
      ],
    });
    expect(() => validateModuleManifest(m)).not.toThrow();
  });
});

describe("S1 alreadyStaged package activates without rewriting read-only manifest.json", () => {
  it("activates pre-staged read-only files without calling writeStagingFile", async () => {
    const writes: string[] = [];
    const ptr = { current: null as string | null, previous: null as string | null };
    const fs: ModuleInstallFs = {
      async writeStagingFile(_id, _v, rel) {
        writes.push(rel);
        throw new Error(`EACCES: read-only file cannot be rewritten (${rel})`);
      },
      async promoteStaging() {},
      async probeHealth() { return { ok: true }; },
      async writePointerAtomic(_id, c, p) { ptr.current = c; ptr.previous = p; },
      async readPointer() { return { ...ptr }; },
      async removeStaging() {},
      async removeVersion() {},
      async hasVersion() { return true; },
    };
    const manifest = baseManifest();
    const inspection: PackageInspectionOk = {
      ok: true,
      manifest,
      manifestJson: JSON.stringify(manifest),
      packageSha256: "d".repeat(64),
      trustState: "unsigned",
      requiresWarning: true,
      keyId: null,
      keyLabel: null,
      totalBytes: 24 * 1024 * 1024,
      files: new Map(),
    };
    const res = await installLodmodPackage(fs, inspection, {
      userAcceptedUntrusted: true,
      alreadyStaged: true,
    });
    expect(writes).toEqual([]);
    expect(res.rolledBack).toBe(false);
    expect(res.currentVersion).toBe("1.0.0");
  });
});
