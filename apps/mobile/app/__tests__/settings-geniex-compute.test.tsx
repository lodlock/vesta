import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text, TouchableOpacity } from "react-native";
import SettingsScreen from "../../components/settings/SettingsScreen";
import { GenieXComputeSelector } from "../../components/GenieXComputeSelector";
import { genieXLlamaCppBackend } from "../../lib/llm/backends/geniex-llamacpp-instance";
import {
  GENIEX_COMPUTE_UNIT_KEY, genieXModelComputeKey, loadGenieXModelComputeUnit, chosenGenieXUnit,
} from "../../lib/models/geniex-compute";
import { getConfig, setConfig } from "../../lib/storage/database";
import { setFallbackProfile } from "../../lib/models/fallback-profile-settings";
import { defaultFallbackProfile } from "../../lib/models/fallback-profile";
import type { InstalledModel } from "../../lib/models/types";
import { getActiveModel } from "../../lib/models/model-registry";
import { confirmNpuUse } from "../../lib/models/npu-fit-prompt";
import { model as installedModel } from "../../lib/diagnostics/__tests__/execution-plan-fixtures";

const mockConfig: Record<string, string> = {};
jest.mock("../../lib/orchestrator/background-work", () => ({
  backgroundMemoriesOn: jest.fn(async () => true),
  setBackgroundMemories: jest.fn(async () => {}),
}));
jest.mock("../../lib/models/npu-fit-prompt", () => ({
  confirmNpuUse: jest.fn(async () => true),
  confirmNpuTarget: jest.fn(async () => true),
  confirmNpuActivation: jest.fn(async () => true),
}));
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => { mockConfig[key] = value; }),
}));
jest.mock("../../lib/models/model-registry", () => ({ getActiveModel: jest.fn(async () => null) }));
const mockReload = jest.fn(async (_id?: string) => {});
const mockState: { installed: InstalledModel[]; activating: string | null; unloading: boolean; reloadActive: typeof mockReload } = {
  installed: [], activating: null, unloading: false, reloadActive: mockReload,
};
jest.mock("../../lib/store/model-store", () => ({
  useModelStore: (select: (s: typeof mockState) => unknown) => select(mockState),
}));
const mockEngine = { loaded: true, path: "/geniex/hifi/model.gguf", backend: "geniex_llama_cpp" };
jest.mock("../../lib/llm/llm-engine", () => ({
  getModelInfo: () => ({ loaded: mockEngine.loaded, path: mockEngine.path }),
  loadedBackendId: () => mockEngine.loaded ? mockEngine.backend : null,
  loadedSession: () => null,
}));
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: (select: (s: unknown) => unknown) => select({
    language: "en", modelLoaded: false, modelPath: null, setLanguage: jest.fn(),
    metadataVisibility: "compact", setMetadataVisibility: jest.fn(),
  }),
}));
jest.mock("expo-router", () => ({ useRouter: () => ({ navigate: jest.fn() }) }));
jest.mock("expo-document-picker", () => ({ getDocumentAsync: jest.fn() }));
jest.mock("../../lib/orchestrator/knowledge-manager", () => ({
  importKnowledgeFile: jest.fn(), removeKnowledgeFile: jest.fn(), listKnowledgeFiles: jest.fn(async () => []),
  KnowledgeTooLargeError: class extends Error {},
}));
jest.mock("../../lib/compute/device", () => ({ gpuState: async () => ({ device: null }) }));
jest.mock("../../lib/native/assist", () => ({ isDefaultAssistant: jest.fn(async () => false), openAssistantSettings: jest.fn() }));

const hifi = (): InstalledModel => installedModel("hifi", {
  displayName: "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0",
  backend: "geniex_llama_cpp", artifact: "gguf", runtimeModelName: "local/hifi",
  filePath: mockEngine.path, isActive: true, state: "ready", role: "primary",
});
const trees: ReactTestRenderer[] = [];
async function mount(node: React.ReactElement = <SettingsScreen />) {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = renderer.create(node); });
  trees.push(tree);
  return tree;
}
const button = (tree: ReactTestRenderer, label: string) => tree.root.findAllByType(TouchableOpacity)
  .find((n) => n.props.accessibilityLabel === label)!;
const labels = (tree: ReactTestRenderer) => tree.root.findAllByType(Text).map((t) => React.Children.toArray(t.props.children).join(""));
async function press(tree: ReactTestRenderer, label: string) {
  await act(async () => { await button(tree, label).props.onPress(); });
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockConfig[GENIEX_COMPUTE_UNIT_KEY] = "hybrid";
  mockState.installed = [hifi()]; mockState.activating = null; mockState.unloading = false;
  mockEngine.loaded = true; mockEngine.backend = "geniex_llama_cpp";
  genieXLlamaCppBackend.setComputeUnit("hybrid");
  genieXLlamaCppBackend.setModelComputeUnit("hifi", null);
});
afterEach(async () => {
  await act(async () => { while (trees.length) trees.pop()!.unmount(); });
  jest.restoreAllMocks();
});

