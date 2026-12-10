// G22-M1 physical acceptance A1 failed on 0.4.1.1218: neither installed catalog
// GGUF (Qwen3 1.7B Q4_K_M, Qwen3 4B Instruct 2507 Q4_K_M, the latter active)
// offered "Run with GenieX (experimental)". The action was drawn only by
// InstalledRow, and a catalog download is drawn by CatalogRow, never by
// InstalledRow — so every catalog GGUF lost it.
//
// This suite renders the real Models screen over the real model store (only the
// registry, filesystem and native edges are stubbed) with the rows as they were
// stored on the device: catalog repos, `file://` URIs under the app's files
// directory, rows from before migration 21 (no `sharedArtifactOf` /
// `ggufFileType`), one of them active.

import React from "react";
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Text, TouchableOpacity } from "react-native";
import ModelsScreen from "../models";
import { useModelStore } from "../../lib/store/model-store";
import { listInstalled } from "../../lib/models/model-registry";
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

const Q17 = catalogRow("q17", "Qwen3 1.7B", "unsloth/Qwen3-1.7B-GGUF", "Qwen3-1.7B-Q4_K_M.gguf");
const Q4 = catalogRow("q4", "Qwen3 4B Instruct (2507)", "unsloth/Qwen3-4B-Instruct-2507-GGUF",
  "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", { isActive: true });

function textsIn(node: ReactTestInstance): string[] {
  const collect = (c: unknown): string[] =>
    typeof c === "string" ? [c] : Array.isArray(c) ? c.flatMap(collect) : [];
  return node.findAllByType(Text).flatMap((t) => collect(t.props.children));
}
const card = (tree: ReactTestRenderer, id: string) => tree.root.find((n) =>
  typeof n.type === "function" && n.type.name === "CatalogRow" && n.props.installed?.id === id);
const action = (node: ReactTestInstance) => node.findAllByType(TouchableOpacity)
  .filter((b) => b.props.accessibilityLabel === "Run with GenieX (experimental)");

const mounted: ReactTestRenderer[] = [];
async function renderScreen(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = renderer.create(<ModelsScreen />); });
  mounted.push(tree);
  return tree;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockInBuild = true;
  mockList.mockResolvedValue([Q17, Q4]);
  registry.getModelById.mockImplementation(async (id: string) =>
    (await mockList()).find((m) => m.id === id) ?? null);
});
afterEach(async () => {
  await act(async () => { while (mounted.length) mounted.pop()!.unmount(); });
  jest.restoreAllMocks();
});

it("A1: both pre-G22 catalog GGUFs, active and inactive, offer Run with GenieX on their catalog cards", async () => {
  const tree = await renderScreen();
  expect(action(card(tree, "q17"))).toHaveLength(1);
  // The active model is the one the owner looked at: Active, Unload, Verify,
  // Delete — and now the GenieX action as well.
  expect(action(card(tree, "q4"))).toHaveLength(1);
  // No second copy of the catalog rows under Installed.
  expect(textsIn(tree.root)).not.toContain("Installed");
});

it("accepts the stored file:// URI as the models directory and registers the same URI, with nothing copied", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const tree = await renderScreen();
  await act(async () => { await action(card(tree, "q4"))[0].props.onPress(); });
  expect(mockReadMeta).toHaveBeenCalledWith(`${FILES}models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf`);
  // G22-M2 (D-M2-5): the choice is made in the shared compute chooser.
  expect(alert).not.toHaveBeenCalled();
  const chooser = card(tree, "q4");
  expect(textsIn(chooser)).toContain("Quantization (from the file's GGUF metadata): Q4_K_M.");
  const pick = (testID: string) => chooser.findAll((n) => n.type === TouchableOpacity && n.props.testID === testID)[0];
  await act(async () => { pick("chooser-option-geniex:gpu").props.onPress(); });
  await act(async () => { pick("chooser-confirm").props.onPress(); });
  await act(async () => { await new Promise((r) => setImmediate(r)); });
  expect(registry.insertModel).toHaveBeenCalledWith(expect.objectContaining({
    backend: "geniex_llama_cpp", artifact: "gguf", runtimeModelName: null,
    filePath: `${FILES}models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf`,
    sharedArtifactOf: "q4", ggufFileType: 15, quant: "Q4_K_M",
  }));
  // The original row was not unloaded, deleted, re-downloaded or rewritten.
  expect(registry.removeModel).not.toHaveBeenCalled();
  expect(registry.setModelState).not.toHaveBeenCalled();
  expect(registry.clearActiveModel).not.toHaveBeenCalled();
});

it("states why on the card once the row has an alternate, instead of silently dropping the action", async () => {
  const alt = catalogRow("alt", "Qwen3 4B Instruct (2507) (GenieX)", Q4.hfRepo!, Q4.hfFile!, {
    backend: "geniex_llama_cpp", sharedArtifactOf: "q4", ggufFileType: 15,
  });
  mockList.mockResolvedValue([alt, Q17, Q4]);
  const tree = await renderScreen();
  expect(action(card(tree, "q4"))).toHaveLength(0);
  expect(textsIn(card(tree, "q4"))).toContain(
    'GenieX: already registered as "Qwen3 4B Instruct (2507) (GenieX)" (listed under Installed).');
  expect(action(card(tree, "q17"))).toHaveLength(1);
  // The alternate is its own entry, not offered the action on itself.
  expect(textsIn(tree.root)).toContain("Installed");
  expect(textsIn(tree.root)).toContain("Backend: GenieX llama.cpp · EXPERIMENTAL");
});

it("a newly downloaded catalog row gains the action when it becomes ready", async () => {
  mockList.mockResolvedValue([Q17, { ...Q4, state: "verifying" }]);
  const tree = await renderScreen();
  expect(action(card(tree, "q4"))).toHaveLength(0);
  expect(textsIn(card(tree, "q4"))).toContain("Run with GenieX (experimental) is offered once this model is ready.");
  mockList.mockResolvedValue([Q17, Q4]);
  await act(async () => { await useModelStore.getState().refresh(); });
  expect(action(card(tree, "q4"))).toHaveLength(1);
});

it("offers nothing, and says nothing, in a build without the GenieX runtime", async () => {
  mockInBuild = false;
  const tree = await renderScreen();
  expect(action(tree.root)).toHaveLength(0);
  expect(textsIn(tree.root).filter((t) => /Run with GenieX|^GenieX: /.test(t))).toEqual([]);
});
