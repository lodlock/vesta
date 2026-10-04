import fs from "fs";
import os from "os";
import path from "path";
import { MIGRATIONS } from "../../storage/database";
import { saveComputeEvidence, listComputeEvidenceForDiagnostics } from "../../storage/compute-evidence-store";
import { GenieXLlamaCppBackend } from "../../llm/backends/geniex-llamacpp-backend";
import { gatherModelExecutionSnapshot, type ExecutionPlanReaders } from "../execution-plan-snapshot";
import { executionPlanSection } from "../execution-plan-report";
import { buildFallbackChoices } from "../../models/fallback-profile";
import { installationIdentity } from "../../models/installation-identity";
import { computeDeviceIdentity } from "../../models/compute-device-identity";
import { evidence, model, runtime, device } from "./execution-plan-fixtures";
import type { ComputeEvidence } from "../../models/compute-evidence";
import type { GenieXComputeUnit } from "../../native/npu";
import { getDeviceCaps } from "../../models/device-caps";
import { listInstalledForDiagnostics } from "../../models/model-registry";
import { backendDiagnostics } from "../../llm/backends/registry";
import { useModelStore } from "../../store/model-store";
import { successfulComputeEvidence } from "../../llm/backends/geniex-compute-evidence";

let mockSqlite: any;
let mockProbe: { version: string; llamaCppVersion: string; soc: string } | null = null;
const mockWrites = jest.fn();
const mockInfo = { manufacturer: "OnePlus", model: "15", evidenceDeviceId: "local-device-a",
  soc: "SM8850", totalMemMb: 16384, availMemMb: 10000, lowRam: false };
const mockNativeLoad = jest.fn(async (config: { computeUnit: string }) => ({
  version: "2.45", llamaCppVersion: "llama-test-build-1", computeUnit: config.computeUnit,
  runtimeId: "llama_cpp", manifestRuntimeId: "llama_cpp", soc: "SM8850",
  modelPath: "/models/hifi.gguf", contextSize: 4096,
  deviceSelection: { scopedToThisLoad: true, sawHtpDevice: true, sawNoValidDevices: false,
    lines: ["Found device: HTP0"] },
}));
const mockNativeGenerate = jest.fn(async (): Promise<any> => ({ text: "Answer", generatedTokens: 3 }));
const mockNativeUnload = jest.fn(async () => {});
jest.mock("../../native/npu", () => ({ isNpuBuild: () => true, isNpuRuntimeAvailable: () => true,
  npuUnavailableReason: () => null, DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid", npuRuntimeInfo: () => mockProbe,
  npuLoadLlamaCpp: (...args: unknown[]) => mockNativeLoad(...args as [{ computeUnit: string }]),
  npuGenerate: () => mockNativeGenerate(), npuUnload: () => mockNativeUnload(),
  npuCancel: jest.fn(), onNpuToken: () => () => {} }));
jest.mock("../../native/system-actions", () => ({ getDeviceInfo: async () => mockInfo }));
jest.mock("../../models/device-caps", () => ({ getDeviceCaps: jest.fn() }));
jest.mock("../../models/model-registry", () => ({ listInstalledForDiagnostics: jest.fn() }));
jest.mock("../../llm/backends/registry", () => ({ backendDiagnostics: jest.fn() }));
jest.mock("../../store/model-store", () => ({ useModelStore: { getState: jest.fn() } }));
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn() }));
jest.mock("../../storage/database", () => ({ ...jest.requireActual("../../storage/database"),
  getDatabase: async () => ({ runAsync: async (sql: string, ...params: unknown[]) => {
    mockWrites(sql, ...params); return mockSqlite.prepare(sql).run(...params);
  } }),
  getInitializedDatabase: () => mockSqlite ? { getAllAsync: async (sql: string) => mockSqlite.prepare(sql).all() } : null,
}));

const hifi = () => model("188f5b6f-2579-4321-ad41-e315059beb4c", {
  displayName: "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0", filePath: "/models/hifi.gguf",
  backend: "geniex_llama_cpp", runtimeModelName: "local/exact-hifi", sha256: "recorded-artifact-digest", isActive: true,
});
const localDevice = () => ({ ...device, evidenceDeviceKey: computeDeviceIdentity(mockInfo)!.deviceKey });
const rowEvidence = (unit: GenieXComputeUnit = "npu", over: Partial<ComputeEvidence> = {}) =>
  evidence(hifi(), unit, { deviceKey: localDevice().evidenceDeviceKey!, ...over });
