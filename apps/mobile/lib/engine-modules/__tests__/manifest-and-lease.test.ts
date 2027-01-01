import {
  assertSafeArchiveEntry,
  isSafeRelativeModulePath,
  validateModuleManifest,
  verifySignedModuleManifest,
} from "../manifest";
import {
  AcceleratorLeaseArbiter,
  AcceleratorLeaseError,
  activateModuleVersion,
  type AtomicInstallFs,
} from "../lease";
import { ModuleManifestError, type ModuleManifest, type PinnedPublisherKey } from "../types";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_DSP = "0bcea1e64c871eea1bd4fd82d121ea702cae78db703e1ecfb85caaeba92e4bf2";
const SIG_OK = "c".repeat(128);
const PUB_KEYS: PinnedPublisherKey[] = [
  { keyId: "lodnarb-release-1", publicKeyHex: "d".repeat(64), label: "LODNARB Official" },
];

function validManifest(over: Partial<ModuleManifest> = {}): ModuleManifest {
  return {
    schemaVersion: 1,
    id: "org.lodnarb.sdcpp.vulkan",
    version: "0.1.0",
    abiMajor: 2,
    abiMinor: 0,
    minHostVersion: "0.3.0",
    entryLibrary: "lib/liblodnarb_sdcpp.so",
    loadOrder: ["lib/libdep.so"],
    modalities: ["image"],
    backends: ["vulkan", "cpu"],
    licenseSpdx: "MIT",
    licenseFile: "LICENSE",
    noticeFile: "NOTICE",
    minRamBytes: 2 * 1024 * 1024 * 1024,
    requiresExclusiveHtp: false,
    files: [
      { path: "lib/libdep.so", sha256: SHA_A, sizeBytes: 1024, isLibrary: true, ptLoadAlign: 16384 },
      { path: "lib/liblodnarb_sdcpp.so", sha256: SHA_B, sizeBytes: 2048, isLibrary: true, ptLoadAlign: 16384 },
      { path: "LICENSE", sha256: SHA_A, sizeBytes: 100, isLibrary: false },
      { path: "NOTICE", sha256: SHA_B, sizeBytes: 50, isLibrary: false },
    ],
    ...over,
  };
}

describe("safe archive paths", () => {
  it.each([
    "lib/libfoo.so",
    "LICENSE",
    "licenses/NOTICE.txt",
  ])("accepts safe relative path %s", (p) => {
    expect(isSafeRelativeModulePath(p)).toBe(true);
    expect(() => assertSafeArchiveEntry({ path: p, sizeBytes: 10 })).not.toThrow();
  });

  it.each([
    "",
    "/etc/passwd",
    "../escape.so",
    "lib/../../escape.so",
    "lib\\win.so",
    "C:evil.so",
    "lib/./a.so",
    "lib/a\0.so",
    "lib/",
  ])("rejects unsafe path %s", (p) => {
    expect(isSafeRelativeModulePath(p)).toBe(false);
    expect(() => assertSafeArchiveEntry({ path: p, sizeBytes: 10 })).toThrow(ModuleManifestError);
  });

  it("rejects symlinks and hardlinks", () => {
    expect(() => assertSafeArchiveEntry({ path: "lib/a.so", isSymlink: true, sizeBytes: 10 }))
      .toThrow(ModuleManifestError);
    expect(() => assertSafeArchiveEntry({ path: "lib/a.so", isHardlink: true, sizeBytes: 10 }))
      .toThrow(ModuleManifestError);
  });
});

