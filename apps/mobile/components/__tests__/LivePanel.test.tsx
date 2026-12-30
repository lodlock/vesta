// The panel with its sampler and record: when it looks, what it takes from the app, what it keeps.

import React from "react";
import { Alert, AppState, StyleSheet } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { memoryDatabase } from "../../lib/bug-reports/__tests__/fixtures";

const mockNavigate = jest.fn();
jest.mock("expo-router", () => ({ router: { navigate: (...a: unknown[]) => mockNavigate(...a) } }));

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

import { LONG_PRESS_MS, LivePanel, PARK_OVERHANG, TAB_TOUCH_SIZE, TAB_VISUAL_WIDTH } from "../LivePanel";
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
  mockNavigate.mockReset();
  jest.spyOn(Alert, "alert").mockReset();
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

it("keeps figures silent while handle and park button are accessible", async () => {
  await open({ shown: true });
  const panel = find("live-panel");
  const rows = find("live-rows");
  expect(panel.props).toMatchObject({ pointerEvents: "box-none" });
  expect(rows.props).toMatchObject({ pointerEvents: "none", accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" });
  expect(find("live-handle").props).toMatchObject({ accessible: true, accessibilityRole: "button", accessibilityLabel: "Live figures handle" });
  expect(find("live-park").props).toMatchObject({ accessibilityRole: "button", accessibilityLabel: "Put away at the edge" });
  expect(find("live-handle").props.onStartShouldSetResponder).toBeDefined();
  expect(panel.children.filter((c) => typeof c !== "string")).toHaveLength(3);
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

describe("edge tab (brief 069)", () => {
  const press = (testID: string) =>
    act(async () => { await tree!.root.findAll((n) => n.props.testID === testID && typeof n.props.onPress === "function")[0].props.onPress(); });
  const responder = (testID: string) =>
    tree!.root.findAll((n) => n.props.testID === testID && typeof n.props.onResponderGrant === "function")[0].props;
  const at = (pageX: number, pageY: number) => ({ nativeEvent: { pageX, pageY } });

  it("parks via the button from open and folded forms, stops looking and closes the engine stream, and restores the exact prior form and place", async () => {
    mockSession = { backend: "bigmoe", modelId: "a", computeUnit: "npu", loadedAt: 1 };
    await open({ shown: true, x: 40, y: 150, folded: false });
    await pass(1000);
    const [, signal] = mockWatch.mock.calls[0] as [(f: object) => void, AbortSignal];
    expect(mockLive).toHaveBeenCalledTimes(2);
    expect(signal.aborted).toBe(false);

    // Park from open form -> left edge (x=40 is nearer 0 than 750).
    await press("live-park");
    expect(useLiveStore.getState().settings).toMatchObject({ parked: true, folded: false, edge: "left", x: 40, y: 150 });
    expect(signal.aborted).toBe(true);
    const tab = find("live-tab");
    expect(StyleSheet.flatten(tab.props.style)).toMatchObject({ left: 0, width: TAB_TOUCH_SIZE, height: TAB_TOUCH_SIZE });
    expect(StyleSheet.flatten(find("live-tab-bar").props.style)).toMatchObject({
      width: TAB_VISUAL_WIDTH,
      backgroundColor: "#017279",
      borderColor: "#FFFFFF",
      borderWidth: 1,
    });
    expect(find("live-tab-arrow").props.children).toBe("›");
    expect(tab.props).toMatchObject({ accessible: true, accessibilityRole: "button", accessibilityLabel: "Show live figures" });
    expect(find("live-tab-recording")).toBeUndefined();
    expect(find("live-temperature")).toBeUndefined();

    // No native calls during 10 seconds while parked without recording.
    const callsAtPark = mockLive.mock.calls.length;
    await pass(10_000);
    expect(mockLive).toHaveBeenCalledTimes(callsAtPark);

    // Tap the tab -> restores open form at old (x: 40, y: 150) and looks immediately.
    await act(async () => {
      const p = responder("live-tab");
      p.onResponderGrant(at(10, 160));
      p.onResponderRelease(at(11, 161));
    });
    expect(useLiveStore.getState().settings).toMatchObject({ parked: false, folded: false, x: 40, y: 150 });
    expect(mockLive).toHaveBeenCalledTimes(callsAtPark + 1);

    // Fold to one line, then park via button -> restores folded form.
    await act(async () => {
      const p = responder("live-handle");
      p.onResponderGrant(at(45, 160));
      p.onResponderRelease(at(46, 160));
    });
    expect(useLiveStore.getState().settings?.folded).toBe(true);
    await press("live-park");
    expect(useLiveStore.getState().settings).toMatchObject({ parked: true, folded: true });
    await act(async () => {
      const p = responder("live-tab");
      p.onResponderGrant(at(10, 160));
      p.onResponderRelease(at(10, 160));
    });
    expect(useLiveStore.getState().settings).toMatchObject({ parked: false, folded: true, x: 40, y: 150 });
  });

  it("parks when dragged clearly past either side edge, not when placed near an edge", async () => {
    await open({ shown: true, x: 10, y: 100 });
    // Placing right at x=0 keeps it open.
    await act(async () => {
      const p = responder("live-handle");
      p.onResponderGrant(at(20, 110));
      p.onResponderMove(at(10, 110));
      p.onResponderRelease(at(10, 110));
    });
    expect(useLiveStore.getState().settings).toMatchObject({ parked: false, x: 0 });

    // Dragging clearly past left edge (< -PARK_OVERHANG) parks on left.
    await act(async () => {
      const p = responder("live-handle");
      p.onResponderGrant(at(100, 110));
      p.onResponderMove(at(100 - PARK_OVERHANG - 20, 120));
      p.onResponderRelease(at(100 - PARK_OVERHANG - 20, 120));
    });
    expect(useLiveStore.getState().settings).toMatchObject({ parked: true, edge: "left" });

    // Unpark and drag clearly past right edge (> window.width + PARK_OVERHANG).
    await act(async () => {
      const p = responder("live-tab");
      p.onResponderGrant(at(10, 120));
      p.onResponderRelease(at(10, 120));
    });
    await act(async () => {
      const p = responder("live-handle");
      p.onResponderGrant(at(10, 110));
      p.onResponderMove(at(10 + 750 + PARK_OVERHANG + 20, 130));
      p.onResponderRelease(at(10 + 750 + PARK_OVERHANG + 20, 130));
    });
    expect(useLiveStore.getState().settings).toMatchObject({ parked: true, edge: "right" });
    expect(find("live-tab-arrow").props.children).toBe("‹");
  });

  it("drags the tab vertically, ignores sideways swipes, and clamps inside screen bounds", async () => {
    await open({ shown: true, parked: true, edge: "right", edgeY: 200 });
    // Sideways swipe does nothing (respects Android back gesture).
    await act(async () => {
      const p = responder("live-tab");
      p.onResponderGrant(at(740, 210));
      p.onResponderMove(at(600, 212));
      p.onResponderRelease(at(600, 212));
    });
    expect(useLiveStore.getState().settings).toMatchObject({ parked: true, edge: "right", edgeY: 200 });

    // Vertical drag updates edgeY and keeps parked.
    await act(async () => {
      const p = responder("live-tab");
      p.onResponderGrant(at(740, 210));
      p.onResponderMove(at(740, 350));
      p.onResponderRelease(at(740, 350));
    });
    expect(useLiveStore.getState().settings).toMatchObject({ parked: true, edge: "right", edgeY: 340 });

    // Dragging way past bottom clamps inside insets/screen height.
    await act(async () => {
      const p = responder("live-tab");
      p.onResponderGrant(at(740, 350));
      p.onResponderMove(at(740, 5000));
      p.onResponderRelease(at(740, 5000));
    });
    expect(useLiveStore.getState().settings!.edgeY).toBeLessThan(1334 - TAB_TOUCH_SIZE);
  });

  it("keeps recording while parked with a non-colour mark, and fetches fresh on open", async () => {
    await open({ shown: true, parked: true, record: true, edge: "right", edgeY: 180 });
    expect(find("live-tab-recording").props.children).toBe("●");
    expect(find("live-tab").props.accessibilityLabel).toBe("Show live figures (recording)");
    await pass(3000);
    expect(mockLive).toHaveBeenCalledTimes(4);
    expect(figuresBetween(0, Date.now())).toHaveLength(4);

    // Unparking clears the stale sample and fetches immediately.
    const callsBeforeOpen = mockLive.mock.calls.length;
    await act(async () => {
      const p = responder("live-tab");
      p.onResponderGrant(at(740, 190));
      p.onResponderRelease(at(740, 190));
    });
    expect(mockLive).toHaveBeenCalledTimes(callsBeforeOpen + 1);
  });

  it("opens the menu on long press of handle or tab, hides with a one-time notice, and opens settings", async () => {
    await open({ shown: true, parked: false, edge: "right", edgeY: 200 });
    // Long press on handle opens menu without folding.
    await act(async () => {
      const p = responder("live-handle");
      p.onResponderGrant(at(20, 110));
      await jest.advanceTimersByTimeAsync(LONG_PRESS_MS);
      p.onResponderRelease(at(20, 110));
    });
    expect(useLiveStore.getState().settings?.folded).toBe(false);
    const handleButtons = (Alert.alert as jest.Mock).mock.calls.at(-1)![2] as { text: string; onPress?: () => void }[];
    expect(handleButtons.map((b) => b.text)).toContain("Hide the panel");
    expect(handleButtons.map((b) => b.text)).toContain("Choose what it shows");
    // Choose what it shows navigates to /live-figures.
    handleButtons.find((b) => b.text === "Choose what it shows")!.onPress!();
    expect(mockNavigate).toHaveBeenCalledWith("/live-figures");

    // Long press on tab -> Hide the panel shows one-time notice and persists hideHintShown.
    await act(async () => { await useLiveStore.getState().change({ parked: true }); });
    (Alert.alert as jest.Mock).mockReset();
    await act(async () => {
      const p = responder("live-tab");
      p.onResponderGrant(at(740, 210));
      await jest.advanceTimersByTimeAsync(LONG_PRESS_MS);
      p.onResponderRelease(at(740, 210));
    });
    const tabButtons = (Alert.alert as jest.Mock).mock.calls[0][2] as { text: string; onPress?: () => void }[];
    await act(async () => { tabButtons.find((b) => b.text === "Hide the panel")!.onPress!(); });
    expect(useLiveStore.getState().settings).toMatchObject({ shown: false, hideHintShown: true });
    expect(Alert.alert).toHaveBeenCalledTimes(2); // menu + one-time notice

    // Second hide does not repeat the notice.
    (Alert.alert as jest.Mock).mockReset();
    await act(async () => { await useLiveStore.getState().change({ shown: true, parked: true }); });
    await act(async () => {
      const p = responder("live-tab");
      p.onResponderGrant(at(740, 210));
      await jest.advanceTimersByTimeAsync(LONG_PRESS_MS);
      p.onResponderRelease(at(740, 210));
    });
    const tabButtons2 = (Alert.alert as jest.Mock).mock.calls[0][2] as { text: string; onPress?: () => void }[];
    await act(async () => { tabButtons2.find((b) => b.text === "Hide the panel")!.onPress!(); });
    expect(Alert.alert).toHaveBeenCalledTimes(1); // menu only
  });

  it("persists parked, edge and edgeY across restart and keeps old saved settings valid", async () => {
    await open({ shown: true, folded: true }); // old settings without parked/edge/edgeY
    expect(useLiveStore.getState().settings).toMatchObject({ shown: true, folded: true, parked: false, edge: "right", edgeY: 120 });

    await act(async () => { await useLiveStore.getState().change({ parked: true, edge: "left", edgeY: 275 }); });
    await act(async () => tree?.unmount());
    useLiveStore.setState({ settings: null, sample: null, lookMs: null });
    await act(async () => { tree = renderer.create(<LivePanel />); });
    expect(useLiveStore.getState().settings).toMatchObject({ shown: true, folded: true, parked: true, edge: "left", edgeY: 275 });
    expect(StyleSheet.flatten(find("live-tab").props.style)).toMatchObject({ left: 0, top: 275 });
  });
});
