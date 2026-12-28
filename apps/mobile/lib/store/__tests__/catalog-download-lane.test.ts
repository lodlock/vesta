// G22-M2: a catalog download with an explicit runtime / compute choice, and
// the strict file rules of a quantization-specific entry.
//
//   • In a GenieX build a chat entry is never downloaded without a choice, and
//     a GenieX unit the declared quantization is not offered is refused before
//     anything is fetched.
//   • llama.cpp produces exactly one llama.cpp row. GenieX + unit produces that
//     row and then, only once it is ready, ONE M1 registration with that unit.
//   • A failed, cancelled or paused download registers nothing; a refused
//     registration leaves the llama.cpp row intact.
//   • The strict Q4_0 entry takes only its exact file with a published SHA-256,
//     never a fallback, and its file must declare Q4_0 in its own metadata.
//   • A Q4_0 file already on the device is not downloaded again.
//
// The registry is an in-memory table, so what is asserted is the rows that
// result, not the calls that were made.

import { settleEngine } from "../../bigmoe/one-entry";
import { resetCatalogQuantChecksForTests, useModelStore } from "../model-store";
import { finalizeModel, insertModel } from "../../models/model-registry";
import { deleteModelFile, downloadModel } from "../../models/download-manager";
import { readGgufFileMetadata } from "../../models/gguf-header";
import { listGgufFiles } from "../../models/hf-client";
import { locate, type AddressFile } from "../../models/direct-address";
import { isNpuBuild } from "../../native/npu";
import { saveGenieXModelComputeUnit } from "../../models/geniex-compute";
import { CATALOG } from "../../models/catalog";
import type { InstalledModel } from "../../models/types";

const DIR = "file:///docs/models/";
const REPO = "unsloth/Qwen3-4B-Instruct-2507-GGUF";
const Q4_0_FILE = "Qwen3-4B-Instruct-2507-Q4_0.gguf";
const Q4_K_M_FILE = "Qwen3-4B-Instruct-2507-Q4_K_M.gguf";
const Q4_0_SHA = "e0ba675d86ab277c61701c6793659b2ae801d95e3be791464c321e6fbf613be2";
const Q4_0 = CATALOG.find((c) => c.id === "qwen3-4b-instruct-2507-q4_0")!;
const Q4_K_M = CATALOG.find((c) => c.id === "qwen3-4b-instruct-2507")!;

const mockRows: InstalledModel[] = [];
let mockNextId = 1;
const mockConfig = new Map<string, string>();