describe("validateModuleManifest & Ed25519 envelope", () => {
  it("accepts a valid signed ABI v2 Vulkan manifest", () => {
    const manifestJson = JSON.stringify(validManifest());
    const out = verifySignedModuleManifest(
      { manifestJson, signatureHex: SIG_OK, keyId: "lodnarb-release-1" },
      PUB_KEYS,
      (msg, sig, pub) => msg === manifestJson && sig === SIG_OK && pub === "d".repeat(64),
    );
    expect(out.id).toBe("org.lodnarb.sdcpp.vulkan");
  });

  it("rejects untrusted key and tampered signature", () => {
    const manifestJson = JSON.stringify(validManifest());
    expect(() =>
      verifySignedModuleManifest(
        { manifestJson, signatureHex: SIG_OK, keyId: "unknown" },
        PUB_KEYS,
        () => true,
      ),
    ).toThrow(/not pinned/);
    expect(() =>
      verifySignedModuleManifest(
        { manifestJson, signatureHex: SIG_OK, keyId: "lodnarb-release-1" },
        PUB_KEYS,
        () => false,
      ),
    ).toThrow(/Signature verification failed/);
  });

  it("rejects 4 KB aligned library", () => {
    const m = validManifest();
    m.files[1].ptLoadAlign = 4096;
    expect(() => validateModuleManifest(m)).toThrow(/16 KB required/);
  });

  it("rejects ABI major mismatch", () => {
    expect(() => validateModuleManifest(validManifest({ abiMajor: 1 }))).toThrow(/incompatible/);
  });

  it("enforces Bestagon DSP interface SHA-256 when backend includes bestagon_htp", () => {
    expect(() => validateModuleManifest(validManifest({ backends: ["bestagon_htp"] })))
      .toThrow(/must pin dspInterfaceSha256/);
    expect(() =>
      validateModuleManifest(
        validManifest({ backends: ["bestagon_htp"], dspInterfaceSha256: SHA_A }),
        { hostDspInterfaceSha256: SHA_DSP },
      ),
    ).toThrow(/!=/);
    expect(() =>
      validateModuleManifest(
        validManifest({ backends: ["bestagon_htp"], dspInterfaceSha256: SHA_DSP }),
        { hostDspInterfaceSha256: SHA_DSP },
      ),
    ).not.toThrow();
  });

  it("rejects duplicate files, missing license, and missing loadOrder entry", () => {
    const dup = validManifest();
    dup.files.push({ ...dup.files[0] });
    expect(() => validateModuleManifest(dup)).toThrow(/Duplicate/);

    expect(() => validateModuleManifest(validManifest({ licenseFile: "MISSING" })))
      .toThrow(/licenseFile not listed/);
    expect(() => validateModuleManifest(validManifest({ loadOrder: ["lib/nope.so"] })))
      .toThrow(/loadOrder entry missing/);
  });
});

describe("AcceleratorLeaseArbiter (fail-closed HTP ownership + hardware probe)", () => {
  it("requires both confirmed PID exit AND a passing hardware probe before releasing", async () => {
    const arb = new AcceleratorLeaseArbiter();
    arb.acquire("htp", "bigmoe", 1001, 1);
    expect(() => arb.acquire("htp", "module:sdcpp", 1002, 2)).toThrow(AcceleratorLeaseError);

    arb.markWorkerTerminating("htp", 1001);
    expect(arb.state("htp")).toBe("releasing");

    // Simulate OS reporting PID 1001 still alive
    expect(arb.confirmProcessExited("htp", 1001, () => true)).toBe(false);
    expect(arb.state("htp")).toBe("blocked_worker_alive");
    expect(() => arb.acquire("htp", "yue2", 1003, 3)).toThrow(AcceleratorLeaseError);

    // Once OS confirms PID 1001 is gone, lease moves to probing_hardware (NOT idle yet!)
    expect(arb.confirmProcessExited("htp", 1001, () => false)).toBe(true);
    expect(arb.state("htp")).toBe("probing_hardware");
    expect(() => arb.acquire("htp", "yue2", 1003, 4)).toThrow(AcceleratorLeaseError);

    // Failed hardware probe keeps lease blocked in hardware_unavailable
    expect(await arb.confirmHardwareAvailable("htp", async () => ({ available: false, reason: "cdsp busy" }))).toBe(false);
    expect(arb.state("htp")).toBe("hardware_unavailable");
    expect(arb.lastProbeError("htp")).toBe("cdsp busy");
    expect(() => arb.acquire("htp", "yue2", 1003, 5)).toThrow(AcceleratorLeaseError);

    // Probe succeeds -> idle -> next lease granted
    expect(await arb.confirmHardwareAvailable("htp", async () => ({ available: true }))).toBe(true);
    expect(arb.state("htp")).toBe("idle");
    expect(arb.acquire("htp", "yue2", 1003, 6).owner).toBe("yue2");
  });

  it("handles throwing hardware probe safely without granting lease", async () => {
    const arb = new AcceleratorLeaseArbiter();
    arb.acquire("htp", "bigmoe", 2001, 1);
    arb.confirmProcessExited("htp", 2001, () => false);
    expect(await arb.confirmHardwareAvailable("htp", async () => { throw new Error("fastrpc EBUSY"); })).toBe(false);
    expect(arb.state("htp")).toBe("hardware_unavailable");
    expect(arb.lastProbeError("htp")).toContain("fastrpc EBUSY");
  });

  it("allows Vulkan and HTP leases independently", () => {
    const arb = new AcceleratorLeaseArbiter();
    arb.acquire("htp", "bigmoe", 101);
    expect(arb.acquire("vulkan", "module:sdcpp", 102).owner).toBe("module:sdcpp");
    expect(arb.state("htp")).toBe("held");
    expect(arb.state("vulkan")).toBe("held");
  });

  it("supports cooperative release without reporting process exit, still requiring hardware probe", async () => {
    const arb = new AcceleratorLeaseArbiter();
    arb.acquire("htp", "bigmoe-future", 3001);
    expect(arb.releaseCooperatively("htp", "wrong-owner")).toBe(false);
    expect(arb.state("htp")).toBe("held");

    expect(arb.releaseCooperatively("htp", "bigmoe-future")).toBe(true);
    expect(arb.state("htp")).toBe("probing_hardware");
    expect(arb.holder("htp")).toBeNull();
    expect(() => arb.acquire("htp", "yue2", 3002)).toThrow(AcceleratorLeaseError);

    expect(await arb.confirmHardwareAvailable("htp", async () => ({ available: true }))).toBe(true);
    expect(arb.state("htp")).toBe("idle");
  });
});

