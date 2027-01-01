import { validateModuleManifest } from "../manifest";
import {
  collectModelShasToDelete,
  createEmptyModuleRegistry,
  recordInstalledVersion,
} from "../registry";
import type { ModuleManifest } from "../types";

const DSP_PRIVATE_SHA = "1".repeat(64);
const HOST_BESTAGON_SHA = "9".repeat(64);

function baseManifest(over: Partial<ModuleManifest> = {}): ModuleManifest {
  return {
    schemaVersion: 1,
    id: "lodnarb.image.helium",
    version: "1.0.0",
    abiMajor: 2,
    abiMinor: 1,
    minHostVersion: "0.3.0",
    entryLibrary: "lib/libhelium.so",
    loadOrder: [],
    modalities: ["image"],
    backends: ["bestagon_htp"],
    licenseSpdx: "MIT",
    licenseFile: "LICENSE",
    minRamBytes: 2 * 1024 * 1024 * 1024,
    estPeakRamBytes: 4 * 1024 * 1024 * 1024,
    estDeviceMemBytes: 1600 * 1024 * 1024,
    requiresExclusiveHtp: true,
    dspLibraryPrivate: true,
    dspInterfaceSha256: DSP_PRIVATE_SHA,
    files: [
      { path: "lib/libhelium.so", sha256: "a".repeat(64), sizeBytes: 100, isLibrary: true, ptLoadAlign: 16384 },
      { path: "dsp/libprivate_htp.so", sha256: DSP_PRIVATE_SHA, sizeBytes: 200, isLibrary: true, ptLoadAlign: 16384 },
      { path: "LICENSE", sha256: "b".repeat(64), sizeBytes: 10, isLibrary: false },
    ],
    ...over,
  };
}

describe("S6 manifest optional RAM estimates & dspLibraryPrivate", () => {
  it("accepts dspLibraryPrivate: true when dspInterfaceSha256 matches a package file, skipping host Bestagon check", () => {
    const m = baseManifest();
    expect(() =>
      validateModuleManifest(m, { hostDspInterfaceSha256: HOST_BESTAGON_SHA }),
    ).not.toThrow();
  });

  it("rejects dspLibraryPrivate: true when dspInterfaceSha256 matches no file in the package", () => {
    const m = baseManifest({ dspInterfaceSha256: "f".repeat(64) });
    expect(() =>
      validateModuleManifest(m, { hostDspInterfaceSha256: HOST_BESTAGON_SHA }),
    ).toThrow(/dspInterfaceSha256/i);
  });

  it("rejects negative estPeakRamBytes or estDeviceMemBytes", () => {
    expect(() => validateModuleManifest(baseManifest({ estPeakRamBytes: -1 }))).toThrow();
    expect(() => validateModuleManifest(baseManifest({ estDeviceMemBytes: -5 }))).toThrow();
  });
});

describe("V9 content-addressed SHA-256 model deletion keeps shared models", () => {
  it("deletes only model SHA-256s not referenced by any other installed module", () => {
    const sharedVae = "a".repeat(64);
    const onlyModA = "b".repeat(64);
    const onlyModB = "c".repeat(64);
    let reg = createEmptyModuleRegistry();
    reg = recordInstalledVersion(reg, {
      id: "lodnarb.mod.alpha",
      version: "1.0.0",
      kind: "image",
      sizeBytes: 100,
      licenseSpdx: "MIT",
      trustState: "unsigned",
      packageSha256: "1".repeat(64),
      entryLibrary: "lib/a.so",
      loadOrder: [],
      modelsNeeded: [
        { id: "vae", fileName: "vae.gguf", sizeBytes: 10, sha256: sharedVae, sourceUrl: "https://x/v", licenseSpdx: "MIT" },
        { id: "dit", fileName: "dit-a.gguf", sizeBytes: 10, sha256: onlyModA, sourceUrl: "https://x/a", licenseSpdx: "MIT" },
      ],
    });
    reg = recordInstalledVersion(reg, {
      id: "lodnarb.mod.beta",
      version: "1.0.0",
      kind: "image",
      sizeBytes: 100,
      licenseSpdx: "MIT",
      trustState: "unsigned",
      packageSha256: "2".repeat(64),
      entryLibrary: "lib/b.so",
      loadOrder: [],
      modelsNeeded: [
        { id: "vae", fileName: "vae.gguf", sizeBytes: 10, sha256: sharedVae, sourceUrl: "https://x/v", licenseSpdx: "MIT" },
        { id: "dit", fileName: "dit-b.gguf", sizeBytes: 10, sha256: onlyModB, sourceUrl: "https://x/b", licenseSpdx: "MIT" },
      ],
    });

    const toDelete = collectModelShasToDelete(reg, "lodnarb.mod.alpha");
    expect(toDelete).toEqual([onlyModA]);
    expect(toDelete).not.toContain(sharedVae);
    expect(toDelete).not.toContain(onlyModB);
  });
});
