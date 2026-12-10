// G22-M2: a catalog card owns a row by (repository, file, metadata
// quantization, provenance) — never by repository alone.

import {
  catalogCardRows, catalogEntryForRow, needsQuantCheck, pickStrictCatalogFile,
} from "../catalog-identity";
import { genieXOffersForQuant } from "../geniex-gguf-lane";
import { downloadLaneOptions, genieXRuntimeState, genieXUnitOptions, laneForKey } from "../../../components/ComputeChooser";
import { CATALOG } from "../catalog";
import type { CatalogModel, InstalledModel } from "../types";

const REPO = "unsloth/Qwen3-4B-Instruct-2507-GGUF";
const DIR = "file:///data/user/0/com.postcog.lodnarb/files/models/";
const Q4_K_M = CATALOG.find((c) => c.id === "qwen3-4b-instruct-2507")!;
const Q4_0 = CATALOG.find((c) => c.id === "qwen3-4b-instruct-2507-q4_0")!;

function row(id: string, file: string, over: Partial<InstalledModel> = {}): InstalledModel {
  return {
    id, displayName: Q4_K_M.displayName, hfRepo: REPO, hfFile: file, filePath: `${DIR}${file}`,
    quant: "Q4_K_M", sizeBytes: 1, minRamMb: 4096, chatTemplate: null, contextSize: 4096,
    role: "primary", state: "ready", resumeToken: null, sha256: "ab".repeat(32), trust: "verified",
    backend: "llama_cpp", artifact: "gguf", targetSoc: null, runtimeVersion: null,
    runtimeModelName: null, tokenizerPath: null, bundleFiles: [], chipsetOverride: false,
    thinking: null, thinkingPreference: null, isActive: false, createdAt: 0,
    sharedArtifactOf: null, ggufFileType: null, ...over,
  } as InstalledModel;
}
// As stored on the owner's device before G22-M2 (see models-geniex-alternate.test.tsx).
const ownerQ4KM = row("q4", "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", { isActive: true });
const q40 = (over: Partial<InstalledModel> = {}) => row("q40", "Qwen3-4B-Instruct-2507-Q4_0.gguf", {
  displayName: Q4_0.displayName, quant: "Q4_0", ggufFileType: 2, ...over,
});
// "Add from HuggingFace" writes the repository's name and no quantization.
const added = (file: string, over: Partial<InstalledModel> = {}) =>
  row(`hf-${file}`, file, { displayName: "Qwen3-4B-Instruct-2507-GGUF", quant: null, ...over });

const owner = (r: InstalledModel) => catalogEntryForRow(r, CATALOG)?.id ?? null;

describe("catalogEntryForRow", () => {
  it("keeps the owner's pre-M2 Q4_K_M row on the Q4_K_M card", () => {
    expect(owner(ownerQ4KM)).toBe(Q4_K_M.id);
  });

  it("gives a Q4_0 row only to the Q4_0 card", () => {
    expect(owner(q40())).toBe(Q4_0.id);
  });

  it("keeps a GGUF added by hand from the same repository off both cards", () => {
    expect(owner(added("Qwen3-4B-Instruct-2507-Q5_K_M.gguf"))).toBeNull();
    expect(owner(added("Qwen3-4B-Instruct-2507-Q4_K_S.gguf"))).toBeNull();
  });

  it("gives a hand-added copy of an entry's exact file to that entry: the bytes are the same", () => {
    expect(owner(added("Qwen3-4B-Instruct-2507-Q4_K_M.gguf"))).toBe(Q4_K_M.id);
  });

  it("keeps a pre-M2 catalog download that took a fallback file on its card, by its catalog provenance", () => {
    expect(owner(row("fb", "Qwen3-4B-Instruct-2507-UD-Q4_K_XL.gguf"))).toBe(Q4_K_M.id);
  });

  it("does not let a strict entry adopt a ready file whose metadata is unread or says otherwise", () => {
    expect(owner(q40({ ggufFileType: null }))).toBeNull();
    expect(owner(q40({ ggufFileType: 15, quant: "Q4_K_M" }))).toBeNull();
    // Nor does the mismatched file fall through to the Q4_K_M card.
    expect(owner(q40({ ggufFileType: 15, displayName: Q4_K_M.displayName, quant: "Q4_K_M" }))).toBeNull();
  });

  it("keeps a strict entry's in-flight download on its card, where progress and Cancel live", () => {
    expect(owner(q40({ state: "downloading", ggufFileType: null, quant: null }))).toBe(Q4_0.id);
    expect(owner(q40({ state: "paused", ggufFileType: null, quant: null }))).toBe(Q4_0.id);
  });

  it("never gives a card a GenieX registration, a manager-imported GGUF or an NPU bundle", () => {
    expect(owner(row("alt", ownerQ4KM.hfFile!, { backend: "geniex_llama_cpp", sharedArtifactOf: "q4" }))).toBeNull();
    expect(owner(row("mgr", ownerQ4KM.hfFile!, { backend: "geniex_llama_cpp", runtimeModelName: "x" }))).toBeNull();
    expect(owner(row("npu", ownerQ4KM.hfFile!, { backend: "qualcomm_npu", artifact: "qairt_context" }))).toBeNull();
  });

  it("leaves a row two entries could claim by provenance unassigned", () => {
    const twin: CatalogModel = { ...Q4_K_M, id: "twin", preferredFile: "Other-Q4_K_M.gguf" };
    expect(catalogEntryForRow(row("fb", "Qwen3-4B-Instruct-2507-UD-Q4_K_XL.gguf"), [...CATALOG, twin])).toBeNull();
  });
});

