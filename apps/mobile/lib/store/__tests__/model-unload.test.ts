// Unloading the active local model without removing it or activating another.
//
// The distinction this file exists to pin is NATIVE TEARDOWN vs BOOKKEEPING.
// They fail differently and must be treated differently:
//
//   - Native teardown failing (releaseAll threw, or the engine still reports a
//     session afterwards) means multi-gigabyte weights may still be resident
//     and the file handles still open. That is a `runtimeFault`, and it blocks
//     activating a second session on top of them and deleting the files they
//     may hold.
//   - Bookkeeping failing AFTER the weights are provably gone — a SQLite write,
//     a device-caps read, an NPU probe inside refresh() — says nothing about the
//     runtime. It is an error, never a fault. Poisoning the fault state there
//     would lock the user out of activating any model for the rest of the
//     process over a transient database read.
//
// What must hold:
//   1. Unload releases native/backend resources and clears active state in both
//      registry (clearActiveModel) and chat store (updateModelStatus).
//   2. Installed model files and metadata remain intact in 'ready' state.
//   3. Diagnostics reflect the unloaded state: loaded is false, runtime owner is
//      null, active model is null.
//   4. Unload does NOT auto-promote another installed model.
//   5. Concurrent unloads are single-flighted — INCLUDING while an activation is
//      in flight, which is the window the registration used to leave open.
//   6. A previously unloaded model can be re-activated without downloading.
//   7. Native teardown failure clears is_active in SQLite (so the focus effect
//      cannot auto-reload onto it), raises a runtimeFault, surfaces the error,
//      and does not touch model files.
//   8. Bookkeeping failure after a clean release raises NO fault.
//   9. A settled failed unload still blocks a later activate/delete of the model
//      the runtime is holding, and a later successful unload clears the fault.
//  10. Deleting an unrelated inactive model never unloads the live session.
//
// The engine here is a STATEFUL fake, not four independent jest.fn()s: it holds
// a real `path`, and isLoaded()/getModelInfo()/loadModel()/unloadModel() all
// agree with it. The previous mock returned `{ loaded: true }` with no path, so
// every path comparison in remove() compared against `undefined` and the whole
// delete guard was exercised by nothing.
//
// Not covered here, and not coverable here: PARTIAL native teardown. unloadModel
// is a fake, so "threw with the QAIRT session still resident" is simulated by
// the fake's own flag rather than observed. Real behaviour lives on-device.

import {
  useModelStore,
  unloadInFlight,
  activationInFlight,
  getRuntimeFault,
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
  loadedBackendId,
  isLoaded,
  type EngineCleanupResult,
} from "../../llm/llm-engine";
import { cleanupReceipt, type LoadedSessionIdentity } from "../../llm/cleanup-receipt";
import { acquireEngine, releaseEngine } from "../../llm/engine-owner";
import { deleteModelFile } from "../../models/download-manager";
import { describeLoadedRuntime } from "../../diagnostics/sections";
import type { InstalledModel } from "../../models/types";

jest.mock("../../storage/database", () => {
  const configStore: Record<string, string> = {};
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
  // G22-M1: no row in these suites shares its file with another.
  otherRowsNamingFile: jest.fn(async () => []),
  listInstalled: jest.fn(async () => []),
  getModelById: jest.fn(),
  getActiveModel: jest.fn(async () => null),
  insertModel: jest.fn(async (m) => ({ ...m, id: "m1" })),
  setModelState: jest.fn(async () => {}),
  setResumeToken: jest.fn(async () => {}),
  finalizeModel: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
  finalizeBundle: jest.fn(async () => {}),
  setModelIntegrity: jest.fn(async () => {}),
  setActiveModel: jest.fn(async () => {}),
  clearActiveModel: jest.fn(async () => {}),
  removeModel: jest.fn(async () => {}),
}));