let file: string;
let dir: string;
// Real SQLite, on disk: validate SQL and prove a closed/reopened database restores scope.
const Sqlite = require("node:sqlite").DatabaseSync;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vesta-compute-evidence-"));
  file = path.join(dir, "evidence.sqlite"); mockSqlite = new Sqlite(file);
  mockSqlite.exec(MIGRATIONS.find((m) => m.version === 11)!.sql);
  jest.clearAllMocks();
  mockWrites.mockReset();
  mockProbe = null;
});
afterEach(() => { mockSqlite?.close(); mockSqlite = null; fs.unlinkSync(file); fs.rmdirSync(dir); });
function readers(): ExecutionPlanReaders {
  return { installed: async () => [hifi()], device: async () => localDevice(), runtime: () => runtime(),
    evidence: listComputeEvidenceForDiagnostics };
}
async function choices(r = readers()) { return buildFallbackChoices((await gatherModelExecutionSnapshot(r)).input); }
const confidence = (c: Awaited<ReturnType<typeof choices>>, lane: "htp" | "gpu") => c.options[lane][0]?.capability;

it("the production snapshot reader restores durable confidence using only the cached startup probe", async () => {
  await saveComputeEvidence(rowEvidence()); mockSqlite.close(); mockSqlite = new Sqlite(file);
  const state = runtime(); jest.mocked(getDeviceCaps).mockResolvedValue(localDevice());
  jest.mocked(listInstalledForDiagnostics).mockResolvedValue([hifi()]);
  jest.mocked(backendDiagnostics).mockReturnValue(state.backends);
  (useModelStore.getState as jest.Mock).mockReturnValue(state);
  mockProbe = { version: "2.45", llamaCppVersion: "llama-test-build-1", soc: "SM8850" };
  mockWrites.mockClear();
  expect(confidence(buildFallbackChoices((await gatherModelExecutionSnapshot()).input), "htp")).toBe("CONFIRMED");
  mockProbe = null;
  expect(confidence(buildFallbackChoices((await gatherModelExecutionSnapshot()).input), "htp")).toBe("EXPERIMENTAL");
  expect(mockNativeLoad).not.toHaveBeenCalled(); expect(mockWrites).not.toHaveBeenCalled();
});

it("records exact pinned HTP generation, survives process-style reload and converges with session evidence", async () => {
  const installed = hifi(); const backend = new GenieXLlamaCppBackend(); backend.setComputeUnit("npu");
  await backend.load({ ...installed, installationKey: installationIdentity(installed) });
  backend.setComputeUnit("gpu"); // pending must not relabel the successful loaded mode
  await backend.generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
  expect(mockNativeGenerate).toHaveBeenCalledTimes(1); expect(mockNativeLoad).toHaveBeenCalledTimes(1);
  const r = readers(); r.runtime = () => ({ ...runtime(), backends: [backend.getDiagnostics()] });
  const session = await gatherModelExecutionSnapshot(r);
  expect(confidence(buildFallbackChoices(session.input), "htp")).toBe("CONFIRMED");
  expect(session.computeEvidence?.map((e) => e.origin)).toEqual(["durable", "session"]);
  expect(session.computeEvidence?.[0].evidence).toEqual(session.computeEvidence?.[1].evidence);
  await backend.unload(); mockSqlite.close(); mockSqlite = new Sqlite(file);
  const restarted = new GenieXLlamaCppBackend(); expect(restarted.isLoaded()).toBe(false);
  const restored = await choices();
  expect(confidence(restored, "htp")).toBe("CONFIRMED"); expect(confidence(restored, "gpu")).toBe("EXPERIMENTAL");
  expect((await listComputeEvidenceForDiagnostics())?.[0]).toMatchObject({ modelId: installed.id,
    binding: "pinned-HTP0", source: "successful-generation", successAt: expect.any(Number) });
  expect(mockNativeLoad).toHaveBeenCalledTimes(1); expect(mockNativeUnload).toHaveBeenCalledTimes(1);
});

it.each(["gpu", "hybrid"] as const)("persists %s independently without confirming HTP-only", async (unit) => {
  const installed = hifi(); const backend = new GenieXLlamaCppBackend(); backend.setComputeUnit(unit);
  await backend.load({ ...installed, installationKey: installationIdentity(installed) });
  await backend.generate([], { purpose: "foreground" }); await backend.unload();
  mockSqlite.close(); mockSqlite = new Sqlite(file);
  expect(confidence(await choices(), "htp")).toBe("EXPERIMENTAL");
  expect(confidence(await choices(), "gpu")).toBe(unit === "gpu" ? "CONFIRMED" : "EXPERIMENTAL");
  expect((await listComputeEvidenceForDiagnostics())?.[0].computeUnit).toBe(unit);
});

