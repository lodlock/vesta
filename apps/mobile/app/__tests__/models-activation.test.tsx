// The Models screen's activation controls, driven the way a finger drives them.
//
// The store already has its own single-flight tests, and they passed while the
// device did the opposite: model A said "Loading model…", model B was tapped,
// and B started loading. A store test could not have caught that, because it
// never renders the button the user actually presses. So this one does — the
// real screen, the real store action, the real control — and asserts the three
// things the device got wrong:
//
//   • the row that was tapped, and only that row, says "Loading model…"
//   • every other activation button is disabled while that runs
//   • a press that gets through anyway starts nothing and moves nothing
//
// The device agrees now: with three models installed, B loading leaves C
// disabled and nothing activates across rows.

import React from "react";
import renderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { Alert, Text, TouchableOpacity } from "react-native";
import ModelsScreen from "../models";
import { ModelName } from "../../components/ModelName";
import { useModelStore } from "../../lib/store/model-store";
import { listInstalled } from "../../lib/models/model-registry";
import { loadModel } from "../../lib/llm/llm-engine";
import type { InstalledModel } from "../../lib/models/types";
import { NPU_CATALOG } from "../../lib/models/npu-catalog";

// The store now reads one user setting straight from the config table (whether
// to retry an interrupted download). Mocked like every other edge this suite
// stubs — expo-sqlite has no native side here.
jest.mock("../../lib/storage/database", () => ({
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
  readAsStringAsync: jest.fn(async () => {
    throw new Error("no cache");
  }),
  writeAsStringAsync: jest.fn(async () => {}),
  createDownloadResumable: jest.fn(),
}));
jest.mock("expo-document-picker", () => ({
  getDocumentAsync: jest.fn(async () => ({ canceled: true })),
}));
jest.mock("../../lib/models/model-registry", () => ({
  // G22-M1: no row in these suites shares its file with another.
  otherRowsNamingFile: jest.fn(async () => []),
  listInstalled: jest.fn(async () => []),
  getModelById: jest.fn(),
  getActiveModel: jest.fn(async () => null),
  insertModel: jest.fn(async (m) => ({ ...m, id: "row1" })),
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
jest.mock("../../lib/native/npu", () => ({
  ...jest.requireActual("../../lib/native/npu"),
  // These suites describe a build that has GenieX.
  isNpuBuild: () => true,
  npuBundleInfo: jest.fn(async () => null),
  npuRemoveBundle: jest.fn(async () => {}),
  onNpuPullProgress: jest.fn(() => () => {}),
}));
jest.mock("../../lib/models/download-manager", () => ({
  downloadModel: jest.fn(),
  cancelDownload: jest.fn(async () => {}),
  deleteModelFile: jest.fn(async () => {}),
  ensureModelsDir: jest.fn(async () => {}),
  modelPathFor: (f: string) => `file:///docs/models/${f}`,
}));
jest.mock("../../lib/models/gguf-header", () => ({
  checkGgufFile: jest.fn(async () => ({ ok: true })),
}));
jest.mock("../../lib/llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  // `unloadModel` returns teardown receipts now. A clean release with nothing
  // loaded has no receipts and nothing live, which is what this screen's
  // happy path exercises; the failure test below rejects instead.
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  lastCleanupReceipts: jest.fn(() => []),
  validateGguf: jest.fn(async () => ({ ok: true })),
  getModelInfo: jest.fn(() => ({ loaded: false })),
  isLoaded: jest.fn(() => false),
  loadedSession: jest.fn(() => null),
  loadedBackendId: jest.fn(() => null),
}));
jest.mock("../../lib/models/device-caps", () => ({
  getDeviceCaps: jest.fn(async () => ({
    freeBytes: 500e9,
    totalRamMb: 16384,
    deviceName: "Test",
    soc: null,
  })),
}));
jest.mock("../../lib/models/npu-ready", () => ({
  prepareNpuBackend: jest.fn(async () => ({
    inBuild: false,
    available: false,
    reason: null,
    runtimeVersion: null,
    soc: null,
    canonicalSoc: null,
    chipsets: undefined,
  })),
}));
jest.mock("../../lib/orchestrator/session-warmer", () => ({
  warmSessionCache: jest.fn(async () => {}),
}));
jest.mock("../../lib/llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: { getState: () => ({ updateModelStatus: jest.fn() }), setState: jest.fn() },
}));

