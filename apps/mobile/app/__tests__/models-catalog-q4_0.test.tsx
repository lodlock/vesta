// G22-M2 on the real Models screen over the real model store: which card owns
// which row once the catalog lists two files of the same repository, what the
// Installed section keeps, and the explicit runtime / compute choice a catalog
// download now asks for. Mocks as in models-geniex-alternate.test.tsx (#132).

import React from "react";
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { Text, TouchableOpacity } from "react-native";
import ModelsScreen from "../models";
import { resetCatalogQuantChecksForTests, useModelStore } from "../../lib/store/model-store";
import { listInstalled } from "../../lib/models/model-registry";
import { CATALOG } from "../../lib/models/catalog";
import type { InstalledModel } from "../../lib/models/types";

const FILES = "file:///data/user/0/com.postcog.lodnarb/files/";

jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async () => null),
  setConfig: jest.fn(async () => {}),
}));
jest.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///data/user/0/com.postcog.lodnarb/files/",
  cacheDirectory: "file:///data/user/0/com.postcog.lodnarb/cache/",
  getInfoAsync: jest.fn(async () => ({ exists: true, size: 1 })),
  copyAsync: jest.fn(async () => {}),
  makeDirectoryAsync: jest.fn(async () => {}),
  getFreeDiskStorageAsync: jest.fn(async () => 500e9),
  deleteAsync: jest.fn(async () => {}),
  moveAsync: jest.fn(async () => {}),
  readAsStringAsync: jest.fn(async () => { throw new Error("no cache"); }),
  writeAsStringAsync: jest.fn(async () => {}),
  createDownloadResumable: jest.fn(),
}));
jest.mock("expo-document-picker", () => ({ getDocumentAsync: jest.fn(async () => ({ canceled: true })) }));
jest.mock("../../lib/models/model-registry", () => ({
  otherRowsNamingFile: jest.fn(async () => []),
  listInstalled: jest.fn(async () => []),
  getModelById: jest.fn(),
  getActiveModel: jest.fn(async () => null),
  insertModel: jest.fn(async (m) => ({ ...m, id: "alt-new" })),
  setModelState: jest.fn(async () => {}),
  setResumeToken: jest.fn(async () => {}),
  finalizeModel: jest.fn(async () => {}),
  setModelThinkingCapability: jest.fn(async () => {}),
  finalizeBundle: jest.fn(async () => {}),
  setModelIntegrity: jest.fn(async () => {}),
  setActiveModel: jest.fn(async () => {}),
  clearActiveModel: jest.fn(async () => {}),
  removeModel: jest.fn(async () => {}),
  setModelGgufMetadata: jest.fn(async () => {}),
}));
let mockInBuild = true;
jest.mock("../../lib/native/npu", () => ({
  ...jest.requireActual("../../lib/native/npu"),
  isNpuBuild: () => mockInBuild,
  npuBundleInfo: jest.fn(async () => null),
  npuRemoveBundle: jest.fn(async () => {}),
  onNpuPullProgress: jest.fn(() => () => {}),
}));
jest.mock("../../lib/models/download-manager", () => ({
  MODELS_DIR: "file:///data/user/0/com.postcog.lodnarb/files/models/",
  downloadModel: jest.fn(),
  cancelDownload: jest.fn(async () => {}),
  deleteModelFile: jest.fn(async () => {}),
  ensureModelsDir: jest.fn(async () => {}),
  modelPathFor: (f: string) => `file:///data/user/0/com.postcog.lodnarb/files/models/${f}`,
}));
const mockReadMeta = jest.fn(async (_path: string) => ({
  ok: true, architecture: "qwen3", name: "Qwen3", fileType: 15, quantizationVersion: 2,
}));
jest.mock("../../lib/models/gguf-header", () => ({
  checkGgufFile: jest.fn(async () => ({ ok: true })),
  readGgufFileMetadata: (p: string) => mockReadMeta(p),
}));
jest.mock("../../lib/llm/llm-engine", () => ({
  loadModel: jest.fn(async () => {}),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  lastCleanupReceipts: jest.fn(() => []),
  validateGguf: jest.fn(async () => ({ ok: true })),
  getModelInfo: jest.fn(() => ({ loaded: false })),
  isLoaded: jest.fn(() => false),
  loadedSession: jest.fn(() => null),
  loadedBackendId: jest.fn(() => null),
}));
jest.mock("../../lib/models/hf-client", () => ({
  ...jest.requireActual("../../lib/models/hf-client"),
  listGgufFiles: jest.fn(async () => { throw new Error("no network in tests"); }),
}));
jest.mock("../../lib/models/device-caps", () => ({
  getDeviceCaps: jest.fn(async () => ({ freeBytes: 500e9, totalRamMb: 16384, deviceName: "Test", soc: null })),
}));
jest.mock("../../lib/models/npu-ready", () => ({
  prepareNpuBackend: jest.fn(async () => ({
    inBuild: true, available: true, reason: null, runtimeVersion: "2.45",
    soc: "SM8850", canonicalSoc: "SM8850", chipsets: undefined,
  })),
}));
jest.mock("../../lib/orchestrator/session-warmer", () => ({ warmSessionCache: jest.fn(async () => {}) }));
jest.mock("../../lib/llm/perf-config", () => ({
  getPerfSettings: jest.fn(async () => ({})),
  perfToLlmOptions: jest.fn(() => ({})),
}));
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: { getState: () => ({ updateModelStatus: jest.fn() }) },
}));