describe("activateModuleVersion (atomic install + rollback)", () => {
  function memFs(initialCurrent: string | null, initialPrev: string | null, probeOk: boolean): AtomicInstallFs & {
    ptr: { current: string | null; previous: string | null };
    events: string[];
  } {
    const ptr = { current: initialCurrent, previous: initialPrev };
    const events: string[] = [];
    return {
      ptr,
      events,
      async promoteStaging(id, v) { events.push(`promote:${id}@${v}`); },
      async probeHealth(id, v) { events.push(`probe:${id}@${v}`); return { ok: probeOk }; },
      async writePointerAtomic(_id, c, p) { ptr.current = c; ptr.previous = p; events.push(`ptr:${c}/${p}`); },
      async readPointer() { return { ...ptr }; },
      async removeStaging(id, v) { events.push(`rm:${id}@${v}`); },
    };
  }

  it("promotes and rotates previous on healthy probe", async () => {
    const fs = memFs("0.1.0", null, true);
    const res = await activateModuleVersion(fs, "org.lodnarb.sdcpp", "0.2.0");
    expect(res).toEqual({
      id: "org.lodnarb.sdcpp",
      currentVersion: "0.2.0",
      previousVersion: "0.1.0",
      rolledBack: false,
    });
    expect(fs.ptr).toEqual({ current: "0.2.0", previous: "0.1.0" });
  });

  it("rolls back cleanly and removes staging on failed probe", async () => {
    const fs = memFs("0.1.0", "0.0.9", false);
    const res = await activateModuleVersion(fs, "org.lodnarb.sdcpp", "0.2.0");
    expect(res).toEqual({
      id: "org.lodnarb.sdcpp",
      currentVersion: "0.1.0",
      previousVersion: "0.0.9",
      rolledBack: true,
    });
    expect(fs.ptr).toEqual({ current: "0.1.0", previous: "0.0.9" });
    expect(fs.events).toContain("rm:org.lodnarb.sdcpp@0.2.0");
  });

  it("rolls back cleanly and removes staging when probeHealth throws", async () => {
    const fs = memFs("0.1.0", "0.0.9", true);
    fs.probeHealth = async (id, v) => {
      fs.events.push(`probe-throw:${id}@${v}`);
      throw new Error("dlopen crashed during health probe");
    };
    const res = await activateModuleVersion(fs, "org.lodnarb.sdcpp", "0.2.0");
    expect(res).toEqual({
      id: "org.lodnarb.sdcpp",
      currentVersion: "0.1.0",
      previousVersion: "0.0.9",
      rolledBack: true,
      error: "dlopen crashed during health probe",
    });
    expect(fs.ptr).toEqual({ current: "0.1.0", previous: "0.0.9" });
    expect(fs.events).toContain("rm:org.lodnarb.sdcpp@0.2.0");
  });
});
