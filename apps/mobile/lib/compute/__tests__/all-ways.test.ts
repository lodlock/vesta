// The ways of the installed models, pins, load times and moved choices: the real registry and settings
// over real SQLite, with the phone, the files and the engine replaced.

import * as FileSystem from "expo-file-system/legacy";
import { devicePayloadCheck } from "../../llm/fallback-ports";
import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";
import { getModelById, insertModel, listInstalled } from "../../models/model-registry";
import type { InstalledModel } from "../../models/types";
import { currentCompute, loadCompute, saveCompute, saveNpuCheck, savedDenseShape, withPinnedCompute } from "../../bigmoe/settings";
import { acceptCheck } from "../accept";
import { runOnNpu } from "../../bigmoe/one-entry";
import { saveLlamaCompute } from "../store";
import { pinnedLlamaCompute } from "../current";
import { ggufWays, ownUnit } from "../all-ways";
import { endedReceipt, holdsNothing } from "../../llm/holds-nothing";
import { lastLoadMs, timedLoad } from "../../llm/load-times";
import { modelLoadText, useLoadProgress } from "../../llm/load-progress";
import { moveSavedTargets } from "../../models/saved-targets";
import { defaultFallbackProfile, fallbackSelection } from "../../models/fallback-profile";
import { getFallbackProfile, setFallbackProfile } from "../../models/fallback-profile-settings";
import { parseThreadRouting, serializeThreadOverride } from "../../models/thread-routing";
import { attemptCleanupFromReceipt } from "../../models/fallback-execution-contract";
import type { LoadedSessionIdentity } from "../../llm/cleanup-receipt";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("uuid", () => { let n = 0; return { v4: () => `id${++n}` }; });
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
const phone = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
let mockProbe: object = phone;
let mockRunning = false;
jest.mock("../../native/bigmoe", () => ({ isBigMoeBuild: () => true,
  bigMoeNative: () => ({ probe: async () => mockProbe, status: async () => ({ running: mockRunning }), delay: async () => undefined }) }));
jest.mock("../../bigmoe/variant", () => ({ replacesGenieX: () => true }));
const mockPreview = jest.fn();
jest.mock("../../bigmoe/registration", () => ({ previewRegistration: (...a: unknown[]) => mockPreview(...a) }));
let mockGpu: object = { device: "Adreno" };
let mockExpert = false;
jest.mock("../device", () => ({ gpuState: async () => mockGpu, fileFacts: async () => ({ layers: 36, fileType: 2, expert: mockExpert }),
  checkScope: async () => ({ phone: "p", system: "s", app: "a", file: "" }) }));
jest.mock("../../context/device", () => ({ freeMemory: async () => 8e9, fileBytes: async () => 2e9 }));
let mockSession: Partial<LoadedSessionIdentity> | null = null;
jest.mock("../../llm/llm-engine", () => ({ loadedSession: () => mockSession, isLoaded: () => mockSession !== null }));

const dense = { layers: 36, sizeBytes: 2.4e9, architecture: "qwen3", width: 2560, fileType: 2, sizes: null };
let file: ReturnType<typeof tempSqliteFile>;
let model: InstalledModel;
const add = (over = {}) => insertModel({ displayName: "Qwen", filePath: "file:///m/a.gguf", sizeBytes: 5, state: "ready",
  role: "primary", backend: "llama_cpp", artifact: "gguf", ...over });
const table = async (row: InstalledModel) => {
  const found = (await ggufWays([row]))[row.id];
  return Object.fromEntries(found.ways.map((w) => [`${w.backend} ${w.computeUnit}`, w.reason === null]));
};

beforeAll(() => { file = tempSqliteFile(); mockDb = expoSqliteOver(file.raw); });
afterAll(() => file.dispose?.());
beforeEach(async () => {
  mockProbe = phone; mockGpu = { device: "Adreno" }; mockExpert = false; mockRunning = false; mockSession = null;
  mockPreview.mockResolvedValue({ ok: true, dense, facts: { fileType: 2 }, parts: ["a"], totalBytes: 2.4e9 });
  await listInstalled();
  file.raw.exec("DELETE FROM models; DELETE FROM config; DELETE FROM conversations");
  model = await add();
});

