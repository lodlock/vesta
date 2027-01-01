import musicPins from "../../../plugins/music-engine-hashes.json";
import { resolveHostDspInterfaceSha256, validateModuleManifest } from "../manifest";
import { shouldRunStartupCleanup } from "../store";
import type { ModuleManifest } from "../types";

describe("X1 startup staging cleanup guard", () => {
  it("runs only once per app start and never while an install runs or waits", () => {
    expect(shouldRunStartupCleanup({ alreadyDone: false, installBusy: false, hasPending: false })).toBe(true);
    expect(shouldRunStartupCleanup({ alreadyDone: true, installBusy: false, hasPending: false })).toBe(false);
    expect(shouldRunStartupCleanup({ alreadyDone: false, installBusy: true, hasPending: false })).toBe(false);
    expect(shouldRunStartupCleanup({ alreadyDone: false, installBusy: false, hasPending: true })).toBe(false);
  });
});

describe("X3 hostDspInterfaceSha256 enforcement from music-engine-hashes.json", () => {
  it("reads the pinned 64-hex needs.interface_sha256 from music-engine-hashes.json", () => {
    const sha = resolveHostDspInterfaceSha256(musicPins);
    expect(sha).toBe("d3f07e9ed64e29dd6c4fdfa737dd5de8d36ff0fb80288aed2381742daae1090b");
    expect(resolveHostDspInterfaceSha256({ needs: { interface_sha256: "not-a-sha" } })).toBeNull();
    expect(resolveHostDspInterfaceSha256(null)).toBeNull();
  });

  it("rejects non-private bestagon_htp modules whose dspInterfaceSha256 disagrees with host pin", () => {
    const hostSha = resolveHostDspInterfaceSha256(musicPins);
    expect(hostSha).not.toBeNull();
    const manifest: ModuleManifest = {
      schemaVersion: 1,
      id: "lodnarb.test.htp",
      version: "1.0.0",
      abiMajor: 2,
      abiMinor: 1,
      minHostVersion: "0.3.0",
      entryLibrary: "lib/libhtp.so",
      loadOrder: [],
      modalities: ["image"],
      backends: ["bestagon_htp"],
      dspInterfaceSha256: "0".repeat(64),
      licenseSpdx: "MIT",
      licenseFile: "LICENSE",
      minRamBytes: 16 * 1024 * 1024,
      requiresExclusiveHtp: true,
      files: [
        { path: "lib/libhtp.so", sha256: "a".repeat(64), sizeBytes: 10, isLibrary: true, ptLoadAlign: 16384 },
        { path: "LICENSE", sha256: "b".repeat(64), sizeBytes: 4, isLibrary: false },
      ],
    };
    expect(() => validateModuleManifest(manifest, { hostDspInterfaceSha256: hostSha })).toThrow(/!=/);
  });
});