describe("catalogCardRows", () => {
  it("shows one row per card, prefers the exact file, and leaves a second claimant for Installed", () => {
    const fallback = row("fb", "Qwen3-4B-Instruct-2507-UD-Q4_K_XL.gguf");
    const cards = catalogCardRows(CATALOG, [fallback, ownerQ4KM, q40(), added("Qwen3-4B-Instruct-2507-Q5_K_M.gguf")]);
    expect(cards.get(Q4_K_M.id)?.id).toBe("q4");
    expect(cards.get(Q4_0.id)?.id).toBe("q40");
    expect([...cards.values()].map((r) => r.id)).not.toContain("fb");
  });

  it("negative control: the pre-M2 repository-only rule puts the Q4_0 and hand-added rows on the Q4_K_M card", () => {
    // What `installedByRepo` did. These tests discriminate because this rule
    // gives a different answer for the rows above.
    const repoOnly = (entry: CatalogModel, rows: InstalledModel[]) => rows.find((r) => r.hfRepo === entry.hfRepo);
    expect(repoOnly(Q4_K_M, [q40(), ownerQ4KM])?.id).toBe("q40");
    expect(repoOnly(Q4_0, [ownerQ4KM, q40()])?.id).toBe("q4");
  });
});

describe("needsQuantCheck", () => {
  it("is true only for a ready, unread copy of a strict entry's exact file", () => {
    expect(needsQuantCheck(added("Qwen3-4B-Instruct-2507-Q4_0.gguf"), CATALOG)).toBe(true);
    expect(needsQuantCheck(q40(), CATALOG)).toBe(false);
    expect(needsQuantCheck(q40({ ggufFileType: null, state: "downloading" }), CATALOG)).toBe(false);
    expect(needsQuantCheck(ownerQ4KM, CATALOG)).toBe(false);
  });
});

describe("pickStrictCatalogFile", () => {
  const listing = [
    { path: "Qwen3-4B-Instruct-2507-F16.gguf", sizeBytes: 8, sha256: "f".repeat(64) },
    { path: "Qwen3-4B-Instruct-2507-Q4_0.gguf", sizeBytes: 2_375_773_280, sha256: "e0".repeat(32) },
  ];
  it("takes only the exact file, with its digest", () => {
    expect(pickStrictCatalogFile(listing, Q4_0)).toEqual({ ok: true, file: listing[1] });
  });
  it("never falls back to the first file or a quant-substring match", () => {
    const pick = pickStrictCatalogFile([listing[0], { path: "x-Q4_0_4_4.gguf", sizeBytes: 1, sha256: "a".repeat(64) }], Q4_0);
    expect(pick.ok).toBe(false);
  });
  it("refuses the exact file without a published SHA-256", () => {
    const pick = pickStrictCatalogFile([{ ...listing[1], sha256: null }], Q4_0);
    expect(pick).toEqual({ ok: false, reason: expect.stringMatching(/publishes no SHA-256/) });
  });
});

describe("the chooser's options come from the lane's compatibility answer", () => {
  const usable = genieXRuntimeState({ probed: true, available: true });
  it("Q4_0 offers all four GenieX units; Q4_K_M only CPU and GPU, with the reason", () => {
    expect(genieXUnitOptions(genieXOffersForQuant("Q4_0"), usable).every((o) => o.disabledReason === null)).toBe(true);
    const km = genieXUnitOptions(genieXOffersForQuant("Q4_K_M"), usable);
    expect(km.map((o) => [o.key, o.disabledReason === null])).toEqual([
      ["geniex:cpu", true], ["geniex:gpu", true], ["geniex:npu", false], ["geniex:hybrid", false],
    ]);
    expect(km[2].disabledReason).toMatch(/Q4_K_M has no Hexagon/);
  });
  it("lists llama.cpp first at download, and every option is labelled by runtime and unit", () => {
    const opts = downloadLaneOptions(genieXOffersForQuant("Q4_0"), usable);
    expect(opts.map((o) => o.label)).toEqual([
      "llama.cpp (llama.rn) · CPU",
      "GenieX llama.cpp · CPU (GenieX llama.cpp) · experimental",
      "GenieX llama.cpp · Adreno GPU (OpenCL) · experimental",
      "GenieX llama.cpp · HTP / NPU only · experimental",
      "GenieX llama.cpp · HTP + CPU hybrid · experimental",
    ]);
  });
  it("disables every GenieX unit when the runtime was probed and did not start; unknown is not unavailable", () => {
    const down = genieXRuntimeState({ probed: true, available: false, reason: "boom" });
    expect(genieXUnitOptions(genieXOffersForQuant("Q4_0"), down).every((o) => o.disabledReason?.includes("boom"))).toBe(true);
    expect(genieXRuntimeState({ probed: false, available: false }).usable).toBe(true);
  });
  it("maps keys back to lanes and refuses keys it did not make", () => {
    expect(laneForKey("llama_cpp")).toEqual({ runtime: "llama_cpp" });
    expect(laneForKey("geniex:hybrid")).toEqual({ runtime: "geniex_llama_cpp", unit: "hybrid" });
    expect(laneForKey("geniex:tpu")).toBeNull();
  });
});
