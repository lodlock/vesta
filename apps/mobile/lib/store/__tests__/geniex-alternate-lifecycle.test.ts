// G22-M1: an installed GGUF registered a second time for the GenieX llama.cpp
// lane, from registration to delete.
//
//   • registration reads the file's metadata, inserts ONE row naming the same
//     path, saves the user's chosen mode for it, and never copies, imports,
//     downloads or touches the original row;
//   • a refused registration writes nothing;
//   • deleting EITHER row while the other still names the file keeps the bytes,
//     and the last row to go takes them;
//   • deleting the row that is NOT loaded leaves the other row's session alone.

import { useModelStore } from "../model-store";
import {
  getModelById,
  insertModel,
  listInstalled,
  otherRowsNamingFile,
  removeModel,
} from "../../models/model-registry";
import { deleteModelFile, downloadModel } from "../../models/download-manager";
import { readGgufFileMetadata } from "../../models/gguf-header";
import { npuImportBundle, npuRemoveBundle } from "../../native/npu";
import { saveGenieXModelComputeUnit } from "../../models/geniex-compute";
import { getModelInfo, isLoaded, loadedSession, unloadModel } from "../../llm/llm-engine";
import type { InstalledModel } from "../../models/types";

const DIR = "file:///docs/models/";
const PATH = `${DIR}Qwen3-4B-Instruct-2507-Q4_K_M.gguf`;

jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  getConfig: jest.fn(async () => null),
  setConfig: jest.fn(async () => {}),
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
jest.mock("../../models/model-registry", () => ({
  listInstalled: jest.fn(async () => []),
  getModelById: jest.fn(async () => null),
  getActiveModel: jest.fn(async () => null),
  insertModel: jest.fn(async (m) => ({ ...m, id: "alt" })),
  setModelState: jest.fn(async () => {}),
  setResumeToken: jest.fn(async () => {}),
  finalizeModel: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
  finalizeBundle: jest.fn(async () => {}),
  setModelIntegrity: jest.fn(async () => {}),
  setActiveModel: jest.fn(async () => {}),
  clearActiveModel: jest.fn(async () => {}),
  removeModel: jest.fn(async () => {}),
  otherRowsNamingFile: jest.fn(async () => []),
}));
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
  unloadModel: jest.fn(async () => {}),
  validateGguf: jest.fn(async () => ({ ok: true })),
  getModelInfo: jest.fn(() => ({ loaded: false })),
  isLoaded: jest.fn(() => false),
  loadedSession: jest.fn(() => null),
  lastCleanupReceipts: jest.fn(() => []),
  sessionMatches: jest.fn(() => false),
}));
jest.mock("../../models/device-caps", () => ({
  getDeviceCaps: jest.fn(async () => ({ freeBytes: 500e9, totalRamMb: 16384 })),
}));
jest.mock("../../orchestrator/session-warmer", () => ({ warmSessionCache: jest.fn() }));
jest.mock("../../llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
jest.mock("../../models/hf-client", () => ({
  listGgufFiles: jest.fn(async () => [{ path: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", sizeBytes: 2_497_281_120, sha256: null }]),
  resolveUrl: jest.fn(() => "https://example.invalid/x"),
  fetchExpectedSha256: jest.fn(async () => null),
}));
jest.mock("../chat-store", () => ({
  useChatStore: { getState: () => ({ updateModelStatus: jest.fn() }), setState: jest.fn() },
}));

const m = <T extends (...a: never[]) => unknown>(f: T) => f as unknown as jest.MockedFunction<T>;

const original = (over: Partial<InstalledModel> = {}): InstalledModel => ({
  id: "orig", displayName: "Qwen3 4B Instruct 2507", hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF",
  hfFile: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", filePath: PATH, quant: "Q4_K_M", sizeBytes: 2_497_281_120,
  minRamMb: null, chatTemplate: null, contextSize: 4096, role: "primary", state: "ready", resumeToken: null,
  sha256: "a".repeat(64), trust: "verified_upstream", backend: "llama_cpp", artifact: "gguf", targetSoc: null,
  runtimeVersion: null, runtimeModelName: null, tokenizerPath: null, bundleFiles: [], chipsetOverride: false,
  thinking: null, thinkingPreference: null, sharedArtifactOf: null, ggufFileType: null, isActive: false,
  createdAt: 1, ...over,
});
const alternate = (over: Partial<InstalledModel> = {}): InstalledModel => original({
  id: "alt", displayName: "Qwen3 4B Instruct 2507 (GenieX)", backend: "geniex_llama_cpp",
  sharedArtifactOf: "orig", ggufFileType: 15, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  useModelStore.setState({ installed: [], error: null, busy: false });
  m(readGgufFileMetadata).mockResolvedValue({ ok: true, version: 3, architecture: "qwen3", fileType: 15 });
});

describe("registering an alternate", () => {
  beforeEach(() => {
    m(listInstalled).mockResolvedValue([original()]);
    m(getModelById).mockImplementation(async (id) => (id === "orig" ? original() : null));
  });

  it("inserts one row over the same path with the chosen mode, and nothing else", async () => {
    const id = await useModelStore.getState().registerGenieXAlternate("orig", "gpu");
    expect(id).toBe("alt");
    expect(m(insertModel)).toHaveBeenCalledTimes(1);
    expect(m(insertModel).mock.calls[0][0]).toMatchObject({
      filePath: PATH, backend: "geniex_llama_cpp", artifact: "gguf", runtimeModelName: null,
      sharedArtifactOf: "orig", ggufFileType: 15, quant: "Q4_K_M", state: "ready",
    });
    expect(m(saveGenieXModelComputeUnit)).toHaveBeenCalledWith("alt", "gpu");
    // No copy, no manager import, no file removal, no change to the original.
    expect(m(npuImportBundle)).not.toHaveBeenCalled();
    expect(m(deleteModelFile)).not.toHaveBeenCalled();
    expect(m(removeModel)).not.toHaveBeenCalled();
    expect(useModelStore.getState().error).toBeNull();
  });

  it("refuses HTP for Q4_K_M and writes nothing", async () => {
    await expect(useModelStore.getState().registerGenieXAlternate("orig", "npu")).resolves.toBeNull();
    expect(m(insertModel)).not.toHaveBeenCalled();
    expect(useModelStore.getState().error).toMatch(/no Hexagon/);
  });

  it("refuses a file whose metadata disagrees with its name, and writes nothing", async () => {
    m(readGgufFileMetadata).mockResolvedValue({ ok: true, version: 3, architecture: "qwen3", fileType: 2 });
    await expect(useModelStore.getState().registerGenieXAlternate("orig", "cpu")).resolves.toBeNull();
    expect(m(insertModel)).not.toHaveBeenCalled();
    expect(useModelStore.getState().error).toMatch(/metadata declares Q4_0/);
  });

  it("refuses a second registration without reading the file", async () => {
    m(listInstalled).mockResolvedValue([original(), alternate()]);
    await useModelStore.getState().registerGenieXAlternate("orig", "cpu");
    expect(m(readGgufFileMetadata)).not.toHaveBeenCalled();
    expect(m(insertModel)).not.toHaveBeenCalled();
  });

  it("removes the new row again if the chosen mode cannot be saved", async () => {
    m(saveGenieXModelComputeUnit).mockRejectedValueOnce(new Error("disk full"));
    await expect(useModelStore.getState().registerGenieXAlternate("orig", "cpu")).resolves.toBeNull();
    expect(m(removeModel)).toHaveBeenCalledWith("alt");
    expect(m(deleteModelFile)).not.toHaveBeenCalled();
  });
});

describe("deleting shared bytes", () => {
  it("deleting the ORIGINAL while the alternate names the file keeps the file", async () => {
    m(getModelById).mockResolvedValue(original());
    m(otherRowsNamingFile).mockResolvedValue([alternate()]);
    await useModelStore.getState().remove("orig");
    expect(m(removeModel)).toHaveBeenCalledWith("orig");
    expect(m(deleteModelFile)).not.toHaveBeenCalled();
    expect(m(npuRemoveBundle)).not.toHaveBeenCalled();
  });

  it("deleting the ALTERNATE while the original names the file keeps the file", async () => {
    m(getModelById).mockResolvedValue(alternate());
    m(otherRowsNamingFile).mockResolvedValue([original()]);
    await useModelStore.getState().remove("alt");
    expect(m(removeModel)).toHaveBeenCalledWith("alt");
    expect(m(deleteModelFile)).not.toHaveBeenCalled();
    // A path registration has no manager entry to remove.
    expect(m(npuRemoveBundle)).not.toHaveBeenCalled();
  });

  it.each([["original", original()], ["alternate", alternate()]])(
    "the last row to go (%s) takes the file", async (_l, row) => {
      m(getModelById).mockResolvedValue(row);
      m(otherRowsNamingFile).mockResolvedValue([]);
      await useModelStore.getState().remove(row.id);
      expect(m(deleteModelFile)).toHaveBeenCalledWith(PATH);
      expect(m(removeModel)).toHaveBeenCalledWith(row.id);
    });

  it("deleting the original leaves the alternate's live session alone", async () => {
    m(getModelById).mockResolvedValue(original());
    m(otherRowsNamingFile).mockResolvedValue([alternate()]);
    m(getModelInfo).mockReturnValue({ loaded: true, path: PATH });
    m(isLoaded).mockReturnValue(true);
    m(loadedSession).mockReturnValue({ modelId: "alt" } as never);
    await useModelStore.getState().remove("orig");
    expect(m(unloadModel)).not.toHaveBeenCalled();
    expect(m(removeModel)).toHaveBeenCalledWith("orig");
    expect(m(deleteModelFile)).not.toHaveBeenCalled();
  });

  it("deleting the row whose session is live unloads it first, and stops if that fails", async () => {
    m(getModelById).mockResolvedValue(alternate());
    m(otherRowsNamingFile).mockResolvedValue([original()]);
    m(getModelInfo).mockReturnValue({ loaded: true, path: PATH });
    m(isLoaded).mockReturnValue(true);
    m(loadedSession).mockReturnValue({ modelId: "alt" } as never);
    m(unloadModel).mockRejectedValueOnce(new Error("teardown failed"));
    await expect(useModelStore.getState().remove("alt")).rejects.toThrow();
    expect(m(unloadModel)).toHaveBeenCalledTimes(1);
    expect(m(removeModel)).not.toHaveBeenCalled();
    expect(m(deleteModelFile)).not.toHaveBeenCalled();
  });
});

describe("downloading over a file another row names", () => {
  it("refuses to download the catalog file while an alternate still names it", async () => {
    // The original was deleted; the alternate now holds the file at the
    // catalog's own download path.
    m(listInstalled).mockResolvedValue([alternate()]);
    await useModelStore.getState().downloadFromCatalog({
      id: "qwen3-4b-2507", displayName: "Qwen3 4B Instruct 2507", description: "", hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF",
      preferredFile: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", quant: "Q4_K_M", sizeBytesApprox: 2.5e9, minRamMb: 6000,
      paramsB: 4, contextSize: 4096, role: "primary", recommendedFor: "phone", supportsTools: true, license: "apache-2.0",
    // G22-M2 (D-M2-2): a GenieX build downloads a chat entry only with an explicit lane.
    }, { runtime: "llama_cpp" });
    expect(m(insertModel)).not.toHaveBeenCalled();
    expect(m(downloadModel)).not.toHaveBeenCalled();
    expect(m(deleteModelFile)).not.toHaveBeenCalled();
    expect(useModelStore.getState().error).toMatch(/already on this device as "Qwen3 4B Instruct 2507 \(GenieX\)"/);
  });
});
