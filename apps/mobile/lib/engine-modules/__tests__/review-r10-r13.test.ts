import JSZip from "jszip";
import { sha256Bytes } from "../../crypto/sha256";
import {
  DEFAULT_IMAGE_SETTINGS,
  parseImageSettings,
  validateImageCreateSettings,
} from "../image-template";
import {
  inspectLodmodPackage,
  installLodmodPackage,
  type ModuleInstallFs,
} from "../package";
import type { ModuleManifest } from "../types";

async function makePkg(version: string, marker: number) {
  const so = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, marker]);
  const lic = new TextEncoder().encode(`MIT ${version}\n`);
  const manifest: ModuleManifest = {
    schemaVersion: 1,
    id: "lodnarb.test.r12",
    version,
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
      { path: "lib/libtest.so", sha256: sha256Bytes(so), sizeBytes: so.byteLength, isLibrary: true, ptLoadAlign: 16384 },
      { path: "LICENSE", sha256: sha256Bytes(lic), sizeBytes: lic.byteLength, isLibrary: false },
    ],
  };
  const zip = new JSZip();
  zip.file("manifest.json", JSON.stringify(manifest));
  zip.file("lib/libtest.so", so);
  zip.file("LICENSE", lic);
  const bytes = await zip.generateAsync({ type: "uint8array" });
  const ins = await inspectLodmodPackage(bytes, { pinnedKeys: [], verifyEd25519: () => false });
  if (!ins.ok) throw new Error(ins.message);
  return ins;
}

function makeFs(): ModuleInstallFs & { versions: Set<string>; pointer: { current: string | null; previous: string | null } } {
  const versions = new Set<string>();
  const pointer = { current: null as string | null, previous: null as string | null };
  return {
    versions,
    pointer,
    async writeStagingFile(id, version) { versions.add(`${id}@${version}`); },
    async promoteStaging(id, version) { versions.add(`${id}@${version}`); },
    async probeHealth() { return { ok: true }; },
    async writePointerAtomic(_id, c, p) { pointer.current = c; pointer.previous = p; },
    async readPointer() { return { ...pointer }; },
    async removeStaging(id, version) { versions.delete(`${id}@${version}`); },
    async removeVersion(id, version) { versions.delete(`${id}@${version}`); },
    async hasVersion(id, version) { return versions.has(`${id}@${version}`); },
  };
}

describe("R11 steps keep typed value and validate only at Create", () => {
  it("preserves empty and 3-digit typed steps until Create validates them", () => {
    expect(parseImageSettings({ ...DEFAULT_IMAGE_SETTINGS, steps: "" }).steps).toBe("");
    expect(parseImageSettings({ ...DEFAULT_IMAGE_SETTINGS, steps: "120" }).steps).toBe("120");
    expect(validateImageCreateSettings({ prompt: "x", size: 512, steps: "", seed: "" }).ok).toBe(false);
    expect(validateImageCreateSettings({ prompt: "x", size: 512, steps: "120", seed: "" }).ok).toBe(false);
    const ok = validateImageCreateSettings({ prompt: "x", size: 512, steps: "12", seed: "42" });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.steps).toBe(12);
      expect(ok.seed).toBe(42);
    }
  });
});

describe("R12 reinstalling same version never overwrites working folder before check", () => {
  it("reports alreadyInstalled when version and package SHA-256 match", async () => {
    const fs = makeFs();
    const pkg1 = await makePkg("1.0.0", 1);
    await installLodmodPackage(fs, pkg1, { userAcceptedUntrusted: true });
    const dup = await installLodmodPackage(fs, pkg1, {
      userAcceptedUntrusted: true,
      existingVersionSha256: pkg1.packageSha256,
    });
    expect(dup.alreadyInstalled).toBe(true);
    expect(dup.rolledBack).toBe(false);
  });

  it("refuses same version with different content without replacing the good folder", async () => {
    const fs = makeFs();
    const pkg1 = await makePkg("1.0.0", 1);
    const pkg1Alt = await makePkg("1.0.0", 99);
    await installLodmodPackage(fs, pkg1, { userAcceptedUntrusted: true });
    await expect(
      installLodmodPackage(fs, pkg1Alt, {
        userAcceptedUntrusted: true,
        existingVersionSha256: pkg1.packageSha256,
      }),
    ).rejects.toThrow(/already installed/i);
    expect(fs.pointer.current).toBe("1.0.0");
  });
});
