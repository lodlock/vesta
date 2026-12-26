// A local bundle import must stay local.
//
// From a physical test: a local Galaxy SM8850-AD .zip was picked with "Try
// anyway" enabled, and instead of unpacking, the install failed with
// `geniex_model_pull_failed (rc=-100000)` — GENIEX_ERROR_COMMON_UNKNOWN, which
// the runtime returns when manifest inference fails, before any transfer. The
// archive was never read.
//
// The cause was the identifier, not the file. The curated card's *Import
// bundle* button handed its own catalog entry to `importNpuBundle`, so the
// request went out under `pullModelName: "ai-hub-models/Qwen3-4B-Instruct-2507"`
// with `hub: "AUTO"` — the combination Qualcomm documents as routing the prefix
// to AI HUB. GenieX resolved a hub model; the .zip on disk was beside the
// point. It also dropped the chipset override and substituted the ENTRY's
// target (SM8850) for the one the archive declares (the For Galaxy target).
//
// What must hold: a local import addresses the manager by the archive's OWN
// identity, through importBundle, and nothing on this path can reach
// `npuPull` / `ModelManagerWrapper.pull`.

import { useModelStore } from "../model-store";
import { insertModel } from "../../models/model-registry";
import { npuPull, npuImportBundle } from "../../native/npu";
import { importedBundleSpec } from "../../models/npu-bundle-identity";
import * as FileSystem from "expo-file-system/legacy";

jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  getConfig: jest.fn(async () => null),
  setConfig: jest.fn(async () => {}),
}));
jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  cacheDirectory: "file:///cache/",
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
  getActiveModel: jest.fn(async () => ({ id: "other" })),
  insertModel: jest.fn(async (m) => ({ ...m, id: "row1" })),
  setModelState: jest.fn(async () => {}),
  setResumeToken: jest.fn(async () => {}),
  finalizeModel: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
  finalizeBundle: jest.fn(async () => {}),
  setModelIntegrity: jest.fn(async () => {}),
  setActiveModel: jest.fn(async () => {}),
  removeModel: jest.fn(async () => {}),
}));
jest.mock("../../native/npu", () => ({
  ...jest.requireActual("../../native/npu"),
  npuPull: jest.fn(),
  npuImportBundle: jest.fn(),
  npuRemoveBundle: jest.fn(async () => {}),
  npuBundleInfo: jest.fn(async () => null),
  onNpuPullProgress: jest.fn(() => () => {}),
}));
jest.mock("../../models/download-manager", () => ({
  downloadModel: jest.fn(),
  cancelDownload: jest.fn(async () => {}),
  deleteModelFile: jest.fn(async () => {}),
  ensureModelsDir: jest.fn(async () => {}),
  modelPathFor: (f: string) => `file:///docs/models/${f}`,
}));
jest.mock("../../models/gguf-header", () => ({
  checkGgufFile: jest.fn(async () => ({ ok: true })),
}));
jest.mock("../../llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  unloadModel: jest.fn(async () => {}),
  validateGguf: jest.fn(async () => ({ ok: true })),
  getModelInfo: jest.fn(() => ({ loaded: false })),
}));
jest.mock("../../models/device-caps", () => ({
  getDeviceCaps: jest.fn(async () => ({ freeBytes: 500e9, totalRamMb: 16384 })),
}));
jest.mock("../../orchestrator/session-warmer", () => ({ warmSessionCache: jest.fn() }));
jest.mock("../../llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
jest.mock("../chat-store", () => ({
  useChatStore: { getState: () => ({ updateModelStatus: jest.fn() }) },
}));
// The compatibility gate has its own tests (npu-compat). Stubbed to "no
// objection" so this reaches the routing decision, which is what is under test
// — the override's job is to make this gate say yes, and it does so there.
jest.mock("../../llm/backends/registry", () => ({
  ...jest.requireActual("../../llm/backends/registry"),
  npuRefusalFor: jest.fn(() => null),
}));

const mockPull = npuPull as jest.MockedFunction<typeof npuPull>;
const mockImport = npuImportBundle as jest.MockedFunction<typeof npuImportBundle>;
const mockInsert = insertModel as jest.MockedFunction<typeof insertModel>;
const mockCopy = FileSystem.copyAsync as jest.MockedFunction<typeof FileSystem.copyAsync>;
const mockDelete = FileSystem.deleteAsync as jest.MockedFunction<typeof FileSystem.deleteAsync>;

// Qualcomm's current published export: the "For Galaxy" target, on a device
// that reports plain SM8850.
const GALAXY_ZIP =
  "qwen3_4b_instruct_2507-genie-w4a16-qualcomm_snapdragon_8_elite_gen5_for_galaxy.zip";
const URI = "content://com.android.providers.downloads/document/42";

const imported = (files: { path: string; sizeBytes: number }[]) => ({
  modelName: "imported/qwen3_4b_instruct_2507-w4a16",
  modelPath: "/data/geniex/models/imported",
  modelDir: "/data/geniex/models/imported",
  tokenizerPath: "/data/geniex/models/imported/tokenizer.json",
  runtimeId: "qairt",
  files,
  totalBytes: files.reduce((n, f) => n + f.sizeBytes, 0),
});

const COMPLETE = [
  { path: "metadata.json", sizeBytes: 4096 },
  { path: "tokenizer.json", sizeBytes: 2_500_000 },
  { path: "tokenizer_config.json", sizeBytes: 8192 },
  { path: "weights_1.bin", sizeBytes: 2_380_000_000 },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockCopy.mockResolvedValue(undefined);
  mockDelete.mockResolvedValue(undefined);
  useModelStore.setState({
    error: null,
    busy: false,
    installed: [],
    npuInstallErrors: {},
    npu: { inBuild: true, available: true, soc: "SM8850" } as never,
  });
});

