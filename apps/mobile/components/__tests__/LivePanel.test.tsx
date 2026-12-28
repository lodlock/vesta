// The panel with its sampler and record: when it looks, what it takes from the app, what it keeps.

import React from "react";
import { AppState, StyleSheet } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { memoryDatabase } from "../../lib/bug-reports/__tests__/fixtures";

const mockDb = memoryDatabase();
const mockConfig: Record<string, string> = {};
const mockLive = jest.fn();
const mockWatch = jest.fn();
let mockSession: object | null = null;
let mockLogOn = true;
jest.mock("uuid", () => ({ v4: () => "id" }));
jest.mock("expo-sqlite", () => ({ openDatabaseSync: (...a: [string, unknown, string]) => mockDb.open(...a) }));
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 20, bottom: 10, left: 0, right: 0 }) }));
jest.mock("../../lib/native/bug-reports", () => ({ noBackupDirectory: () => "/x", liveState: () => mockLive() }));
jest.mock("../../lib/storage/database", () => ({
  getConfig: async (k: string) => mockConfig[k] ?? null, setConfig: async (k: string, v: string) => { mockConfig[k] = v; },
}));
jest.mock("../../lib/llm/llm-engine", () => ({ loadedSession: () => mockSession, getContextSize: () => 4096 }));
jest.mock("../../lib/llm/backends/bigmoe-instance", () => ({ bigMoeBackend: { watch: (...a: unknown[]) => mockWatch(...a) } }));
jest.mock("../../lib/store/chat-store", () => ({ useChatStore: { getState: () => ({ modelLoading: false }) } }));
jest.mock("../../lib/store/model-store", () => ({ useModelStore: { getState: () => ({ installed: [{ id: "a", displayName: "Qwen3 4B" }] }) } }));
jest.mock("../../lib/diagnostics/privacy-policy", () => ({ diagnosticRecordingEnabled: () => mockLogOn }));

import { LivePanel } from "../LivePanel";
import { countFigures, deleteFigures, addFigures } from "../../lib/bug-reports/store";
import { LIMITS } from "../../lib/limits";
import { beginModelLoad, endModelLoad } from "../../lib/llm/load-progress";
import { noteUnchecked } from "../../lib/compute/unchecked";
import { figuresBetween } from "../../lib/live/record";
import { DEFAULTS, useLiveStore } from "../../lib/live/store";

let tree: ReactTestRenderer | null = null;
let onState: (state: string) => void = () => undefined;
const PHONE = { heat: "none", headroom: null, batteryC: 41, batteryPercent: 50, batteryMa: null, freeMemoryMb: 1, appMemoryMb: 1, appCpuMs: 1, cores: 8, gpuPct: null, freeStorageMb: 1 };
const open = async (settings: object) => {
  mockConfig.live_figures = JSON.stringify(settings);
  await act(async () => { tree = renderer.create(<LivePanel />); });
};
const pass = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
const find = (testID: string) => tree!.root.findAll((n) => n.props.testID === testID && typeof n.type === "string")[0];

beforeEach(() => {
  jest.useFakeTimers();
  mockLive.mockReset().mockResolvedValue(PHONE);
  mockWatch.mockReset().mockReturnValue(new Promise(() => undefined));
  mockSession = null;
  mockLogOn = true;
  delete mockConfig.live_figures;
  useLiveStore.setState({ settings: null, sample: null, lookMs: null });
  deleteFigures();
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, f: (s: string) => void) => {
    onState = f;
    return { remove: () => undefined };
  }) as never);
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  jest.useRealTimers();
});

it("does nothing at all by default", async () => {
  await open({});
  await pass(5000);
  expect(tree!.toJSON()).toBeNull();
  expect(mockLive).not.toHaveBeenCalled();
});

it("looks once per second while shown, and not in the background", async () => {
  await open({ shown: true });
  await pass(3000);
  expect(mockLive).toHaveBeenCalledTimes(4);
  expect(find("live-temperature").props.children.flat().join("")).toBe("! Battery 41.0 °C, processor not available");
  await act(async () => onState("background"));
  await pass(5000);
  expect(mockLive).toHaveBeenCalledTimes(4);
  await act(async () => onState("active"));
  expect(mockLive).toHaveBeenCalledTimes(5);
});