jest.mock("../../models/direct-address", () => ({ ...jest.requireActual("../../models/direct-address"), locate: jest.fn() }));
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  getConfig: jest.fn(async (k: string) => mockConfig.get(k) ?? null),
  setConfig: jest.fn(async (k: string, v: string) => { if (k.startsWith("model_address:")) mockConfig.set(k, v); }),
  deleteConfig: jest.fn(async (k: string) => { mockConfig.delete(k); }),
}));
jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  getInfoAsync: jest.fn(async () => ({ exists: true, size: 1 })),
  copyAsync: jest.fn(async () => {}),
  makeDirectoryAsync: jest.fn(async () => {}),
  getFreeDiskStorageAsync: jest.fn(async () => 500e9),
  deleteAsync: jest.fn(async () => {}),
  moveAsync: jest.fn(async () => {}),
  createDownloadResumable: jest.fn(),
}));
jest.mock("../../models/model-registry", () => {
  const find = (id: string) => mockRows.find((r) => r.id === id);
  return {
    listInstalled: jest.fn(async () => mockRows.map((r) => ({ ...r }))),
    getModelById: jest.fn(async (id: string) => { const r = find(id); return r ? { ...r } : null; }),
    getActiveModel: jest.fn(async () => mockRows.find((r) => r.isActive) ?? null),
    insertModel: jest.fn(async (m: Partial<InstalledModel>) => {
      const row = {
        quant: null, sha256: null, trust: "unverified", backend: "llama_cpp", artifact: "gguf",
        runtimeModelName: null, sharedArtifactOf: null, ggufFileType: null, isActive: false,
        state: "downloading", bundleFiles: [], ...m, id: `row${mockNextId++}`,
      } as InstalledModel;
      mockRows.push(row);
      return { ...row };
    }),
    setModelState: jest.fn(async (id: string, state: InstalledModel["state"]) => { find(id)!.state = state; }),
    setResumeToken: jest.fn(async (id: string, resumeToken: string | null) => { Object.assign(find(id)!, { resumeToken }); }),
    finalizeModel: jest.fn(async (id: string, f: { sha256?: string | null; trust?: InstalledModel["trust"] }) => {
      Object.assign(find(id)!, { state: "ready", sha256: f.sha256 ?? null, trust: f.trust ?? "unverified" });
    }),
    setModelGgufMetadata: jest.fn(async (id: string, fileType: number | null, quant: string | null) => {
      Object.assign(find(id)!, { ggufFileType: fileType, quant });
    }),
    setModelThinkingCapability: jest.fn(async () => {}),
    finalizeBundle: jest.fn(async () => {}),
    setModelIntegrity: jest.fn(async (id: string, f: Partial<InstalledModel>) => { Object.assign(find(id)!, f); }),
    setActiveModel: jest.fn(async () => {}),
    clearActiveModel: jest.fn(async () => {}),
    removeModel: jest.fn(async (id: string) => {
      const i = mockRows.findIndex((r) => r.id === id);
      if (i >= 0) mockRows.splice(i, 1);
    }),
    otherRowsNamingFile: jest.fn(async () => []),
  };
});
jest.mock("../../native/npu", () => ({
  ...jest.requireActual("../../native/npu"),
  isNpuBuild: jest.fn(() => true),
  npuImportBundle: jest.fn(),
  npuRemoveBundle: jest.fn(async () => {}),
  npuBundleInfo: jest.fn(async () => null),
  onNpuPullProgress: jest.fn(() => () => {}),
}));
jest.mock("../../models/download-manager", () => ({
  MODELS_DIR: "file:///docs/models/",
  downloadModel: jest.fn(),
  cancelDownload: jest.fn(async () => {}),
  deleteModelFile: jest.fn(async () => {}),
  ensureModelsDir: jest.fn(async () => {}),
  modelPathFor: (f: string) => `file:///docs/models/${f}`,
}));
jest.mock("../../models/gguf-header", () => ({
  checkGgufFile: jest.fn(async () => ({ ok: true })),
  readGgufFileMetadata: jest.fn(),
}));
jest.mock("../../models/geniex-compute", () => ({
  ...jest.requireActual("../../models/geniex-compute"),
  saveGenieXModelComputeUnit: jest.fn(async () => {}),
}));
jest.mock("../../llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  unloadModel: jest.fn(async () => ({ receipts: [] })),
  validateGguf: jest.fn(async () => ({ ok: true, info: {} })),
  getModelInfo: jest.fn(() => ({ loaded: false })),
  isLoaded: jest.fn(() => false),
  loadedSession: jest.fn(() => null),
  lastCleanupReceipts: jest.fn(() => []),
  sessionMatches: jest.fn(() => false),
}));
jest.mock("../../models/device-caps", () => ({
  getDeviceCaps: jest.fn(async () => ({ freeBytes: 500e9, totalRamMb: 16384 })),
}));
jest.mock("../../bigmoe/one-entry", () => ({ settleEngine: jest.fn(async () => null) }));
jest.mock("../../orchestrator/session-warmer", () => ({ warmSessionCache: jest.fn() }));
jest.mock("../../llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
jest.mock("../../models/hf-client", () => ({
  listGgufFiles: jest.fn(),
  resolveUrl: jest.fn((repo: string, file: string) => `https://hf.invalid/${repo}/${file}`),
  fetchExpectedSha256: jest.fn(async () => null),
}));
jest.mock("../chat-store", () => ({
  useChatStore: { getState: () => ({ updateModelStatus: jest.fn() }), setState: jest.fn() },
}));

const m = <T extends (...a: never[]) => unknown>(f: T) => f as unknown as jest.MockedFunction<T>;

/** The live tree as it was on 2026-12-10 (the relevant part). */
const LISTING = [
  { path: "Qwen3-4B-Instruct-2507-F16.gguf", sizeBytes: 8_051_285_344, sha256: "f".repeat(64) },
  { path: "Qwen3-4B-Instruct-2507-Q4_0.gguf", sizeBytes: 2_375_773_280, sha256: Q4_0_SHA },
  { path: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", sizeBytes: 2_497_281_120, sha256: "3".repeat(64) },
];
const meta = (fileType: number) => ({ ok: true, version: 3, architecture: "qwen3", fileType });
const activate = jest.fn(async (_id: string) => {});
const genieXRows = () => mockRows.filter((r) => r.backend === "geniex_llama_cpp");
const llamaRows = () => mockRows.filter((r) => r.backend === "llama_cpp");

/** A completed, verified download of `file`. */
function downloads(file: string, sha256: string | null = Q4_0_SHA) {
  m(downloadModel).mockResolvedValue({
    ok: true, filePath: `${DIR}${file}`, sizeBytes: 1, sha256, verified: !!sha256,
  } as never);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRows.length = 0;
  mockNextId = 1;
  mockConfig.clear();
  resetCatalogQuantChecksForTests();
  m(isNpuBuild).mockReturnValue(true);
  m(listGgufFiles).mockResolvedValue(LISTING);
  m(readGgufFileMetadata).mockResolvedValue(meta(2) as never);
  downloads(Q4_0_FILE);
  useModelStore.setState({ installed: [], error: null, busy: false, progress: {}, activate });
});

describe("the explicit lane (D-M2-2)", () => {
  it("refuses a GenieX-build chat download with no choice, before listing or fetching anything", async () => {
    await useModelStore.getState().downloadFromCatalog(Q4_0);
    expect(listGgufFiles).not.toHaveBeenCalled();
    expect(downloadModel).not.toHaveBeenCalled();
    expect(mockRows).toEqual([]);
    expect(useModelStore.getState().error).toMatch(/Choose how to run/);
  });

  it("llama.cpp: exactly one llama.cpp row, with the metadata quantization recorded, and no registration", async () => {
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "llama_cpp" });
    expect(downloadModel).toHaveBeenCalledWith(expect.objectContaining({
      fileName: Q4_0_FILE, expectedSha256: Q4_0_SHA, verifySize: true,
    }));
    expect(mockRows).toHaveLength(1);
    expect(mockRows[0]).toMatchObject({
      backend: "llama_cpp", hfRepo: REPO, hfFile: Q4_0_FILE, state: "ready",
      quant: "Q4_0", ggufFileType: 2, trust: "verified_upstream",
    });
    expect(saveGenieXModelComputeUnit).not.toHaveBeenCalled();
    // The first model installed is auto-activated, as before G22-M2.
    expect(activate).toHaveBeenCalledWith(mockRows[0].id);
  });

  it("GenieX + HTP: the llama.cpp row, then — only once it is ready — one registration with that unit", async () => {
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "geniex_llama_cpp", unit: "npu" });
    const [orig] = llamaRows();
    const [alt] = genieXRows();
    expect(mockRows).toHaveLength(2);
    expect(orig).toMatchObject({ hfFile: Q4_0_FILE, state: "ready", quant: "Q4_0", ggufFileType: 2 });
    expect(alt).toMatchObject({
      artifact: "gguf", runtimeModelName: null, sharedArtifactOf: orig.id,
      filePath: orig.filePath, quant: "Q4_0", ggufFileType: 2, state: "ready",
    });
    expect(saveGenieXModelComputeUnit).toHaveBeenCalledWith(alt.id, "npu");
    // Ordering: the registration's insert came after the download was finalized.
    const finalized = m(finalizeModel).mock.invocationCallOrder[0];
    const registered = m(insertModel).mock.invocationCallOrder[1];
    expect(registered).toBeGreaterThan(finalized);
    // Exactly one download; nothing auto-activated on a runtime the user did not choose.
    expect(downloadModel).toHaveBeenCalledTimes(1);
    expect(activate).not.toHaveBeenCalled();
  });

  it("refuses a GenieX unit the declared quantization is not offered, before downloading", async () => {
    await useModelStore.getState().downloadFromCatalog(Q4_K_M, { runtime: "geniex_llama_cpp", unit: "hybrid" });
    expect(downloadModel).not.toHaveBeenCalled();
    expect(mockRows).toEqual([]);
    expect(useModelStore.getState().error).toMatch(/Q4_K_M has no Hexagon/);
  });

  it("a build without GenieX asks nothing and refuses a GenieX lane", async () => {
    m(isNpuBuild).mockReturnValue(false);
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "geniex_llama_cpp", unit: "cpu" });
    expect(downloadModel).not.toHaveBeenCalled();
    await useModelStore.getState().downloadFromCatalog(Q4_0);
    expect(llamaRows()).toHaveLength(1);
    expect(genieXRows()).toHaveLength(0);
  });
});