it.each(["model-id", "device-id", "device-model", "soc", "reported-version", "plugin-version", "unknown-version",
  "artifact-digest", "artifact-size", "manager-key", "created-at", "bundle-provenance", "artifact-path"])("retains %s drift only as historical evidence", async (kind) => {
  await saveComputeEvidence(rowEvidence()); const r = readers();
  const installed = hifi(); const caps = localDevice(); const state = runtime();
  if (kind === "model-id") installed.id = "different-installed-id";
  if (kind === "device-id") caps.evidenceDeviceKey = "different-phone";
  if (kind === "device-model") caps.deviceName = "Other model";
  if (kind === "soc") { caps.soc = "SM8750"; state.geniexVersions!.soc = "SM8750"; }
  if (kind === "reported-version") state.geniexVersions!.runtimeVersion = "2.46";
  if (kind === "plugin-version") state.geniexVersions!.runtimePluginVersion = "different-build";
  if (kind === "unknown-version") state.geniexVersions!.runtimePluginVersion = null;
  if (kind === "artifact-digest") installed.sha256 = "replaced";
  if (kind === "artifact-size") installed.sizeBytes++;
  if (kind === "manager-key") installed.runtimeModelName = "local/reinstalled";
  if (kind === "created-at") installed.createdAt++;
  if (kind === "bundle-provenance") installed.bundleFiles = [{ path: "weights", sha256: "changed" }];
  if (kind === "artifact-path") installed.filePath = "/replaced.gguf";
  r.installed = async () => [installed]; r.device = async () => caps; r.runtime = () => state;
  const snapshot = await gatherModelExecutionSnapshot(r);
  expect(confidence(buildFallbackChoices(snapshot.input), "htp")).toBe("EXPERIMENTAL");
  expect(snapshot.computeEvidence?.[0].current).toBe(false);
  expect(executionPlanSection(snapshot).full).toContain("historical; scope mismatch or unknown");
});

it("preserves latest exact-scope success and independent lane/runtime history without read-time writes", async () => {
  await saveComputeEvidence(rowEvidence()); await saveComputeEvidence(rowEvidence("gpu"));
  await saveComputeEvidence(rowEvidence("npu", { runtimePluginVersion: "older-build" }));
  await saveComputeEvidence(rowEvidence("npu", { successAt: 1791200000000 }));
  await saveComputeEvidence(rowEvidence("npu", { successAt: 1791000000000 }));
  mockWrites.mockClear(); const snapshot = await gatherModelExecutionSnapshot(readers());
  const report = executionPlanSection(snapshot).full;
  expect(report).toContain("pinned-HTP0"); expect(report).toContain("requested-GPUOpenCL");
  expect(report).toContain(new Date(1791200000000).toISOString()); expect(report).toContain(hifi().id);
  expect(report).toContain("llama-test-build-1"); expect(report).toContain("Recorded installation provenance:");
  expect(report).not.toContain(mockInfo.evidenceDeviceId); expect(report).not.toContain(localDevice().evidenceDeviceKey);
  const records = await listComputeEvidenceForDiagnostics(); expect(records).toHaveLength(3);
  expect(records?.[0].successAt).toBe(1791200000000);
  expect(confidence(buildFallbackChoices(snapshot.input), "htp")).toBe("CONFIRMED");
  expect(confidence(buildFallbackChoices(snapshot.input), "gpu")).toBe("CONFIRMED");
  expect(mockWrites).not.toHaveBeenCalled();
});

it("current compute refusal beats historical success without erasing it", async () => {
  await saveComputeEvidence(rowEvidence()); const r = readers(); const state = runtime(); const installed = hifi();
  state.backends[1] = { id: "geniex_llama_cpp", displayName: "GenieX", available: true, loaded: true,
    unavailableReason: null, details: { requestedComputeUnit: "npu", runtimeModelName: installed.runtimeModelName!,
      modelPath: installed.filePath, installationKey: installationIdentity(installed)!, manifestRuntime: "llama_cpp",
      deviceEvidenceScoped: true, sawNoValidDevices: true, soc: "SM8850", runtimeVersion: "2.45",
      runtimePluginVersion: "llama-test-build-1", lastError: "No valid devices" } };
  r.runtime = () => state; const snapshot = await gatherModelExecutionSnapshot(r);
  const c = buildFallbackChoices(snapshot.input); expect(c.unavailable.htp[0].capability).toBe("UNAVAILABLE");
  expect(await listComputeEvidenceForDiagnostics()).toHaveLength(1);
  expect(executionPlanSection(snapshot).full).toContain("historical successes are retained");
});

