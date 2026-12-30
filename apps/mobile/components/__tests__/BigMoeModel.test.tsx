// The Models screen's part of the BigMoE lane: adding a model, the compute choice, and the
// question after a failed NPU.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Text } from "react-native";
import { BigMoeAction, BigMoeCard, BigMoeDenseSwitch, BigMoeWaitLimit } from "../BigMoeModel";
import { GgufReplacement } from "../GgufReplacement";
import { currentCompute, loadCompute, loadNpuCheck, npuCheckForLoad, loadNpuWaitSeconds, saveCompute, saveDenseShape, saveNpuCheck } from "../../lib/bigmoe/settings";
import { askAboutNpu } from "../../lib/bigmoe/npu-question";
import { model } from "../../lib/diagnostics/__tests__/execution-plan-fixtures";

jest.mock("../../lib/compute/device", () => ({
  ...jest.requireActual("../../lib/compute/device"),
  gpuState: async () => ({ device: "GPUOpenCL" }),
  fileFacts: async () => ({ layers: 36, fileType: 2, expert: false }),
  checkScope: async () => ({ phone: "p", system: "s", app: "a", file: "" }),
}));
const mockConfig: Record<string, string> = {};
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => { mockConfig[key] = value; }),
}));
const mockState: Record<string, unknown> = {};
jest.mock("../../lib/store/model-store", () => ({
  useModelStore: (select: (s: Record<string, unknown>) => unknown) => select(mockState),
}));
let mockProbe: object;
let mockBuild = true;
jest.mock("../../lib/native/bigmoe", () => ({
  ...jest.requireActual("../../lib/native/bigmoe"),
  bigMoeNative: () => ({ probe: async () => mockProbe }),
  isBigMoeBuild: () => mockBuild,
}));
let mockPublic = false;
jest.mock("../../lib/bigmoe/variant", () => ({ replacesGenieX: () => mockPublic }));
jest.mock("../../lib/bigmoe/npu-memory-device", () => ({ npuMemoryOf: async () => null }));
jest.mock("../../lib/models/model-registry", () => ({ getModelById: async () => null }));
const mockTakeOver = jest.fn();
const mockRecover = jest.fn();
jest.mock("../../lib/bigmoe/takeover", () => ({
  previewTakeover: (...a: unknown[]) => mockPreview(...a),
  takeOver: (...a: unknown[]) => mockTakeOver(...a),
  recoverTakeover: (...a: unknown[]) => mockRecover(...a),
}));
const mockPreview = jest.fn();
jest.mock("../../lib/bigmoe/registration", () => ({
  ...jest.requireActual("../../lib/bigmoe/registration"),
  completeFacts: async () => false,
}));
const mockRunOnLlama = jest.fn(async () => undefined);
jest.mock("../../lib/bigmoe/one-entry", () => ({
  canChangeEngine: (m: { sharedArtifactOf?: string | null }) => !m.sharedArtifactOf,
  runOnLlama: (...a: unknown[]) => (mockRunOnLlama as jest.Mock)(...a),
}));

const file = model("orig", { filePath: "file:///m/expert.gguf", backend: "llama_cpp", state: "ready" });
const row = model("moe", { filePath: "file:///m/expert.gguf", backend: "bigmoe", sharedArtifactOf: "orig" });
let tree: ReactTestRenderer;
const mount = (node: React.ReactElement) => act(async () => { tree = renderer.create(node); });
const byId = (testID: string) => tree.root.findAll((n) => n.props.testID === testID && !!n.props.onPress)[0];
const press = (testID: string) => act(async () => { await byId(testID).props.onPress(); });
const checked = (c: string) => byId(`bigmoe-compute-${c}`).props.accessibilityState.checked;
const mode = (m: string) => byId(`compute-moe-${m}`).props.accessibilityState;
const texts = () => tree.root.findAllByType(Text).map((x) => String(x.props.children));

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockProbe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
  mockBuild = true;
  mockPublic = false;
  mockTakeOver.mockResolvedValue({ ok: true });
  mockRecover.mockResolvedValue(false);
  Object.assign(mockState, { installed: [file], activating: null, unloading: false, refresh: jest.fn(), activate: jest.fn(), downloadFromCatalog: jest.fn(), reloadActive: jest.fn() });
  mockPreview.mockResolvedValue({
    ok: true, parts: ["a", "b"], totalBytes: 17e9, dense: null,
    facts: { architecture: "gemma4", expertCount: 64, expertUsedCount: 4, layers: 40, splitCount: 2, fileType: 15 },
  });
  jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => act(async () => tree?.unmount()));

const free = { ...row, sharedArtifactOf: null };