describe("a download that does not finish registers nothing", () => {
  it.each([
    ["fails", { ok: false, error: "network" }],
    ["is cancelled", { ok: false, canceled: true }],
    ["is paused", { ok: false, paused: true }],
  ])("when it %s", async (_label, outcome) => {
    m(downloadModel).mockResolvedValue(outcome as never);
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "geniex_llama_cpp", unit: "npu" });
    expect(genieXRows()).toHaveLength(0);
    expect(saveGenieXModelComputeUnit).not.toHaveBeenCalled();
  });

  it("leaves the verified llama.cpp row intact when the registration is refused, and says how to retry", async () => {
    m(saveGenieXModelComputeUnit).mockRejectedValueOnce(new Error("config write failed"));
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "geniex_llama_cpp", unit: "gpu" });
    expect(llamaRows()).toEqual([expect.objectContaining({ state: "ready", hfFile: Q4_0_FILE, quant: "Q4_0" })]);
    expect(genieXRows()).toHaveLength(0);
    expect(useModelStore.getState().error).toMatch(/downloaded and verified, but registering it for GenieX did not complete: .*config write failed.*Run with GenieX/);
  });
});

describe("the strict Q4_0 file (D-M2-3)", () => {
  it("never substitutes another file when the exact one is not listed", async () => {
    m(listGgufFiles).mockResolvedValue(LISTING.filter((f) => f.path !== Q4_0_FILE));
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "llama_cpp" });
    expect(downloadModel).not.toHaveBeenCalled();
    expect(useModelStore.getState().error).toMatch(/no longer lists Qwen3-4B-Instruct-2507-Q4_0\.gguf/);
  });

  it("refuses the exact file when the listing publishes no SHA-256 for it", async () => {
    m(listGgufFiles).mockResolvedValue(LISTING.map((f) => (f.path === Q4_0_FILE ? { ...f, sha256: null } : f)));
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "llama_cpp" });
    expect(downloadModel).not.toHaveBeenCalled();
    expect(useModelStore.getState().error).toMatch(/publishes no SHA-256/);
  });

  it("refuses without a listing, where the legacy Q4_K_M entry still falls back to its catalog hint", async () => {
    m(listGgufFiles).mockRejectedValue(new Error("offline"));
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "llama_cpp" });
    expect(downloadModel).not.toHaveBeenCalled();
    expect(useModelStore.getState().error).toMatch(/Could not list .* SHA-256 \(offline\)\. Nothing was downloaded/);

    downloads(Q4_K_M_FILE, null);
    await useModelStore.getState().downloadFromCatalog(Q4_K_M, { runtime: "llama_cpp" });
    expect(downloadModel).toHaveBeenCalledWith(expect.objectContaining({
      fileName: Q4_K_M_FILE, expectedSha256: null, verifySize: false,
    }));
  });

  it("a Q4_0 download whose metadata declares Q4_K_M is not labelled Q4_0 and gets no GenieX row", async () => {
    m(readGgufFileMetadata).mockResolvedValue(meta(15) as never);
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "geniex_llama_cpp", unit: "npu" });
    expect(llamaRows()).toEqual([expect.objectContaining({ quant: "Q4_K_M", ggufFileType: 15, state: "ready" })]);
    expect(genieXRows()).toHaveLength(0);
    expect(useModelStore.getState().error).toMatch(/metadata declares Q4_K_M, not Q4_0/);
  });

  it("unreadable metadata is not taken as Q4_0", async () => {
    m(readGgufFileMetadata).mockResolvedValue({ ok: false, error: "truncated header" } as never);
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "geniex_llama_cpp", unit: "npu" });
    expect(llamaRows()).toEqual([expect.objectContaining({ quant: null, ggufFileType: null })]);
    expect(genieXRows()).toHaveLength(0);
    expect(useModelStore.getState().error).toMatch(/could not be read \(truncated header\)/);
  });
});