jest.mock("../../native/npu", () => ({
  ...jest.requireActual("../../native/npu"),
  // These suites describe a build that has GenieX.
  isNpuBuild: () => true,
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

// A stateful engine fake. `path` IS the session: every accessor derives from it,
// so a test can never leave isLoaded() and getModelInfo().path disagreeing the
// way four independent mocks could.
const mockEngine: { path: string | null; releaseLeavesResident: boolean } = {
  path: null,
  releaseLeavesResident: false,
};

jest.mock("../../llm/llm-engine", () => ({
  loadModel: jest.fn(),
  unloadModel: jest.fn(),
  validateGguf: jest.fn(async () => ({ ok: true })),
  getModelInfo: jest.fn(),
  sessionMatches: jest.fn(() => false),
  loadedBackendId: jest.fn(),
  isLoaded: jest.fn(),
  lastCleanupReceipts: jest.fn(() => []),
}));

/** The fake's session identity, so its receipts name something real. */
function fakeSession(path: string): LoadedSessionIdentity {
  return { serial: 1, backend: "llama_cpp", modelId: null, installationKey: null,
    filePath: path, computeUnit: "cpu", loadFingerprint: null, loadedAt: 1 };
}

/**
 * The engine result the fake returns, derived from the fake's OWN state.
 *
 * `unloadModel` returns receipts now, and the fake has to keep agreeing with
 * itself: a release that left the path resident must not hand back a receipt
 * claiming otherwise, or the fake would reintroduce in the test the exact
 * confusion the receipts exist to remove.
 */
function engineCleanup(path: string | null, resident: boolean): EngineCleanupResult {
  const session = path !== null ? fakeSession(path) : null;
  const receipt = cleanupReceipt({
    backend: "llama_cpp",
    session,
    requestedAt: 1,
    completedAt: 2,
    jsStateCleared: !resident,
    native: session
      ? { attempted: true, proof: resident ? "none" : "runtime-release",
          ownershipEmpty: resident ? false : true, steps: [], errorCode: null,
          errorMessage: resident ? "the fake left the session resident" : null, details: {} }
      : null,
    details: {},
  });
  return { receipts: [receipt], released: receipt.released && !resident,
    live: resident ? session : null };
}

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
    setState: jest.fn(),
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

const M1_PATH = "file:///docs/models/gemma-3-4b-it-Q4_K_M.gguf";
const M2_PATH = "file:///docs/models/qwen-2.5-3b-Q4_K_M.gguf";

function sampleModel(overrides: Partial<InstalledModel> = {}): InstalledModel {
  return {
    id: "m1",
    displayName: "Gemma 3 4B Instruct",
    hfRepo: "google/gemma-3-4b-it-gguf",
    hfFile: "gemma-3-4b-it-Q4_K_M.gguf",
    filePath: M1_PATH,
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
    chipsetOverride: false,
    thinking: null, thinkingPreference: null,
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
    filePath: M2_PATH,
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
      for (const m of installedList) m.isActive = false;
    });
    mockSetActive.mockImplementation(async (id: string) => {
      for (const m of installedList) m.isActive = m.id === id;
    });

    // Engine starts with m1 resident, matching an active m1 row.
    mockEngine.path = M1_PATH;
    mockEngine.releaseLeavesResident = false;

    mockIsLoaded.mockImplementation(() => mockEngine.path !== null);
    mockInfo.mockImplementation(() => ({
      loaded: mockEngine.path !== null,
      path: mockEngine.path ?? undefined,
    }));
    mockLoadedBackendId.mockImplementation(() =>
      mockEngine.path !== null ? "llama_cpp" : null,
    );
    mockUnload.mockImplementation(async () => {
      const was = mockEngine.path;
      const resident = mockEngine.releaseLeavesResident;
      if (!resident) mockEngine.path = null;
      return engineCleanup(was, resident);
    });
    mockLoad.mockImplementation(async (path: string) => {
      mockEngine.path = path;
    });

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
      expect(isLoaded()).toBe(true);

      const unloadPromise = useModelStore.getState().unload();
      // Synchronous: the row has to say "Unloading…" in the frame of the tap.
      expect(useModelStore.getState().unloading).toBe(true);

      await unloadPromise;

      expect(mockUnload).toHaveBeenCalledTimes(1);
      expect(mockClearActive).toHaveBeenCalledTimes(1);
      expect(mockUpdateModelStatus).toHaveBeenCalled();
      expect(useModelStore.getState().unloading).toBe(false);
      expect(useModelStore.getState().runtimeFault).toBeNull();

      // The engine is genuinely empty, not merely reported so.
      expect(isLoaded()).toBe(false);
      expect(getModelInfo()).toEqual({ loaded: false, path: undefined });

      // Files and installation metadata are NOT touched.
      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
      const row = installedList.find((m) => m.id === "m1");
      expect(row?.state).toBe("ready");
      expect(row?.filePath).toBe(M1_PATH);

      expect(await mockGetActive()).toBeNull();
    });

    it("does not auto-promote or activate another installed model on unload", async () => {
      await useModelStore.getState().unload();

      expect(await mockGetActive()).toBeNull();
      expect(installedList[0].isActive).toBe(false);
      expect(installedList[1].isActive).toBe(false);
      expect(mockSetActive).not.toHaveBeenCalled();
      expect(mockLoad).not.toHaveBeenCalled();
    });

    it("reflects unloaded state in diagnostics (owner is null, active model is none)", async () => {
      await useModelStore.getState().unload();

      const owner = loadedBackendId();
      const activeModel = await mockGetActive();

      expect(describeLoadedRuntime(owner, activeModel?.backend ?? null)).toBe("no");
      expect(owner).toBeNull();
      expect(activeModel).toBeNull();
    });

    it("allows re-activating the model after unload without re-downloading", async () => {
      await useModelStore.getState().unload();

      await useModelStore.getState().activate("m1");

      expect(mockLoad).toHaveBeenCalledTimes(1);
      expect(mockLoad).toHaveBeenCalledWith(M1_PATH, expect.anything());
      expect(mockSetActive).toHaveBeenCalledWith("m1");
      expect(installedList[0].isActive).toBe(true);
      expect(isLoaded()).toBe(true);
    });
  });

  describe("Single-flight and concurrency", () => {
    it("joins an in-flight unload instead of starting a second one", async () => {
      let resolveUnload!: () => void;
      mockUnload.mockImplementationOnce(
        () =>
          new Promise<EngineCleanupResult>((resolve) => {
            resolveUnload = () => {
              const was = mockEngine.path;
              mockEngine.path = null;
              resolve(engineCleanup(was, false));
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

    // The window the registration used to leave open: the wait for an in-flight
    // activation sat ABOVE the `inFlightUnload = promise` assignment, so a
    // second caller during that wait saw null and started its own teardown.
    it("single-flights a second unload requested while an activation is still in flight", async () => {
      let resolveLoad!: () => void;
      mockLoad.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveLoad = () => {
              mockEngine.path = M2_PATH;
              resolve();
            };
          }),
      );

      const activation = useModelStore.getState().activate("m2");
      await settleMicrotasks();
      expect(activationInFlight()).toBe("m2");

      const first = useModelStore.getState().unload();
      const second = useModelStore.getState().unload();
      expect(unloadInFlight()).toBe(true);

      resolveLoad();
      await activation;
      await Promise.all([first, second]);

      // Exactly one teardown, and exactly one registry write. Before the
      // registration was made synchronous this was 2 and 2.
      expect(mockUnload).toHaveBeenCalledTimes(1);
      expect(mockClearActive).toHaveBeenCalledTimes(1);
      expect(unloadInFlight()).toBe(false);
      expect(useModelStore.getState().unloading).toBe(false);
      expect(isLoaded()).toBe(false);
    });

    it("waits for an in-flight activation before unloading", async () => {
      let resolveLoad!: () => void;
      mockLoad.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveLoad = () => {
              mockEngine.path = M2_PATH;
              resolve();
            };
          }),
      );

      const activation = useModelStore.getState().activate("m2");
      expect(activationInFlight()).toBe("m2");

      let unloadCompleted = false;
      const unloadPromise = useModelStore
        .getState()
        .unload()
        .then(() => {
          unloadCompleted = true;
        });

      await settleMicrotasks();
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
          new Promise<EngineCleanupResult>((resolve) => {
            resolveUnload = () => {
              const was = mockEngine.path;
              mockEngine.path = null;
              resolve(engineCleanup(was, false));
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
      expect(mockLoad).toHaveBeenCalledWith(M2_PATH, expect.anything());
    });
  });

  // The heart of this file: what a failure MEANS depends on what failed.
  describe("Native teardown failure raises a runtime fault", () => {
    it("clears is_active, faults, and touches no files when the release throws with weights still resident", async () => {
      mockEngine.releaseLeavesResident = true;
      mockUnload.mockRejectedValueOnce(new Error("Native context release failed"));

      await expect(useModelStore.getState().unload()).rejects.toThrow(
        "Native context release failed",
      );

      // clearActiveModel must still run: app/(shell)/index.tsx's focus effect calls
      // ensureModelLoaded(), and a row still marked active would send it to
      // build a second session on top of one that may still be there.
      expect(mockClearActive).toHaveBeenCalledTimes(1);
      expect(mockUpdateModelStatus).toHaveBeenCalled();

      expect(useModelStore.getState().runtimeFault).toBe("Native context release failed");
      expect(getRuntimeFault()).toBe("Native context release failed");
      expect(useModelStore.getState().error).toBe(
        "Failed to unload model: Native context release failed",
      );
      expect(useModelStore.getState().unloading).toBe(false);

      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
    });

    it("faults when the release returns cleanly but the engine still reports a session", async () => {
      mockEngine.releaseLeavesResident = true; // unloadModel resolves, path stays

      await expect(useModelStore.getState().unload()).rejects.toThrow(
        /still reports a session/,
      );

      expect(useModelStore.getState().runtimeFault).toMatch(/still reports a session/);
      expect(isLoaded()).toBe(true);
    });

    // A release that threw on its way out but DID free the weights. The slot is
    // clean, so refusing the next load would strand the user behind a banner
    // about memory that is already free.
    it("does NOT fault when the release throws but the engine confirms nothing is loaded", async () => {
      mockUnload.mockImplementationOnce(async () => {
        mockEngine.path = null;
        throw new Error("release() threw on the way out");
      });

      await expect(useModelStore.getState().unload()).rejects.toThrow(
        "release() threw on the way out",
      );

      expect(useModelStore.getState().runtimeFault).toBeNull();
      expect(useModelStore.getState().error).toBe(
        "Failed to unload model: release() threw on the way out",
      );

      // And the user can carry straight on.
      await useModelStore.getState().activate("m2");
      expect(mockLoad).toHaveBeenCalledTimes(1);
    });
  });

  describe("Bookkeeping failure after a clean release raises NO fault", () => {
    it("clearActiveModel failing leaves the runtime unpoisoned and activation permitted", async () => {
      mockClearActive.mockRejectedValueOnce(new Error("sqlite busy"));

      await expect(useModelStore.getState().unload()).rejects.toThrow("sqlite busy");

      // The weights ARE gone. Saying otherwise would block every later action.
      expect(isLoaded()).toBe(false);
      expect(useModelStore.getState().runtimeFault).toBeNull();
      expect(getRuntimeFault()).toBeNull();
      expect(useModelStore.getState().error).toMatch(
        /Model unloaded, but saving that could not be completed: sqlite busy/,
      );
      expect(useModelStore.getState().unloading).toBe(false);

      // Not a fault, so the next activation goes through.
      await useModelStore.getState().activate("m2");
      expect(mockLoad).toHaveBeenCalledTimes(1);
      expect(useModelStore.getState().activationErrors["m2"]).toBeUndefined();
    });

    // refresh() awaits prepareNpuBackend() — four native-bridge calls on an NPU
    // build. One of those rejecting used to lock the user out of activating
    // anything for the rest of the process.
    it("refresh failing leaves the runtime unpoisoned and activation permitted", async () => {
      mockListInstalled.mockRejectedValueOnce(new Error("db read failed"));

      await expect(useModelStore.getState().unload()).rejects.toThrow("db read failed");

      expect(isLoaded()).toBe(false);
      expect(useModelStore.getState().runtimeFault).toBeNull();
      expect(useModelStore.getState().error).toMatch(/db read failed/);

      await useModelStore.getState().activate("m2");
      expect(mockLoad).toHaveBeenCalledTimes(1);
    });

    it("bookkeeping failure during a RECOVERY unload still clears the earlier fault", async () => {
      mockEngine.releaseLeavesResident = true;
      mockUnload.mockRejectedValueOnce(new Error("hardware lock"));
      await expect(useModelStore.getState().unload()).rejects.toThrow("hardware lock");
      expect(useModelStore.getState().runtimeFault).toBe("hardware lock");

      // Retry: the release works this time, the database does not.
      mockEngine.releaseLeavesResident = false;
      mockClearActive.mockRejectedValueOnce(new Error("sqlite busy"));

      await expect(useModelStore.getState().unload()).rejects.toThrow("sqlite busy");

      // The runtime is provably empty, so the fault the banner was showing is
      // gone even though the write that followed it failed.
      expect(useModelStore.getState().runtimeFault).toBeNull();
      expect(isLoaded()).toBe(false);
    });
  });

  describe("A settled failed unload guards later operations", () => {
    async function failUnloadLeavingResident(message: string) {
      mockEngine.releaseLeavesResident = true;
      mockUnload.mockRejectedValueOnce(new Error(message));
      await expect(useModelStore.getState().unload()).rejects.toThrow(message);
      expect(unloadInFlight()).toBe(false);
      expect(useModelStore.getState().runtimeFault).toBe(message);
    }

    it("A. later remove() of the model the runtime is holding deletes nothing", async () => {
      await failUnloadLeavingResident("Native context release failed");

      // is_active was cleared by the failure path, so the ONLY thing that can
      // still connect m1 to the live session is the engine's own path.
      expect(installedList.find((m) => m.id === "m1")?.isActive).toBe(false);
      expect(getModelInfo().path).toBe(M1_PATH);

      await expect(useModelStore.getState().remove("m1")).rejects.toThrow(
        /runtime is in an unknown state/,
      );

      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
    });

    it("B. later activate() of another model does not build a session on top", async () => {
      await failUnloadLeavingResident("QAIRT session release failed");

      await useModelStore.getState().activate("m2");

      expect(mockLoad).not.toHaveBeenCalled();
      expect(useModelStore.getState().activationErrors["m2"]).toMatch(
        /unknown state \(QAIRT session release failed\)/,
      );
      expect(useModelStore.getState().error).toMatch(/unknown state/);
    });

    it("B2. later reloadActive() refuses rather than loading over resident weights", async () => {
      await failUnloadLeavingResident("release timed out");

      await expect(useModelStore.getState().reloadActive()).rejects.toThrow(
        /unknown state \(release timed out\)/,
      );
      expect(mockLoad).not.toHaveBeenCalled();
    });

    // The fault is about the session the runtime is holding, not about the app.
    // Freeing disk by deleting some other model is exactly what a user does to
    // recover, and refusing it helps nobody.
    it("C. still permits deleting an UNRELATED model the runtime never held", async () => {
      await failUnloadLeavingResident("Native context release failed");

      await useModelStore.getState().remove("m2");

      expect(mockDeleteFile).toHaveBeenCalledWith(M2_PATH);
      expect(mockRemoveModel).toHaveBeenCalledWith("m2");
      // And m1's session was not touched on the way.
      expect(isLoaded()).toBe(true);
      expect(getModelInfo().path).toBe(M1_PATH);
    });

    it("D. a later successful unload clears the fault and restores activation and deletion", async () => {
      await failUnloadLeavingResident("Transient hardware lock");

      mockEngine.releaseLeavesResident = false;
      await useModelStore.getState().unload();

      expect(useModelStore.getState().runtimeFault).toBeNull();
      expect(getRuntimeFault()).toBeNull();
      expect(isLoaded()).toBe(false);

      await useModelStore.getState().activate("m2");
      expect(mockLoad).toHaveBeenCalledTimes(1);

      // Deleting the model that had faulted now works: nothing holds it.
      await useModelStore.getState().remove("m1");
      expect(mockDeleteFile).toHaveBeenCalledWith(M1_PATH);
      expect(mockRemoveModel).toHaveBeenCalledWith("m1");
    });

    it("E. an in-flight failed unload blocks a remove that is already waiting on it", async () => {
      mockEngine.releaseLeavesResident = true;
      let rejectUnload!: (e: Error) => void;
      mockUnload.mockImplementationOnce(
        () => new Promise<EngineCleanupResult>((_, reject) => { rejectUnload = reject; }),
      );

      const unloadPromise = useModelStore.getState().unload().catch(() => {});
      const removePromise = useModelStore.getState().remove("m1");

      rejectUnload(new Error("In-flight unload crashed"));
      await unloadPromise;

      await expect(removePromise).rejects.toThrow(/unknown state/);
      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
    });

    it("F. an in-flight failed unload blocks an activation that is already waiting on it", async () => {
      mockEngine.releaseLeavesResident = true;
      mockUnload.mockRejectedValueOnce(new Error("Unload hardware lock error"));

      const unloadPromise = useModelStore.getState().unload().catch(() => {});
      const activatePromise = useModelStore.getState().activate("m2");

      await unloadPromise;
      await activatePromise;

      expect(useModelStore.getState().activationErrors["m2"]).toMatch(
        /unknown state \(Unload hardware lock error\)/,
      );
      expect(mockLoad).not.toHaveBeenCalled();
    });
  });

  describe("Delete and the live session", () => {
    it("deleting an inactive model leaves a DIFFERENT loaded model alone", async () => {
      // m1 active and resident, m2 inactive. Deleting m2 must not go near the
      // runtime: the user is mid-conversation on m1.
      await useModelStore.getState().remove("m2");

      expect(mockUnload).not.toHaveBeenCalled();
      expect(isLoaded()).toBe(true);
      expect(getModelInfo().path).toBe(M1_PATH);
      expect(mockDeleteFile).toHaveBeenCalledWith(M2_PATH);
      expect(mockRemoveModel).toHaveBeenCalledWith("m2");
    });

    // The condition used to also fire on "engine loaded && no active row", so
    // this exact state — a load that succeeded whose registry write did not —
    // tore down the session the user was chatting with.
    it("deleting an inactive model leaves the loaded model alone even when no row is marked active", async () => {
      for (const m of installedList) m.isActive = false;
      useModelStore.setState({ installed: [...installedList] });
      expect(await mockGetActive()).toBeNull();
      expect(getModelInfo().path).toBe(M1_PATH);

      await useModelStore.getState().remove("m2");

      expect(mockUnload).not.toHaveBeenCalled();
      expect(isLoaded()).toBe(true);
      expect(getModelInfo().path).toBe(M1_PATH);
      expect(mockDeleteFile).toHaveBeenCalledWith(M2_PATH);
    });

    // Identity by PATH, not by the is_active flag: same state as above, but now
    // the model being deleted is the one actually resident.
    it("unloads first when the model being deleted is the resident one, though no row is marked active", async () => {
      for (const m of installedList) m.isActive = false;
      useModelStore.setState({ installed: [...installedList] });

      await useModelStore.getState().remove("m1");

      expect(mockUnload).toHaveBeenCalledTimes(1);
      expect(isLoaded()).toBe(false);
      expect(mockDeleteFile).toHaveBeenCalledWith(M1_PATH);
      expect(mockRemoveModel).toHaveBeenCalledWith("m1");
    });

    it("unloads the active model and promotes a replacement before deleting it", async () => {
      await useModelStore.getState().remove("m1");

      expect(mockUnload).toHaveBeenCalledTimes(1);
      expect(mockDeleteFile).toHaveBeenCalledWith(M1_PATH);
      expect(mockRemoveModel).toHaveBeenCalledWith("m1");
      // M1 was the loaded one, so the promotion must have loaded m2 in its place.
      expect(mockLoad).toHaveBeenCalledWith(M2_PATH, expect.anything());
    });

    it("refuses to unlink when the release leaves the engine holding the file", async () => {
      // The release resolves but leaves the session resident. remove() gets
      // there by way of unload(), which faults and rethrows, so the delete is
      // abandoned before the unlink rather than at the last-word check below
      // it — either way no file goes while a live mmap may hold it.
      mockEngine.releaseLeavesResident = true;

      await expect(useModelStore.getState().remove("m1")).rejects.toThrow();

      expect(useModelStore.getState().runtimeFault).toMatch(/still reports a session/);
      expect(isLoaded()).toBe(true);
      expect(mockDeleteFile).not.toHaveBeenCalled();
      expect(mockRemoveModel).not.toHaveBeenCalled();
    });
  });

  describe("reloadActive through the unload path", () => {
    it("reloads the explicitly requested model without deselecting it", async () => {
      await useModelStore.getState().reloadActive("m1");
      expect(mockUnload).toHaveBeenCalledTimes(1);
      expect(mockLoad).toHaveBeenCalledWith(M1_PATH, expect.anything());
      expect(mockClearActive).not.toHaveBeenCalled();
      expect(installedList.find((m) => m.id === "m1")?.isActive).toBe(true);
    });

    it("does not reload another model after the primary selection changed", async () => {
      await useModelStore.getState().reloadActive("m2");
      expect(mockUnload).not.toHaveBeenCalled();
      expect(mockLoad).not.toHaveBeenCalled();
      expect(mockSetActive).not.toHaveBeenCalled();
    });

    it("does not release a different resident model for a scoped reload", async () => {
      mockEngine.path = M2_PATH;
      await useModelStore.getState().reloadActive("m1");
      expect(mockUnload).not.toHaveBeenCalled();
      expect(mockLoad).not.toHaveBeenCalled();
    });

    it("rebuilds the session and keeps the model selected", async () => {
      await useModelStore.getState().reloadActive();

      expect(mockUnload).toHaveBeenCalledTimes(1);
      expect(mockLoad).toHaveBeenCalledWith(M1_PATH, expect.anything());
      expect(isLoaded()).toBe(true);
      expect(installedList.find((m) => m.id === "m1")?.isActive).toBe(true);
    });

    // A reload is not a deselection. Routing it through unload() cleared
    // is_active, so an OOM on a perf change lost the user's model on next boot.
    it("keeps the model selected when the re-activation fails", async () => {
      mockLoad.mockImplementationOnce(async () => {
        throw new Error("OOM on reload");
      });

      await expect(useModelStore.getState().reloadActive()).rejects.toThrow();

      expect(mockClearActive).not.toHaveBeenCalled();
      expect(installedList.find((m) => m.id === "m1")?.isActive).toBe(true);
      expect(await mockGetActive()).not.toBeNull();
    });

    it("refuses and faults when the release leaves the weights resident", async () => {
      mockEngine.releaseLeavesResident = true;

      await expect(useModelStore.getState().reloadActive()).rejects.toThrow(
        /Model reload failed/,
      );

      expect(mockLoad).not.toHaveBeenCalled();
      expect(useModelStore.getState().runtimeFault).toMatch(/still reports a session/);
      // Still selected — the reload failed, the choice did not change.
      expect(installedList.find((m) => m.id === "m1")?.isActive).toBe(true);
    });

    it("is a no-op when nothing is active", async () => {
      for (const m of installedList) m.isActive = false;
      mockEngine.path = null;

      await useModelStore.getState().reloadActive();

      expect(mockLoad).not.toHaveBeenCalled();
    });

    // The perf-settings bug, at its source. `is_active` says which model is
    // SELECTED; it does not say a session exists. The two come apart routinely
    // — an assistant-only launch boots with loadModel:false and the chat screen
    // that would call ensureModelLoaded() never mounts, and a boot whose
    // auto-load failed keeps the selection on purpose rather than making the
    // user re-download a multi-GB model. Reading only the registry here made
    // the release a no-op and the re-activation a FIRST LOAD, which is how
    // nudging CPU threads on a device with nothing loaded built a QAIRT session
    // for the selected Gemma bundle.
    it("does not LOAD when nothing is loaded but a model is still selected", async () => {
      mockEngine.path = null;
      expect(await mockGetActive()).not.toBeNull();

      await useModelStore.getState().reloadActive();

      expect(mockLoad).not.toHaveBeenCalled();
      expect(mockUnload).not.toHaveBeenCalled();
      expect(isLoaded()).toBe(false);
      // And the selection is untouched: this was a no-op, not a deselection.
      expect(installedList.find((m) => m.id === "m1")?.isActive).toBe(true);
    });
  });

  describe("LODNARB's own unload, to free memory", () => {
    it("keeps the model selected, and says why it is not loaded", async () => {
      expect(await useModelStore.getState().rest("memory")).toBe(true);
      expect(isLoaded()).toBe(false);
      expect(mockClearActive).not.toHaveBeenCalled();
      expect(installedList.find((m) => m.id === "m1")?.isActive).toBe(true);
      expect(unloadInFlight()).toBe(false);
      expect(await useModelStore.getState().rest("memory")).toBe(false);
    });

    it("raises the same fault as any unload when the weights stay", async () => {
      mockUnload.mockImplementationOnce(async () => { throw new Error("stuck"); });
      expect(await useModelStore.getState().rest("background")).toBe(false);
      expect(getRuntimeFault()).toBe("stuck");
    });

    it("does not stand in for the user's own unload", async () => {
      const resting = useModelStore.getState().rest("memory");
      await useModelStore.getState().unload();
      await resting;
      expect(mockClearActive).toHaveBeenCalled();
    });

    it("never takes the model from a running answer", async () => {
      const taken = acquireEngine({ surface: "chat", conversationId: "c1" });
      if (!taken.acquired) throw new Error("not taken");
      expect(await useModelStore.getState().rest("memory")).toBe(false);
      expect(isLoaded()).toBe(true);
      releaseEngine(taken.claim);
    });

    it("B2 (049): RealChatEngineSuspender unloads via real rest() using its own live claim, and fails if still loaded", async () => {
      const { RealChatEngineSuspender } = require("../../music/chat-suspender") as typeof import("../../music/chat-suspender");
      const suspender = new RealChatEngineSuspender({
        hasBigMoeSession: () => false,
        suspendBigMoe: async () => ({ mode: "none" }),
        restoreBigMoe: async () => ({ ok: true, restored: true, nTokens: 0 }),
        hasOtherLocalModel: () => isLoaded(),
        unloadOtherLocalModel: (claim) => useModelStore.getState().rest("memory", claim),
        setAdmitReason: async () => {},
        setModelResting: () => {},
        updateModelStatus: () => {},
        unloadEmbeddingModel: async () => {},
      });

      // Stale/wrong claim must still be refused by rest().
      const other = acquireEngine({ surface: "system", state: "loading" });
      if (!other.acquired) throw new Error("expected acquire");
      expect(await useModelStore.getState().rest("memory", { surface: "system", turnId: "stale-id", conversationId: null })).toBe(false);
      expect(isLoaded()).toBe(true);
      releaseEngine(other.claim);

      // Own live claim via RealChatEngineSuspender actually unloads the local model.
      const tok = await suspender.suspend({ jobId: "b2-ok", device: "npu" });
      expect(tok.mode).toBe("unloaded");
      expect(isLoaded()).toBe(false);
      await suspender.restore(tok);

      // Reload model and force rest() to fail while still loaded: suspend must throw (no song starts) and release claim.
      await useModelStore.getState().activate("m1");
      expect(isLoaded()).toBe(true);
      mockUnload.mockImplementationOnce(async () => {
        throw new Error("still-resident");
      });
      await expect(suspender.suspend({ jobId: "b2-fail", device: "npu" })).rejects.toThrow();
      expect(isLoaded()).toBe(true);
      expect(require("../../llm/engine-owner").currentEngineOwner()).toBeNull();
    });

    it("C5 (049): shows music-specific message when switching models during a song", async () => {
      const { t } = require("../../strings") as typeof import("../../strings");
      const musicClaim = acquireEngine({ surface: "system", state: "loading", reason: "music" });
      if (!musicClaim.acquired) throw new Error("expected acquire");
      try {
        await useModelStore.getState().activate("m2");
        expect(useModelStore.getState().error).toBe(t("music.error.modelSwitchBusy"));
      } finally {
        releaseEngine(musicClaim.claim);
      }
      const testClaim = acquireEngine({ surface: "system", state: "loading" });
      if (!testClaim.acquired) throw new Error("expected acquire");
      try {
        await useModelStore.getState().activate("m2");
        expect(useModelStore.getState().error).toBe(t("phoneTest.running"));
      } finally {
        releaseEngine(testClaim.claim);
      }
    });

    it("B2 (053): refuses music suspend while real activate() load is in flight, then unloads cleanly after", async () => {
      const { t } = require("../../strings") as typeof import("../../strings");
      const { RealChatEngineSuspender } = require("../../music/chat-suspender") as typeof import("../../music/chat-suspender");
      const { activationInFlight } = require("../model-store") as typeof import("../model-store");
      const { FakeMusicEngine } = require("../../music/fake-engine") as typeof import("../../music/fake-engine");
      const { MusicController } = require("../../music/controller") as typeof import("../../music/controller");
      const { InMemoryMusicSongStore } = require("../../music/songs") as typeof import("../../music/songs");
      const { DEFAULT_MUSIC_SETTINGS } = require("../../music/types") as typeof import("../../music/types");

      // Unload first so isLoaded() is false while the new load is in flight (the exact race!).
      await useModelStore.getState().unload();
      expect(isLoaded()).toBe(false);

      let releaseLoad!: () => void;
      let markLoadStarted!: () => void;
      const loadStarted = new Promise<void>((r) => { markLoadStarted = r; });
      mockLoad.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            markLoadStarted();
            releaseLoad = () => {
              mockEngine.path = M1_PATH;
              resolve();
            };
          }),
      );

      const loadPromise = useModelStore.getState().activate("m1");
      expect(activationInFlight()).toBe("m1");
      await loadStarted;

      const musicEngine = new FakeMusicEngine({ installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"], autoStepDelayMs: 1 });
      const startSpy = jest.spyOn(musicEngine, "start");
      const suspender = new RealChatEngineSuspender({
        hasBigMoeSession: () => false,
        suspendBigMoe: async () => ({ mode: "none" }),
        restoreBigMoe: async () => ({ ok: true, restored: true, nTokens: 0 }),
        hasOtherLocalModel: () => isLoaded(),
        unloadOtherLocalModel: (claim) => useModelStore.getState().rest("memory", claim),
        isModelLoading: () => activationInFlight() !== null,
        setAdmitReason: async () => {},
        setModelResting: () => {},
        updateModelStatus: () => {},
        unloadEmbeddingModel: async () => {},
      });
      const ctrl = new MusicController({ engine: musicEngine, suspender, songStore: new InMemoryMusicSongStore() });

      // While load is held open: suspend fails with chatLoading and music engine never starts.
      const refused = await ctrl.run(DEFAULT_MUSIC_SETTINGS, { style: "Ambient", lyrics: "[Verse]\nTest", abc: "" });
      expect(refused.kind).toBe("suspend_failed");
      if (refused.kind === "suspend_failed") expect(refused.error).toBe(t("music.error.chatLoading"));
      expect(startSpy).not.toHaveBeenCalled();

      // Once load ends, Generate unloads the newly loaded model cleanly and then starts the song.
      releaseLoad();
      await loadPromise;
      expect(isLoaded()).toBe(true);
      const ok = await ctrl.run(DEFAULT_MUSIC_SETTINGS, { style: "Ambient", lyrics: "[Verse]\nTest", abc: "" });
      expect(ok.kind).toBe("completed");
      expect(startSpy).toHaveBeenCalledTimes(1);
    });
  });

});
