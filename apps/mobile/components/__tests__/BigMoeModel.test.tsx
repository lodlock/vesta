// The Models screen's part of the BigMoE lane: adding a model, the compute choice, and the
// question after a failed NPU.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Text } from "react-native";
import { BigMoeAction, BigMoeCard, BigMoeDenseSwitch, BigMoeWaitLimit } from "../BigMoeModel";
import { loadNpuWaitSeconds } from "../../lib/bigmoe/settings";
import { askAboutNpu } from "../../lib/bigmoe/npu-question";
import { model } from "../../lib/diagnostics/__tests__/execution-plan-fixtures";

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
const mockPreview = jest.fn();
const mockRegister = jest.fn();
jest.mock("../../lib/bigmoe/registration", () => ({
  ...jest.requireActual("../../lib/bigmoe/registration"),
  previewRegistration: (...a: unknown[]) => mockPreview(...a),
  registerModel: (...a: unknown[]) => mockRegister(...a),
}));

const file = model("orig", { filePath: "file:///m/expert.gguf", backend: "llama_cpp", state: "ready" });
const row = model("moe", { filePath: "file:///m/expert.gguf", backend: "bigmoe" });
let tree: ReactTestRenderer;
const mount = (node: React.ReactElement) => act(async () => { tree = renderer.create(node); });
const byId = (testID: string) => tree.root.findAll((n) => n.props.testID === testID && !!n.props.onPress)[0];
const press = (testID: string) => act(async () => { await byId(testID).props.onPress(); });
const checked = (c: string) => byId(`bigmoe-compute-${c}`).props.accessibilityState.checked;
const texts = () => tree.root.findAllByType(Text).map((x) => String(x.props.children));

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockProbe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
  mockBuild = true;
  Object.assign(mockState, { installed: [file], activating: null, unloading: false, refresh: jest.fn(), reloadActive: jest.fn() });
  mockPreview.mockResolvedValue({
    ok: true, parts: ["a", "b"], totalBytes: 17e9, dense: null,
    facts: { architecture: "gemma4", expertCount: 64, expertUsedCount: 4, layers: 40, splitCount: 2, fileType: 15 },
  });
  mockRegister.mockResolvedValue({ ok: true, id: "moe" });
  jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => act(async () => tree?.unmount()));

it("adds a model with the NPU as the default", async () => {
  await mount(<BigMoeAction model={file} />);
  await press("bigmoe-register-orig");
  expect(texts()).toContain("The model has 2 files, 17.0 GB together.");
  expect([checked("npu_reads"), checked("cpu_only")]).toEqual([true, false]);
  await press("bigmoe-register-confirm");
  expect(mockRegister).toHaveBeenCalledWith("orig", "npu_reads");
});

it("CPU only can be picked, and is the default without the right chip", async () => {
  mockProbe = { ...mockProbe, soc: "SM8650" };
  await mount(<BigMoeAction model={file} />);
  await press("bigmoe-register-orig");
  expect(checked("cpu_only")).toBe(true);
  expect(byId("bigmoe-compute-npu_reads").props.disabled).toBe(true);
  await press("bigmoe-register-confirm");
  expect(mockRegister).toHaveBeenCalledWith("orig", "cpu_only");
});

it("tells why a model is refused, and shows nothing in a build without the engine", async () => {
  mockPreview.mockResolvedValue({ ok: false, reason: "not an expert model" });
  await mount(<BigMoeAction model={file} />);
  await press("bigmoe-register-orig");
  expect(Alert.alert).toHaveBeenCalledWith("Cannot run with BigMoE", "not an expert model");
  await act(async () => tree.unmount());
  mockBuild = false;
  await mount(<BigMoeAction model={file} />);
  expect(tree.toJSON()).toBeNull();
});

it("an ordinary model has more choices, and its card keeps them", async () => {
  mockConfig["bigmoe_dense_shape:moe"] = JSON.stringify({ layers: 40, sizeBytes: 6.9e9 });
  await mount(<BigMoeCard model={row} />);
  expect(checked("npu_reads")).toBe(true);
  expect(byId("bigmoe-compute-npu_only")).toBeTruthy();
  await press("bigmoe-compute-npu_layers:16");
  expect(mockConfig["bigmoe_compute:moe"]).toBe("npu_layers:16");
  expect(checked("npu_layers:16")).toBe(true);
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
  expect(checked("npu_reads")).toBe(true);
  await press("bigmoe-compute-cpu_only");
  expect(mockConfig["bigmoe_compute:moe"]).toBe("cpu_only");
  expect(checked("cpu_only")).toBe(true);
});

it("a failed NPU changes nothing until the user says so", async () => {
  await mount(<BigMoeCard model={row} />);
  const reload = jest.fn(async () => undefined);
  const question = { modelId: "moe", modelName: "Expert", loadFailed: true, reload };
  type Button = { text: string; onPress: () => void };
  const buttons = () => (Alert.alert as jest.Mock).mock.calls.at(-1)![2] as Button[];
  askAboutNpu(question);
  askAboutNpu(question);
  expect(Alert.alert).toHaveBeenCalledTimes(1);
  buttons()[0].onPress();
  expect(mockConfig).toEqual({});
  expect(reload).not.toHaveBeenCalled();
  askAboutNpu(question);
  await act(async () => buttons()[1].onPress());
  expect(mockConfig["bigmoe_compute:moe"]).toBe("cpu_only");
  expect(reload).toHaveBeenCalledTimes(1);
});