const mockList = listInstalled as jest.MockedFunction<typeof listInstalled>;
const mockLoad = loadModel as jest.MockedFunction<typeof loadModel>;
const mockGetById = jest.requireMock("../../lib/models/model-registry")
  .getModelById as jest.Mock;

function model(id: string, displayName: string): InstalledModel {
  return {
    id,
    displayName,
    hfRepo: null,
    hfFile: null,
    filePath: `file:///docs/models/${id}.gguf`,
    quant: "Q4_K_M",
    sizeBytes: 0,
    minRamMb: 4096,
    chatTemplate: null,
    contextSize: 4096,
    role: "primary",
    state: "ready",
    resumeToken: null,
    sha256: null,
    trust: "unverified",
    backend: "llama_cpp",
    artifact: "gguf",
    targetSoc: null,
    runtimeVersion: null,
    runtimeModelName: null,
    tokenizerPath: null,
    bundleFiles: [],
    chipsetOverride: false,
    thinking: null, thinkingPreference: null,
    isActive: false,
    createdAt: 0,
  } as InstalledModel;
}

const A = model("a", "Model A");
const B = model("b", "Model B");

/** A load that does not finish until the test says so — the ~14 s window. */
function pendingLoad() {
  let settle!: () => void;
  mockLoad.mockImplementation(
    () => new Promise<void>((resolve) => (settle = resolve)),
  );
  return { finish: () => settle() };
}

/** The literal strings rendered under a node, in order. */
function textsIn(node: ReactTestInstance): string[] {
  const collect = (children: unknown): string[] => {
    if (typeof children === "string") return [children];
    if (Array.isArray(children)) return children.flatMap(collect);
    return [];
  };
  return node.findAllByType(Text).flatMap((t) => collect(t.props.children));
}

/** Every pressable whose own label is exactly `label`. */
function buttons(tree: ReactTestRenderer, label: string): ReactTestInstance[] {
  return tree.root
    .findAllByType(TouchableOpacity)
    .filter((b) => textsIn(b).includes(label));
}

/** Every string anywhere on the screen. */
const screenTexts = (tree: ReactTestRenderer) => textsIn(tree.root);

/**
 * Watch for promise rejections that nothing handles.
 *
 * The thing being asserted is the absence of a warning, which is invisible to
 * an ordinary assertion — Node only reports it out of band. Listening for the
 * event is the one way a test can see a press handler wired straight to an
 * action that rejects.
 */
function captureUnhandledRejections() {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", onUnhandled);
  return { seen, stop: () => process.off("unhandledRejection", onUnhandled) };
}

/** Node reports an unhandled rejection a tick after the fact, so wait two. */
async function flushRejections(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

// Every tree this file mounts, so none is left subscribed to the store while
// the next test resets it.
const mounted: ReactTestRenderer[] = [];

async function renderScreen(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<ModelsScreen />);
  });
  mounted.push(tree);
  return tree;
}