const mockList = listInstalled as jest.MockedFunction<typeof listInstalled>;
const registry = jest.requireMock("../../lib/models/model-registry") as Record<string, jest.Mock>;

/** A catalog download as stored before G22-M1: migration 21's columns are null. */
function catalogRow(id: string, displayName: string, repo: string, file: string,
  over: Partial<InstalledModel> = {}): InstalledModel {
  return {
    id, displayName, hfRepo: repo, hfFile: file, filePath: `${FILES}models/${file}`,
    quant: "Q4_K_M", sizeBytes: 2_500_000_000, minRamMb: 4096, chatTemplate: null,
    contextSize: 4096, role: "primary", state: "ready", resumeToken: null,
    sha256: "ab".repeat(32), trust: "verified", backend: "llama_cpp", artifact: "gguf",
    targetSoc: null, runtimeVersion: null, runtimeModelName: null, tokenizerPath: null,
    bundleFiles: [], chipsetOverride: false, thinking: null, thinkingPreference: null,
    isActive: false, createdAt: 0, sharedArtifactOf: null, ggufFileType: null, ...over,
  } as InstalledModel;
}


const REPO = "unsloth/Qwen3-4B-Instruct-2507-GGUF";
const Q17 = catalogRow("q17", "Qwen3 1.7B", "unsloth/Qwen3-1.7B-GGUF", "Qwen3-1.7B-Q4_K_M.gguf");
const Q4 = catalogRow("q4", "Qwen3 4B Instruct (2507)", REPO, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", { isActive: true });
const Q40 = catalogRow("q40", "Qwen3 4B Instruct (2507) Q4_0", REPO, "Qwen3-4B-Instruct-2507-Q4_0.gguf",
  { quant: "Q4_0", ggufFileType: 2 });
const ADDED_Q5 = catalogRow("hf5", "Qwen3-4B-Instruct-2507-GGUF", REPO, "Qwen3-4B-Instruct-2507-Q5_K_M.gguf",
  { quant: null });
const ENTRY_Q40 = CATALOG.find((c) => c.id === "qwen3-4b-instruct-2507-q4_0")!;
const ENTRY_Q4 = CATALOG.find((c) => c.id === "qwen3-4b-instruct-2507")!;
const ENTRY_EMBED = CATALOG.find((c) => c.role === "embedding")!;

function textsIn(node: ReactTestInstance): string[] {
  const collect = (c: unknown): string[] =>
    typeof c === "string" ? [c] : Array.isArray(c) ? c.flatMap(collect) : [];
  return node.findAllByType(Text).flatMap((t) => collect(t.props.children));
}
const cardFor = (tree: ReactTestRenderer, entryId: string) => tree.root.find((n) =>
  typeof n.type === "function" && n.type.name === "CatalogRow" && n.props.model.id === entryId);
const installedRows = (tree: ReactTestRenderer) => tree.root.findAll((n) =>
  typeof n.type === "function" && n.type.name === "InstalledRow").map((n) => n.props.model.id);
const button = (node: ReactTestInstance, testID: string) =>
  node.findAll((n) => n.type === TouchableOpacity && n.props.testID === testID)[0];
const downloadButton = (card: ReactTestInstance) => card.findAllByType(TouchableOpacity)
  .find((n) => n.props.accessibilityLabel === undefined && textsIn(n).includes("Download"))!;

const mounted: ReactTestRenderer[] = [];
async function renderScreen(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = renderer.create(<ModelsScreen />); });
  mounted.push(tree);
  return tree;
}
const download = jest.fn(async () => {});