it("does not promote cancellation, empty output, generation failure, or incomplete artifact scope", async () => {
  for (const kind of ["cancel", "empty", "zero-tokens", "failure", "no-identity", "no-binding"] as const) {
    const installed = hifi(); const backend = new GenieXLlamaCppBackend(); backend.setComputeUnit("npu");
    if (kind === "no-binding") mockNativeLoad.mockResolvedValueOnce({ ...await mockNativeLoad({ computeUnit: "npu" }),
      deviceSelection: { scopedToThisLoad: false, sawHtpDevice: false, sawNoValidDevices: false, lines: [] } });
    await backend.load({ ...installed, installationKey: kind === "no-identity" ? null : installationIdentity(installed) });
    if (kind === "failure") mockNativeGenerate.mockRejectedValueOnce(new Error("failed"));
    else if (kind === "cancel") mockNativeGenerate.mockResolvedValueOnce({ text: "partial", generatedTokens: 1, canceled: true });
    else if (kind === "empty") mockNativeGenerate.mockResolvedValueOnce({ text: "", generatedTokens: 1 });
    else if (kind === "zero-tokens") mockNativeGenerate.mockResolvedValueOnce({ text: "text", generatedTokens: 0 });
    await backend.generate([], { purpose: "foreground" }).catch(() => {}); await backend.unload();
  }
  expect(await listComputeEvidenceForDiagnostics()).toEqual([]); expect(mockWrites).not.toHaveBeenCalled();
});

it("older bridges and mismatched native-resolved artifacts cannot create success observations", async () => {
  const installed = hifi(); const ref = { ...installed, installationKey: installationIdentity(installed) };
  const info = await mockNativeLoad({ computeUnit: "gpu" }); const result = { text: "answer", generatedTokens: 3 };
  expect(successfulComputeEvidence(ref, { ...info, llamaCppVersion: null }, "gpu", result, mockInfo, Date.now())).toBeNull();
  expect(successfulComputeEvidence(ref, info, "gpu", result, { ...mockInfo, evidenceDeviceId: null }, Date.now())).toBeNull();
  expect(successfulComputeEvidence(ref, { ...info, modelPath: "/different.gguf" }, "gpu", result, mockInfo, Date.now())).toBeNull();
  expect(successfulComputeEvidence(ref, { ...info, computeUnit: null }, "gpu", result, mockInfo, Date.now())).toBeNull();
  expect(successfulComputeEvidence(ref, { ...info, runtimeId: "qairt" }, "gpu", result, mockInfo, Date.now())).toBeNull();
  expect(successfulComputeEvidence(ref, { ...info, deviceSelection: { ...info.deviceSelection, sawNoValidDevices: true } },
    "gpu", result, mockInfo, Date.now())).toBeNull();
  expect(mockWrites).not.toHaveBeenCalled();
});

it("generation failure after a success retains the observation and exposes the current failure separately", async () => {
  const installed = hifi(); const backend = new GenieXLlamaCppBackend(); backend.setComputeUnit("npu");
  await backend.load({ ...installed, installationKey: installationIdentity(installed) });
  await backend.generate([], { purpose: "foreground" });
  mockNativeGenerate.mockRejectedValueOnce(new Error("later generation failed"));
  await expect(backend.generate([], { purpose: "foreground" })).rejects.toThrow("later generation failed");
  const r = readers(); r.runtime = () => ({ ...runtime(), backends: [backend.getDiagnostics()] });
  const snapshot = await gatherModelExecutionSnapshot(r);
  expect(confidence(buildFallbackChoices(snapshot.input), "htp")).toBe("CONFIRMED");
  expect(executionPlanSection(snapshot).full).toContain("Current backend error");
  expect(await listComputeEvidenceForDiagnostics()).toHaveLength(1);
});

it("retains immediate exact session proof when persistence fails, without changing generation outcome", async () => {
  mockWrites.mockImplementationOnce(() => { throw new Error("storage unavailable"); });
  const installed = hifi(); const backend = new GenieXLlamaCppBackend(); backend.setComputeUnit("gpu");
  await backend.load({ ...installed, installationKey: installationIdentity(installed) });
  await expect(backend.generate([], { purpose: "foreground" })).resolves.toMatchObject({ text: "Answer" });
  const r = readers(); r.runtime = () => ({ ...runtime(), backends: [backend.getDiagnostics()] });
  const snapshot = await gatherModelExecutionSnapshot(r);
  expect(confidence(buildFallbackChoices(snapshot.input), "gpu")).toBe("CONFIRMED");
  expect(executionPlanSection(snapshot).full).toContain("Evidence persistence error");
  expect(await listComputeEvidenceForDiagnostics()).toEqual([]);
});

it("leaves an uninitialized database untouched and declines malformed stored evidence", async () => {
  await saveComputeEvidence(rowEvidence()); mockSqlite.exec("UPDATE compute_evidence SET source='unknown'");
  expect(await listComputeEvidenceForDiagnostics()).toEqual([]);
  mockSqlite.close(); mockSqlite = null; mockWrites.mockClear();
  expect(await listComputeEvidenceForDiagnostics()).toBeNull();
  expect(confidence(await choices(), "htp")).toBe("EXPERIMENTAL"); expect(mockWrites).not.toHaveBeenCalled();
});
