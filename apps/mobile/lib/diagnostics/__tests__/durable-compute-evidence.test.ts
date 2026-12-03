import fs from "fs";
import os from "os";
import path from "path";
import { MIGRATIONS } from "../../storage/database";
import { saveComputeEvidence, listComputeEvidenceForDiagnostics } from "../../storage/compute-evidence-store";
import { GenieXLlamaCppBackend } from "../../llm/backends/geniex-llamacpp-backend";
import { __resetGenieXScopeForTests } from "../../llm/backends/geniex-session-scope";
import { gatherModelExecutionSnapshot, type ExecutionPlanReaders } from "../execution-plan-snapshot";
import { executionPlanSection } from "../execution-plan-report";
import { buildFallbackChoices } from "../../models/fallback-profile";
import { installationIdentity } from "../../models/installation-identity";
import { computeDeviceIdentity } from "../../models/compute-device-identity";
import { evidence, model, runtime, device } from "./execution-plan-fixtures";
import type { ComputeEvidence } from "../../models/compute-evidence";
import type { InstalledModel } from "../../models/types";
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
// The production path convention, which the old fixture did not reproduce:
// `genieXImportedRow` records `genieXModelUri(bundle.modelPath)` - a `file://`
// URI - while the native load echoes the same path through `stripScheme`.
// Comparing the two forms with `===` declined every observation on device while
// a bare-path fixture passed, so the fixture now uses both real forms.
const HIFI_FILE = "/data/user/0/com.postcog.lodnarb/files/geniex/exact-hifi/model.gguf";
const HIFI_URI = `file://${HIFI_FILE}`;
const mockNativeLoad = jest.fn(async (config: { computeUnit: string }) => ({
  version: "2.45", llamaCppVersion: "llama-test-build-1", computeUnit: config.computeUnit,
  runtimeId: "llama_cpp", manifestRuntimeId: "llama_cpp", soc: "SM8850",
  modelPath: HIFI_FILE, contextSize: 4096,
  deviceSelection: { scopedToThisLoad: true, sawHtpDevice: true, sawNoValidDevices: false,
    lines: ["Found device: HTP0"] },
}));
const mockNativeGenerate = jest.fn(async (): Promise<any> => ({ text: "Answer", generatedTokens: 3 }));
// Resolves the native teardown report the module really returns: an
// `ownershipEmpty: true` slot answer. A bare `undefined` here would make
// every unload in this suite UNCONFIRMED, which is the correct reading of
// a layer that said nothing - see lib/llm/cleanup-receipt.ts.
const mockNativeUnload = jest.fn(async () =>
  (require("../../llm/__tests__/teardown-fixtures") as typeof import("../../llm/__tests__/teardown-fixtures")).releasedTeardown());