it("an ordinary model has the same five ways on either engine", async () => {
  const all = { "bigmoe npu": true, "bigmoe hybrid": true, "llama_cpp gpu": true, "llama_cpp hybrid": true, "llama_cpp cpu": true };
  expect(await table(model)).toEqual(all);
  await runOnNpu(model.id, null);
  expect(await table((await getModelById(model.id))!)).toEqual(all);
});

it("says no without an NPU or a graphics chip, and warns after a failed check on the NPU", async () => {
  mockGpu = { device: null };
  expect(await table(model)).toMatchObject({ "llama_cpp gpu": false, "llama_cpp hybrid": false, "llama_cpp cpu": true, "bigmoe npu": true });
  await saveNpuCheck(model.id, "npu_only", { verdict: "failed", agreed: 3, places: 20 } as never);
  const npu = async () => (await ggufWays([model]))[model.id].ways[0];
  expect(await npu()).toMatchObject({ reason: null, warning: expect.stringContaining("3 of 20") });
  await acceptCheck({ ...model, backend: "bigmoe" }, "npu");
  expect(await npu()).toMatchObject({ reason: null, confirmed: false, warning: expect.stringContaining("not checked") });
  mockProbe = { ...phone, soc: "SM8650" };
  expect(await table(model)).toMatchObject({ "bigmoe npu": false, "bigmoe hybrid": false, "llama_cpp cpu": true });
});

it("a pin replaces the saved choice for one load and changes nothing", async () => {
  await saveCompute(model.id, "cpu_only");
  const seen: unknown[] = [];
  for (const unit of ["npu", "hybrid", "cpu"] as const) {
    await withPinnedCompute(model.id, unit, async () => { seen.push(await currentCompute(model.id, phone as never)); });
  }
  expect(seen).toEqual(["npu_only", "npu_reads", "cpu_only"].map((compute) => ({ compute, automatic: false })));
  expect(await loadCompute(model.id)).toBe("cpu_only");
  // An entry that has only run on llama.cpp gets what the engine needs to know.
  expect(await savedDenseShape(model.id)).toEqual(dense);
  await expect(withPinnedCompute(model.id, "npu", async () => { throw new Error("refused"); })).rejects.toThrow("refused");
  expect(await currentCompute(model.id, phone as never)).toMatchObject({ compute: "cpu_only" });
  expect(await pinnedLlamaCompute(model, "gpu")).toBe("gpu");
  expect(await pinnedLlamaCompute(model, "hybrid")).not.toBe("gpu");
  await saveLlamaCompute(model.id, "gpu");
  expect(await ownUnit(model)).toBe("gpu");
});

it("an engine that ended by itself holds nothing; a running one or a loaded model does", async () => {
  const session = { serial: 4, backend: "bigmoe", modelId: model.id, installationKey: null, filePath: model.filePath,
    computeUnit: "npu", loadFingerprint: null, loadedAt: 1 } as LoadedSessionIdentity;
  expect(await holdsNothing("bigmoe")).toBe(true);
  const receipt = (await endedReceipt(session))!;
  expect([receipt.released, receipt.session]).toEqual([true, session]);
  expect(attemptCleanupFromReceipt(receipt, session, null)).toMatchObject({ status: "confirmed-clean" });
  mockRunning = true;
  expect([await holdsNothing("bigmoe"), await endedReceipt(session)]).toEqual([false, null]);
  expect([await holdsNothing("llama_cpp"), await holdsNothing("geniex_llama_cpp")]).toEqual([true, false]);
  mockSession = session;
  expect(await holdsNothing("llama_cpp")).toBe(false);
  expect(await endedReceipt({ ...session, backend: "llama_cpp" })).toBeNull();
});