it("offers every compute mode the GenieX lane accepts, in order", async () => {
  const tree = await mount();
  // GPU and CPU used to be unreachable here: the radio group hard-coded npu
  // and hybrid, so a GGUF could not be loaded on the GPU as its PRIMARY mode
  // and no GPU run could ever produce evidence for one.
  const offered = tree.root.findAllByType(TouchableOpacity)
    .map((n) => n.props.accessibilityLabel).filter(Boolean)
    .filter((l: string) => l !== "Reload selected model")
    // The default for the other engines is a list of its own.
    .slice(0, 7);
  expect(offered).toEqual(["Automatic", "NPU + CPU", "NPU + GPU", "GPU + CPU", "NPU only", "GPU only", "CPU only"]);
  const off = ["NPU + GPU", "GPU + CPU"];
  for (const l of offered) expect(button(tree, l).props.disabled).toBe(off.includes(l));
  expect(setConfig).not.toHaveBeenCalled();
  expect(mockReload).not.toHaveBeenCalled();
});

it.each([["GPU only", "gpu"], ["CPU only", "cpu"]])(
  "persists %s per model and reloads it through the existing lifecycle", async (label, unit) => {
  const tree = await mount();
  await press(tree, label);
  expect(await loadGenieXModelComputeUnit("hifi")).toBe(unit);
  // Per model, and the legacy global default is left alone.
  expect(mockConfig[GENIEX_COMPUTE_UNIT_KEY]).toBe("hybrid");
  expect(mockConfig[genieXModelComputeKey("hifi")]).toBe(unit);
  expect(genieXLlamaCppBackend.getComputeUnit("hifi")).toBe(unit);
  // Saving alone never rebuilds the session; the existing reload does.
  expect(mockReload).not.toHaveBeenCalled();
  expect(button(tree, label).props.accessibilityState.checked).toBe(true);
  await press(tree, "Reload selected model");
  expect(mockReload).toHaveBeenCalledTimes(1);
  expect(mockReload).toHaveBeenCalledWith("hifi");
  // And it survives a remount, which is what the next load reads.
  genieXLlamaCppBackend.setModelComputeUnit("hifi", null);
  const restored = await mount();
  expect(button(restored, label).props.accessibilityState.checked).toBe(true);
  expect(genieXLlamaCppBackend.getComputeUnit("hifi")).toBe(unit);
});

it("a selected mode is a request for the next load, never a capability claim", async () => {
  const tree = await mount();
  await press(tree, "GPU only");
  expect(labels(tree).some((s) => s.includes("Selecting a mode is not a claim that it works"))).toBe(true);
  // The session keeps describing itself; the pending choice does not relabel it.
  jest.spyOn(genieXLlamaCppBackend, "getLoadedComputeUnit").mockReturnValue("hybrid");
  const relabelled = await mount();
  expect(labels(relabelled)).toContain("Loaded: HTP + CPU hybrid");
  expect(button(relabelled, "GPU only").props.accessibilityState.checked).toBe(true);
});

it("shows the inherited hybrid selection in primary Settings with the exact model name", async () => {
  const tree = await mount();
  expect(labels(tree)).toContain(hifi().displayName);
  expect(labels(tree)).toContain("Now: NPU + CPU.");
  expect(button(tree, "Automatic").props.accessibilityState.checked).toBe(true);
  expect(button(tree, "NPU only").props.accessibilityState.checked).toBe(false);
  expect(setConfig).not.toHaveBeenCalled();
  expect(mockReload).not.toHaveBeenCalled();
});

it("shows the primary control on cold start before Models has populated its store", async () => {
  mockState.installed = [];
  jest.mocked(getActiveModel).mockResolvedValueOnce(hifi());
  const tree = await mount();
  expect(button(tree, "Automatic").props.accessibilityState.checked).toBe(true);
  expect(setConfig).not.toHaveBeenCalled();
  expect(mockReload).not.toHaveBeenCalled();
});

it("selects and persists HTP-only per model, then restores it on remount", async () => {
  const tree = await mount();
  await press(tree, "NPU only");
  expect(await loadGenieXModelComputeUnit("hifi")).toBe("npu");
  expect(mockConfig[GENIEX_COMPUTE_UNIT_KEY]).toBe("hybrid");
  expect(button(tree, "NPU only").props.accessibilityState.checked).toBe(true);
  expect(genieXLlamaCppBackend.getComputeUnit("hifi")).toBe("npu");
  expect(mockState.installed[0].id).toBe("hifi");
  expect(mockReload).not.toHaveBeenCalled();
  genieXLlamaCppBackend.setModelComputeUnit("hifi", null);
  const restored = await mount();
  expect(button(restored, "NPU only").props.accessibilityState.checked).toBe(true);
  expect(genieXLlamaCppBackend.getComputeUnit("hifi")).toBe("npu");
});

it("keeps loaded hybrid distinct from saved HTP-only until an explicit scoped reload", async () => {
  jest.spyOn(genieXLlamaCppBackend, "getLoadedComputeUnit").mockReturnValue("hybrid");
  const tree = await mount();
  await press(tree, "NPU only");
  expect(labels(tree)).toContain("Loaded: HTP + CPU hybrid");
  expect(button(tree, "NPU only").props.accessibilityState.checked).toBe(true);
  await press(tree, "Reload selected model");
  expect(mockReload).toHaveBeenCalledTimes(1);
  expect(mockReload).toHaveBeenCalledWith("hifi");
});

