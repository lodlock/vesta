// The receipt each lane's own `unload()` produces, driven through the real
// backend objects with the native bridge mocked.
//
// `lib/llm/__tests__/cleanup-receipt.test.ts` covers the derivation; this file
// covers the thing that actually broke: a backend clearing its own state over a
// native failure. The assertions therefore check the BACKEND's state after an
// unload as well as the receipt, because the two used to disagree — a failed
// destroy left `loaded: false` with the weights resident, which is what made
// the engine, the store and the Diagnostics screen all describe an empty slot.

const mockNativeUnload = jest.fn();
const mockLoadQairt = jest.fn(async () => ({
  version: "0.4.0", runtimeId: "qairt", computeUnit: "npu", soc: "SM8850",
  manifestRuntimeId: "qairt", contextSize: 4096, bundleContextTokens: 4096,
}));
const mockLoadLlamaCpp = jest.fn(async (config?: { computeUnit?: string }) => ({
  version: "0.4.0", computeUnit: config?.computeUnit ?? "hybrid", runtimeId: "llama_cpp",
  soc: "SM8850", manifestRuntimeId: "llama_cpp", contextSize: 4096,
  deviceSelection: { lines: ["ggml-hex: HTP0 allocating new session"], sawHtpDevice: true,
    sawHexagonBackend: true, sawNoValidDevices: false, scopedToThisLoad: true },
}));