describe("a Q4_0 file already on this device", () => {
  const added = (): InstalledModel => ({
    // What "Add from HuggingFace" writes: the repository's name, no quantization.
    id: "hf", displayName: "Qwen3-4B-Instruct-2507-GGUF", hfRepo: REPO, hfFile: Q4_0_FILE,
    filePath: `${DIR}${Q4_0_FILE}`, quant: null, sizeBytes: 2_375_773_280, minRamMb: null,
    chatTemplate: null, contextSize: 4096, role: "primary", state: "ready", resumeToken: null,
    sha256: Q4_0_SHA, trust: "verified_upstream", backend: "llama_cpp", artifact: "gguf", targetSoc: null,
    runtimeVersion: null, runtimeModelName: null, tokenizerPath: null, bundleFiles: [], chipsetOverride: false,
    thinking: null, thinkingPreference: null, sharedArtifactOf: null, ggufFileType: null, isActive: false,
    createdAt: 1,
  });

  it("is not downloaded again: its metadata is read and the GenieX choice registers it", async () => {
    mockRows.push(added());
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "geniex_llama_cpp", unit: "hybrid" });
    expect(listGgufFiles).not.toHaveBeenCalled();
    expect(downloadModel).not.toHaveBeenCalled();
    expect(mockRows.find((r) => r.id === "hf")).toMatchObject({ quant: "Q4_0", ggufFileType: 2 });
    expect(genieXRows()).toEqual([expect.objectContaining({ sharedArtifactOf: "hf" })]);
    expect(saveGenieXModelComputeUnit).toHaveBeenCalledWith(genieXRows()[0].id, "hybrid");
    expect(useModelStore.getState().error).toMatch(/nothing was downloaded/);
  });

  it("with the llama.cpp choice, says it is already there and downloads nothing", async () => {
    mockRows.push(added());
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "llama_cpp" });
    expect(downloadModel).not.toHaveBeenCalled();
    expect(mockRows).toHaveLength(1);
    expect(useModelStore.getState().error).toMatch(/already on this device as "Qwen3-4B-Instruct-2507-GGUF"\. Nothing was downloaded/);
  });

  it("a held file whose metadata is not Q4_0 is neither downloaded nor registered", async () => {
    mockRows.push(added());
    m(readGgufFileMetadata).mockResolvedValue(meta(15) as never);
    await useModelStore.getState().downloadFromCatalog(Q4_0, { runtime: "geniex_llama_cpp", unit: "npu" });
    expect(downloadModel).not.toHaveBeenCalled();
    expect(genieXRows()).toHaveLength(0);
    expect(useModelStore.getState().error).toMatch(/declares Q4_K_M, not Q4_0\. Nothing was downloaded or registered/);
  });
});