it("an ordinary model of its own has the GPU modes as well, and goes to llama.cpp for them and for the CPU", async () => {
  mockConfig["bigmoe_dense_shape:moe"] = JSON.stringify({ layers: 36, sizeBytes: 2.4e9 });
  await mount(<BigMoeCard model={free} />);
  expect(texts()).toContain("Engine: the app's NPU engine (Bestagon).");
  expect(["npu_cpu", "npu", "gpu", "gpu_cpu", "cpu"].map((m) => mode(m).disabled)).toEqual([false, false, false, false, false]);
  await press("compute-moe-gpu");
  expect(mockRunOnLlama).toHaveBeenLastCalledWith("moe", "gpu");
  await press("compute-moe-cpu");
  expect(mockRunOnLlama).toHaveBeenLastCalledWith("moe", "cpu");
  expect(mockState.refresh).toHaveBeenCalledTimes(2);
  await press("compute-moe-npu");
  expect(mockRunOnLlama).toHaveBeenCalledTimes(2);
  expect(mockConfig["bigmoe_compute:moe"]).toBe("npu_only");
});

it("an expert model keeps the CPU on the NPU engine, where it may be larger than memory", async () => {
  await mount(<BigMoeCard model={free} />);
  await press("compute-moe-cpu");
  expect(mockRunOnLlama).not.toHaveBeenCalled();
  expect(mockConfig["bigmoe_compute:moe"]).toBe("cpu_only");
});

it("an ordinary model has more choices, and its card keeps them", async () => {
  mockConfig["bigmoe_dense_shape:moe"] = JSON.stringify({ layers: 40, sizeBytes: 6.9e9 });
  await mount(<BigMoeCard model={row} />);
  expect(mode("automatic")).toMatchObject({ checked: true });
  expect(mode("npu")).toMatchObject({ checked: false, disabled: false });
  expect(texts().join()).toContain("16 layers on the NPU, the rest on the CPU.");
  await press("compute-moe-npu_cpu");
  expect(mode("npu_cpu").checked).toBe(true);
  expect(mockConfig["bigmoe_compute:moe"]).toBe("npu_layers:16");
  expect(checked("npu_layers:16")).toBe(true);
  // Another number, and one that is not possible.
  const field = () => tree.root.findAll((n) => n.props.testID === "bigmoe-layers-moe" && !!n.props.onChangeText)[0];
  await act(async () => field().props.onChangeText("12"));
  expect(mockConfig["bigmoe_compute:moe"]).toBe("npu_layers:12");
  await act(async () => field().props.onChangeText("41"));
  expect(mockConfig["bigmoe_compute:moe"]).toBe("npu_layers:12");
  // Slow for a large model: only after a question.
  await press("bigmoe-compute-npu_reads");
  expect(jest.mocked(Alert.alert).mock.lastCall![1]).toContain("0.24 tokens");
  expect(mockConfig["bigmoe_compute:moe"]).toBe("npu_layers:12");
});

it("the switch for ordinary models is off until it is turned on", async () => {
  await mount(<BigMoeDenseSwitch />);
  const find = () => tree.root.findAll((n) => n.props.testID === "bigmoe-dense-switch" && !!n.props.onValueChange)[0];
  expect(find().props.value).toBe(false);
  await act(async () => find().props.onValueChange(true));
  expect(mockConfig.bigmoe_dense_models).toBe("on");
  expect(find().props.value).toBe(true);
});

it("the NPU wait limit is 120 seconds until changed, and 0 turns it off", async () => {
  await mount(<BigMoeWaitLimit />);
  const field = () => tree.root.findAll((n) => n.props.testID === "bigmoe-npu-wait" && !!n.props.onChangeText)[0];
  const type = (text: string) => act(async () => field().props.onChangeText(text));
  expect(field().props.value).toBe("120");
  await type("600");
  expect(await loadNpuWaitSeconds()).toBe(600);
  for (const bad of ["", "1.5", "-1", "99999"]) await type(bad);
  expect(texts()).toContain("Enter whole seconds from 0 to 86400.");
  expect(await loadNpuWaitSeconds()).toBe(600);
  await type("0");
  expect(await loadNpuWaitSeconds()).toBe(0);
});

it("the card saves the choice", async () => {
  await mount(<BigMoeCard model={row} />);
  expect(texts()).toContain("Now: NPU + CPU.");
  // All six are there; what an expert model or this engine cannot do says why.
  for (const m of ["npu_gpu", "gpu_cpu", "gpu"]) expect(mode(m).disabled).toBe(true);
  expect(texts()).toContain("The NPU engine has no graphics part.");
  // Not recommended is not forbidden: it asks once.
  const asked = () => (Alert.alert as jest.Mock).mock.calls.at(-1)![2] as { text: string; onPress: () => void }[];
  await press("compute-moe-npu");
  expect(asked().map((b) => b.text)).toEqual(["Cancel", "Use anyway"]);
  await act(async () => asked()[0].onPress());
  expect(mockConfig["bigmoe_compute:moe"]).toBeUndefined();
  await press("compute-moe-npu");
  await act(async () => asked()[1].onPress());
  expect(mockConfig["bigmoe_compute:moe"]).toBe("npu_only");
  await press("compute-moe-cpu");
  expect(mockConfig["bigmoe_compute:moe"]).toBe("cpu_only");
  expect(mode("cpu").checked).toBe(true);
  await press("compute-moe-automatic");
  expect(mode("automatic").checked).toBe(true);
  expect(await loadCompute("moe")).toBeNull();
});