describe("local ZIP staging lifetime", () => {
  it.each(["success", "failure"] as const)(
    "keeps the written ZIP while native import is pending, then cleans up on %s",
    async (outcome) => {
      const stagedFiles = new Set<string>();
      let finish!: () => void;
      let fail!: (error: Error) => void;
      const nativeCompletion = new Promise<ReturnType<typeof imported>>((resolve, reject) => {
        finish = () => resolve(imported(COMPLETE));
        fail = reject;
      });
      let entered!: () => void;
      const nativeEntered = new Promise<void>((resolve) => { entered = resolve; });
      mockCopy.mockImplementation(async ({ from, to }) => {
        expect(from).toBe(URI);
        stagedFiles.add(to);
      });
      mockDelete.mockImplementation(async (path) => { stagedFiles.delete(path); });
      mockImport.mockImplementation((config) => {
        // Import must receive the same staging URI copyAsync actually wrote.
        expect(stagedFiles.has(config.localPath)).toBe(true);
        entered();
        return nativeCompletion as ReturnType<typeof npuImportBundle>;
      });

      const importing = useModelStore.getState().importNpuBundle(
        galaxySpec(), URI, { chipsetOverride: true },
      );
      await nativeEntered;
      const staged = mockImport.mock.calls[0][0].localPath;
      expect(staged).toBe("file:///cache/npu-import/bundle-row1.zip");
      expect(stagedFiles.has(staged)).toBe(true);
      expect(mockDelete).not.toHaveBeenCalled();

      if (outcome === "success") finish();
      else fail(new Error("LOCALFS import failed"));
      await importing;

      expect(mockDelete).toHaveBeenCalledTimes(1);
      expect(mockDelete).toHaveBeenCalledWith(staged, { idempotent: true });
      expect(stagedFiles.has(staged)).toBe(false);
      expect(mockPull).not.toHaveBeenCalled();
      expect(useModelStore.getState().error).toEqual(
        outcome === "success" ? null : expect.stringContaining("LOCALFS import failed"),
      );
    },
  );

  it("waits for content URI materialization before starting native import", async () => {
    let finishCopy!: () => void;
    let copying!: () => void;
    const copyStarted = new Promise<void>((resolve) => { copying = resolve; });
    mockCopy.mockImplementation(() => {
      copying();
      return new Promise<void>((resolve) => { finishCopy = resolve; });
    });
    mockImport.mockResolvedValue(imported(COMPLETE) as never);

    const importing = useModelStore.getState().importNpuBundle(galaxySpec(), URI);
    await copyStarted;
    expect(mockImport).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();

    finishCopy();
    await importing;
    expect(mockImport).toHaveBeenCalledTimes(1);
    expect(mockImport.mock.calls[0][0].localPath).toBe(mockCopy.mock.calls[0][0].to);
  });
});

function galaxySpec() {
  const derived = importedBundleSpec(GALAXY_ZIP);
  if (!derived.ok) throw new Error(derived.message);
  return derived.spec;
}

describe("a local bundle import with the chipset override", () => {
  it("goes through importBundle and never through pull", async () => {
    mockImport.mockResolvedValue(imported(COMPLETE) as never);
    const spec = galaxySpec();

    await useModelStore
      .getState()
      .importNpuBundle(spec, URI, { chipsetOverride: true });

    // The whole point: the manager is asked to IMPORT a path, not to fetch a
    // model by name.
    expect(mockImport).toHaveBeenCalledTimes(1);
    expect(mockPull).not.toHaveBeenCalled();

    const sent = mockImport.mock.calls[0][0];
    expect(sent.localPath).toBeTruthy();
    // No hub org in the identifier. `ai-hub-models/` + AUTO is what routed a
    // local archive's install into AI Hub manifest inference.
    expect(sent.modelName).toMatch(/^imported\//);
    expect(sent.modelName).not.toMatch(/ai-hub-models|qualcomm\//);
  });

  it("keeps the archive's declared target and records the override", async () => {
    mockImport.mockResolvedValue(imported(COMPLETE) as never);

    await useModelStore
      .getState()
      .importNpuBundle(galaxySpec(), URI, { chipsetOverride: true });

    const row = mockInsert.mock.calls[0][0];
    expect(row.targetSoc).toBe("QUALCOMM-SNAPDRAGON-8-ELITE-GEN5-FOR-GALAXY");
    expect(row.targetSoc).not.toBe("SM8850");
    expect(row.chipsetOverride).toBe(true);
    expect(row.backend).toBe("qualcomm_npu");
  });

  it("stays local with the override off, too", async () => {
    mockImport.mockResolvedValue(imported(COMPLETE) as never);

    await useModelStore.getState().importNpuBundle(galaxySpec(), URI);

    expect(mockImport).toHaveBeenCalledTimes(1);
    expect(mockPull).not.toHaveBeenCalled();
    expect(mockInsert.mock.calls[0][0].chipsetOverride).toBe(false);
  });
});