describe("a download that stopped", () => {
  const FILE = "Qwen3-4B-Instruct-2507-Q4_K_M.gguf";
  const stopped = () => mockRows.find((r) => r.hfFile === FILE)!;
  beforeEach(async () => {
    m(downloadModel).mockResolvedValue({ ok: false, interrupted: true, sizeBytes: 700, error: "connection lost" } as never);
    await useModelStore.getState().downloadFromRepo(REPO, LISTING[2], "Big");
  });

  it("keeps its row, and Continue finishes that same row", async () => {
    expect(stopped()).toMatchObject({ state: "error", resumeToken: "700" });
    downloads(FILE, LISTING[2].sha256);
    await Promise.all([1, 2].map(() => useModelStore.getState().continueDownload(stopped().id)));
    expect(downloadModel).toHaveBeenCalledTimes(2); // the first attempt and one continuation
    expect(downloadModel).toHaveBeenLastCalledWith(expect.objectContaining({
      modelId: stopped().id, continuePartial: true, expectedSha256: LISTING[2].sha256,
    }));
    expect(mockRows).toHaveLength(1);
    expect(stopped()).toMatchObject({ state: "ready" });
  });

  it("also continues when the app was closed in the middle of it", async () => {
    Object.assign(stopped(), { state: "downloading", resumeToken: null });
    downloads(FILE, LISTING[2].sha256);
    await useModelStore.getState().continueDownload(stopped().id);
    expect(downloadModel).toHaveBeenLastCalledWith(expect.objectContaining({ continuePartial: true }));
  });

  it("does not join bytes of a file that has changed since", async () => {
    m(listGgufFiles).mockResolvedValue([{ ...LISTING[2], sha256: "9".repeat(64) }]);
    await useModelStore.getState().continueDownload(stopped().id);
    expect(downloadModel).toHaveBeenLastCalledWith(expect.objectContaining({
      continuePartial: false, expectedSha256: "9".repeat(64),
    }));
  });

  it("changes nothing without a connection", async () => {
    m(listGgufFiles).mockRejectedValue(new Error("offline"));
    await useModelStore.getState().continueDownload(stopped().id);
    expect(downloadModel).toHaveBeenCalledTimes(1);
    expect(stopped()).toMatchObject({ state: "error", resumeToken: "700" });
    expect(useModelStore.getState().progress).toEqual({});
    expect(useModelStore.getState().error).toMatch(/could not continue: offline/);
  });

  it("offers no Continue after a failed integrity check", async () => {
    m(downloadModel).mockResolvedValue({ ok: false, error: "SHA-256 mismatch" } as never);
    await useModelStore.getState().continueDownload(stopped().id);
    expect(stopped()).toMatchObject({ state: "error", resumeToken: null });
  });
});