afterEach(async () => {
  await act(async () => {
    while (mounted.length) mounted.pop()!.unmount();
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  useModelStore.setState({
    error: null,
    busy: false,
    installed: [],
    progress: {},
    npuInstallErrors: {},
    activating: null,
    activationErrors: {},
    unloading: false,
    runtimeFault: null,
  });
  mockList.mockResolvedValue([A, B]);
  mockGetById.mockImplementation(async (id: string) => (id === "a" ? A : B));
  mockLoad.mockResolvedValue(undefined);
  // clearAllMocks() clears calls, not implementations, so a mockReturnValue
  // set by one test would follow the next one into a screen that is supposed
  // to have nothing loaded.
  const engine = jest.requireMock("../../lib/llm/llm-engine");
  engine.isLoaded.mockReturnValue(false);
  engine.getModelInfo.mockReturnValue({ loaded: false });
  engine.unloadModel.mockResolvedValue({ receipts: [], released: true, live: null });
  jest.requireMock("../../lib/native/npu").npuBundleInfo.mockResolvedValue(null);
  jest.requireMock("../../lib/models/npu-ready").prepareNpuBackend.mockResolvedValue({
    inBuild: false, available: false, reason: null, runtimeVersion: null,
    soc: null, canonicalSoc: null, chipsets: undefined,
  });
  jest.requireMock("../../lib/models/device-caps").getDeviceCaps.mockResolvedValue({
    freeBytes: 500e9, totalRamMb: 16384, deviceName: "Test", soc: null,
  });
  // The destructive button, pressed. Delete goes through a confirmation the
  // renderer cannot tap.
  jest
    .spyOn(Alert, "alert")
    .mockImplementation((_title, _message, alertButtons) => {
      alertButtons?.find((b) => b.style === "destructive")?.onPress?.();
    });
});

it("activates a delisted generic QAIRT bundle from its curated card through the existing lifecycle", async () => {
  const curated = NPU_CATALOG[0];
  const row: InstalledModel = {
    ...model("generic-qwen", curated.displayName),
    backend: "qualcomm_npu", artifact: "qairt_context", quant: "w4a16",
    filePath: "file:///docs/geniex/generic-qwen", targetSoc: "SM8850",
    runtimeModelName: curated.modelName, runtimeVersion: "2.45",
    bundleFiles: [{ path: "weights.bin", sizeBytes: 100, sha256: null }],
  };
  mockList.mockResolvedValue([row]);
  mockGetById.mockResolvedValue(row);
  jest.requireMock("../../lib/models/npu-ready").prepareNpuBackend.mockResolvedValue({
    inBuild: true, available: true, reason: null, runtimeVersion: "2.45",
    soc: "SM8850", canonicalSoc: "SM8850", chipsets: [],
  });
  jest.requireMock("../../lib/models/device-caps").getDeviceCaps.mockResolvedValue({
    freeBytes: 500e9, totalRamMb: 16384, deviceName: "Test", soc: "SM8850",
  });
  const info = jest.requireMock("../../lib/native/npu").npuBundleInfo;
  info.mockResolvedValue({ modelName: row.runtimeModelName, root: row.filePath });
  useModelStore.setState({
    npuHub: { snapshot: { models: [], checkedAt: 1, cached: true }, checking: false, error: null },
  });
  const tree = await renderScreen();
  const section = tree.root.find((n) => typeof n.type === "function" && n.type.name === "NpuSection");
  const use = section.findAllByType(TouchableOpacity).find((b) => textsIn(b).includes("Use this model"))!;
  const load = pendingLoad();
  await act(async () => { use.props.onPress(); });
  expect(useModelStore.getState().activating).toBe(row.id);
  expect(screenTexts(tree)).toContain("Loading model…");
  expect(info).toHaveBeenCalledWith(curated.modelName);
  expect(mockLoad).toHaveBeenCalledWith(row.filePath, expect.objectContaining({
    backendModel: expect.objectContaining({
      id: row.id, runtimeModelName: curated.modelName, targetSoc: "SM8850", artifact: "qairt_context",
    }),
  }));
  await act(async () => { load.finish(); });
  expect(jest.requireMock("../../lib/models/model-registry").setActiveModel).toHaveBeenCalledWith(row.id);
  expect(useModelStore.getState().activating).toBeNull();
  expect(useModelStore.getState().activationErrors[row.id]).toBeUndefined();
});

describe("the Models screen while a model is loading", () => {
  it("exposes an installed local bundle's full name without activating it", async () => {
    const name = "Qwen3-4B-Instruct-2507 For Galaxy — SM8850-AD (NPU, chipset override)";
    mockList.mockResolvedValue([model("long-name", name)]);
    const tree = await renderScreen();
    const title = tree.root.findAllByType(ModelName).find((node) => node.props.name === name);
    expect(title).toBeDefined();
    await act(async () => title!.findByType(Text).props.onPress());
    expect(Alert.alert).toHaveBeenCalledWith("Model name", name, expect.any(Array));
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it("shows Loading model… on the row that was tapped, and only that row", async () => {
    const load = pendingLoad();
    const tree = await renderScreen();

    expect(buttons(tree, "Use this model")).toHaveLength(2);

    await act(async () => {
      buttons(tree, "Use this model")[0].props.onPress();
    });

    expect(screenTexts(tree).filter((t) => t === "Loading model…")).toHaveLength(
      1,
    );
    expect(useModelStore.getState().activating).toBe("a");
    expect(mockLoad).toHaveBeenCalledTimes(1);

    await act(async () => {
      load.finish();
    });
  });

  it("disables every other activation button while it runs", async () => {
    const load = pendingLoad();
    const tree = await renderScreen();

    await act(async () => {
      buttons(tree, "Use this model")[0].props.onPress();
    });

    const others = buttons(tree, "Use this model");
    expect(others).toHaveLength(1); // B's; A's has become the spinner
    expect(others[0].props.disabled).toBe(true);

    await act(async () => {
      load.finish();
    });
  });

  it("starts nothing and moves nothing if B's press gets through anyway", async () => {
    const load = pendingLoad();
    const tree = await renderScreen();

    await act(async () => {
      buttons(tree, "Use this model")[0].props.onPress();
    });
    // Pressed regardless of `disabled` — the store is the gate that has to
    // hold when the screen's own is bypassed.
    await act(async () => {
      buttons(tree, "Use this model")[0].props.onPress();
    });

    expect(mockLoad).toHaveBeenCalledTimes(1);
    expect(mockLoad).toHaveBeenCalledWith(A.filePath, expect.anything());
    // The pending row did not move.
    expect(useModelStore.getState().activating).toBe("a");
    expect(screenTexts(tree).filter((t) => t === "Loading model…")).toHaveLength(
      1,
    );
    // B says why, on B's own row.
    expect(useModelStore.getState().activationErrors.b).toContain("Model A");

    await act(async () => {
      load.finish();
    });
    // And still nothing more after A resolves: the refusal was not a queue.
    expect(mockLoad).toHaveBeenCalledTimes(1);
  });

  it("puts the row back to Use this model, or Active, when the load ends", async () => {
    const load = pendingLoad();
    mockList.mockResolvedValue([{ ...A, isActive: true }, B]);
    const tree = await renderScreen();

    await act(async () => {
      buttons(tree, "Use this model")[0].props.onPress();
    });
    await act(async () => {
      load.finish();
    });

    expect(screenTexts(tree)).not.toContain("Loading model…");
    expect(screenTexts(tree)).toContain("● Active");
    expect(buttons(tree, "Use this model")[0].props.disabled).toBe(false);
  });

  it("survives the screen being unmounted mid-load and mounted again", async () => {
    const load = pendingLoad();
    const first = await renderScreen();

    await act(async () => {
      buttons(first, "Use this model")[0].props.onPress();
    });
    // The user presses Back.
    await act(async () => {
      mounted.splice(mounted.indexOf(first), 1);
      first.unmount();
    });

    // Nothing was cancelled by the unmount.
    expect(useModelStore.getState().activating).toBe("a");

    // The user comes back while it is still loading.
    const second = await renderScreen();
    expect(screenTexts(second).filter((t) => t === "Loading model…")).toHaveLength(
      1,
    );

    await act(async () => {
      load.finish();
    });
    // And the load that outlived the screen still recorded its result.
    const registry = jest.requireMock("../../lib/models/model-registry");
    expect(registry.setActiveModel).toHaveBeenCalledWith("a");
  });

  it("shows Unload alongside Active for an active model and unloads cleanly", async () => {
    mockList.mockResolvedValue([{ ...A, isActive: true }, B]);
    const registry = jest.requireMock("../../lib/models/model-registry");
    const engine = jest.requireMock("../../lib/llm/llm-engine");
    const tree = await renderScreen();

    expect(screenTexts(tree)).toContain("● Active");
    const unloadBtn = buttons(tree, "Unload")[0];
    expect(unloadBtn).toBeDefined();

    // Verify Delete button is present before unload
    expect(buttons(tree, "Delete").length).toBeGreaterThan(0);

    // Mock listInstalled to return inactive models after unload
    mockList.mockResolvedValue([A, B]);

    await act(async () => {
      unloadBtn.props.onPress();
    });

    expect(engine.unloadModel).toHaveBeenCalled();
    expect(registry.clearActiveModel).toHaveBeenCalled();

    // After unload, A is no longer active and displays "Use this model"
    expect(screenTexts(tree)).not.toContain("● Active");
    expect(buttons(tree, "Unload")).toHaveLength(0);
    expect(buttons(tree, "Use this model")).toHaveLength(2);
  });

  // unload() and remove() REJECT on their refusal paths. Both write the reason
  // to `error` first, so the banner already says it — but a press handler wired
  // straight to the action left the rejection with no reader, which in the app
  // is a LogBox warning stacked on top of a message the user already has.
  it("a failed Unload surfaces the fault on screen and leaves no unhandled rejection", async () => {
    const engine = jest.requireMock("../../lib/llm/llm-engine");
    engine.unloadModel.mockRejectedValueOnce(new Error("release failed"));
    // The weights are still resident, which is what makes it a fault.
    engine.isLoaded.mockReturnValue(true);
    mockList.mockResolvedValue([{ ...A, isActive: true }, B]);

    const rejections = captureUnhandledRejections();
    try {
      const tree = await renderScreen();

      await act(async () => {
        buttons(tree, "Unload")[0].props.onPress();
      });
      await flushRejections();

      expect(rejections.seen).toHaveLength(0);
      expect(useModelStore.getState().runtimeFault).toBe("release failed");
      expect(
        screenTexts(tree).some((t) => t.includes("The model is still loaded")),
      ).toBe(true);

      // The banner's own retry is the recovery path, and it works: this time
      // the release lets go.
      engine.isLoaded.mockReturnValue(false);
      await act(async () => {
        buttons(tree, "Retry unload / clear fault")[0].props.onPress();
      });
      await flushRejections();

      expect(rejections.seen).toHaveLength(0);
      expect(useModelStore.getState().runtimeFault).toBeNull();
      expect(
        screenTexts(tree).some((t) => t.includes("The model is still loaded")),
      ).toBe(false);
    } finally {
      rejections.stop();
    }
  });

  it("a refused Delete surfaces its reason and leaves no unhandled rejection", async () => {
    const engine = jest.requireMock("../../lib/llm/llm-engine");
    mockList.mockResolvedValue([{ ...A, isActive: true }, B]);
    // A settled fault: Delete must refuse rather than unlink a file the
    // runtime may still hold open.
    engine.isLoaded.mockReturnValue(true);
    engine.getModelInfo.mockReturnValue({ loaded: true, path: A.filePath });

    const rejections = captureUnhandledRejections();
    try {
      const tree = await renderScreen();
      await act(async () => {
        useModelStore.setState({ runtimeFault: "release failed" });
      });

      await act(async () => {
        buttons(tree, "Delete")[0].props.onPress();
      });
      // Alert.alert is mocked to fire the destructive action immediately.
      await flushRejections();

      expect(rejections.seen).toHaveLength(0);
      expect(useModelStore.getState().error).toMatch(/unknown state/);
      const registry = jest.requireMock("../../lib/models/model-registry");
      expect(registry.removeModel).not.toHaveBeenCalled();
    } finally {
      rejections.stop();
    }
  });
});

// G22-M1: an alternate GenieX registration carries its original's repo. The
// catalog card must still show (and delete) the llama.cpp row, and the
// alternate must be visible as its own entry — not hidden behind the card.
it("shows a catalog download on its card and its GenieX alternate under Installed", async () => {
  const repo = "unsloth/Qwen3-4B-Instruct-2507-GGUF";
  // A real catalog download: G22-M2 keys a card by (repository, file), not by
  // repository alone, so the fixture carries the file it downloaded.
  const original: InstalledModel = {
    ...model("orig", "Qwen3 4B Instruct 2507"), hfRepo: repo, hfFile: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
  };
  const alternate: InstalledModel = {
    ...model("alt", "Qwen3 4B Instruct 2507 (GenieX)"), hfRepo: repo, filePath: original.filePath,
    backend: "geniex_llama_cpp", sharedArtifactOf: "orig", ggufFileType: 15,
  };
  // The alternate first, so a first-match lookup by repo would pick it.
  mockList.mockResolvedValue([alternate, original]);
  const tree = await renderScreen();
  const card = tree.root.find(
    (n) => typeof n.type === "function" && n.type.name === "CatalogRow" && n.props.model.id === "qwen3-4b-instruct-2507",
  );
  expect(card.props.installed?.id).toBe("orig");
  const names = tree.root.findAllByType(ModelName).map((n) => n.props.name);
  expect(names).toContain("Qwen3 4B Instruct 2507 (GenieX)");
  const texts = screenTexts(tree);
  expect(texts).toContain("Installed");
  expect(texts).toContain("Backend: GenieX llama.cpp · EXPERIMENTAL");
});
