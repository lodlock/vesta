// G22-M1: which compute units an alternate GenieX registration is offered,
// when one may be created, and what its row says.

import {
  alternateEligibility,
  alternateRow,
  filenameQuantHint,
  genieXComputeOffers,
  genieXUnitRefusal,
  ggufFileTypeLabel,
  isGenieXPathRegistration,
} from "../geniex-gguf-lane";
import type { GgufMetadata } from "../gguf-header";
import type { InstalledModel } from "../types";

const DIR = "file:///data/user/0/com.postcog.lodnarb/files/models/";

function row(over: Partial<InstalledModel> = {}): InstalledModel {
  return {
    id: "orig", displayName: "Qwen3 4B Instruct 2507", hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF",
    hfFile: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", filePath: `${DIR}Qwen3-4B-Instruct-2507-Q4_K_M.gguf`,
    quant: "Q4_K_M", sizeBytes: 2_497_281_120, minRamMb: 6000, chatTemplate: "{{tpl}}", contextSize: 4096,
    role: "primary", state: "ready", resumeToken: null, sha256: "a".repeat(64), trust: "verified_upstream",
    backend: "llama_cpp", artifact: "gguf", targetSoc: null, runtimeVersion: null, runtimeModelName: null,
    tokenizerPath: null, bundleFiles: [], chipsetOverride: false, thinking: null, thinkingPreference: null,
    sharedArtifactOf: null, ggufFileType: null, isActive: true, createdAt: 1, ...over,
  };
}

const meta = (fileType: number | null, over: Partial<GgufMetadata> = {}): GgufMetadata =>
  ({ ok: true, version: 3, architecture: "qwen3", name: null, fileType, quantizationVersion: 2, ...over });
const ctx = { genieXInBuild: true, modelsDir: DIR };

describe("labels and hints", () => {
  it("maps llama_ftype values, and leaves removed or unknown ones unknown", () => {
    expect(ggufFileTypeLabel(2)).toBe("Q4_0");
    expect(ggufFileTypeLabel(15)).toBe("Q4_K_M");
    expect(ggufFileTypeLabel(4)).toBeNull();
    expect(ggufFileTypeLabel(99)).toBeNull();
    expect(ggufFileTypeLabel(null)).toBeNull();
  });

  it("reads a quant tag from a name as a hint, longest first", () => {
    expect(filenameQuantHint("Qwen3-4B-Instruct-2507-Q4_K_M.gguf")).toBe("Q4_K_M");
    expect(filenameQuantHint("model-q4_0.gguf")).toBe("Q4_0");
    expect(filenameQuantHint("x-Q2_K_S.gguf")).toBe("Q2_K_S");
    expect(filenameQuantHint("model-BF16.gguf")).toBe("BF16");
    expect(filenameQuantHint("model.gguf")).toBeNull();
  });
});

describe("compute offers", () => {
  const alt = (quant: string | null) => ({ backend: "geniex_llama_cpp" as const, artifact: "gguf" as const,
    runtimeModelName: null, quant, sharedArtifactOf: "orig" });

  it("Q4_K_M: CPU and GPU only; HTP and hybrid refused with the reason", () => {
    const offers = genieXComputeOffers(alt("Q4_K_M"));
    expect(offers.filter((o) => o.offered).map((o) => o.unit)).toEqual(["cpu", "gpu"]);
    expect(genieXUnitRefusal(alt("Q4_K_M"), "npu")).toMatch(/no Hexagon \(HTP\) kernels/);
    expect(genieXUnitRefusal(alt("Q4_K_M"), "hybrid")).toMatch(/no Hexagon/);
    expect(genieXUnitRefusal(alt("Q4_K_M"), "gpu")).toBeNull();
  });

  it.each(["Q4_0", "Q4_1", "Q8_0", "IQ4_NL", "MXFP4_MOE"])("%s: all four units", (q) => {
    expect(genieXComputeOffers(alt(q)).every((o) => o.offered)).toBe(true);
  });

  it("unknown quantization: CPU and GPU only", () => {
    expect(genieXComputeOffers(alt(null)).filter((o) => o.offered).map((o) => o.unit)).toEqual(["cpu", "gpu"]);
    expect(genieXUnitRefusal(alt(null), "npu")).toMatch(/not known/);
  });

  it("a manager-imported row keeps every unit, as before G22-M1", () => {
    const managed = { ...alt("Q4_K_M"), runtimeModelName: "local/x" };
    expect(isGenieXPathRegistration(managed)).toBe(false);
    expect(genieXComputeOffers(managed).every((o) => o.offered)).toBe(true);
  });

  it("only a declared, linked GenieX GGUF with no manager name is a path registration", () => {
    expect(isGenieXPathRegistration(alt("Q4_0"))).toBe(true);
    // A declared GenieX GGUF that merely lost its manager key is malformed, not a path registration.
    expect(isGenieXPathRegistration({ ...alt("Q4_0"), sharedArtifactOf: null })).toBe(false);
    expect(isGenieXPathRegistration({ ...alt("Q4_0"), backend: "llama_cpp" })).toBe(false);
    expect(isGenieXPathRegistration({ ...alt("Q4_0"), backend: undefined })).toBe(false);
    expect(isGenieXPathRegistration({ ...alt("Q4_0"), artifact: "qairt_context" })).toBe(false);
  });
});

