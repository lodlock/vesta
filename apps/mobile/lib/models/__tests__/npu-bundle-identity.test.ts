// What an imported bundle's identity is, read off its own file name.

import {
  importedBundleModelName,
  importedBundleSpec,
  isImportedBundleName,
  parseBundleFileName,
} from "../npu-bundle-identity";

const GENERIC =
  "qwen3_4b_instruct_2507-genie-w4a16-qualcomm_snapdragon_8_elite_gen5.zip";
const GALAXY =
  "qwen3_4b_instruct_2507-genie-w4a16-qualcomm_snapdragon_8_elite_gen5_for_galaxy.zip";

describe("parseBundleFileName", () => {
  it("reads model, precision and chipset from an AI Hub export", () => {
    expect(parseBundleFileName(GALAXY)).toEqual({
      base: GALAXY.slice(0, -4),
      model: "qwen3_4b_instruct_2507",
      precision: "w4a16",
      chipset: "qualcomm-snapdragon-8-elite-gen5-for-galaxy",
    });
  });

  it("refuses anything that is not a .zip", () => {
    expect(parseBundleFileName("bundle.tar.gz")).toBeNull();
    expect(parseBundleFileName("Qwen3-4B-q4_0.gguf")).toBeNull();
  });

  it("reports no chipset rather than inventing one", () => {
    expect(parseBundleFileName("my-export.zip")?.chipset).toBeNull();
  });
});

describe("importedBundleModelName", () => {
  it("keeps two targets of one model distinct", () => {
    const generic = importedBundleModelName(parseBundleFileName(GENERIC)!);
    const galaxy = importedBundleModelName(parseBundleFileName(GALAXY)!);
    expect(generic).not.toBe(galaxy);
    expect(isImportedBundleName(generic)).toBe(true);
  });

  it("cannot address a bundle another install path owns", () => {
    const name = importedBundleModelName(parseBundleFileName(GENERIC)!);
    expect(name).toMatch(/^imported\//);
    expect(isImportedBundleName("ai-hub-models/Qwen3-4B-Instruct-2507")).toBe(false);
    expect(isImportedBundleName("local/qwen3-4b")).toBe(false);
    expect(isImportedBundleName(null)).toBe(false);
  });
});

describe("importedBundleSpec", () => {
  it("derives an NPU spec from the archive, not from the catalog", () => {
    const result = importedBundleSpec(GALAXY);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.artifact).toBe("qairt_context");
    // The vendor prefix is NOT stripped: whether this spelling is the same
    // chip as SM8850 is the runtime table's answer, not this module's.
    expect(result.spec.targetSoc).toBe(
      "QUALCOMM-SNAPDRAGON-8-ELITE-GEN5-FOR-GALAXY",
    );
    expect(result.spec.precision).toBe("w4a16");
    // Nothing invented: no size, no RAM figure, no runtime floor.
    expect(result.spec.sizeBytesApprox).toBe(0);
    expect(result.spec.minRamMb).toBe(0);
    expect(result.spec.runtimeVersion).toBe("");
  });

  it("never substitutes this device's chipset for a missing target", () => {
    const result = importedBundleSpec("my-export.zip");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/does not say which chipset/i);
  });

  it("takes a declared chipset over the file name", () => {
    const result = importedBundleSpec(GALAXY, "sm8850");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.targetSoc).toBe("SM8850");
  });

  it("refuses a file that is not an archive at all", () => {
    const result = importedBundleSpec("model.gguf");
    expect(result.ok).toBe(false);
  });

  // The "Try anyway" toggle waives a refusal in npu-compat; it must not reach
  // this module. The declared target is the bundle's own, whatever the user
  // decided to do about the mismatch, so a refusal and a diagnostics line
  // still name what the archive was actually built for.
  it("keeps the For Galaxy target as the bundle declared it", () => {
    const result = importedBundleSpec(GALAXY);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.targetSoc).toBe(
      "QUALCOMM-SNAPDRAGON-8-ELITE-GEN5-FOR-GALAXY",
    );
    expect(result.spec.targetSoc).not.toBe("SM8850");
  });

  // Two exports of one model for two targets stay two installs. The generic
  // bundle that already works on this device must keep its own identity.
  it("gives the generic and the For Galaxy export different identities", () => {
    const generic = importedBundleSpec(GENERIC);
    const galaxy = importedBundleSpec(GALAXY);
    expect(generic.ok && galaxy.ok).toBe(true);
    if (!generic.ok || !galaxy.ok) return;
    expect(generic.spec.modelName).not.toBe(galaxy.spec.modelName);
    expect(generic.spec.targetSoc).not.toBe(galaxy.spec.targetSoc);
  });
});
