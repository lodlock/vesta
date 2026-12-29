import { Alert } from "react-native";
import { classifyAttemptFailure } from "../attempt-failure";
import { allowLoad, askAboutStop, markedLoad, resetLoadMarkForTests, unansweredStop } from "../load-mark";
import type { BackendModelRef } from "../backends/types";

const mockConfig = new Map<string, string>();
let mockBroken = false;
jest.mock("../../storage/database", () => ({
  getConfig: async (k: string) => { if (mockBroken) throw new Error("disk"); return mockConfig.get(k) ?? null; },
  setConfig: async (k: string, v: string) => { if (mockBroken) throw new Error("disk"); mockConfig.set(k, v); },
}));
let mockActivating: string | null = null;
const mockActivate = jest.fn(async () => undefined);
jest.mock("../../store/model-store", () => ({
  activationInFlight: () => mockActivating, useModelStore: { getState: () => ({ activate: mockActivate }) } }));
const mockEnsure = jest.fn(async () => undefined);
jest.mock("../../store/chat-store", () => ({ useChatStore: { getState: () => ({ ensureModelLoaded: mockEnsure }) } }));
jest.mock("../../models/model-registry", () => ({ getModelById: async () => ({ id: "m1", backend: "bigmoe" }) }));
jest.mock("../../native/bigmoe", () => ({ bigMoeNative: () => null }));
let mockOwn = "npu_only";
const mockSave = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock("../../bigmoe/settings", () => ({ currentCompute: async () => ({ compute: mockOwn }), saveCompute: (...a: unknown[]) => mockSave(...a),
  loadDenseShape: async () => null, sharedOf: async () => "npu_reads" }));

const model = { id: "m1", displayName: "Expert", backend: "bigmoe", filePath: "f" } as BackendModelRef;
const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
const buttons = () => alert.mock.calls.at(-1)![2]!;
const flush = () => new Promise((r) => setTimeout(r, 0));
const load = (setup = "npu_only", run: () => Promise<void> = async () => undefined) => markedLoad(model, setup, "npu", run);
/** The phone froze during a load, and the app starts again. */
async function freeze() {
  void load("npu_only", () => new Promise(() => undefined));
  await flush();
  resetLoadMarkForTests();
}

beforeEach(() => { mockConfig.clear(); mockBroken = false; mockActivating = null; mockOwn = "npu_only"; resetLoadMarkForTests(); jest.clearAllMocks(); });

it("the mark stands before the load begins and is gone after it, also after a failure", async () => {
  let during = "";
  await load("npu_only", async () => { during = mockConfig.get("load_running")!; });
  expect(JSON.parse(during)).toMatchObject({ modelId: "m1", setup: "npu_only" });
  await expect(load("npu_only", async () => { throw new Error("no"); })).rejects.toThrow("no");
  resetLoadMarkForTests();
  expect(await unansweredStop()).toBeNull();
});

it("a load that never ended is found at the next start and refused, but not another mode", async () => {
  await freeze();
  expect(await unansweredStop()).toMatchObject({ modelId: "m1", setup: "npu_only" });
  const run = jest.fn(async () => undefined);
  const error = await load("npu_only", run).catch((e) => e);
  expect(run).not.toHaveBeenCalled();
  expect(classifyAttemptFailure(error).kind).toBe("compute-unavailable");
  await load("npu_reads", run);
  expect(run).toHaveBeenCalledTimes(1);
  // Still refused after one more start, although another load went well since.
  resetLoadMarkForTests();
  expect(await unansweredStop()).toBeNull();
  await expect(load("npu_only", run)).rejects.toThrow(/Try again|try it again/);
});

it("asks when the user taps the model; another mode is saved, the same one only after a yes", async () => {
  await freeze();
  mockActivating = "m1";
  await load().catch(() => undefined);
  await flush();
  expect(buttons().map((b) => b.text)).toEqual(["Not now", "Try again", "NPU + CPU"]);
  buttons()[2].onPress!();
  await flush();
  expect(mockSave).toHaveBeenCalledWith("m1", "npu_reads");
  expect(mockActivate).toHaveBeenCalledWith("m1");
  expect(await unansweredStop()).toBeNull();
  await load().catch(() => undefined);
  await flush();
  buttons()[1].onPress!();
  await flush();
  const run = jest.fn(async () => undefined);
  await load("npu_only", run);
  expect(run).toHaveBeenCalled();
});

it("a mode that a chat named is not changed here", async () => {
  await freeze();
  mockOwn = "npu_reads";
  await askAboutStop((await unansweredStop())!);
  expect(buttons().map((b) => b.text)).toEqual(["Not now", "Try again"]);
  expect(alert.mock.calls.at(-1)![1]).toContain("chosen for a chat");
  buttons()[1].onPress!();
  await flush();
  expect(mockEnsure).toHaveBeenCalled();
  expect(mockActivate).not.toHaveBeenCalled();
});

it("storage that does not work stops no load", async () => {
  mockBroken = true;
  const run = jest.fn(async () => undefined);
  await load("npu_only", run);
  expect(run).toHaveBeenCalled();
});

it("allowing forgets only that mode", async () => {
  const mark = { modelId: "m1", modelName: "E", backend: "bigmoe" as const, setup: "npu_only", mode: "npu" as const };
  mockConfig.set("load_stopped", JSON.stringify({ "m1|bigmoe|npu_only": mark, "m1|bigmoe|npu_reads": mark }));
  await allowLoad(mark);
  expect(Object.keys(JSON.parse(mockConfig.get("load_stopped")!))).toEqual(["m1|bigmoe|npu_reads"]);
});