it("takes touches only at its handle and is not read aloud", async () => {
  await open({ shown: true });
  const panel = find("live-panel");
  expect(panel.props).toMatchObject({ pointerEvents: "box-none", accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" });
  const views = panel.children.filter((c) => typeof c !== "string");
  expect(find("live-handle").props.onStartShouldSetResponder).toBeDefined();
  expect(views).toHaveLength(2);
  expect(JSON.stringify(tree!.toJSON())).toContain('"pointerEvents":"none"');
});

it("stays on the screen, whatever place was saved", async () => {
  await open({ shown: true, x: 9999, y: -50 });
  const { left, top } = StyleSheet.flatten(find("live-panel").props.style);
  expect(top).toBe(20);
  expect(left).toBeLessThan(9999);
});

it("is dragged by its handle, and a tap folds it", async () => {
  await open({ shown: true, x: 10, y: 100 });
  const touch = (name: string, pageX: number, pageY: number) =>
    act(async () => { tree!.root.findAll((n) => n.props.testID === "live-handle" && n.props[name])[0].props[name]({ nativeEvent: { pageX, pageY } }); });
  await touch("onResponderGrant", 15, 110);
  await touch("onResponderMove", 45, 160);
  await touch("onResponderRelease", 45, 160);
  expect(useLiveStore.getState().settings).toMatchObject({ x: 40, y: 150, folded: false });
  await touch("onResponderGrant", 45, 160);
  await touch("onResponderRelease", 47, 161);
  expect(useLiveStore.getState().settings).toMatchObject({ x: 40, y: 150, folded: true });
});

it("is dragged also when the finger moves before the screen is drawn again", async () => {
  await open({ shown: true, x: 10, y: 100 });
  const props = () => tree!.root.findAll((n) => n.props.testID === "live-handle" && n.props.onResponderGrant)[0].props;
  const at = (pageX: number, pageY: number) => ({ nativeEvent: { pageX, pageY } });
  await act(async () => {
    const p = props();
    p.onResponderGrant(at(15, 110));
    p.onResponderMove(at(25, 130));
    p.onResponderMove(at(45, 160));
  });
  expect(StyleSheet.flatten(find("live-panel").props.style)).toMatchObject({ left: 40, top: 150 });
  expect(props().onResponderTerminationRequest()).toBe(false);
  await act(async () => { props().onResponderRelease(at(45, 160)); });
  expect(useLiveStore.getState().settings).toMatchObject({ x: 40, y: 150, folded: false });
});

it("folds to one line", async () => {
  await open({ shown: true });
  await act(async () => { await useLiveStore.getState().change({ folded: true }); });
  expect(find("live-short").props.children.flat().join("")).toContain("41.0 °C");
  expect(find("live-temperature")).toBeUndefined();
  expect(JSON.parse(mockConfig.live_figures).folded).toBe(true);
});

it("listens to the engine's stream only while shown", async () => {
  mockSession = { backend: "bigmoe", modelId: "a", computeUnit: "cpu" };
  await open({ shown: true, lines: ["cache", "model"] });
  await pass(2000);
  expect(mockWatch).toHaveBeenCalledTimes(1);
  const [tell, signal] = mockWatch.mock.calls[0] as [(f: object) => void, AbortSignal];
  tell({ wallMs: 100, cpuMs: 400, readMib: 5, memoryMib: 6000, cacheMib: 2048, cacheHitPct: 80, cpuTempC: null });
  await pass(1000);
  expect(find("live-cache").props.children.flat().join("")).toBe("Expert cache: 2.0 GB, 80 % hits");
  expect(find("live-model").props.children.flat().join("")).toBe("Model: Qwen3 4B");
  await act(async () => { await useLiveStore.getState().change({ shown: false }); });
  expect(signal.aborted).toBe(true);
});

it("records with the panel hidden, keeps the last look, and not while recording is off", async () => {
  await open({ record: true });
  await pass(2000);
  expect(tree!.toJSON()).toBeNull();
  expect(figuresBetween(0, Date.now()).map((s) => s.batteryC)).toEqual([41, 41, 41]);
  mockLogOn = false;
  await pass(10_000);
  expect(figuresBetween(0, Date.now())).toHaveLength(3);
});

it("goes on after a look that failed", async () => {
  mockLive.mockRejectedValueOnce(new Error("no module"));
  await open({ shown: true });
  await pass(1000);
  expect(useLiveStore.getState().sample?.batteryC).toBe(41);
  expect(DEFAULTS.seconds).toBe(1);
});

it("follows a fallback: loading, the other engine, and the new engine's figures at once", async () => {
  mockWatch.mockResolvedValue(undefined);
  mockSession = { backend: "bigmoe", modelId: "a", computeUnit: "npu", loadedAt: 1 };
  await open({ shown: true, lines: ["phase", "engine"] });
  await pass(2000);
  expect(mockWatch).toHaveBeenCalledTimes(1);
  mockSession = null;
  beginModelLoad();
  await pass(1000);
  expect(useLiveStore.getState().sample?.phase).toBe("loading");
  endModelLoad();
  mockSession = { backend: "bigmoe", modelId: "a", computeUnit: "hybrid", loadedAt: 2 };
  await pass(1000);
  expect(mockWatch).toHaveBeenCalledTimes(2);
  noteUnchecked("llama_cpp", "a", true);
  mockSession = { backend: "llama_cpp", modelId: "a", computeUnit: "hybrid", loadedAt: 3 };
  await pass(1000);
  expect(useLiveStore.getState().sample).toMatchObject({ engine: "llama.cpp", processor: "GPU + CPU (layers shared), not checked" });
  noteUnchecked("llama_cpp", "a", false);
});

it("removes the oldest when the record is full", () => {
  addFigures(Array.from({ length: LIMITS.liveFigures.standard + 3 }, (_, i) => ({ at: i + 1 })));
  expect(countFigures()).toBe(LIMITS.liveFigures.standard);
  expect(figuresBetween(0, 5).map((s) => s.at)).toEqual([4, 5]);
});
