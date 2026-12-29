import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Text } from "react-native";
import { ModelTest } from "../ModelTest";
import type { ModelTestState } from "../../lib/bigmoe/model-test";
import { model } from "../../lib/diagnostics/__tests__/execution-plan-fixtures";

let mockTest: ModelTestState | null = null;
const mockRun = jest.fn(async () => undefined);
const mockStop = jest.fn();
jest.mock("../../lib/bigmoe/model-test", () => ({
  useModelTest: () => mockTest, runModelTest: (...a: unknown[]) => (mockRun as jest.Mock)(...a), stopModelTest: () => mockStop(),
  expectedMinutes: () => null, RUN_LIMIT_MINUTES: 5, TEST_LIMIT_MINUTES: 15,
}));
jest.mock("../../lib/bigmoe/exclusive", () => ({ modelInMemory: () => true }));

const row = model("moe", { displayName: "Large" });
let tree: ReactTestRenderer;
const mount = (reason: string | null = null) => act(async () => {
  tree = renderer.create(<ModelTest model={row} fits={{ ways: {} }} reason={reason} disabled={false} onDone={jest.fn()} />);
});
const button = (id: string) => tree.root.findAll((n) => n.props.testID === id && !!n.props.onPress)[0];
const texts = () => tree.root.findAllByType(Text).map((x) => String(x.props.children)).join("|");
afterEach(() => act(async () => tree.unmount()));

it("says first how long it takes and that the loaded model is closed, and starts only after a yes", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  mockTest = null;
  await mount();
  act(() => button("model-test-moe").props.onPress());
  expect(alert.mock.calls[0][1]).toMatch(/15 at most.*is closed for the test/);
  expect(mockRun).not.toHaveBeenCalled();
  await act(async () => alert.mock.calls[0][2]![1].onPress!());
  expect(mockRun).toHaveBeenCalledWith(row);
});

it("shows how far it is and can be stopped", async () => {
  mockTest = { modelId: "moe", running: true, stopping: false, now: { compute: "npu_layers:17", step: 2 }, ways: [], best: null, kept: false, error: null };
  await mount();
  expect(texts()).toContain("Test 2 of at most 3");
  act(() => button("model-test-stop-moe").props.onPress());
  expect(mockStop).toHaveBeenCalled();
});

it("shows each result with its figures, and why the test cannot run here", async () => {
  mockTest = { modelId: "moe", running: false, stopping: false, now: null, best: "npu_layers:16", kept: true, error: null, ways: [
    { compute: "npu_layers:16", outcome: "ok", at: 1e12, lowestFree: 2.1e9, fromC: 30, toC: 33,
      seen: { compute: "npu_layers:16", read: 210, write: 8.4, loadMs: 21_000, contextSize: 4096, fewer: null, lasting: true, careful: false } },
    { compute: "npu_layers:17", outcome: "time", at: 1e12, lowestFree: null, fromC: null, toC: null },
  ] };
  await mount("Another chip.");
  expect(texts()).toMatch(/8\.4.*Lowest free memory: 2\.1 GB\. Battery: 30 °C before, 33 °C after\..*stopped after 5 minutes.*Automatic starts with it.*warm phone/);
  expect(texts()).toContain("Another chip.");
  expect(button("model-test-moe").props.disabled).toBe(true);
});
