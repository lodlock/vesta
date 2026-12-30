// The Limits screen: own numbers, a warning beyond the known range, and the way back.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { ScrollView, Text, TextInput, TouchableOpacity } from "react-native";

const mockStored: Record<string, string> = {};
let mockReadBroken = false;
let mockLowMemoryReadBroken = false;
let mockWriteBroken = false;
jest.mock("../../lib/storage/database", () => ({
  getConfig: async (key: string) => {
    if (mockReadBroken) throw new Error("read failed");
    if (mockLowMemoryReadBroken && key === "low_memory_action") throw new Error("low memory unreadable");
    return mockStored[key] ?? null;
  },
  setConfig: async (key: string, value: string) => {
    if (mockWriteBroken) throw new Error("disk full");
    mockStored[key] = value;
  },
}));

jest.mock("../../lib/bigmoe/npu-memory-device", () => ({ phoneMemory: async () => 16 * 2 ** 30 }));

import LimitsScreen from "../limits";
import { limit, LIMIT_NAMES, saveLimit } from "../../lib/limits";
import { layersThatFit } from "../../lib/bigmoe/compute";
import { engineTuning, threadCount } from "../../lib/bigmoe/tuning";
import { capInjectedKnowledge } from "../../lib/orchestrator/knowledge-format";
import { selectMemories } from "../../lib/orchestrator/memory-selection";

void [ScrollView, Text, TextInput, TouchableOpacity];
let tree: ReactTestRenderer;
const find = (id: string) => tree.root.findAll((n) => n.props.testID === id);
const type = (id: string, text: string) => act(async () => { find(id).find((n) => n.props.onChangeText)!.props.onChangeText(text); });

it("takes any number that has a meaning, warns, and restores", async () => {
  mockStored.limits = '{"history":40,"documentMatch":900,"unknown":1}';
  await act(async () => { tree = renderer.create(<LimitsScreen />); });
  for (const name of LIMIT_NAMES.filter((n) => n !== "modelMemoryMib")) expect(find(`limit-${name}`).length).toBeGreaterThan(0);
  expect([limit("history"), limit("documentMatch")]).toEqual([40, 28]);

  await act(async () => { find("low-memory-stop").find((n) => n.props.onPress)!.props.onPress(); });
  expect(mockStored.low_memory_action).toBe("stop");
  await type("limit-memories", "12");
  expect(find("limit-warning-memories")).toEqual([]);
  await type("limit-memories", "5,000");
  expect(limit("memories")).toBe(5000);
  expect(find("limit-warning-memories").length).toBeGreaterThan(0);
  await type("limit-npuCacheMib", "3");
  expect(limit("npuCacheMib")).toBe(2500);
  expect(JSON.parse(mockStored.limits)).toEqual({ history: 40, memories: 5000 });
  await act(async () => { find("limit-reset-memories").find((n) => n.props.onPress)!.props.onPress(); });
  expect(limit("memories")).toBe(8);
  await act(async () => tree.unmount());
});

it("the slider for a model's memory goes from 1.5 GB to what the phone can spare, and back to Automatic", async () => {
  await act(async () => { tree = renderer.create(<LimitsScreen />); });
  await act(async () => undefined);
  const texts = () => tree.root.findAllByType(Text).map((x) => [x.props.children].flat().join("")).join("|");
  const press = (id: string) => act(async () => { find(id).find((n) => n.props.onPress)!.props.onPress(); });
  // 16 GiB, of which a quarter is Android's.
  expect(texts()).toContain("up to 12.8 GB");
  expect(find("model-memory-reset")).toEqual([]);
  await press("model-memory-less");
  expect(limit("modelMemoryMib")).toBe(12_288 - 256);
  const bar = find("model-memory-slider").find((n) => n.props.onResponderRelease)!;
  await act(async () => { bar.props.onLayout({ nativeEvent: { layout: { width: 100 } } }); });
  await act(async () => { find("model-memory-slider").find((n) => n.props.onResponderRelease)!.props.onResponderRelease({ nativeEvent: { locationX: -5 } }); });
  expect(limit("modelMemoryMib")).toBe(1536);
  expect(texts()).toContain("At most 1.6 GB");
  // The cache of experts, and the layers on the NPU, stay below it.
  expect(engineTuning({ coreKhz: null, freeBytes: 20 * 2 ** 30, modelBytes: 20e9, contextSize: 4096, contextExtraBytes: 0,
    compute: "npu_reads", dense: false }).cacheMib).toBe(1536);
  const dense = { layers: 40, sizeBytes: 6.9e9 };
  expect(layersThatFit(dense)).toBeLessThan(9);
  await press("model-memory-reset");
  expect(limit("modelMemoryMib")).toBe(0);
  expect(layersThatFit(dense)).toBe(16);
  await act(async () => { find("model-memory-keep-apps").find((n) => n.props.onValueChange)!.props.onValueChange(true); });
  expect(mockStored.npu_keep_apps).toBe("on");
  await act(async () => tree.unmount());
});