jest.mock("../../../storage/compute-evidence-store", () => ({ saveComputeEvidence: jest.fn() }));
jest.mock("../../../native/system-actions", () => ({
  getDeviceInfo: jest.fn(async () => ({ manufacturer: "OnePlus", model: "15" })),
}));
jest.mock("../../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuRuntimeInfo: jest.fn(() => null),
  npuLoad: (...args: unknown[]) => mockLoadQairt(...(args as [])),
  npuLoadLlamaCpp: (...args: unknown[]) => mockLoadLlamaCpp(...(args as [{ computeUnit?: string }])),
  npuGenerate: jest.fn(),
  npuUnload: () => mockNativeUnload(),
  npuResetSession: jest.fn(async () => {}),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

import { QualcommNpuBackend } from "../qnn-backend";
import { GenieXLlamaCppBackend } from "../geniex-llamacpp-backend";
import { __resetSessionSerialsForTests } from "../../cleanup-receipt";
import { releasedTeardown, failedTeardown, unprovenTeardown } from "../../__tests__/teardown-fixtures";
import type { BackendModelRef } from "../types";

beforeEach(() => {
  jest.clearAllMocks();
  __resetSessionSerialsForTests();
  mockNativeUnload.mockResolvedValue(releasedTeardown());
});

function bundle(): BackendModelRef {
  return {
    id: "qairt-1", installationKey: "qairt-key", filePath: "file:///bundles/qwen3/bundle.bin",
    artifact: "qairt_context", backend: "qualcomm_npu", contextSize: 4096,
    displayName: "Qwen3 4B (NPU)", targetSoc: "SM8850", runtimeModelName: "ai-hub-models/Qwen3-4B",
    tokenizerPath: "file:///bundles/qwen3/tokenizer.json",
  };
}
function gguf(): BackendModelRef {
  return {
    id: "gx-1", installationKey: "gx-key", filePath: "file:///geniex/hifi/model.gguf",
    artifact: "gguf", backend: "geniex_llama_cpp", contextSize: 4096,
    displayName: "Qwen3-4B-HiFi", runtimeModelName: "local/exact-hifi", targetSoc: null,
  };
}

describe("QAIRT / NPU", () => {
  it("produces an authoritative released receipt on a successful unload", async () => {
    const npu = new QualcommNpuBackend("SM8850");
    await npu.load(bundle());
    const loaded = npu.loadedSession();
    expect(loaded).not.toBeNull();
    expect(loaded!.backend).toBe("qualcomm_npu");
    expect(loaded!.computeUnit).toBe("npu");
    expect(loaded!.installationKey).toBe("qairt-key");

    const receipt = await npu.unload();
    expect(receipt.outcome).toBe("released");
    expect(receipt.released).toBe(true);
    expect(receipt.backend).toBe("qualcomm_npu");
    expect(receipt.session!.serial).toBe(loaded!.serial);
    expect(receipt.native!.proof).toBe("native-ownership");
    // And the backend has genuinely let go of its own state.
    expect(npu.isLoaded()).toBe(false);
    expect(npu.loadedSession()).toBeNull();
    expect(npu.getDiagnostics().loaded).toBe(false);
  });

  it("keeps reporting loaded after a failed native unload, and refuses to call it released", async () => {
    // The whole defect in one test. The old body cleared `loadedRef` in a
    // `finally`, so this backend reported `loaded: false` over resident
    // weights — which is how `llm-engine.isLoaded()` and the store's fault
    // check came to see a clean slot.
    const npu = new QualcommNpuBackend("SM8850");
    await npu.load(bundle());
    const loaded = npu.loadedSession()!;
    mockNativeUnload.mockResolvedValue(failedTeardown("QairtLlm::destroy returned 14"));

    const receipt = await npu.unload();
    expect(receipt.outcome).toBe("failed");
    expect(receipt.released).toBe(false);
    expect(receipt.jsStateCleared).toBe(false);
    expect(receipt.session!.serial).toBe(loaded.serial);
    expect(npu.isLoaded()).toBe(true);
    expect(npu.getDiagnostics().loaded).toBe(true);
    expect(npu.loadedSession()).toBe(loaded);
  });

  it("does not throw on a failed teardown — the receipt is the answer", async () => {
    const npu = new QualcommNpuBackend("SM8850");
    await npu.load(bundle());
    mockNativeUnload.mockResolvedValue(failedTeardown());
    await expect(npu.unload()).resolves.toMatchObject({ released: false });
  });

  it("reports nothing-loaded for an unload with no session, and repeats safely", async () => {
    const npu = new QualcommNpuBackend("SM8850");
    const first = await npu.unload();
    expect(first.outcome).toBe("nothing-loaded");
    expect(first.released).toBe(false);
    // Idempotent: the native layer is not even asked, so a second call cannot
    // manufacture an ownership answer about a session that never existed.
    expect(mockNativeUnload).not.toHaveBeenCalled();
    const second = await npu.unload();
    expect(second.outcome).toBe("nothing-loaded");
  });
});

describe("GenieX llama.cpp — every compute mode", () => {
  // All four, because a lane that passed only on its default would prove
  // nothing about the three the fallback profile actually offers.
  const units = ["npu", "gpu", "cpu", "hybrid"] as const;

  it.each(units)("produces an authoritative released receipt on %s", async (unit) => {
    const gx = new GenieXLlamaCppBackend();
    gx.setModelComputeUnit("gx-1", unit);
    await gx.load(gguf());
    const loaded = gx.loadedSession()!;
    expect(loaded.computeUnit).toBe(unit);
    expect(loaded.backend).toBe("geniex_llama_cpp");
    // The fingerprint is captured from the session that was built, so a
    // receipt cannot be matched to a session loaded on a different unit.
    expect(loaded.loadFingerprint).toContain(unit);

    const receipt = await gx.unload();
    expect(receipt.outcome).toBe("released");
    expect(receipt.released).toBe(true);
    expect(receipt.computeUnit).toBe(unit);
    expect(receipt.session!.serial).toBe(loaded.serial);
    // Carried for a reader of a FAILED receipt: only a pinned-HTP session is
    // holding a CDSP session the next load needs.
    expect(receipt.details.pinnedHtp).toBe(unit === "npu");
    expect(receipt.details.sharesNativeWrapperWithQairt).toBe(true);
    expect(gx.isLoaded()).toBe(false);
    expect(gx.getDiagnostics().loaded).toBe(false);
  });

  it.each(units)("keeps %s loaded and unreleased after a native failure", async (unit) => {
    const gx = new GenieXLlamaCppBackend();
    gx.setModelComputeUnit("gx-1", unit);
    await gx.load(gguf());
    const loaded = gx.loadedSession()!;
    mockNativeUnload.mockResolvedValue(failedTeardown());

    const receipt = await gx.unload();
    expect(receipt.released).toBe(false);
    expect(receipt.outcome).toBe("failed");
    expect(receipt.computeUnit).toBe(unit);
    expect(gx.isLoaded()).toBe(true);
    expect(gx.loadedSession()).toBe(loaded);
    // The compute unit the diagnostics screen reports still describes the live
    // session rather than reverting to "n/a", which is what a cleared
    // `loadedComputeUnit` would have produced over a session that still exists.
    expect(gx.getDiagnostics().details.requestedComputeUnit).toBe(unit);
  });

  it("refuses to release on an unprovable teardown, and keeps the session", async () => {
    const gx = new GenieXLlamaCppBackend();
    gx.setModelComputeUnit("gx-1", "hybrid");
    await gx.load(gguf());
    mockNativeUnload.mockResolvedValue(unprovenTeardown());

    const receipt = await gx.unload();
    expect(receipt.outcome).toBe("unconfirmed");
    expect(receipt.released).toBe(false);
    expect(gx.isLoaded()).toBe(true);
  });

  it("issues a new serial for a reload, so the old receipt goes stale", async () => {
    const gx = new GenieXLlamaCppBackend();
    gx.setModelComputeUnit("gx-1", "npu");
    await gx.load(gguf());
    const first = gx.loadedSession()!;
    const receipt = await gx.unload();
    expect(receipt.released).toBe(true);

    await gx.load(gguf());
    const second = gx.loadedSession()!;
    expect(second.serial).toBeGreaterThan(first.serial);
    expect(second.filePath).toBe(first.filePath);
    expect(second.computeUnit).toBe(first.computeUnit);
    // Identical in every other field, so only the serial separates them.
    expect(receipt.session!.serial).not.toBe(second.serial);
  });
});
