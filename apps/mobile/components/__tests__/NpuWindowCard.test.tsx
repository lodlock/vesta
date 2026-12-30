import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Text } from "react-native";
import { NpuWindowCard } from "../NpuWindowCard";
import { loadWindowState, runWindowTest } from "../../lib/bigmoe/window-test";
import { currentEngineOwner } from "../../lib/llm/engine-owner";

const mockConfig: Record<string, string> = {};
let mockReadBroken = false;
jest.mock("../../lib/storage/database", () => ({
  getConfig: async (key: string) => {
    if (mockReadBroken) throw new Error("storage unreadable");
    return mockConfig[key] ?? null;
  },
  setConfig: async (key: string, value: string) => { mockConfig[key] = value; },
}));
let mockSystem = "s1";
jest.mock("../../lib/compute/device", () => ({ checkScope: async () => ({ phone: "p", system: mockSystem, app: "a", file: "" }) }));
const mockMeasure = jest.fn();
let mockProbe: object = {};
jest.mock("../../lib/native/bigmoe", () => ({ bigMoeNative: () => ({ probe: async () => mockProbe, measureWindow: () => mockMeasure() }) }));
let mockLoaded = false;
jest.mock("../../lib/llm/llm-engine", () => ({ isLoaded: () => mockLoaded }));
const mockRest = jest.fn(async () => { mockLoaded = false; return true; });
jest.mock("../../lib/store/model-store", () => ({ activationInFlight: () => null,
  useModelStore: { getState: () => ({ rest: mockRest, installed: [], error: null }) } }));
jest.mock("../../lib/store/chat-store", () => ({ useChatStore: { getState: () => ({ modelLoading: false }), setState: jest.fn() } }));
jest.mock("../../lib/llm/embed-engine", () => ({ unloadEmbeddingModel: async () => undefined }));

const RECORD = "bestagon-npu-window-1;window=3489660928;kind=measured;date=x;device=SECRET";
let tree: ReactTestRenderer;
const mount = (offer: boolean) => act(async () => { tree = renderer.create(<NpuWindowCard offer={offer} />); });
const texts = () => tree.root.findAllByType(Text).map((x) => String(x.props.children)).join("|");
const press = (id: string) => act(async () => { tree.root.findAll((n) => n.props.testID === id && !!n.props.onPress)[0].props.onPress(); });
const shown = () => tree.toJSON() !== null;

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockReadBroken = false;
  mockProbe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
  mockSystem = "s1";
  mockLoaded = false;
  mockMeasure.mockReset().mockResolvedValue({ code: 0, record: RECORD });
  mockRest.mockClear();
});
afterEach(() => act(async () => tree?.unmount()));

it("is offered until it is declined, and again after an update of Android", async () => {
  await mount(true);
  expect(texts()).toContain("6.5 GB must be free");
  await press("npu-window-skip");
  expect(shown()).toBe(false);
  await mount(true);
  expect(shown()).toBe(false);
  await mount(false); // in Limits it stays
  expect(texts()).toContain("Not tested yet. LODNARB assumes 3.3 GB.");
  mockSystem = "s2";
  await mount(true);
  expect(shown()).toBe(true);
  expect(mockMeasure).not.toHaveBeenCalled();
});

it("shows what was measured, and that models do not use it yet", async () => {
  await mount(true);
  await press("npu-window-run");
  expect(texts()).toMatch(/Measured on .*: 3\.4 GB\..*still use the assumed 3\.3 GB/);
  expect(texts() + JSON.stringify(mockConfig)).not.toContain("SECRET");
  expect((await loadWindowState())).toMatchObject({ offer: false, outdated: false, last: { outcome: "measured", windowBytes: 3489660928 } });
  mockSystem = "s2";
  expect(await loadWindowState()).toMatchObject({ offer: true, outdated: true });
  expect(currentEngineOwner()).toBeNull();
});

it.each([[1, "too little memory was free"], [2, "took too long"], [3, "driver refused"], [9, "did not work"]])(
  "without a result it says why (code %s) and assumes the careful value", async (code, words) => {
    mockMeasure.mockResolvedValue({ code, record: RECORD.replace("measured", "assumed") });
    await mount(false);
    await press("npu-window-run");
    expect(texts()).toContain(words);
  });

it("says how much it was at least when memory ran short", async () => {
  mockMeasure.mockResolvedValue({ code: 1, record: RECORD.replace("measured", "at_least") });
  await mount(false);
  await press("npu-window-run");
  expect(texts()).toMatch(/At least 3\.4 GB on .*not measured completely.*assumes 3\.3 GB/);
});

it("a test that took the phone down is seen at the next start, and is not repeated by itself", async () => {
  let marked = "";
  mockMeasure.mockImplementation(async () => { marked = mockConfig.npu_window; return { code: 3, record: null }; });
  await runWindowTest();
  expect(JSON.parse(marked)).toMatchObject({ outcome: "running" });
  mockMeasure.mockClear();
  mockConfig.npu_window = marked;
  await mount(true);
  expect(shown()).toBe(false);
  await mount(false);
  expect(texts()).toContain("stopped during the test");
  expect(mockMeasure).not.toHaveBeenCalled();
});

it("closes a loaded model only after a yes, and is not there without a usable NPU", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  mockLoaded = true;
  await mount(false);
  await press("npu-window-run");
  await act(async () => alert.mock.calls[0][2]![0].onPress!());
  expect(mockMeasure).not.toHaveBeenCalled();
  await press("npu-window-run");
  await act(async () => alert.mock.calls[1][2]![1].onPress!());
  expect(mockRest).toHaveBeenCalledWith("memory");
  expect(mockMeasure).toHaveBeenCalledTimes(1);
  mockProbe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8650" };
  await mount(false);
  expect(shown()).toBe(false);
});

it("shows an error with retry instead of disappearing when state cannot be read", async () => {
  mockReadBroken = true;
  await mount(false);
  expect(shown()).toBe(true);
  expect(tree.root.findAll((n) => n.props.testID === "npu-window-error").length).toBeGreaterThan(0);
  expect(texts()).toContain("storage unreadable");

  mockReadBroken = false;
  await press("npu-window-retry");
  expect(tree.root.findAll((n) => n.props.testID === "npu-window-error")).toHaveLength(0);
  expect(texts()).toContain("Not tested yet");
});