beforeEach(() => {
  jest.clearAllMocks();
  mockInBuild = true;
  resetCatalogQuantChecksForTests();
  mockList.mockResolvedValue([Q17, Q4]);
  registry.getModelById.mockImplementation(async (id: string) =>
    (await mockList()).find((m) => m.id === id) ?? null);
  useModelStore.setState({ downloadFromCatalog: download });
});
afterEach(async () => {
  await act(async () => { while (mounted.length) mounted.pop()!.unmount(); });
  jest.restoreAllMocks();
});

describe("card identity", () => {
  it("keeps the owner's Q4_K_M row and its GenieX action on the Q4_K_M card, and gives a Q4_0 row only to the Q4_0 card", async () => {
    mockList.mockResolvedValue([Q17, Q40, Q4]);
    const tree = await renderScreen();
    expect(cardFor(tree, ENTRY_Q4.id).props.installed?.id).toBe("q4");
    expect(cardFor(tree, ENTRY_Q40.id).props.installed?.id).toBe("q40");
    // #132: the Q4_K_M card still offers Run with GenieX.
    expect(button(cardFor(tree, ENTRY_Q4.id), "geniex-alternate-q4")).toBeDefined();
    expect(button(cardFor(tree, ENTRY_Q40.id), "geniex-alternate-q40")).toBeDefined();
    expect(installedRows(tree)).toEqual([]);
  });

  it("lists a GGUF added by hand from the same repository under Installed instead of hiding it behind a card", async () => {
    mockList.mockResolvedValue([Q17, Q4, ADDED_Q5]);
    const tree = await renderScreen();
    expect(cardFor(tree, ENTRY_Q4.id).props.installed?.id).toBe("q4");
    expect(cardFor(tree, ENTRY_Q40.id).props.installed).toBeUndefined();
    expect(installedRows(tree)).toEqual(["hf5"]);
  });

  it("reads an unread copy of the Q4_0 file once, then the Q4_0 card claims it instead of offering a second download", async () => {
    const unread = catalogRow("hf0", "Qwen3-4B-Instruct-2507-GGUF", REPO, "Qwen3-4B-Instruct-2507-Q4_0.gguf", { quant: null });
    let rows = [Q17, Q4, unread];
    mockList.mockImplementation(async () => rows);
    mockReadMeta.mockResolvedValueOnce({ ok: true, architecture: "qwen3", name: "Qwen3", fileType: 2, quantizationVersion: 2 });
    registry.setModelGgufMetadata.mockImplementation(async (id: string, fileType: number, quant: string) => {
      rows = rows.map((r) => (r.id === id ? { ...r, ggufFileType: fileType, quant } : r));
    });
    const tree = await renderScreen();
    await act(async () => { await new Promise((r) => setImmediate(r)); });
    expect(mockReadMeta).toHaveBeenCalledWith(unread.filePath);
    expect(registry.setModelGgufMetadata).toHaveBeenCalledWith("hf0", 2, "Q4_0");
    expect(cardFor(tree, ENTRY_Q40.id).props.installed?.id).toBe("hf0");
    expect(installedRows(tree)).toEqual([]);
  });

  it("leaves a copy of the Q4_0 file whose metadata says otherwise under Installed", async () => {
    const wrong = catalogRow("hf0", "Qwen3-4B-Instruct-2507-GGUF", REPO, "Qwen3-4B-Instruct-2507-Q4_0.gguf",
      { quant: "Q4_K_M", ggufFileType: 15 });
    mockList.mockResolvedValue([Q17, Q4, wrong]);
    const tree = await renderScreen();
    expect(cardFor(tree, ENTRY_Q40.id).props.installed).toBeUndefined();
    expect(installedRows(tree)).toEqual(["hf0"]);
  });
});