it("measures a load and says its time before the next one", async () => {
  const load = async () => { await new Promise((r) => setTimeout(r, 20));
    mockSession = { serial: (mockSession?.serial ?? 0) + 1, backend: "llama_cpp", modelId: model.id, computeUnit: "gpu" }; };
  expect(await lastLoadMs(model.id, "llama_cpp", "gpu")).toBeNull();
  await timedLoad(model, "gpu", load);
  expect(await lastLoadMs(model.id, "llama_cpp", "gpu")).toBeGreaterThan(10);
  expect(useLoadProgress.getState().startedAt).toBeNull();
  await timedLoad(model, "gpu", async () => { await new Promise((r) => setTimeout(r, 20)); expect(useLoadProgress.getState().expected).toBeGreaterThan(10); });
  expect(modelLoadText({ startedAt: 0, percent: null, expected: 38_400 }, 7_000)).toContain("7 s of about 38 s");
});

it("a split model is checked as a whole", async () => {
  const sizes: Record<string, number> = { "file:///m/a-00001-of-00002.gguf": 3, "file:///m/a-00002-of-00002.gguf": 4 };
  jest.spyOn(FileSystem, "getInfoAsync").mockImplementation(async (uri) => ({ exists: uri in sizes, size: sizes[uri], uri, isDirectory: false, modificationTime: 0 }) as never);
  const split = { ...model, filePath: "file:///m/a-00001-of-00002.gguf", sizeBytes: 7 };
  expect((await devicePayloadCheck(split)).status).toBe("pass");
  expect((await devicePayloadCheck({ ...split, sizeBytes: 3 })).status).toBe("pass");
  expect((await devicePayloadCheck({ ...split, sizeBytes: 5 })).status).toBe("refused");
  delete sizes["file:///m/a-00002-of-00002.gguf"];
  expect((await devicePayloadCheck(split)).status).toBe("refused");
});

describe("choices saved for GenieX", () => {
  const saved = (row: InstalledModel, computeUnit: "npu" | "gpu" | "cpu") => fallbackSelection({ ...row, runtimeModelName: "local/q", filePath: "/old.gguf" },
    { backend: "geniex_llama_cpp", computeUnit });
  const chat = (id: string, lane: "htp" | "gpu" | "cpu", selection: ReturnType<typeof saved>) => file.raw.prepare(
    "INSERT INTO conversations (id, title, created_at, updated_at, routing_override) VALUES (?, 't', 1, 1, ?)")
    .run(id, serializeThreadOverride({ version: 1, target: { lane, selection }, setAt: 1, origin: { kind: "thread-picker" } }));
  const target = (id: string) => {
    const row = file.raw.prepare("SELECT routing_override AS o FROM conversations WHERE id = ?").get(id) as { o: string };
    const state = parseThreadRouting(row.o);
    if (state.kind !== "override") throw new Error(state.kind);
    const { lane, selection } = state.override.target;
    return [lane, selection.model.backend, selection.computeUnit, selection.model.filePath];
  };

  it("move to the same model's matching mode, in chats and in the list", async () => {
    chat("npu", "htp", saved(model, "npu"));
    chat("gpu", "gpu", saved(model, "gpu"));
    const profile = { ...defaultFallbackProfile(), mode: "custom" as const };
    profile.custom.htp = saved(model, "npu");
    profile.custom.cpu = saved(model, "cpu");
    await setFallbackProfile(profile);
    await moveSavedTargets();
    expect(target("npu")).toEqual(["npu", "bigmoe", "npu", model.filePath]);
    expect(target("gpu")).toEqual(["gpu", "llama_cpp", "gpu", model.filePath]);
    const { custom } = await getFallbackProfile();
    expect([custom.htp, custom.npu?.model.backend, custom.cpu?.model.backend]).toEqual([null, "bigmoe", "llama_cpp"]);
  });

  it("stay as they are for another file, a removed model or one still on GenieX", async () => {
    const still = await add({ backend: "geniex_llama_cpp", filePath: "file:///m/g.gguf" });
    const other = await add({ filePath: "file:///m/o.gguf", sha256: "a".repeat(64) });
    const cases = { gone: saved({ ...model, id: "gone" }, "npu"), still: saved(still, "npu"), other: saved({ ...other, sha256: "b".repeat(64) }, "npu") };
    for (const [id, selection] of Object.entries(cases)) chat(id, "htp", selection);
    await moveSavedTargets();
    for (const id of Object.keys(cases)) expect(target(id)).toEqual(["htp", "geniex_llama_cpp", "npu", "/old.gguf"]);
  });
});
