// What the ModelManager is told a model IS.
//
// `pullInputFrom()` in LodnarbNpuModule.kt hardcoded `ModelType.LLM` for every
// pull and every import. That was harmless while the only installable rows were
// LLMs. It stopped being harmless when the Models screen began offering the
// five VLM rows Qualcomm publishes Snapdragon 8 Elite Gen 5 assets for: the
// card said VLM, the native boundary said LLM, and the boundary is the one that
// gets written down. The runtime persists the type into the installed bundle's
// own manifest — `ModelManifest` carries `ModelType` beside `ModelName` and
// `Precision` — and hands it back from `getType()`, so a wrong value outlives
// the session that wrote it and sits on disk beside gigabytes of weights.
//
// These tests follow the value the whole way: hub row -> CompatibleHubModel ->
// NpuInstallSpec -> npuPull() -> the serialised JSON the native side parses.
// The Kotlin half of the contract is `modelTypeFrom()`, which maps an absent
// type to LLM silently and an unrecognised one to LLM loudly.

import { useModelStore, resetNpuInstallStateForTests } from "../model-store";
import { npuPull, npuPullRequest } from "../../native/npu";
import { getConfig } from "../../storage/database";
import { resetPullTrace } from "../../models/npu-pull-trace";
import { wireModelType, type CompatibleHubModel } from "../../models/npu-hub";
import { NPU_CATALOG } from "../../models/npu-catalog";

jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  cacheDirectory: "file:///cache/",
  getInfoAsync: jest.fn(async () => ({ exists: true, size: 1 })),
  readAsStringAsync: jest.fn(async () => {
    throw new Error("no cache");
  }),
  writeAsStringAsync: jest.fn(async () => {}),
  getFreeDiskStorageAsync: jest.fn(async () => 500e9),
  deleteAsync: jest.fn(async () => {}),
  makeDirectoryAsync: jest.fn(async () => {}),
  copyAsync: jest.fn(async () => {}),
  moveAsync: jest.fn(async () => {}),
  createDownloadResumable: jest.fn(),
}));
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  getConfig: jest.fn(async () => null),
  setConfig: jest.fn(async () => {}),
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
  npuCancelPull: jest.fn(),
  npuRemoveBundle: jest.fn(async () => {}),
  npuBundleInfo: jest.fn(async () => null),
  npuResolveAlias: jest.fn(async () => null),
  npuHubModels: jest.fn(async () => ({ models: [] })),
  npuHubPullability: jest.fn(async () => null),
  npuLogDiagnostic: jest.fn(),
  onNpuPullProgress: jest.fn(() => () => {}),
}));
jest.mock("../../models/npu-ready", () => ({
  prepareNpuBackend: jest.fn(async () => ({
    inBuild: true,
    available: true,
    soc: "SM8850",
    canonicalSoc: "SM8850",
    chipsets: [{ name: "Snapdragon 8 Elite Gen 5 QRD", aliases: ["SM8850"] }],
    reason: null,
  })),
  resetNpuReadinessForTests: jest.fn(),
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
jest.mock("../../llm/backends/registry", () => ({
  ...jest.requireActual("../../llm/backends/registry"),
  npuRefusalFor: jest.fn(() => null),
}));

const mockPull = npuPull as jest.MockedFunction<typeof npuPull>;
const mockConfig = getConfig as jest.MockedFunction<typeof getConfig>;

/** A hub row exactly as `breakDownHubModels()` produces one. */
const row = (name: string, modelType: string): CompatibleHubModel => ({
  entry: {
    name,
    modelType,
    chipsets: ["qualcomm-snapdragon-8-elite-gen5"],
  },
  hubChipsetKey: "qualcomm-snapdragon-8-elite-gen5",
  canonicalSoc: "SM8850",
});

// Three of the device's real rows, with the types listHubModels() reports.
const GEMMA = row("qualcomm/Gemma-4-E4B-it", "VLM");
const INTERN = row("qualcomm/Intern3.5-VL-2B", "VLM");
const QWEN = row("qualcomm/Qwen3-4B-Instruct-2507", "LLM");

/** The first pull request, as the native side will actually parse it. */
const sentRequest = () =>
  npuPullRequest(mockPull.mock.calls[0][0]) as unknown as Record<string, unknown>;

beforeEach(() => {
  jest.clearAllMocks();
  resetNpuInstallStateForTests();
  resetPullTrace();
  mockConfig.mockResolvedValue(null);
  mockPull.mockResolvedValue({
    modelName: "x",
    modelPath: "/data/geniex/models/x",
    modelDir: "/data/geniex/models/x",
    tokenizerPath: "/data/geniex/models/x/tokenizer.json",
    runtimeId: "qairt",
    files: [
      { path: "metadata.json", sizeBytes: 4096 },
      { path: "part1_of_4.bin", sizeBytes: 1_000_000 },
      { path: "tokenizer.json", sizeBytes: 4096 },
    ],
    totalBytes: 1_008_192,
  } as never);
  useModelStore.setState({
    error: null,
    busy: false,
    installed: [],
    npuInstallErrors: {},
    npuCanceling: {},
    progress: {},
    npu: { inBuild: true, available: true, soc: "SM8850" } as never,
  });
});

describe("the type the hub reported is the type the pull carries", () => {
  it("sends Gemma-4-E4B-it as VLM", async () => {
    await useModelStore.getState().installHubModel(GEMMA);
    expect(sentRequest().modelType).toBe("VLM");
  });

  it("sends Intern3.5-VL-2B as VLM", async () => {
    await useModelStore.getState().installHubModel(INTERN);
    expect(sentRequest().modelType).toBe("VLM");
  });

  it("still sends Qwen3-4B-Instruct-2507 as LLM", async () => {
    await useModelStore.getState().installHubModel(QWEN);
    expect(sentRequest().modelType).toBe("LLM");
  });

  it("changes nothing else about the QAIRT Qwen request", async () => {
    await useModelStore.getState().installHubModel(QWEN);
    expect(sentRequest()).toEqual({
      modelName: "qualcomm/Qwen3-4B-Instruct-2507",
      // The SoC id, never the catalogue's asset key.
      chipset: "SM8850",
      hub: "AIHUB",
      displayName: "Qwen3-4B-Instruct-2507",
      modelType: "LLM",
      // `precision` stays absent: null keys are dropped so none of them
      // crosses as the four-character word "null".
    });
  });

  it("carries the type on a VLM row without touching the rest of it", async () => {
    await useModelStore.getState().installHubModel(GEMMA);
    expect(sentRequest()).toEqual({
      modelName: "qualcomm/Gemma-4-E4B-it",
      chipset: "SM8850",
      hub: "AIHUB",
      displayName: "Gemma-4-E4B-it",
      modelType: "VLM",
    });
  });

  // The rule is the type the runtime reported, never the identifier.
  it("reads the type off the row, not off the name", async () => {
    // A well-known LLM identifier, typed VLM by the hub, goes out as VLM.
    await useModelStore
      .getState()
      .installHubModel(row("qualcomm/Qwen3-4B-Instruct-2507", "VLM"));
    expect(sentRequest().modelType).toBe("VLM");
  });
});

describe("callers with no type to give", () => {
  // Existing persisted and catalog rows carry no explicit type and must behave
  // exactly as they did: no key at all, and the native side resolves an absent
  // modelType to ModelType.LLM.
  it("sends no modelType key for a curated catalog install", async () => {
    const entry = NPU_CATALOG[0];
    // A live hub answer that lists it, so the install takes the same "listed"
    // branch a hub row takes. Set directly rather than through the native mock:
    // a fresh snapshot makes loadNpuHub() return without asking anybody.
    useModelStore.setState({
      npuHub: {
        snapshot: {
          models: [
            {
              name: entry.modelName,
              modelType: "LLM",
              chipsets: ["qualcomm-snapdragon-8-elite-gen5"],
            },
          ],
          checkedAt: Date.now(),
          cached: false,
        },
        error: null,
        checking: false,
      },
      npu: {
        inBuild: true,
        available: true,
        soc: "SM8850",
        canonicalSoc: "SM8850",
        chipsets: [
          {
            name: "Snapdragon 8 Elite Gen 5 QRD",
            aliases: ["SM8850", "qualcomm-snapdragon-8-elite-gen5"],
          },
        ],
      } as never,
    });

    await useModelStore.getState().installNpuModel(entry);

    expect(mockPull).toHaveBeenCalledTimes(1);
    // The catalogue row says nothing about the type, so neither does the
    // request — and the native side falls back to ModelType.LLM, exactly as it
    // did when it was hardcoded there.
    expect("modelType" in sentRequest()).toBe(false);
    // Everything the entry DOES carry still goes out unchanged.
    expect(sentRequest().precision).toBe(entry.precision);
    expect(sentRequest().chipset).toBe("SM8850");
  });

  it("drops a null type rather than sending the word 'null'", () => {
    // The same defect that once sent the precision "null" to the runtime.
    const request = npuPullRequest({
      modelName: "qualcomm/X",
      chipset: "SM8850",
      modelType: null,
    }) as unknown as Record<string, unknown>;
    expect("modelType" in request).toBe(false);
  });
});

describe("the wire value itself", () => {
  it("is the SDK enum's own member name", () => {
    // com.geniex.sdk.bean.ModelType has exactly these two members.
    expect(wireModelType("LLM")).toBe("LLM");
    expect(wireModelType("VLM")).toBe("VLM");
  });

  it("normalises whatever casing the bridge handed over", () => {
    expect(wireModelType(" vlm ")).toBe("VLM");
    expect(wireModelType("Llm")).toBe("LLM");
  });

  it("says nothing rather than guessing, for anything it does not know", () => {
    // Absent, empty, and a type this build has never seen all mean one thing to
    // the native side: use the default, do not claim a type.
    expect(wireModelType(null)).toBeNull();
    expect(wireModelType(undefined)).toBeNull();
    expect(wireModelType("")).toBeNull();
    expect(wireModelType("IMAGE_GEN")).toBeNull();
  });
});