describe("the download choice", () => {
  it("opens the chooser with nothing preselected; Cancel downloads nothing", async () => {
    const tree = await renderScreen();
    await act(async () => { downloadButton(cardFor(tree, ENTRY_Q40.id)).props.onPress(); });
    const chooser = tree.root.findAll((n) => n.props.testID === "catalog-lane-chooser")[0];
    expect(chooser).toBeDefined();
    expect(textsIn(chooser)).toContain("Download Qwen3 4B Instruct (2507) Q4_0");
    expect(["llama_cpp", "geniex:cpu", "geniex:gpu", "geniex:npu", "geniex:hybrid"]
      .map((k) => button(tree.root, `chooser-option-${k}`).props.disabled)).toEqual([false, false, false, false, false]);
    expect(button(tree.root, "chooser-confirm").props.disabled).toBe(true);
    await act(async () => { button(tree.root, "chooser-cancel").props.onPress(); });
    expect(download).not.toHaveBeenCalled();
    expect(button(tree.root, "chooser-option-llama_cpp")).toBeUndefined();
  });

  it("downloads with the lane and unit the user chose", async () => {
    const tree = await renderScreen();
    await act(async () => { downloadButton(cardFor(tree, ENTRY_Q40.id)).props.onPress(); });
    await act(async () => { button(tree.root, "chooser-option-geniex:npu").props.onPress(); });
    await act(async () => { button(tree.root, "chooser-confirm").props.onPress(); });
    expect(download).toHaveBeenCalledWith(ENTRY_Q40, { runtime: "geniex_llama_cpp", unit: "npu" });
  });

  it("offers HTP and hybrid for the Q4_K_M entry only as disabled, with the reason", async () => {
    mockList.mockResolvedValue([Q17]);
    const tree = await renderScreen();
    await act(async () => { downloadButton(cardFor(tree, ENTRY_Q4.id)).props.onPress(); });
    expect(button(tree.root, "chooser-option-geniex:npu").props.disabled).toBe(true);
    expect(button(tree.root, "chooser-option-geniex:hybrid").props.disabled).toBe(true);
    expect(textsIn(tree.root).filter((t) => /^Q4_K_M has no Hexagon/.test(t))).toHaveLength(2);
  });

  it("asks nothing for an embedding model or in a build without GenieX", async () => {
    const tree = await renderScreen();
    await act(async () => { downloadButton(cardFor(tree, ENTRY_EMBED.id)).props.onPress(); });
    expect(download).toHaveBeenLastCalledWith(ENTRY_EMBED);
    mockInBuild = false;
    await act(async () => { downloadButton(cardFor(tree, ENTRY_Q40.id)).props.onPress(); });
    expect(download).toHaveBeenLastCalledWith(ENTRY_Q40);
    expect(button(tree.root, "chooser-option-llama_cpp")).toBeUndefined();
  });
});