it("the numbers are used", async () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ content: `fact number ${i}` }));
  expect(selectMemories(many, "")).toHaveLength(8);
  await saveLimit("memories", 25);
  expect(selectMemories(many, "")).toHaveLength(25);
  await saveLimit("memories", 0);
  expect(selectMemories(many, "")).toEqual([]);
  await saveLimit("knowledgeChars", 9000);
  expect(capInjectedKnowledge("x".repeat(8000))).toHaveLength(8000);
  await saveLimit("npuThreads", 6);
  expect(threadCount([1000, 1000])).toBe(6);
  await saveLimit("npuCacheMib", 9000);
  expect(engineTuning({ coreKhz: null, freeBytes: 20 * 2 ** 30, modelBytes: 20e9, contextSize: 4096, contextExtraBytes: 0,
    compute: "npu_reads", dense: false }).cacheMib).toBe(9000);
});

it("reverts ModelMemory values and shows not-saved when persisting fails", async () => {
  mockWriteBroken = false;
  delete mockStored.limits;
  delete mockStored.npu_keep_apps;
  await act(async () => { tree = renderer.create(<LimitsScreen />); });
  await act(async () => undefined);
  const texts = () => tree.root.findAllByType(Text).map((x) => [x.props.children].flat().join("")).join("|");
  mockWriteBroken = true;
  await act(async () => { find("model-memory-less").find((n) => n.props.onPress)!.props.onPress(); });
  expect(find("model-memory-reset")).toEqual([]);
  expect(texts()).toContain("The value could not be saved.");
  await act(async () => { find("model-memory-keep-apps").find((n) => n.props.onValueChange)!.props.onValueChange(true); });
  expect(find("model-memory-keep-apps").find((n) => n.props.value !== undefined)!.props.value).toBe(false);
  mockWriteBroken = false;
  await act(async () => tree.unmount());
});

it("shows an error with retry instead of defaults when reading limits fails", async () => {
  mockReadBroken = true;
  await act(async () => { tree = renderer.create(<LimitsScreen />); });
  expect(find("limits-error").length).toBeGreaterThan(0);
  expect(find("limit-memories")).toHaveLength(0);

  mockReadBroken = false;
  await act(async () => { find("limits-retry").find((n) => n.props.onPress)!.props.onPress(); });
  expect(find("limits-error")).toHaveLength(0);
  expect(find("limit-memories").length).toBeGreaterThan(0);
  await act(async () => tree.unmount());
});

it("still shows readable limits and shows retry only at the low-memory choice when only that read fails", async () => {
  mockReadBroken = false;
  mockLowMemoryReadBroken = true;
  await act(async () => { tree = renderer.create(<LimitsScreen />); });
  expect(find("limits-error")).toHaveLength(0);
  expect(find("limit-memories").length).toBeGreaterThan(0);
  expect(find("low-memory-error").length).toBeGreaterThan(0);
  expect(find("low-memory-stop")).toHaveLength(0);

  mockLowMemoryReadBroken = false;
  await act(async () => { find("low-memory-retry").find((n) => n.props.onPress)!.props.onPress(); });
  expect(find("low-memory-error")).toHaveLength(0);
  expect(find("low-memory-stop").length).toBeGreaterThan(0);
  await act(async () => tree.unmount());
});