describe("a direct address", () => {
  const file: AddressFile = {
    address: "https://files.example.com/x.gguf?key=secret", url: "https://cdn.example.com/x.gguf?sig=secret",
    host: "files.example.com", fileName: "x.gguf", size: 1000, ranges: true, version: "one",
    name: "X", architecture: "qwen3", quant: "Q4_K_M",
  };
  const get = (over: Partial<AddressFile> = {}, sha256: string | null = null) =>
    useModelStore.getState().downloadFromAddress({ ...file, ...over }, { displayName: "X", quant: "Q4_K_M", sha256 });

  it("becomes an ordinary model, checked only by a checksum of the user's", async () => {
    downloads("x.gguf", null);
    await get();
    expect(mockRows[0]).toMatchObject({ hfRepo: null, hfFile: "x.gguf", quant: "Q4_K_M", state: "ready", trust: "unverified" });
    expect(useModelStore.getState().error).toMatch(/not checked against a known checksum/);
    expect(JSON.stringify(mockRows)).not.toMatch(/secret/);
    expect([...mockConfig]).toEqual([]);
    mockRows.length = 0;
    downloads("x.gguf", "4".repeat(64));
    await get({}, "4".repeat(64));
    expect(mockRows[0]).toMatchObject({ trust: "verified_user_checksum" });
  });

  it("goes on after a break when the server still has the same file, and else begins again", async () => {
    m(downloadModel).mockResolvedValue({ ok: false, interrupted: true, sizeBytes: 700, error: `lost ${file.url}` } as never);
    await get();
    expect(mockRows[0]).toMatchObject({ state: "error", resumeToken: "700" });
    expect(useModelStore.getState().error).toBe("lost cdn.example.com");
    const now = { url: "https://cdn.example.com/x.gguf?sig=new", size: 1000, ranges: true, version: "one" };
    m(locate).mockResolvedValue(now);
    await useModelStore.getState().continueDownload(mockRows[0].id);
    expect(locate).toHaveBeenCalledWith(file.address);
    expect(downloadModel).toHaveBeenLastCalledWith(expect.objectContaining({ url: now.url, continuePartial: true }));
    m(locate).mockResolvedValue({ ...now, version: "two" });
    await useModelStore.getState().continueDownload(mockRows[0].id);
    expect(downloadModel).toHaveBeenLastCalledWith(expect.objectContaining({ continuePartial: false }));
    await useModelStore.getState().remove(mockRows[0].id);
    expect([...mockConfig]).toEqual([]);
  });

  it("keeps no part of a file that cannot be continued", async () => {
    m(downloadModel).mockResolvedValue({ ok: false, error: "broken" } as never);
    await get({ ranges: false });
    expect(m(downloadModel).mock.calls[0][0].mayContinue).toBeUndefined();
    expect(deleteModelFile).toHaveBeenCalledWith(`${DIR}x.gguf`);
    expect(mockRows[0]).toMatchObject({ state: "error", resumeToken: null });
  });
});