it("replaces the untested note when the NPU comparison passed on this phone", async () => {
  await saveDenseShape("moe", { layers: 36, sizeBytes: 2.4e9, architecture: "qwen3", width: 2560, fileType: 2 });
  await mount(<BigMoeCard model={row} />);
  expect(texts()).toContain("This model has not been tested on the NPU of a phone yet. You can use it; look at its first answers.");
  await act(async () => tree.unmount());

  await saveNpuCheck("moe", "npu_only", { verdict: "passed", agreed: 39, places: 40 });
  await mount(<BigMoeCard model={row} />);
  expect(texts()).not.toContain("This model has not been tested on the NPU of a phone yet. You can use it; look at its first answers.");
  expect(texts()).toContain("Checked on this phone: the NPU agreed with the CPU.");
  await act(async () => tree.unmount());

  // A failed or accepted check must never claim it passed and keeps its own warning.
  await saveNpuCheck("moe", "npu_only", { verdict: "failed", agreed: 10, places: 40 });
  await mount(<BigMoeCard model={row} />);
  expect(texts()).not.toContain("Checked on this phone: the NPU agreed with the CPU.");
  expect(texts().join(" ")).toContain("10 of 40");
});

it("Automatic puts an ordinary model wholly on the NPU where it fits, unless the comparison failed", async () => {
  const probe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
  await saveDenseShape("moe", { layers: 36, sizeBytes: 2.5e9 });
  expect(await currentCompute("moe", probe)).toEqual({ compute: "npu_only", automatic: true });
  await saveNpuCheck("moe", "npu_only", { verdict: "failed", agreed: 3, places: 40 });
  expect((await currentCompute("moe", probe)).compute).toBe("npu_reads");
  await saveCompute("moe", "npu_only"); // another try
  expect(await loadNpuCheck("moe", "npu_only")).toBeNull();
  await saveDenseShape("moe", { layers: 40, sizeBytes: 6.9e9 });
  await saveCompute("moe", null);
  expect((await currentCompute("moe", probe)).compute).toBe("npu_layers:16");
  // One comparison counts for every number of layers.
  await saveNpuCheck("moe", "npu_layers:16", { verdict: "passed", agreed: 40, places: 40 });
  expect(await loadNpuCheck("moe", "npu_layers:9")).toMatchObject({ verdict: "passed" });
});

it("a model without its own choice follows the default, if it can, and says so", async () => {
  mockConfig.compute_default = "cpu";
  await mount(<BigMoeCard model={row} />);
  expect(texts()).toContain("Now: CPU only, the default from the settings.");
  expect(await currentCompute("moe", null)).toEqual({ compute: null, automatic: true });
  const probe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
  expect(await currentCompute("moe", probe)).toEqual({ compute: "cpu_only", automatic: false });
  // Not possible on this engine: Automatic.
  mockConfig.compute_default = "gpu";
  expect(await currentCompute("moe", probe)).toEqual({ compute: "npu_reads", automatic: true });
  await act(async () => tree.unmount());
  await mount(<BigMoeCard model={row} />);
  expect(texts().join()).toContain("The default from the settings, GPU only, is not possible for this model");
});

it("a failed NPU changes nothing until the user says so", async () => {
  await mount(<BigMoeCard model={row} />);
  const reload = jest.fn(async () => undefined);
  const question = { modelId: "moe", modelName: "Expert", loadFailed: true, reload };
  type Button = { text: string; onPress: () => void };
  const buttons = () => (Alert.alert as jest.Mock).mock.calls.at(-1)![2] as Button[];
  const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  askAboutNpu(question);
  askAboutNpu(question);
  await settled();
  expect(Alert.alert).toHaveBeenCalledTimes(1);
  buttons()[0].onPress();
  expect(mockConfig).toEqual({});
  expect(reload).not.toHaveBeenCalled();
  askAboutNpu(question);
  await settled();
  await act(async () => buttons()[1].onPress());
  expect(mockConfig["bigmoe_compute:moe"]).toBe("cpu_only");
  expect(reload).toHaveBeenCalledTimes(1);
  // Different results on the NPU: the user may use it all the same.
  await saveCompute("moe", "npu_only");
  await saveNpuCheck("moe", "npu_only", { verdict: "failed", agreed: 30, places: 40 });
  askAboutNpu(question);
  await settled();
  expect(buttons().map((b) => b.text)).toEqual(["Keep the NPU", "Use anyway", "Use CPU only"]);
  await act(async () => buttons()[1].onPress());
  expect(await npuCheckForLoad("moe", "npu_only")).toMatchObject({ verdict: "passed", accepted: true });
  expect(await currentCompute("moe", null)).toMatchObject({ compute: "npu_only" });
});