describe("alternateEligibility", () => {
  it("admits an installed Q4_K_M from the metadata, not the catalog label", () => {
    expect(alternateEligibility(row({ quant: "whatever" }), [row()], meta(15), ctx))
      .toEqual({ ok: true, quant: "Q4_K_M", fileType: 15, warnings: [] });
  });

  it("refuses when the file name and the metadata disagree", () => {
    const v = alternateEligibility(row(), [row()], meta(2), ctx);
    expect(v).toEqual({ ok: false, reason: expect.stringMatching(/name says Q4_K_M .* metadata declares Q4_0/) });
  });

  it("admits an undeclared or unknown file_type with a warning (CPU/GPU only)", () => {
    const named = row({ hfFile: "model.gguf", filePath: `${DIR}model.gguf` });
    const a = alternateEligibility(named, [named], meta(null), ctx);
    expect(a).toMatchObject({ ok: true, quant: null, warnings: [expect.stringMatching(/no general\.file_type/)] });
    const b = alternateEligibility(named, [named], meta(99), ctx);
    expect(b).toMatchObject({ ok: true, quant: null, warnings: [expect.stringMatching(/99/)] });
  });

  it.each([
    ["no GenieX in the build", row(), [], meta(15), { ...ctx, genieXInBuild: false }, /no Qualcomm GenieX/],
    ["row gone", null, [], meta(15), ctx, /no longer installed/],
    ["not ready", row({ state: "downloading" }), [], meta(15), ctx, /not ready/],
    ["a QAIRT bundle", row({ backend: "qualcomm_npu", artifact: "qairt_context" }), [], meta(15), ctx, /not an installed llama\.cpp GGUF/],
    ["a manager-owned GGUF", row({ backend: "geniex_llama_cpp", runtimeModelName: "local/x" }), [], meta(15), ctx, /not an installed llama\.cpp GGUF/],
    ["outside the models dir", row({ filePath: "file:///sdcard/x-Q4_K_M.gguf" }), [], meta(15), ctx, /own model directory/],
    ["nested in the models dir", row({ filePath: `${DIR}sub/x-Q4_K_M.gguf` }), [], meta(15), ctx, /own model directory/],
    ["unreadable metadata", row(), [], { ok: false, error: "bad magic" }, ctx, /could not be read: bad magic/],
    ["no architecture", row(), [], meta(15, { architecture: null }), ctx, /architecture/],
  ] as const)("refuses: %s", (_label, original, installed, m, c, reason) => {
    const v = alternateEligibility(original as InstalledModel | null, installed as unknown as InstalledModel[], m as GgufMetadata, c);
    expect(v.ok).toBe(false);
    expect((v as { reason: string }).reason).toMatch(reason);
  });

  it("refuses a second registration, by link or by path", () => {
    const byLink = row({ id: "alt", backend: "geniex_llama_cpp", sharedArtifactOf: "orig", filePath: "other" });
    expect(alternateEligibility(row(), [row(), byLink], meta(15), ctx)).toMatchObject({ ok: false, reason: expect.stringMatching(/already has/) });
    const byPath = row({ id: "alt2", backend: "geniex_llama_cpp", sharedArtifactOf: null });
    expect(alternateEligibility(row(), [row(), byPath], meta(15), ctx)).toMatchObject({ ok: false });
  });

  it.each(["embedding", "router"] as const)("refuses a %s model: GenieX is a chat lane", (role) => {
    const v = alternateEligibility(row({ role }), [row({ role })], meta(15), ctx);
    expect(v.ok).toBe(false);
    expect(v.ok ? "" : v.reason).toMatch(new RegExp(`${role} model`));
  });

  it("refuses an alternate of an alternate", () => {
    expect(alternateEligibility(row({ sharedArtifactOf: "x" }), [], meta(15), ctx))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/itself an alternate/) });
  });
});

describe("alternateRow", () => {
  it("names the same bytes, on the declared lane, with the metadata quantization", () => {
    const original = row();
    const r = alternateRow(original, { ok: true, quant: "Q4_K_M", fileType: 15, warnings: [] });
    expect(r).toMatchObject({
      filePath: original.filePath, sizeBytes: original.sizeBytes, sha256: original.sha256,
      trust: "verified_upstream", backend: "geniex_llama_cpp", artifact: "gguf", runtimeModelName: null,
      sharedArtifactOf: "orig", ggufFileType: 15, quant: "Q4_K_M", state: "ready", chipsetOverride: false,
      hfRepo: original.hfRepo, hfFile: original.hfFile, chatTemplate: original.chatTemplate,
    });
    expect(r.id).toBeUndefined();
    expect(r.displayName).toBe("Qwen3 4B Instruct 2507 (GenieX)");
    expect(isGenieXPathRegistration({ ...r, artifact: "gguf" })).toBe(true);
  });
});