it("does not offer a reload or load anything when the model is unloaded", async () => {
  mockEngine.loaded = false;
  const tree = await mount();
  await press(tree, "NPU only");
  expect(button(tree, "Reload selected model")).toBeUndefined();
  expect(mockReload).not.toHaveBeenCalled();
  expect(mockState.installed[0].isActive).toBe(true);
});

it("fallback profile changes cannot alter the primary selection", async () => {
  const tree = await mount();
  await press(tree, "NPU + CPU");
  const profile = defaultFallbackProfile(); profile.mode = "custom"; profile.askBeforeFallback = false;
  profile.custom.htp = { computeUnit: "npu", model: hifi() };
  await setFallbackProfile(profile);
  const restored = await mount();
  expect(button(restored, "NPU + CPU").props.accessibilityState.checked).toBe(true);
  expect(await loadGenieXModelComputeUnit("hifi")).toBe("hybrid");
  expect(genieXLlamaCppBackend.getComputeUnit("hifi")).toBe("hybrid");
  expect(mockReload).not.toHaveBeenCalled();
});

it.each([
  { backend: "qualcomm_npu", artifact: "qairt_context" },
  { backend: "qualcomm_npu", artifact: "geniex_bundle" },
  { backend: "llama_cpp", artifact: "gguf", runtimeModelName: null },
] as const)("does not show llama compute controls for $backend/$artifact", async (over) => {
  mockState.installed = [{ ...hifi(), ...over }];
  const tree = await mount();
  expect(tree.root.findAll((n) => n.props.testID === "primary-compute-hifi")).toEqual([]);
  expect(setConfig).not.toHaveBeenCalled();
});

it("the installed-row control saves an inactive model without activating it", async () => {
  const tree = await mount(<GenieXComputeSelector model={{ ...hifi(), isActive: false }} />);
  await press(tree, "NPU only");
  expect(mockConfig[genieXModelComputeKey("hifi")]).toBe("npu");
  expect(button(tree, "Reload selected model")).toBeUndefined();
  expect(mockReload).not.toHaveBeenCalled();
});

it("declining the NPU size warning saves nothing", async () => {
  jest.mocked(confirmNpuUse).mockResolvedValueOnce(false);
  jest.mocked(getActiveModel).mockResolvedValueOnce(hifi());
  const tree = await mount();
  await press(tree, "NPU only");
  expect(setConfig).not.toHaveBeenCalled();
  expect(button(tree, "Automatic").props.accessibilityState.checked).toBe(true);
});

it("a write failure retains the previous choice and pending mode", async () => {
  const tree = await mount();
  jest.mocked(setConfig).mockRejectedValueOnce(new Error("disk full"));
  await press(tree, "NPU only");
  expect(button(tree, "Automatic").props.accessibilityState.checked).toBe(true);
  expect(genieXLlamaCppBackend.getComputeUnit("hifi")).toBe("hybrid");
  expect(await loadGenieXModelComputeUnit("hifi")).toBeNull();
  expect(labels(tree).some((s) => s.includes("Could not save compute mode") && s.includes("disk full"))).toBe(true);
});

it("a reload failure retains the saved choice and reports it without a retry", async () => {
  const tree = await mount();
  await press(tree, "NPU only");
  mockReload.mockRejectedValueOnce(new Error("load failed"));
  await press(tree, "Reload selected model");
  expect(await loadGenieXModelComputeUnit("hifi")).toBe("npu");
  expect(mockReload).toHaveBeenCalledTimes(1);
  expect(labels(tree).some((s) => s.includes("Compute mode saved, but reload failed"))).toBe(true);
});

it("a read failure disables choices instead of displaying a fabricated selection", async () => {
  jest.mocked(getConfig).mockImplementation(async (key) => {
    if (key === genieXModelComputeKey("hifi")) throw new Error("database locked");
    return mockConfig[key] ?? null;
  });
  const tree = await mount();
  expect(button(tree, "NPU only").props.disabled).toBe(true);
  expect(labels(tree).some((s) => s.includes("Could not read compute mode"))).toBe(true);
  expect(setConfig).not.toHaveBeenCalled();
});

it("Automatic resets the choice, and the default from the settings applies where GenieX can", async () => {
  jest.mocked(getConfig).mockImplementation(async (key) => mockConfig[key] ?? null);
  mockConfig[genieXModelComputeKey("hifi")] = "cpu";
  mockConfig.compute_default = "gpu";
  expect(await chosenGenieXUnit(hifi())).toBe("cpu");
  const tree = await mount();
  await press(tree, "Automatic");
  expect(await loadGenieXModelComputeUnit("hifi")).toBeNull();
  expect(genieXLlamaCppBackend.getComputeUnit("hifi")).toBe("gpu");
  expect(await chosenGenieXUnit(hifi())).toBe("gpu");
  mockConfig.compute_default = "gpu_cpu";
  expect(await chosenGenieXUnit(hifi())).toBeNull();
});
