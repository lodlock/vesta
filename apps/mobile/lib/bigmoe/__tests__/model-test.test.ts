import { expectedMinutes, modelTest, resetModelTestForTests, runModelTest, stopModelTest } from "../model-test";
import { loadFits } from "../fits";
import type { InstalledModel } from "../../models/types";
import type { Trial } from "../../llm/backends/bigmoe-backend";

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: async (key: string) => mockConfig[key] ?? null,
  setConfig: async (key: string, value: string) => { mockConfig[key] = value; },
}));
jest.mock("../../compute/device", () => ({ ...jest.requireActual("../../compute/device"), checkScope: async () => ({ phone: "p", system: "s", app: "a", file: "" }) }));
jest.mock("../../models/model-registry", () => ({ getModelById: async () => null }));
jest.mock("../../native/bigmoe", () => ({ ...jest.requireActual("../../native/bigmoe"),
  bigMoeNative: () => ({ delay: () => new Promise((r) => setTimeout(r, 1)) }) }));
jest.mock("../../native/bug-reports", () => ({ liveState: async () => ({ batteryC: 31 }) }));
const mockFree = [5e9, 2e9, 4e9];
jest.mock("../../context/device", () => ({ freeMemory: async () => mockFree.shift() ?? 6e9 }));
const mockTrial = jest.fn();
const mockCancel = jest.fn(async () => true);
jest.mock("../../llm/backends/bigmoe-instance", () => ({ bigMoeBackend: { trial: (...a: unknown[]) => mockTrial(...a), cancelLoad: () => mockCancel() } }));
jest.mock("../../llm/backends/registry", () => ({ backendModelRef: (m: object) => m }));
jest.mock("../exclusive", () => ({ withPhoneToItself: (work: () => Promise<void>) => work() }));

const model = { id: "m1", displayName: "Large" } as InstalledModel;
const seen = (compute: string, write: number, more: Partial<Trial> = {}): Trial =>
  ({ compute, read: 200, write, loadMs: 20_000, contextSize: 4096, fewer: null, lasting: true, careful: false, ...more }) as Trial;
const tried = () => mockTrial.mock.calls.map(([, compute, exact]) => [compute, exact]);

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockConfig["bigmoe_dense_shape:m1"] = JSON.stringify({ layers: 40, sizeBytes: 6.9e9, architecture: "x", fileType: 2, sizes: null });
  mockTrial.mockReset();
  mockCancel.mockClear();
  resetModelTestForTests();
});

it("goes up at most two steps while that is faster, and Automatic starts with the fastest", async () => {
  mockTrial.mockImplementation(async (_m, compute) => { await new Promise((r) => setTimeout(r, 30)); return seen(compute, Number(compute.split(":")[1])); });
  await runModelTest(model);
  expect(tried()).toEqual([["npu_layers:16", false], ["npu_layers:17", true], ["npu_layers:18", true]]);
  expect(modelTest()).toMatchObject({ running: false, best: "npu_layers:18", kept: true, error: null });
  expect(modelTest()!.ways[0]).toMatchObject({ outcome: "ok", lowestFree: 2e9, fromC: 31, toC: 31 });
  expect((await loadFits("m1")).start).toBe("npu_layers:18");
});

it("ends at the first slower one, and after a refusal it does not go up again", async () => {
  mockTrial.mockResolvedValueOnce(seen("npu_layers:16", 9)).mockResolvedValueOnce(seen("npu_layers:17", 5));
  await runModelTest(model);
  expect(modelTest()).toMatchObject({ best: "npu_layers:16" });
  mockTrial.mockReset().mockResolvedValue(seen("npu_layers:11", 7, { fewer: { asked: 16, got: 11, reason: "r" } }));
  await runModelTest(model);
  expect(mockTrial).toHaveBeenCalledTimes(1);
  expect((await loadFits("m1")).start).toBe("npu_layers:11");
});

it("does not keep a number that was low because of today's memory, nor one that is not clean", async () => {
  mockTrial.mockResolvedValue(seen("npu_layers:9", 7, { lasting: false, fewer: { asked: 16, got: 9, reason: "r" } }));
  await runModelTest(model);
  expect(modelTest()).toMatchObject({ best: "npu_layers:9", kept: false });
  mockTrial.mockReset().mockResolvedValue(seen("npu_layers:16", 7, { careful: true }));
  await runModelTest(model);
  expect(modelTest()).toMatchObject({ best: null, ways: [{ outcome: "careful" }] });
  mockTrial.mockReset().mockResolvedValue(seen("npu_layers:16", 7, { write: undefined }));
  await runModelTest(model);
  expect(modelTest()).toMatchObject({ best: null, ways: [{ outcome: "short" }] });
  mockTrial.mockReset().mockRejectedValue(new Error("the driver refused"));
  await runModelTest(model);
  expect(modelTest()).toMatchObject({ best: null, ways: [{ outcome: "failed", reason: "the driver refused" }] });
  expect((await loadFits("m1")).start).toBeUndefined();
});

/** A run that only ends when it is cancelled. */
const endless = () => mockTrial.mockImplementation(() => new Promise((_, reject) => { mockCancel.mockImplementation(async () => { reject(new Error("cancelled")); return true; }); }));

it("the user stops it: the engine is ended and nothing else is tried", async () => {
  endless();
  const run = runModelTest(model);
  while (!mockTrial.mock.calls.length) await new Promise((r) => setTimeout(r, 1));
  stopModelTest();
  await run;
  expect(modelTest()).toMatchObject({ running: false, ways: [], best: null });
  expect(mockTrial).toHaveBeenCalledTimes(1);
});

it("a run that takes too long is ended, and what was found before counts", async () => {
  endless();
  mockTrial.mockResolvedValueOnce(seen("npu_layers:16", 9));
  const real = Date.now;
  let ahead = 0;
  const clock = jest.spyOn(Date, "now").mockImplementation(() => real() + ahead);
  const run = runModelTest(model);
  while (mockTrial.mock.calls.length < 2) await new Promise((r) => setTimeout(r, 1));
  ahead = 6 * 60_000;
  await run;
  clock.mockRestore();
  expect(modelTest()).toMatchObject({ best: "npu_layers:16", kept: true, ways: [{ outcome: "ok" }, { outcome: "time" }] });
});

it("a small model is tested once, on the NPU alone", async () => {
  mockConfig["bigmoe_dense_shape:m1"] = JSON.stringify({ layers: 36, sizeBytes: 2.4e9, architecture: "x", fileType: 2, sizes: null });
  mockTrial.mockResolvedValue(seen("npu_only", 20));
  await runModelTest(model);
  expect(tried()).toEqual([["npu_only", false]]);
  expect(modelTest()).toMatchObject({ best: "npu_only", kept: false });
});

it("the expected time comes only from this model's own figures", () => {
  expect(expectedMinutes({ ways: { npu_only: { loadMs: 1000, at: 1 } } })).toBeNull();
  expect(expectedMinutes({ ways: { npu_only: { loadMs: 20_000, read: 100, write: 8, at: 1 } } })).toBe(2);
});