describe("in the app without GenieX", () => {
  const geniex = model("gx", { filePath: "file:///g/a.gguf", backend: "geniex_llama_cpp", runtimeModelName: "local/a", state: "ready" });
  const bundle = model("qnn", { backend: "qualcomm_npu", artifact: "qairt_context", runtimeModelName: "qualcomm/Qwen3-4B-Instruct-2507" });
  const dense = { layers: 36, sizeBytes: 2.4e9, architecture: "qwen3", width: 2560, fileType: 2 };
  const alertButtons = () => (Alert.alert as jest.Mock).mock.calls.at(-1)![2] as { text: string; onPress?: () => void }[];
  beforeEach(() => { mockPublic = true; });

  it("offers a GenieX model once, says that it is untested, and loads it only if it was selected", async () => {
    mockPreview.mockResolvedValue({ ok: true, parts: ["a"], totalBytes: 2.4e9, dense, facts: {} });
    await mount(<BigMoeAction model={geniex} />);
    expect(mockTakeOver).not.toHaveBeenCalled();
    expect(texts()).toContain("Use with the NPU engine");
    await press("bigmoe-register-gx");
    expect(texts().join()).toContain("has not been tested on the NPU");
    await press("bigmoe-register-confirm");
    expect(mockTakeOver).toHaveBeenCalledWith("gx", null);
    expect(mockState.activate).not.toHaveBeenCalled();
    await act(async () => tree.unmount());
    await mount(<BigMoeAction model={{ ...geniex, isActive: true }} />);
    await press("bigmoe-register-gx");
    await press("bigmoe-register-confirm");
    expect(mockState.activate).toHaveBeenCalledWith("gx");
  });

  it("finishes a takeover that was cut off", async () => {
    mockRecover.mockResolvedValue(true);
    await mount(<BigMoeAction model={geniex} />);
    expect(mockState.refresh).toHaveBeenCalledTimes(1);
  });

  it("needs no switch for ordinary models", async () => {
    await mount(<BigMoeDenseSwitch />);
    expect(tree.toJSON()).toBeNull();
  });

  it("names the GGUF of a bundle, downloads after a yes, and then offers to delete the bundle", async () => {
    const remove = jest.fn();
    await mount(<GgufReplacement model={bundle} onRemove={remove} />);
    expect(texts().join()).toContain("Qwen3 4B Instruct (2507) Q4_0, about");
    expect(byId("bundle-delete-qnn")).toBeUndefined();
    await press("gguf-download-qnn");
    expect(mockState.downloadFromCatalog).not.toHaveBeenCalled();
    alertButtons()[1].onPress!();
    const entry = (mockState.downloadFromCatalog as jest.Mock).mock.calls[0][0];
    expect(entry.id).toBe("qwen3-4b-instruct-2507-q4_0");
    await act(async () => tree.unmount());

    mockState.installed = [bundle, model("new", { backend: "llama_cpp", artifact: "gguf", state: "ready", ggufFileType: 2,
      hfRepo: entry.hfRepo, hfFile: entry.preferredFile, filePath: "file:///m/new.gguf" })];
    await mount(<GgufReplacement model={bundle} onRemove={remove} />);
    expect(byId("gguf-download-qnn")).toBeUndefined();
    await press("bundle-delete-qnn");
    expect(remove).toHaveBeenCalledWith(bundle);
  });

  it("does not put a similar model in a bundle's place", async () => {
    await mount(<GgufReplacement model={{ ...bundle, runtimeModelName: "qualcomm/Qwen3-4B" }} onRemove={jest.fn()} />);
    expect(texts().join()).toContain("no other version");
    expect(tree.root.findAll((n) => !!n.props.onPress)).toHaveLength(0);
  });
});

it("with GenieX in the app, its models and bundles are left alone", async () => {
  await mount(<><BigMoeAction model={model("gx", { backend: "geniex_llama_cpp", state: "ready" })} />
    <GgufReplacement model={model("q", { backend: "qualcomm_npu", runtimeModelName: "qualcomm/Qwen3-8B" })} onRemove={jest.fn()} /></>);
  expect(tree.toJSON()).toBeNull();
});