jest.mock("../../native/npu", () => ({ isNpuBuild: () => true, isNpuRuntimeAvailable: () => true,
  npuProbeHasRun: () => mockProbe !== null,
  npuUnavailableReason: () => null, DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid", npuRuntimeInfo: () => mockProbe,
  npuLoadLlamaCpp: (...args: unknown[]) => mockNativeLoad(...args as [{ computeUnit: string }]),
  npuGenerate: () => mockNativeGenerate(), npuUnload: () => mockNativeUnload(),
  npuResetSession: jest.fn(async () => {}),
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
  displayName: "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0", filePath: HIFI_URI,
  backend: "geniex_llama_cpp", runtimeModelName: "local/exact-hifi", sha256: "recorded-artifact-digest", isActive: true,
});
const ref = (over: Partial<InstalledModel> = {}) => {
  const installed = { ...hifi(), ...over };
  return { ...installed, installationKey: installationIdentity(installed) };
};
const localDevice = () => ({ ...device, evidenceDeviceKey: computeDeviceIdentity(mockInfo)!.deviceKey });
const rowEvidence = (unit: GenieXComputeUnit = "npu", over: Partial<ComputeEvidence> = {}) =>
  evidence(hifi(), unit, { deviceKey: localDevice().evidenceDeviceKey!, ...over });
let file: string;
let dir: string;
// Real SQLite, on disk: validate SQL and prove a closed/reopened database restores scope.
const Sqlite = require("node:sqlite").DatabaseSync;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-compute-evidence-"));
  file = path.join(dir, "evidence.sqlite"); mockSqlite = new Sqlite(file);
  mockSqlite.exec(MIGRATIONS.find((m) => m.version === 11)!.sql);
  jest.clearAllMocks();
  mockWrites.mockReset();
  mockProbe = null;
  // The shared GenieX session scope is process-local and these tests drive a
  // real backend against it, so a case that left an owner behind would make the
  // next one reset before its first generation.
  __resetGenieXScopeForTests();
});
afterEach(() => { mockSqlite?.close(); mockSqlite = null; fs.unlinkSync(file); fs.rmdirSync(dir); });
function readers(): ExecutionPlanReaders {
  return { installed: async () => [hifi()], device: async () => localDevice(), runtime: () => runtime(),
    evidence: listComputeEvidenceForDiagnostics };
}
async function choices(r = readers()) { return buildFallbackChoices((await gatherModelExecutionSnapshot(r)).input); }
const confidence = (c: Awaited<ReturnType<typeof choices>>, lane: "htp" | "gpu") => c.options[lane][0]?.capability;
/** Where a lane's only option landed: an offered choice, or an ineligible one. */
const lane = (c: Awaited<ReturnType<typeof choices>>, name: "qairt" | "htp" | "gpu" | "cpu") =>
  c.options[name][0]?.capability ?? (c.unavailable[name].length ? "UNAVAILABLE" : "ABSENT");

it("the production snapshot reader restores durable confidence using only the cached startup probe", async () => {
  await saveComputeEvidence(rowEvidence()); mockSqlite.close(); mockSqlite = new Sqlite(file);
  const state = runtime(); jest.mocked(getDeviceCaps).mockResolvedValue(localDevice());
  jest.mocked(listInstalledForDiagnostics).mockResolvedValue([hifi()]);
  jest.mocked(backendDiagnostics).mockReturnValue(state.backends);
  (useModelStore.getState as jest.Mock).mockReturnValue(state);
  mockProbe = { version: "2.45", llamaCppVersion: "llama-test-build-1", soc: "SM8850" };
  mockWrites.mockClear();
  expect(confidence(buildFallbackChoices((await gatherModelExecutionSnapshot()).input), "htp")).toBe("CONFIRMED");
  // The realistic cold start: the row survived, and the GenieX plugin versions
  // are not readable until the one-time probe completes. That is history
  // awaiting runtime validation - not an untested pairing, and above all not
  // an incompatible one.
  mockProbe = null;
  const cold = await gatherModelExecutionSnapshot();
  expect(confidence(buildFallbackChoices(cold.input), "htp")).toBe("CONFIRMED_PREVIOUSLY");
  expect(cold.computeEvidence?.[0]).toMatchObject({ status: "pending", current: false, mismatches: [] });
  expect(cold.computeEvidence?.[0].pending).toEqual([
    "Reported runtime version (QAIRT plugin) is not observable yet",
    "llama_cpp plugin version is not observable yet",
  ]);
  // The SoC still compares: Android reports it without GenieX.
  expect(cold.computeScope?.environment.soc).toBe("SM8850");
  const report = executionPlanSection(cold).full;
  expect(report).toContain("Current compute evidence scope");
  expect(report).toContain("Durable rows read: 1");
  expect(report).toContain("llama_cpp plugin version: NOT OBSERVABLE YET");
  expect(report).toContain("historical; current runtime scope not yet observable");
  expect(report).not.toContain("historical; scope mismatch\n");
  // And it comes back without reloading the model.
  mockProbe = { version: "2.45", llamaCppVersion: "llama-test-build-1", soc: "SM8850" };
  expect(confidence(buildFallbackChoices((await gatherModelExecutionSnapshot()).input), "htp")).toBe("CONFIRMED");
  expect(mockNativeLoad).not.toHaveBeenCalled(); expect(mockWrites).not.toHaveBeenCalled();
});

