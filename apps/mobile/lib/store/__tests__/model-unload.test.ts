// Unloading the active local model without removing it or activating another.
//
// What must hold:
//   1. Unload releases native/backend resources (unloadModel() called) and clears
//      active state in both registry (clearActiveModel()) and chat store (updateModelStatus()).
//   2. Installed model files and metadata remain intact in 'ready' state.
//   3. Config preference 'active_model_id' is preserved across unload.
//   4. Diagnostics reflect the unloaded state: loaded is false, runtime owner is null,
//      active model is null.
//   5. Unload does NOT auto-promote another installed model.
//   6. Concurrent unloads are single-flighted via unloadInFlight().
//   7. A previously unloaded model can be re-activated without downloading.
//   8. Unload failure clears is_active in SQLite to avoid auto-reload loop on focus,
//      surfaces the error, and does not touch model files.
//   9. Competing operations (activate, remove) await in-flight unload and refuse to
//      proceed destructively if unload fails.

import {
  useModelStore,
  unloadInFlight,
  activationInFlight,
  getRuntimeFault,
  resetRuntimeFaultForTests,
} from "../model-store";
import {
  getModelById,
  getActiveModel,
  setActiveModel,
  clearActiveModel,
  removeModel,
  listInstalled,
} from "../../models/model-registry";
import {
  loadModel,
  unloadModel,
  getModelInfo,
  sessionMatches,
  loadedBackendId,
  isLoaded,
} from "../../llm/llm-engine";
import { npuBundleInfo } from "../../native/npu";
import { deleteModelFile } from "../../models/download-manager";
import { describeLoadedRuntime } from "../../diagnostics/sections";
import type { InstalledModel } from "../../models/types";
import { useChatStore } from "../chat-store";

jest.mock("../../storage/database", () => {
  const configStore: Record<string, string> = { active_model_id: "m1" };
  return {
    getConfig: jest.fn(async (key: string) => configStore[key] ?? null),
    setConfig: jest.fn(async (key: string, val: string) => {
      configStore[key] = val;
    }),
  };
});

jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  cacheDirectory: "file:///cache/",
  getInfoAsync: jest.fn(async () => ({ exists: true, size: 2_500_000_000 })),
  copyAsync: jest.fn(async () => {}),
  makeDirectoryAsync: jest.fn(async () => {}),
  getFreeDiskStorageAsync: jest.fn(async () => 500e9),
  deleteAsync: jest.fn(async () => {}),
  moveAsync: jest.fn(async () => {}),
  readAsStringAsync: jest.fn(async () => {
    throw new Error("no cache");
  }),
  writeAsStringAsync: jest.fn(async () => {}),
  createDownloadResumable: jest.fn(),
}));

jest.mock("../../models/model-registry", () => ({
  listInstalled: jest.fn(async () => []),
  getModelById: jest.fn(),
  getActiveModel: jest.fn(async () => null),
  insertModel: jest.fn(async (m) => ({ ...m, id: "m1" })),
  setModelState: jest.fn(async () => {}),
  setResumeToken: jest.fn(async () => {}),
  finalizeModel: jest.fn(async () => {}),
  finalizeBundle: jest.fn(async () => {}),
  setModelIntegrity: jest.fn(async () => {}),
  setActiveModel: jest.fn(async () => {}),
  clearActiveModel: jest.fn(async () => {}),
  removeModel: jest.fn(async () => {}),
}));

jest.mock("../../native/npu", () => ({
  ...jest.requireActual("../../native/npu"),
  npuBundleInfo: jest.fn(async () => ({ modelName: "qualcomm/Qwen3-4B" })),
  npuRemoveBundle: jest.fn(async () => {}),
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
  sessionMatches: jest.fn(() => false),
  loadedBackendId: jest.fn(() => null),
  isLoaded: jest.fn(() => false),
}));

