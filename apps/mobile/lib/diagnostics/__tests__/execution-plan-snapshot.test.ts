import { gatherModelExecutionSnapshot, type ExecutionPlanReaders } from "../execution-plan-snapshot";
import { planModelExecution } from "../../models/execution-planner";
import { listInstalledForDiagnostics } from "../../models/model-registry";
import { getDeviceCaps } from "../../models/device-caps";
import { backendDiagnostics } from "../../llm/backends/registry";
import { useModelStore } from "../../store/model-store";
import { model, device, installed, runtime, evidence } from "./execution-plan-fixtures";
import { installationIdentity } from "../../models/installation-identity";
import { buildFallbackChoices } from "../../models/fallback-profile";

jest.mock("../../models/model-registry", () => ({
  listInstalledForDiagnostics: jest.fn(),
  listInstalled: jest.fn(), setActiveModel: jest.fn(), setModelState: jest.fn(), setModelIntegrity: jest.fn(),
}));
jest.mock("../../models/device-caps", () => ({ getDeviceCaps: jest.fn() }));
jest.mock("../../llm/backends/registry", () => ({ backendDiagnostics: jest.fn(), selectBackend: jest.fn() }));
jest.mock("../../store/model-store", () => ({ useModelStore: { getState: jest.fn(), setState: jest.fn() } }));
jest.mock("../../native/npu", () => ({ npuLoad: jest.fn(), npuLoadLlamaCpp: jest.fn(), npuGenerate: jest.fn(),
  npuPull: jest.fn(), probeNpuRuntime: jest.fn(), npuRuntimeInfo: jest.fn(() => null),
  // Read-only observers of module state: a linked-module check and the
  // completion flag of the one-time probe. Neither starts anything.
  isNpuBuild: jest.fn(() => true), npuProbeHasRun: jest.fn(() => false) }));
jest.mock("../../models/npu-ready", () => ({ npuReadinessSnapshot: jest.fn(() => null),
  prepareNpuBackend: jest.fn() }));
jest.mock("../../llm/llm-engine", () => ({ loadModel: jest.fn(), generate: jest.fn(), unloadModel: jest.fn(),
  // Two synchronous module-state reads the default runtime reader makes for the
  // cleanup card. Neither releases, loads or probes anything.
  loadedSession: jest.fn(() => null), lastCleanupReceipts: jest.fn(() => []) }));
jest.mock("../../storage/database", () => ({ getDatabase: jest.fn(), setConfig: jest.fn(), getInitializedDatabase: jest.fn(() => null) }));

function setup() {
  const rows = installed();
  const state = runtime();
  const readers: ExecutionPlanReaders = { installed: jest.fn(async () => rows),
    device: jest.fn(async () => device), runtime: jest.fn(() => state) };
  return { rows, state, readers };
}