describe("what starts by itself", () => {
  const big = { path: "Expert-Q4.gguf", sizeBytes: 21_200_000_000, sha256: "5".repeat(64) };
  const expert = m(settleEngine);
  beforeEach(() => {
    expert.mockResolvedValue(null);
    downloads(big.path, big.sha256);
  });
  const get = () => useModelStore.getState().downloadFromRepo(REPO, big, "Expert");

  it("loads nothing when the model is too large and no engine suits it", async () => {
    await get();
    expect(mockRows[0]).toMatchObject({ state: "ready" });
    expect(activate).not.toHaveBeenCalled();
  });

  it("starts a model that is too large for memory when the NPU engine takes it", async () => {
    expert.mockImplementation(async (model) => ({ ...model, backend: "bigmoe" }));
    await get();
    expect(activate.mock.calls).toEqual([[mockRows[0].id]]);
    // Nobody is in front of a finished download, so nothing is asked.
    expect(expert).toHaveBeenCalledWith(expect.anything(), false);
  });

  it("changes nothing while another model is selected", async () => {
    mockRows.push({ id: "mine", isActive: true, state: "ready", filePath: `${DIR}mine.gguf` } as InstalledModel);
    await get();
    expect(expert).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it("does not take a model that is too large when the selected one is deleted", async () => {
    await get();
    mockRows.push({ ...mockRows[0], id: "mine", isActive: true, filePath: `${DIR}mine.gguf`, sizeBytes: 1e9 });
    await useModelStore.getState().remove("mine");
    expect(activate).not.toHaveBeenCalled();
  });
});