jest.mock("../../models/device-caps", () => ({
  getDeviceCaps: jest.fn(async () => ({ freeBytes: 500e9, totalRamMb: 16384 })),
}));

jest.mock("../../orchestrator/session-warmer", () => ({
  warmSessionCache: jest.fn(async () => {}),
}));

jest.mock("../../llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));

const mockUpdateModelStatus = jest.fn();
jest.mock("../chat-store", () => ({
  useChatStore: {
    getState: () => ({
      updateModelStatus: mockUpdateModelStatus,
      modelLoaded: false,
    }),
  },
}));

const mockGetModel = getModelById as jest.MockedFunction<typeof getModelById>;
const mockGetActive = getActiveModel as jest.MockedFunction<typeof getActiveModel>;
const mockSetActive = setActiveModel as jest.MockedFunction<typeof setActiveModel>;
const mockClearActive = clearActiveModel as jest.MockedFunction<typeof clearActiveModel>;
const mockRemoveModel = removeModel as jest.MockedFunction<typeof removeModel>;
const mockListInstalled = listInstalled as jest.MockedFunction<typeof listInstalled>;
const mockLoad = loadModel as jest.MockedFunction<typeof loadModel>;
const mockUnload = unloadModel as jest.MockedFunction<typeof unloadModel>;
const mockInfo = getModelInfo as jest.MockedFunction<typeof getModelInfo>;
const mockIsLoaded = isLoaded as jest.MockedFunction<typeof isLoaded>;
const mockLoadedBackendId = loadedBackendId as jest.MockedFunction<typeof loadedBackendId>;
const mockDeleteFile = deleteModelFile as jest.MockedFunction<typeof deleteModelFile>;

function sampleModel(overrides: Partial<InstalledModel> = {}): InstalledModel {
  return {
    id: "m1",
    displayName: "Gemma 3 4B Instruct",
    hfRepo: "google/gemma-3-4b-it-gguf",
    hfFile: "gemma-3-4b-it-Q4_K_M.gguf",
    filePath: "file:///docs/models/gemma-3-4b-it-Q4_K_M.gguf",
    quant: "Q4_K_M",
    sizeBytes: 2_500_000_000,
    minRamMb: 6144,
    chatTemplate: null,
    contextSize: 4096,
    role: "primary",
    state: "ready",
    resumeToken: null,
    sha256: null,
    trust: "verified_upstream",
    backend: "llama_cpp",
    artifact: "gguf",
    targetSoc: null,
    runtimeVersion: null,
    runtimeModelName: null,
    tokenizerPath: null,
    bundleFiles: [],
    isActive: true,
    createdAt: 1000,
    ...overrides,
  };
}

function secondModel(): InstalledModel {
  return sampleModel({
    id: "m2",
    displayName: "Qwen 2.5 3B",
    hfFile: "qwen-2.5-3b-Q4_K_M.gguf",
    filePath: "file:///docs/models/qwen-2.5-3b-Q4_K_M.gguf",
    isActive: false,
  });
}

const settleMicrotasks = () => new Promise((r) => setImmediate(r));

describe("Model Unload Operation", () => {
  let activeModelObj: InstalledModel;
  let installedList: InstalledModel[];

  beforeEach(() => {
    jest.clearAllMocks();
    activeModelObj = sampleModel({ isActive: true });
    installedList = [activeModelObj, secondModel()];

    mockGetModel.mockImplementation(async (id: string) => {
      return installedList.find((m) => m.id === id) ?? null;
    });
    mockGetActive.mockImplementation(async () => {
      return installedList.find((m) => m.isActive) ?? null;
    });
    mockListInstalled.mockImplementation(async () => installedList);
    mockClearActive.mockImplementation(async () => {
      for (const m of installedList) {
        m.isActive = false;
      }
    });
    mockSetActive.mockImplementation(async (id: string) => {
      for (const m of installedList) {
        m.isActive = m.id === id;
      }
    });

    mockIsLoaded.mockReturnValue(true);
    mockLoadedBackendId.mockReturnValue("llama_cpp");
    mockInfo.mockReturnValue({ loaded: true, modelName: "Gemma 3 4B Instruct" } as never);
    mockUnload.mockImplementation(async () => {
      mockIsLoaded.mockReturnValue(false);
      mockLoadedBackendId.mockReturnValue(null);
    });
    mockLoad.mockImplementation(async () => {
      mockIsLoaded.mockReturnValue(true);
      mockLoadedBackendId.mockReturnValue("llama_cpp");
    });

    resetRuntimeFaultForTests();
    useModelStore.setState({
      error: null,
      busy: false,
      unloading: false,
      runtimeFault: null,
      activating: null,
      installed: [...installedList],
      activationErrors: {},
    });
  });

  describe("Lifecycle and state transitions", () => {
    it("releases native resources, clears active state in registry and chat store, but leaves model installed and ready", async () => {
      expect(useModelStore.getState().unloading).toBe(false);
      expect(mockIsLoaded()).toBe(true);

      const unloadPromise = useModelStore.getState().unload();
      expect(useModelStore.getState().unloading).toBe(true);

      await unloadPromise;

      // 1. Native engine unload was called
      expect(mockUnload).toHaveBeenCalledTimes(1);

      // 2. Registry active flag cleared
      expect(mockClearActive).toHaveBeenCalledTimes(1);

      // 3. Chat store status synchronized
      expect(mockUpdateModelStatus).toHaveBeenCalled();

      // 4. Model store state updated
      expect(useModelStore.getState().unloading).toBe(false);

      // 5. Model files and installation metadata are NOT touched
      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
      const modelInRegistry = installedList.find((m) => m.id === "m1");
      expect(modelInRegistry?.state).toBe("ready");
      expect(modelInRegistry?.filePath).toBe("file:///docs/models/gemma-3-4b-it-Q4_K_M.gguf");

      // 6. Active model in registry is now null
      const currentActive = await mockGetActive();
      expect(currentActive).toBeNull();
    });

    it("does not auto-promote or activate another installed model on unload", async () => {
      await useModelStore.getState().unload();

      // Neither m1 nor m2 should be active
      const currentActive = await mockGetActive();
      expect(currentActive).toBeNull();
      expect(installedList[0].isActive).toBe(false);
      expect(installedList[1].isActive).toBe(false);
      expect(mockSetActive).not.toHaveBeenCalled();
      expect(mockLoad).not.toHaveBeenCalled();
    });

    it("reflects unloaded state in diagnostics (owner is null, active model is none)", async () => {
      await useModelStore.getState().unload();

      mockIsLoaded.mockReturnValue(false);
      mockLoadedBackendId.mockReturnValue(null);

      const owner = loadedBackendId();
      const activeModel = await mockGetActive();
      const loadedRuntimeDesc = describeLoadedRuntime(owner, activeModel?.backend ?? null);

      expect(loadedRuntimeDesc).toBe("no");
      expect(activeModel).toBeNull();
    });

    it("allows re-activating the model after unload without re-downloading", async () => {
      await useModelStore.getState().unload();

      // Re-activate m1
      mockIsLoaded.mockReturnValue(false);
      await useModelStore.getState().activate("m1");

      expect(mockLoad).toHaveBeenCalledTimes(1);
      expect(mockSetActive).toHaveBeenCalledWith("m1");
      expect(installedList[0].isActive).toBe(true);
    });
  });

  describe("Single-flight and concurrency", () => {
    it("joins an in-flight unload instead of starting a second one", async () => {
      let resolveUnload!: () => void;
      mockUnload.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveUnload = () => {
              mockIsLoaded.mockReturnValue(false);
              resolve();
            };
          }),
      );

      const first = useModelStore.getState().unload();
      expect(unloadInFlight()).toBe(true);
      expect(useModelStore.getState().unloading).toBe(true);

      const second = useModelStore.getState().unload();
      expect(unloadInFlight()).toBe(true);

      resolveUnload();
      await Promise.all([first, second]);

      expect(mockUnload).toHaveBeenCalledTimes(1);
      expect(mockClearActive).toHaveBeenCalledTimes(1);
      expect(unloadInFlight()).toBe(false);
      expect(useModelStore.getState().unloading).toBe(false);
    });

    it("waits for an in-flight activation before unloading", async () => {
      let resolveLoad!: () => void;
      mockLoad.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveLoad = resolve;
          }),
      );

      const activation = useModelStore.getState().activate("m2");
      expect(activationInFlight()).toBe("m2");

      let unloadCompleted = false;
      const unloadPromise = useModelStore.getState().unload().then(() => {
        unloadCompleted = true;
      });

      await settleMicrotasks();
      // Unload should not complete while activation is running
      expect(unloadCompleted).toBe(false);

      resolveLoad();
      await activation;
      await unloadPromise;

      expect(unloadCompleted).toBe(true);
      expect(mockUnload).toHaveBeenCalledTimes(1);
    });

    it("activate awaits in-flight unload and proceeds if unload succeeds", async () => {
      let resolveUnload!: () => void;
      mockUnload.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveUnload = () => {
              mockIsLoaded.mockReturnValue(false);
              resolve();
            };
          }),
      );

      const unloadPromise = useModelStore.getState().unload();
      const activatePromise = useModelStore.getState().activate("m2");

      await settleMicrotasks();
      expect(mockLoad).not.toHaveBeenCalled();

      resolveUnload();
      await unloadPromise;
      await activatePromise;

      expect(mockLoad).toHaveBeenCalledTimes(1);
    });
  });

  describe("Failure semantics and error recovery", () => {
    it("clears is_active even when unloadModel throws, preventing auto-reload loop on focus", async () => {
      mockUnload.mockRejectedValueOnce(new Error("Native context release failed"));

      await expect(useModelStore.getState().unload()).rejects.toThrow(
        "Native context release failed",
      );

      // Crucial requirement: clearActiveModel must still be called on failure so
      // app/index.tsx useFocusEffect -> ensureModelLoaded does NOT see is_active=1
      // and attempt to load over broken/partially-released state.
      expect(mockClearActive).toHaveBeenCalledTimes(1);
      expect(mockUpdateModelStatus).toHaveBeenCalled();

      // Error is surfaced in store
      expect(useModelStore.getState().error).toBe(
        "Failed to unload model: Native context release failed",
      );
      expect(useModelStore.getState().unloading).toBe(false);

      // Model files are NOT deleted on failure
      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
    });

    it("refuses activation if in-flight unload fails", async () => {
      mockUnload.mockRejectedValueOnce(new Error("Unload hardware lock error"));

      const unloadPromise = useModelStore.getState().unload().catch(() => {});
      const activatePromise = useModelStore.getState().activate("m2");

      await unloadPromise;
      await activatePromise;

      expect(useModelStore.getState().activationErrors["m2"]).toBe(
        "Cannot activate model: previous model unload failed.",
      );
      expect(useModelStore.getState().error).toBe(
        "Cannot activate model: previous model unload failed.",
      );

      // Activation should not proceed on top of a failed unload
      expect(mockLoad).not.toHaveBeenCalled();
    });

    it("refuses remove/delete if unload fails, protecting model files from being deleted while native wrapper may still hold them", async () => {
      mockUnload.mockRejectedValueOnce(new Error("Failed to release native wrapper"));

      // Active model m1 is being removed
      await expect(useModelStore.getState().remove("m1")).rejects.toThrow(
        "Failed to release native wrapper",
      );

      // Files must NOT be deleted if unload fails!
      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
    });

    it("remove awaits in-flight unload and aborts if in-flight unload fails", async () => {
      let rejectUnload!: (e: Error) => void;
      mockUnload.mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectUnload = reject;
          }),
      );

      const unloadPromise = useModelStore.getState().unload().catch(() => {});
      const removePromise = useModelStore.getState().remove("m1");

      rejectUnload(new Error("In-flight unload crashed"));
      await unloadPromise;

      await expect(removePromise).rejects.toThrow("In-flight unload crashed");
      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
    });

    it("A. unload() fails and fully returns; THEN remove(id) is called afterward -> no file/registry deletion", async () => {
      mockUnload.mockRejectedValueOnce(new Error("Native context release failed"));

      // Unload fails and fully returns/settles
      await expect(useModelStore.getState().unload()).rejects.toThrow(
        "Native context release failed",
      );

      // Verify prerequisite post-failure state:
      // 1. inFlightUnload is null (it has fully completed)
      expect(unloadInFlight()).toBe(false);
      // 2. is_active was cleared in registry to avoid auto-reload on focus
      const m1AfterUnload = (await listInstalled()).find((m) => m.id === "m1");
      expect(m1AfterUnload?.isActive).toBe(false);
      // 3. Persistent runtime fault state is recorded
      expect(useModelStore.getState().runtimeFault).toBe("Native context release failed");
      expect(getRuntimeFault()).toBe("Native context release failed");

      // Now, user taps Delete on m1 afterward (wasActive in registry is now false!)
      await expect(useModelStore.getState().remove("m1")).rejects.toThrow(
        /runtime is in a fault state/,
      );

      // Crucial assertion: files and registry entries must NOT be deleted while
      // the runtime is in an indeterminate/corrupt native state!
      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
    });

    it("B. unload() fails and fully returns; THEN activate(otherId) is called afterward -> activation does not proceed onto possibly-live runtime", async () => {
      mockUnload.mockRejectedValueOnce(new Error("QAIRT session release failed"));

      // Unload fails and fully returns/settles
      await expect(useModelStore.getState().unload()).rejects.toThrow(
        "QAIRT session release failed",
      );

      expect(unloadInFlight()).toBe(false);
      expect(useModelStore.getState().runtimeFault).toBe("QAIRT session release failed");

      // Later, user taps "Use this model" on m2
      await useModelStore.getState().activate("m2");

      // Crucial assertion: activation does not proceed onto possibly-live runtime
      expect(mockLoad).not.toHaveBeenCalled();
      expect(useModelStore.getState().activationErrors["m2"]).toMatch(
        /runtime is in a fault state/,
      );
      expect(useModelStore.getState().error).toMatch(/runtime is in a fault state/);
    });

    it("C. recovery path that successfully establishes a clean unloaded state clears the fault and permits activation/deletion again", async () => {
      mockUnload.mockRejectedValueOnce(new Error("Transient hardware lock"));

      // 1. Unload fails and enters fault state
      await expect(useModelStore.getState().unload()).rejects.toThrow(
        "Transient hardware lock",
      );
      expect(useModelStore.getState().runtimeFault).toBe("Transient hardware lock");

      // 2. Subsequent unload/recovery successfully releases native backend
      mockUnload.mockResolvedValueOnce(undefined);
      mockIsLoaded.mockReturnValue(false);

      await useModelStore.getState().unload();

      // Verified: clean unloaded state established, fault cleared
      expect(useModelStore.getState().runtimeFault).toBeNull();
      expect(getRuntimeFault()).toBeNull();

      // 3. Activation is now permitted again
      await useModelStore.getState().activate("m2");
      expect(mockLoad).toHaveBeenCalledTimes(1);

      // 4. Deletion is now permitted again
      mockIsLoaded.mockReturnValue(false);
      await useModelStore.getState().remove("m1");
      expect(mockDeleteFile).toHaveBeenCalledWith("file:///docs/models/gemma-3-4b-it-Q4_K_M.gguf");
      expect(mockRemoveModel).toHaveBeenCalledWith("m1");
    });
  });
});