it("a cold start with unestablished readiness leaves every Qualcomm lane unevaluated, never ineligible", async () => {
  await saveComputeEvidence(rowEvidence()); await saveComputeEvidence(rowEvidence("gpu"));
  mockSqlite.close(); mockSqlite = new Sqlite(file);
  const galaxy = model("galaxy-qairt", { displayName: "Qwen3-4B-Instruct-2507 (SM8850-AD)",
    backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850-AD", quant: "w4a16",
    runtimeModelName: "imported/qwen3-4b-instruct-2507-w4a16-sm8850-ad", chipsetOverride: true });
  const r = readers(); r.installed = async () => [hifi(), galaxy];
  // What the model store actually holds before anybody calls prepareNpuBackend.
  const unestablished = { ...runtime(), nativeNpu: { inBuild: true, probed: false },
    // Nothing has probed, so GenieX has reported no version to anybody.
    geniexVersions: { runtimeVersion: null, runtimePluginVersion: null, soc: null },
    npu: { inBuild: false, probed: false, available: false,
    reason: null, runtimeVersion: null, soc: null, runtimeChipset: undefined, canonicalSoc: null,
    chipsets: undefined } };
  r.runtime = () => unestablished; mockProbe = null; mockWrites.mockClear();
  const cold = await gatherModelExecutionSnapshot(r);
  const c = buildFallbackChoices(cold.input);
  // Previously confirmed lanes say so; the QAIRT override row - which has no
  // GenieX evidence lane at all - is unevaluated rather than refused.
  expect(lane(c, "htp")).toBe("CONFIRMED_PREVIOUSLY");
  expect(lane(c, "gpu")).toBe("CONFIRMED_PREVIOUSLY");
  expect(lane(c, "qairt")).toBe("PENDING");
  expect(c.unavailable.qairt).toEqual([]); expect(c.unavailable.htp).toEqual([]);
  expect(cold.plan?.excluded.filter((e) => e.candidate.backend !== "llama_cpp")
    .every((e) => e.code === "runtime-unprobed")).toBe(true);
  // Unevaluated is never recommended, and nothing was probed, loaded or written.
  expect(c.recommended.qairt).toBeNull(); expect(c.recommended.htp).toBeNull();
  expect(mockNativeLoad).not.toHaveBeenCalled(); expect(mockWrites).not.toHaveBeenCalled();
  // Once readiness IS established, the same rows resolve normally: the QAIRT
  // override row is admitted by its existing installed admission rules.
  mockProbe = { version: "2.45", llamaCppVersion: "llama-test-build-1", soc: "SM8850" };
  r.runtime = () => ({ ...runtime(), npu: { ...runtime().npu, soc: "SM8850" } });
  const warm = buildFallbackChoices((await gatherModelExecutionSnapshot(r)).input);
  expect(lane(warm, "qairt")).toBe("SUPPORTED");
  expect(lane(warm, "htp")).toBe("CONFIRMED");
  expect(lane(warm, "gpu")).toBe("CONFIRMED");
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

// Genuine drift: a field that IS readable and differs. Confirmation is never
// inherited across one, and an unreadable field elsewhere cannot soften it.
it.each(["model-id", "device-id", "device-model", "soc", "reported-version", "plugin-version",
  "artifact-digest", "artifact-size", "manager-key", "created-at", "bundle-provenance", "artifact-path"])("retains %s drift only as historical evidence", async (kind) => {
  await saveComputeEvidence(rowEvidence()); const r = readers();
  const installed = hifi(); const caps = localDevice(); const state = runtime();
  if (kind === "model-id") installed.id = "different-installed-id";
  if (kind === "device-id") caps.evidenceDeviceKey = "different-phone";
  if (kind === "device-model") caps.deviceName = "Other model";
  if (kind === "soc") { caps.soc = "SM8750"; state.geniexVersions!.soc = "SM8750"; }
  if (kind === "reported-version") state.geniexVersions!.runtimeVersion = "2.46";
  if (kind === "plugin-version") state.geniexVersions!.runtimePluginVersion = "different-build";
  if (kind === "artifact-digest") installed.sha256 = "replaced";
  if (kind === "artifact-size") installed.sizeBytes++;
  if (kind === "manager-key") installed.runtimeModelName = "local/reinstalled";
  if (kind === "created-at") installed.createdAt++;
  if (kind === "bundle-provenance") installed.bundleFiles = [{ path: "weights", sha256: "changed" }];
  if (kind === "artifact-path") installed.filePath = "file:///replaced.gguf";
  r.installed = async () => [installed]; r.device = async () => caps; r.runtime = () => state;
  const snapshot = await gatherModelExecutionSnapshot(r);
  expect(confidence(buildFallbackChoices(snapshot.input), "htp")).toBe("EXPERIMENTAL");
  expect(snapshot.computeEvidence?.[0]).toMatchObject({ current: false, status: "mismatch", pending: [] });
  expect(executionPlanSection(snapshot).full).toContain("historical; scope mismatch");
});

// A field nothing can read yet is neither agreement nor difference. It must not
// read as a drifted version, and it must not read as a current confirmation.
it.each([["reported-version", "Reported runtime version (QAIRT plugin)"],
  ["plugin-version", "llama_cpp plugin version"]])(
  "treats an unreadable %s as pending runtime validation, not incompatibility", async (kind, label) => {
  await saveComputeEvidence(rowEvidence()); const r = readers(); const state = runtime();
  if (kind === "reported-version") state.geniexVersions!.runtimeVersion = null;
  else state.geniexVersions!.runtimePluginVersion = null;
  r.runtime = () => state;
  const snapshot = await gatherModelExecutionSnapshot(r);
  const c = buildFallbackChoices(snapshot.input);
  expect(confidence(c, "htp")).toBe("CONFIRMED_PREVIOUSLY");
  expect(c.unavailable.htp).toEqual([]);
  expect(snapshot.computeEvidence?.[0]).toMatchObject({ status: "pending", current: false, mismatches: [] });
  expect(snapshot.computeEvidence?.[0].pending).toEqual([`${label} is not observable yet`]);
  expect(c.options.htp[0].capabilityReason).toContain("pinned-HTP0");
  expect(c.options.htp[0].capabilityReason).toContain(label);
  const report = executionPlanSection(snapshot).full;
  expect(report).toContain(`${label}: NOT OBSERVABLE YET`);
  expect(report).toContain("Pending runtime validation:");
  // Still not a current confirmation, and still not a recommendation.
  expect(c.recommended.htp).toBeNull();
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
  const info = await mockNativeLoad({ computeUnit: "gpu" }); const result = { text: "answer", generatedTokens: 3 };
  // Every refusal now NAMES itself, so "no confirmation was recorded" can be
  // told apart from "a row exists and does not match the current scope".
  const refused = (runtime: unknown, device: unknown = mockInfo) =>
    successfulComputeEvidence(ref(), runtime as never, "gpu", result, device as never, Date.now());
  expect(refused({ ...info, llamaCppVersion: null })).toEqual({ evidence: null,
    declined: expect.stringContaining("no llama_cpp plugin version") });
  expect(refused(info, { ...mockInfo, evidenceDeviceId: null })).toEqual({ evidence: null,
    declined: expect.stringContaining("no usable identity") });
  expect(refused({ ...info, modelPath: "/different.gguf" })).toEqual({ evidence: null,
    declined: expect.stringContaining("/different.gguf") });
  expect(refused({ ...info, computeUnit: null })).toEqual({ evidence: null,
    declined: expect.stringContaining("compute mode") });
  expect(refused({ ...info, runtimeId: "qairt" })).toEqual({ evidence: null,
    declined: expect.stringContaining("qairt") });
  expect(refused({ ...info, deviceSelection: { ...info.deviceSelection, sawNoValidDevices: true } }))
    .toEqual({ evidence: null, declined: expect.stringContaining("no valid devices") });
  expect(refused({ ...info, computeUnit: "npu" }, mockInfo).declined).toBeNull;
  // A bare-path caller and an incompletely provenanced row are refusals too,
  // and they were previously indistinguishable from a cancelled generation.
  expect(successfulComputeEvidence({ ...ref(), id: undefined }, info as never, "gpu", result, mockInfo, 1))
    .toEqual({ evidence: null, declined: expect.stringContaining("bare path") });
  expect(successfulComputeEvidence({ ...ref(), installationKey: null }, info as never, "gpu", result, mockInfo, 1))
    .toEqual({ evidence: null, declined: expect.stringContaining("incomplete recorded provenance") });
  expect(mockWrites).not.toHaveBeenCalled();
});

// The defect this fixture now reproduces: the row records a `file://` URI and
// the runtime echoes the stripped path, so a `===` comparison declined EVERY
// successful generation on device - HTP, GPU, CPU and hybrid alike - silently
// and with no row to restore after a restart.
it.each(["npu", "gpu", "cpu"] as const)(
  "records a successful %s generation through the production path and restores it after close/reopen", async (unit) => {
  const backend = new GenieXLlamaCppBackend(); backend.setComputeUnit(unit);
  await backend.load(ref());
  await backend.generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
  // Recorded, and recorded without complaint.
  const diag = backend.getDiagnostics();
  expect(diag.details.evidenceDeclinedReason).toBeUndefined();
  expect(diag.details.evidencePersistenceError).toBe("");
  expect(diag.details.nativeModelPath).toBe(HIFI_FILE);
  expect(diag.details.modelPath).toBe(HIFI_URI);
  const rows = await listComputeEvidenceForDiagnostics();
  expect(rows).toHaveLength(1);
  expect(rows?.[0]).toMatchObject({ modelId: hifi().id, computeUnit: unit,
    source: "successful-generation", runtimeVersion: "2.45", runtimePluginVersion: "llama-test-build-1",
    binding: { npu: "pinned-HTP0", gpu: "requested-GPUOpenCL", cpu: "cpu-zero-offload" }[unit] });
  // Process restart: unload, close and reopen the database, read with no session.
  await backend.unload(); mockSqlite.close(); mockSqlite = new Sqlite(file);
  const restored = await choices();
  const expected = { npu: "htp", gpu: "gpu", cpu: "cpu" }[unit] as "htp" | "gpu" | "cpu";
  expect(lane(restored, expected)).toBe("CONFIRMED");
  // And only that mode. Nothing else inherits it.
  for (const other of ["htp", "gpu", "cpu"] as const) {
    if (other !== expected) expect(lane(restored, other)).not.toBe("CONFIRMED");
  }
});

it("reports the condition that declined a successful run instead of recording nothing silently", async () => {
  // A row whose recorded path is not the file the session was created over.
  const backend = new GenieXLlamaCppBackend(); backend.setComputeUnit("gpu");
  await backend.load(ref({ filePath: "file:///data/user/0/com.postcog.lodnarb/files/geniex/other/model.gguf" }));
  await expect(backend.generate([], { purpose: "foreground" })).resolves.toMatchObject({ text: "Answer" });
  const reason = String(backend.getDiagnostics().details.evidenceDeclinedReason);
  expect(reason).toContain(HIFI_FILE);
  expect(reason).toContain("/geniex/other/model.gguf");
  expect(await listComputeEvidenceForDiagnostics()).toEqual([]);
  const r = readers(); r.runtime = () => ({ ...runtime(), backends: [backend.getDiagnostics()] });
  const report = executionPlanSection(await gatherModelExecutionSnapshot(r)).full;
  expect(report).toContain("No compute observation recorded (geniex_llama_cpp)");
  expect(report).toContain("The generation itself succeeded");
  expect(report).toContain("Session artifact (geniex_llama_cpp)");
});

it("declines an incomplete scope and names the unreadable field rather than storing a hole", async () => {
  mockNativeLoad.mockResolvedValueOnce({ ...await mockNativeLoad({ computeUnit: "gpu" }), llamaCppVersion: null } as never);
  const backend = new GenieXLlamaCppBackend(); backend.setComputeUnit("gpu");
  await backend.load(ref());
  await expect(backend.generate([], { purpose: "foreground" })).resolves.toMatchObject({ text: "Answer" });
  const reason = String(backend.getDiagnostics().details.evidenceDeclinedReason);
  expect(reason).toContain("no llama_cpp plugin version");
  expect(reason).toContain("could never be confirmed or refuted later");
  expect(await listComputeEvidenceForDiagnostics()).toEqual([]);
  expect(mockWrites).not.toHaveBeenCalled();
});

it("recommends a confirmed GPU pairing for the GPU lane, and says why practicality is unknown", async () => {
  const backend = new GenieXLlamaCppBackend(); backend.setComputeUnit("gpu");
  await backend.load(ref());
  await backend.generate([], { purpose: "foreground" });
  await backend.unload(); mockSqlite.close(); mockSqlite = new Sqlite(file);
  const snapshot = await gatherModelExecutionSnapshot(readers());
  const c = buildFallbackChoices(snapshot.input);
  const option = c.options.gpu.find((o) => o.selection.model.id === hifi().id)!;
  expect(option.capability).toBe("CONFIRMED");
  // The requested row is this exact model, so nothing in the ranking withholds
  // the recommendation once the pairing is confirmed.
  expect(option.recommended).toBe(true);
  expect(c.recommended.gpu?.model.id).toBe(hifi().id);
  expect(c.recommended.gpu?.computeUnit).toBe("gpu");
  // Practicality stays unknown, and for one stated reason: the installed row
  // records no minRamMb and no caller supplies a measured budget. Capability
  // is not practicality and confirmation does not supply one.
  // Practicality has exactly two inputs and a GenieX-imported row supplies
  // neither: `genieXImportedRow` records no minRamMb, and no caller ever
  // supplies `budgets`. Capability is not practicality, and confirming a
  // pairing does not produce a RAM minimum.
  expect(snapshot.input?.budgets).toBeUndefined();
  const unsized = readers(); unsized.installed = async () => [{ ...hifi(), minRamMb: null }];
  const unsizedOption = buildFallbackChoices((await gatherModelExecutionSnapshot(unsized)).input)
    .options.gpu.find((o) => o.selection.model.id === hifi().id)!;
  expect(unsizedOption.candidate.practicality).toBe("unknown");
  expect(unsizedOption.candidate.reasons).toContain("RAM fit: unknown");
  // Unknown practicality still does not withhold the recommendation; only
  // "impractical" does. So the lane is recommended either way.
  expect(unsizedOption.capability).toBe("CONFIRMED");
  expect(unsizedOption.recommended).toBe(true);
  // A row that DOES record a minimum is practical, with nothing else changed.
  expect(option.candidate.practicality).toBe("practical");
  expect(hifi().minRamMb).toBe(4096);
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

it("does not create history out of an unreadable scope when no row exists", async () => {
  const r = readers(); const state = runtime();
  state.geniexVersions!.runtimePluginVersion = null; r.runtime = () => state;
  const snapshot = await gatherModelExecutionSnapshot(r);
  expect(snapshot.computeEvidence).toEqual([]);
  expect(confidence(buildFallbackChoices(snapshot.input), "htp")).toBe("EXPERIMENTAL");
  expect(executionPlanSection(snapshot).full).toContain("Durable rows read: 0");
});