describe("read-only execution snapshot", () => {
  beforeEach(() => jest.clearAllMocks());

  it("gathers real-shaped installed/device/runtime state and calls the unchanged planner", async () => {
    const { readers } = setup();
    const snapshot = await gatherModelExecutionSnapshot(readers);
    expect(snapshot.input).toMatchObject({ requestedModelId: "generic", device: { totalRamMb: 16384 },
      npu: { soc: "SM8850", runtimeVersion: "2.45" }, llamaCpp: { available: true } });
    expect(snapshot.plan).toEqual(planModelExecution(snapshot.input!));
    expect(snapshot.input?.budgets).toBeUndefined();
  });

  it("uses only the default read ports with zero writes, probes, downloads or execution", async () => {
    const { rows, state } = setup();
    const forbidden = { activate: jest.fn(), refresh: jest.fn(), ensureNpuReadiness: jest.fn(),
      loadCachedNpuHub: jest.fn(), verifyNpuBundle: jest.fn() };
    jest.mocked(listInstalledForDiagnostics).mockResolvedValue(rows);
    jest.mocked(getDeviceCaps).mockResolvedValue(device);
    jest.mocked(backendDiagnostics).mockReturnValue(state.backends);
    (useModelStore.getState as jest.Mock).mockReturnValue({ ...state, ...forbidden });
    const before = JSON.stringify({ rows, state });
    await gatherModelExecutionSnapshot();
    expect(JSON.stringify({ rows, state })).toBe(before);
    expect(listInstalledForDiagnostics).toHaveBeenCalledTimes(1);
    expect(getDeviceCaps).toHaveBeenCalledTimes(1);
    for (const fn of Object.values(forbidden)) expect(fn).not.toHaveBeenCalled();
    for (const module of [require("../../native/npu"), require("../../llm/llm-engine"),
      require("../../storage/database"), require("../../models/model-registry"),
      require("../../llm/backends/registry")]) {
      for (const [name, fn] of Object.entries(module)) {
        // The allowed names are reads: a registry SELECT, the backends' own
        // diagnostics, an already-open database handle, the cached probe
        // result, and the two synchronous module-state observers. Everything
        // else - probe, load, pull, generate, write - must stay untouched.
        // `loadedSession` and `lastCleanupReceipts` join the allowed reads: the
        // first names the live session, the second returns the retained
        // receipts. Both are module-state getters - and `unloadModel`, the one
        // function in that file that releases anything, stays forbidden below.
        if (!["listInstalledForDiagnostics", "backendDiagnostics", "getInitializedDatabase",
          "npuRuntimeInfo", "isNpuBuild", "npuProbeHasRun",
          "loadedSession", "lastCleanupReceipts"].includes(name)) expect(fn).not.toHaveBeenCalled();
      }
    }
    expect(useModelStore.setState).not.toHaveBeenCalled();
  });

  it("selects the active row as requested, with no strength-based invention", async () => {
    const { readers } = setup();
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.requested).toMatchObject({ modelId: "generic", source: "active" });
    expect(s.plan?.candidates[0]).toMatchObject({ modelId: "generic", relation: "requested" });
  });

  it("retains an errored selected row and explains its exclusion", async () => {
    const { rows, readers } = setup();
    rows.find((r) => r.id === "generic")!.state = "error";
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.requested).toMatchObject({ modelId: "generic", source: "selected" });
    expect(s.plan?.excluded).toContainEqual(expect.objectContaining({ code: "not-ready",
      candidate: expect.objectContaining({ modelId: "generic", relation: "requested" }) }));
  });

  it("represents no active/preferred row with null, even when models exist", async () => {
    const { rows, readers } = setup();
    rows.forEach((r) => { r.isActive = false; });
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.requested).toBeNull();
    expect(s.input?.requestedModelId).toBeNull();
    expect(s.plan?.requested).toEqual({ modelId: null, found: false, identity: null });
    expect(s.plan?.candidates.every((c) => c.relation === "unclassified")).toBe(true);
  });

  it("handles zero installed rows", async () => {
    const { rows, readers } = setup(); rows.length = 0;
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.requested).toBeNull(); expect(s.plan?.candidates).toEqual([]);
  });

  it.each([false, true])("does not turn readiness or loaded GPU labels into support (loaded=%s)", async (loaded) => {
    const { state, readers } = setup();
    const b = state.backends[1]; b.loaded = loaded;
    b.details = { runtimeModelName: "local/Qwen3-4B-Instruct-2507", modelPath: "/models/geniex.gguf",
      manifestRuntime: "llama_cpp", requestedComputeUnit: "gpu", pendingComputeUnit: "npu" };
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.input?.geniexCompute?.every((c) => c.status === "unknown")).toBe(true);
    expect(s.plan?.excluded.filter((e) => e.candidate.modelId === "geniex").map((e) => e.code))
      .toEqual(["compute-unknown", "compute-unknown", "compute-unknown"]);
  });

  it("accepts only matching, scoped pinned HTP binding and preserves provenance", async () => {
    const { state, readers } = setup();
    state.backends[1].loaded = true;
    state.backends[1].details = { runtimeModelName: "local/Qwen3-4B-Instruct-2507", modelPath: "/models/geniex.gguf",
      manifestRuntime: "llama_cpp", requestedComputeUnit: "npu", pendingComputeUnit: "gpu",
      deviceEvidenceScoped: true, sawHtpDevice: true, sawNoValidDevices: false, computeAttested: false };
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.plan?.candidates.find((c) => c.modelId === "geniex")).toMatchObject({ computeUnit: "npu" });
    expect(s.input?.geniexCompute?.find((c) => c.computeUnit === "npu")?.reason).toContain("compute not attested");
    state.backends[1].details.deviceEvidenceScoped = false;
    expect((await gatherModelExecutionSnapshot(readers)).input?.geniexCompute?.every((c) => c.status === "unknown")).toBe(true);
  });

  it("confirms exact HiFi execution only with matching successful generation and pinned HTP evidence", async () => {
    const { rows, state, readers } = setup();
    const hifi = rows.find((r) => r.id === "geniex")!;
    hifi.displayName = "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0";
    const backend = state.backends[1]; backend.loaded = true;
    backend.details = { runtimeModelName: hifi.runtimeModelName!, modelPath: hifi.filePath,
      installationKey: installationIdentity(hifi)!, manifestRuntime: "llama_cpp", requestedComputeUnit: "npu",
      pendingComputeUnit: "hybrid", deviceEvidenceScoped: true, sawHtpDevice: true, sawNoValidDevices: false,
      successfulGeneration: true, soc: "SM8850", runtimeVersion: "2.45", runtimePluginVersion: "llama-test-build-1",
      successEvidence: JSON.stringify(evidence(hifi)), computeAttested: false };
    const capability = async () => buildFallbackChoices((await gatherModelExecutionSnapshot(readers)).input)
      .options.htp.find((o) => o.selection.model.id === hifi.id)?.capability;
    expect(await capability()).toBe("CONFIRMED");
    backend.details.successfulGeneration = false;
    expect(await capability()).toBe("SUPPORTED");
    backend.details.successfulGeneration = true; hifi.sha256 = "replacement";
    expect(await capability()).toBe("EXPERIMENTAL");
    hifi.sha256 = null; backend.details.requestedComputeUnit = "hybrid";
    expect(await capability()).toBe("EXPERIMENTAL");
    backend.loaded = false; backend.details.requestedComputeUnit = "npu";
    expect(await capability()).toBe("EXPERIMENTAL");
  });

  it("recognizes the production llama.cpp diagnostic ID without requiring a loaded session", async () => {
    const { state, readers } = setup(); state.backends[0].id = "llama.cpp";
    const snapshot = await gatherModelExecutionSnapshot(readers);
    expect(snapshot.input?.llamaCpp?.available).toBe(true);
    expect(buildFallbackChoices(snapshot.input).options.cpu.find((o) => o.selection.model.id === "cpu")?.capability).toBe("SUPPORTED");
    state.backends[0].available = false;
    expect(buildFallbackChoices((await gatherModelExecutionSnapshot(readers)).input).options.cpu.some((o) => o.selection.model.id === "cpu")).toBe(false);
  });

  it.each(["hybrid", "other-model", "other-path", "conflicting-devices"])("rejects insufficient binding: %s", async (kind) => {
    const { state, readers } = setup();
    state.backends[1].loaded = true;
    state.backends[1].details = { runtimeModelName: kind === "other-model" ? "local/other" : "local/Qwen3-4B-Instruct-2507",
      modelPath: kind === "other-path" ? "/other" : "/models/geniex.gguf", manifestRuntime: "llama_cpp",
      requestedComputeUnit: kind === "hybrid" ? "hybrid" : "npu", deviceEvidenceScoped: true,
      sawHtpDevice: true, sawNoValidDevices: kind === "conflicting-devices" };
    const reports = (await gatherModelExecutionSnapshot(readers)).input?.geniexCompute;
    expect(reports?.filter((c) => c.status !== "unknown")).toEqual(kind === "conflicting-devices"
      ? [expect.objectContaining({ modelId: "geniex", computeUnit: "npu", status: "unavailable" })] : []);
  });

  it("uses actual CPU runtime refusal and retains global activation caveats without changing rank", async () => {
    const { state, readers } = setup();
    state.backends[0].available = false; state.backends[0].unavailableReason = "runtime refused";
    state.runtimeFault = "still resident"; state.activationErrors.cpu = "prior load error";
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.plan?.excluded.find((e) => e.candidate.modelId === "cpu")?.reason).toBe("runtime refused");
    expect(s.runtime.runtimeFault).toBe("still resident");
    expect(s.runtime.activationErrors.cpu).toBe("prior load error");
  });

  it("uses a pinned CPU session only for its matching installed representation", async () => {
    const { rows, state, readers } = setup();
    rows.push(model("other-geniex", { backend: "geniex_llama_cpp", runtimeModelName: "local/Other-4B" }));
    state.backends[1].loaded = true;
    state.backends[1].details = { runtimeModelName: "local/Qwen3-4B-Instruct-2507", modelPath: "/models/geniex.gguf",
      manifestRuntime: "llama_cpp", requestedComputeUnit: "cpu", pendingComputeUnit: "npu" };
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.input?.geniexCompute?.filter((c) => c.status === "available")).toEqual([
      expect.objectContaining({ modelId: "geniex", computeUnit: "cpu" }),
    ]);
  });

  // "the probe has not run" and "the probe ran and the runtime did not start"
  // are different facts and only the second is about this device. Both exclude;
  // they must not share one code, because the advisory screen presents the
  // first as unevaluated and the second as unavailable.
  it.each([["unprobed", "runtime-unprobed"], ["failed", "runtime-missing"]])(
    "retains runtime refusal when readiness is %s, under its own code", async (kind, code) => {
    const { state, readers } = setup();
    state.npu.probed = kind === "failed"; state.npu.available = false;
    state.npu.reason = kind === "failed" ? "libGenieX.so failed" : null;
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.plan?.candidates.every((c) => c.backend === "llama_cpp")).toBe(true);
    const refusals = s.plan?.excluded.filter((e) =>
      e.candidate.backend === "geniex_llama_cpp" || e.candidate.backend === "qualcomm_npu");
    expect(refusals?.length).toBeGreaterThan(0);
    expect(refusals?.every((e) => e.code === code)).toBe(true);
    // An unprobed runtime is never described as a build without one.
    if (kind === "unprobed") {
      expect(refusals?.every((e) => /has not been probed/.test(e.reason))).toBe(true);
      expect(s.computeScope?.readiness.established).toBe(false);
    }
  });

  it("is deterministic and detached from later state changes, including registry order", async () => {
    const { rows, state, readers } = setup();
    const first = await gatherModelExecutionSnapshot(readers);
    expect(await gatherModelExecutionSnapshot(readers)).toEqual(first);
    rows.reverse(); state.backends.reverse();
    expect(await gatherModelExecutionSnapshot(readers)).toEqual(first);
    state.npu.chipsets!.push({ name: "different", aliases: [] }); rows[0].displayName = "edited";
    expect(first.runtime.npu.chipsets).toEqual([]);
    expect(first.input?.installed.some((m) => m.displayName === "edited")).toBe(false);
  });

  it("does not fabricate rows when the registry is uninitialized or a read fails", async () => {
    const { readers } = setup(); readers.installed = async () => null;
    expect(await gatherModelExecutionSnapshot(readers)).toMatchObject({ input: null, plan: null,
      unavailableReason: expect.stringContaining("not initialized") });
    readers.installed = async () => { throw new Error("read failure"); };
    expect((await gatherModelExecutionSnapshot(readers)).unavailableReason).toContain("read failed");
  });

  it("keeps unknown RAM unknown on a failed DeviceCaps read", async () => {
    const { readers } = setup(); readers.device = async () => { throw new Error("device unavailable"); };
    const s = await gatherModelExecutionSnapshot(readers);
    expect(s.device).toBeNull(); expect(s.plan?.candidates.every((c) => c.practicality === "unknown")).toBe(true);
  });
});
