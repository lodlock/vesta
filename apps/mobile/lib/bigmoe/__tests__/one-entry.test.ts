// One entry changes its engine in place: the real registry and settings over real SQLite.

import { Alert, AppState } from "react-native";
import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";
import { getModelById, insertModel, listInstalled } from "../../models/model-registry";
import type { InstalledModel } from "../../models/types";
import { loadLlamaCompute, saveDefaultMode, saveLlamaCompute } from "../../compute/store";
import { loadCompute, savedDenseShape } from "../settings";
import { npuPlan, runOnLlama, runOnNpu, settleEngine } from "../one-entry";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("uuid", () => { let n = 0; return { v4: () => `id${++n}` }; });
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
const phone = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
let mockProbe: object = phone;
let mockBuild = true;
jest.mock("../../native/bigmoe", () => ({ isBigMoeBuild: () => mockBuild, bigMoeNative: () => ({ probe: async () => mockProbe }) }));
const mockPreview = jest.fn();
jest.mock("../registration", () => ({ previewRegistration: (...a: unknown[]) => mockPreview(...a) }));

const tested = { layers: 36, sizeBytes: 2.4e9, architecture: "qwen3", width: 2560, fileType: 15 };
const says = (dense: object | null) => mockPreview.mockResolvedValue({ ok: true, dense, facts: { fileType: 15 }, parts: ["a"], totalBytes: 2.4e9 });
let file: ReturnType<typeof tempSqliteFile>;
let model: InstalledModel;
const now = async () => (await getModelById(model.id))!;
/** Presses the button with this number in the question that is asked. */
const answer = (button: number) => jest.spyOn(Alert, "alert").mockImplementation((_t, _b, buttons) => { buttons![button].onPress!(); });

beforeAll(() => { file = tempSqliteFile(); mockDb = expoSqliteOver(file.raw); });
afterAll(() => file.dispose?.());
beforeEach(async () => {
  mockProbe = phone;
  mockBuild = true;
  AppState.currentState = "active";
  jest.spyOn(Alert, "alert").mockReset();
  says(tested);
  await listInstalled();
  file.raw.exec("DELETE FROM models; DELETE FROM config; DELETE FROM conversations");
  model = await insertModel({ displayName: "Qwen", filePath: "file:///m/a.gguf", sizeBytes: 5, state: "ready", role: "primary",
    backend: "llama_cpp", artifact: "gguf" });
});

it("goes to the NPU engine and back as the same entry, with one choice at a time", async () => {
  await saveLlamaCompute(model.id, "gpu");
  expect(await runOnNpu(model.id, "npu_only")).toEqual({ ok: true });
  expect(await now()).toMatchObject({ backend: "bigmoe", filePath: model.filePath, displayName: "Qwen", ggufFileType: 15, quant: "Q4_K_M" });
  expect([await loadCompute(model.id), await loadLlamaCompute(model.id)]).toEqual(["npu_only", null]);
  expect(await savedDenseShape(model.id)).toEqual(tested);
  await runOnLlama(model.id, "cpu");
  expect((await now()).backend).toBe("llama_cpp");
  expect([await loadCompute(model.id), await loadLlamaCompute(model.id)]).toEqual([null, "cpu"]);
  expect(await listInstalled()).toHaveLength(1);
});

it("changes nothing when the file is refused, and never an entry beside its original", async () => {
  mockPreview.mockResolvedValue({ ok: false, reason: "no" });
  expect(await runOnNpu(model.id, null)).toEqual({ ok: false, reason: "no" });
  expect((await now()).backend).toBe("llama_cpp");
  expect((await npuPlan(model))!.offers.every((o) => o.reason === "no")).toBe(true);
  const beside = await insertModel({ displayName: "Qwen (BigMoE)", filePath: model.filePath, sizeBytes: 5, state: "ready", role: "primary",
    backend: "bigmoe", artifact: "gguf", sharedArtifactOf: model.id });
  await runOnLlama(beside.id, "gpu");
  expect((await getModelById(beside.id))!.backend).toBe("bigmoe");
});

describe("Automatic", () => {
  const settled = async (ask = true) => (await settleEngine(await now(), ask))?.backend ?? null;

  it("takes the NPU for a tested model and for an expert model, without a question", async () => {
    expect(await settled(false)).toBe("bigmoe");
    expect(await loadCompute(model.id)).toBeNull();
    await runOnLlama(model.id, "cpu");
    await saveLlamaCompute(model.id, null);
    says(null);
    expect(await settled(false)).toBe("bigmoe");
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it("asks about an untested model, once, and only while the app is in front", async () => {
    says({ ...tested, fileType: 17 });
    expect(await settled(false)).toBeNull();
    AppState.currentState = "background";
    expect(await settled()).toBeNull();
    AppState.currentState = "active";
    expect(Alert.alert).not.toHaveBeenCalled();
    answer(0);
    expect(await settled()).toBeNull();
    expect(await settled()).toBeNull();
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    file.raw.exec("DELETE FROM config");
    answer(1);
    expect(await settled()).toBe("bigmoe");
  });

  it.each([
    ["the user chose the CPU", () => saveLlamaCompute(model.id, "cpu")],
    ["the default is the GPU", () => saveDefaultMode("gpu")],
    ["another chip", async () => { mockProbe = { ...phone, soc: "SM8650" }; }],
    ["an app without the engine", async () => { mockBuild = false; }],
    ["a chat that names the entry", async () => {
      file.raw.exec(`INSERT INTO conversations (id, title, created_at, updated_at, routing_override) VALUES ('c', 't', 1, 1, '{"modelId":"${model.id}"}')`);
    }],
    ["the fallback list", async () => {
      file.raw.exec(`INSERT INTO config (key, value) VALUES ('fallback_profile_v1', '[{"modelId":"${model.id}"}]')`);
    }],
  ])("leaves it alone: %s", async (_name, arrange) => {
    await arrange();
    expect(await settled()).toBeNull();
    expect((await now()).backend).toBe("llama_cpp");
  });

  it("follows a default of an NPU mode also for an untested model", async () => {
    says({ ...tested, fileType: 17 });
    await saveDefaultMode("npu");
    expect(await settled(false)).toBe("bigmoe");
  });
});
