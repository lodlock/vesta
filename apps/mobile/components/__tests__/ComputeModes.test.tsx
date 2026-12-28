import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";

const mockConfig: Record<string, string> = {};
jest.mock("../../lib/storage/database", () => ({
  getConfig: async (k: string) => mockConfig[k] ?? null,
  setConfig: async (k: string, v: string) => { mockConfig[k] = v; },
}));
let mockDevice: string | null = "GPUOpenCL";
const mockFacts = { layers: 36, fileType: 2, expert: false };
jest.mock("../../lib/compute/device", () => ({ gpuState: async () => ({ device: mockDevice }), fileFacts: async () => mockFacts }));
let mockLoaded: string | null = null;
const mockNote = jest.fn();
jest.mock("../../lib/llm/llm-engine", () => ({
  loadedLlamaCompute: () => mockLoaded, loadedSession: () => (mockLoaded ? { modelId: "m" } : null),
  noteLlamaCompute: (...a: unknown[]) => mockNote(...a),
}));
const mockState = { activating: null, unloading: false, reloadActive: jest.fn(async () => {}) };
jest.mock("../../lib/store/model-store", () => ({ useModelStore: (pick: (s: typeof mockState) => unknown) => pick(mockState) }));

import type { InstalledModel } from "../../lib/models/types";
import { ComputeCard, ComputeDefault } from "../ComputeModes";

const model = { id: "m", displayName: "Qwen", filePath: "file:///m/a.gguf", backend: "llama_cpp", artifact: "gguf", role: "primary", state: "ready" } as InstalledModel;
let tree: ReactTestRenderer;
const mount = async (el: React.ReactElement) => { await act(async () => { tree = create(el); }); };
const byId = (id: string) => tree.root.findAll((n) => n.props.testID === id && !!n.props.onPress)[0];
const press = (id: string) => act(async () => byId(id).props.onPress());
const state = (m: string, id = "m") => byId(`compute-${id}-${m}`).props.accessibilityState;
const texts = () => tree.root.findAllByType(Text).map((x) => String(x.props.children)).join("\n");

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockDevice = "GPUOpenCL";
  mockLoaded = null;
  jest.clearAllMocks();
});
afterEach(() => act(async () => tree.unmount()));

it("lists all modes, says what Automatic is, and saves and resets the choice", async () => {
  await mount(<ComputeCard model={model} />);
  expect(state("automatic")).toMatchObject({ checked: true, disabled: false });
  expect(texts()).toContain("Now: CPU only.");
  expect(["npu_cpu", "npu_gpu", "npu"].every((m) => state(m).disabled)).toBe(true);
  await press("compute-m-gpu");
  expect(mockConfig["llama_compute:m"]).toBe("gpu");
  expect(mockNote).toHaveBeenLastCalledWith("m", "gpu");
  expect(state("gpu").checked).toBe(true);
  await press("compute-m-automatic");
  expect(mockConfig["llama_compute:m"]).toBe("");
  expect(mockNote).toHaveBeenLastCalledWith("m", "cpu");
});

it("GPU + CPU starts with half of the layers and takes another number", async () => {
  mockLoaded = "cpu";
  await mount(<ComputeCard model={model} />);
  await press("compute-m-gpu_cpu");
  expect(mockConfig["llama_compute:m"]).toBe("gpu_layers:18");
  expect(byId("compute-reload-m")).toBeTruthy();
  const field = () => tree.root.findAll((n) => n.props.testID === "compute-layers-m" && !!n.props.onChangeText)[0];
  await act(async () => field().props.onChangeText("24"));
  expect(mockConfig["llama_compute:m"]).toBe("gpu_layers:24");
  for (const bad of ["", "0", "36", "x"]) await act(async () => field().props.onChangeText(bad));
  expect(mockConfig["llama_compute:m"]).toBe("gpu_layers:24");
  expect(texts()).toContain("from 1 to 35");
});

it("a phone without a supported graphics chip says so", async () => {
  mockDevice = null;
  await mount(<ComputeCard model={model} />);
  expect(state("gpu").disabled).toBe(true);
  expect(texts()).toContain("only with Adreno graphics");
});

it("the default in the settings is saved, and engines read it again", async () => {
  await mount(<ComputeDefault />);
  expect(state("npu", "default").disabled).toBe(true);
  await press("compute-default-gpu");
  expect(mockConfig.compute_default).toBe("gpu");
  expect(mockNote).toHaveBeenLastCalledWith(null, null);
  await press("compute-default-automatic");
  expect(mockConfig.compute_default).toBe("");
});

it("nothing on a model for documents", async () => {
  await mount(<ComputeCard model={{ ...model, role: "embedding" }} />);
  expect(tree.toJSON()).toBeNull();
});
