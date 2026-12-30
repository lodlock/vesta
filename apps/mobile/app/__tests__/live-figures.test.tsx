// The screen: every choice is saved at once, and the record leaves only as the file asked for.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { memoryDatabase } from "../../lib/bug-reports/__tests__/fixtures";

const mockDb = memoryDatabase();
const mockConfig: Record<string, string> = {};
const mockSave = jest.fn(async (_name: string, _mime: string, _text: string) => true);
let mockOnFocus: (() => void) | null = null;
jest.mock("expo-router", () => ({
  useFocusEffect: (cb: () => void) => {
    mockOnFocus = cb;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { useEffect } = require("react") as typeof import("react");
    useEffect(() => cb(), [cb]);
  },
}));
jest.mock("uuid", () => ({ v4: () => "id" }));
jest.mock("expo-sqlite", () => ({ openDatabaseSync: (...a: [string, unknown, string]) => mockDb.open(...a) }));
jest.mock("../../lib/native/bug-reports", () => ({
  noBackupDirectory: () => "/x", saveText: (name: string, mime: string, text: string) => mockSave(name, mime, text),
}));
jest.mock("../../lib/storage/database", () => ({
  getConfig: async (k: string) => mockConfig[k] ?? null, setConfig: async (k: string, v: string) => { mockConfig[k] = v; },
}));
jest.mock("../../lib/diagnostics/privacy-policy", () => ({ diagnosticRecordingEnabled: () => true }));

import LiveFiguresScreen from "../live-figures";
import { addFigures } from "../../lib/bug-reports/store";
import { useLiveStore } from "../../lib/live/store";

let tree: ReactTestRenderer;
const call = (testID: string, prop: string, ...args: unknown[]) =>
  act(async () => {
    const node = tree.root.findAll((n) => n.props.testID === testID && !!n.props[prop])[0];
    if (prop === "onPress" && node.props.disabled) {
      throw new Error(`Pressed disabled control ${testID}`);
    }
    await node.props[prop](...args);
  });
const saved = () => JSON.parse(mockConfig.live_figures);

beforeEach(async () => {
  useLiveStore.setState({ settings: null });
  delete mockConfig.live_figures;
  await act(async () => { tree = renderer.create(<LiveFiguresScreen />); });
});
afterEach(() => act(async () => tree.unmount()));

it("saves each choice and keeps a wrong number out", async () => {
  await call("live-show", "onValueChange", true);
  await call("live-line-npu", "onValueChange", true);
  await call("live-line-memory", "onValueChange", false);
  await call("live-size-large", "onPress");
  await call("live-seconds", "onChangeText", "0,5");
  await call("live-limit-batteryHot", "onChangeText", "200");
  expect(saved()).toMatchObject({ shown: true, size: "large", seconds: 0.5, limits: { batteryHot: 200 } });
  expect(saved().lines).toEqual(["temperature", "heat", "phase", "speed", "context", "npu"]);
  await call("live-seconds", "onChangeText", "0");
  expect(saved().seconds).toBe(0.5);
  expect(JSON.stringify(tree.toJSON())).toContain("at least 0.2");
  await call("live-limits-restore", "onPress");
  expect(saved().limits.batteryHot).toBe(45);
  await act(async () => { await useLiveStore.getState().change({ parked: true, edge: "left", edgeY: 320, folded: true, x: 200, y: 300 }); });
  await call("live-position-restore", "onPress");
  expect(saved()).toMatchObject({ parked: false, edge: "right", edgeY: 120, folded: false, x: 8, y: 100 });
});

it("saves the record as a file and recounts on focus and when recording is toggled", async () => {
  const button = (id: string) => tree.root.findAll((n) => n.props.testID === id && typeof n.props.onPress === "function")[0];
  expect(button("live-export").props.disabled).toBe(true);
  expect(button("live-delete").props.disabled).toBe(true);

  // Switching recording on enables Export/Delete.
  await call("live-record", "onValueChange", true);
  expect(button("live-export").props.disabled).toBe(false);
  expect(button("live-delete").props.disabled).toBe(false);
  await call("live-record", "onValueChange", false);
  expect(button("live-export").props.disabled).toBe(true);

  // New samples recorded before returning to the screen are picked up on focus.
  addFigures([{ at: 1, batteryC: 41 } as never]);
  await act(async () => { mockOnFocus?.(); });
  expect(button("live-export").props.disabled).toBe(false);
  expect(button("live-delete").props.disabled).toBe(false);

  await call("live-export", "onPress");
  const [name, mime, text] = mockSave.mock.calls[0];
  expect(name).toMatch(/^lodnarb-live-figures-.*\.csv$/);
  expect(mime).toBe("text/csv");
  expect(text.split("\n")[1]).toMatch(/^1970-01-01T00:00:00.001Z,.*41/);
});
