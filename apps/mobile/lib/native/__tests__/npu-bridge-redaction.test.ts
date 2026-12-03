// The redaction boundary at the NPU bridge, end to end.
//
// `lib/native/npu.ts` is the one place native strings enter TypeScript, and the
// native capture only ever redacted the GenieX LOG LINES. `initError`, a probe's
// `error`, a rejection's message, the hub's `nativeMessage` and a teardown's
// `errorMessage` are the SDK's or the JVM's own words and crossed untouched —
// into the Diagnostics screen, the copied summary, the shared report, a chat
// banner and, for device-selection lines, SQLite.
//
// These run the REAL bridge module over a mocked native module, then follow the
// text to where a person could read it: a backend's `lastError` (Diagnostics),
// the refusal a turn throws (chat), and the report the clipboard and share
// sheet carry.

const BEARER = "abcdef123456";
const BASIC = "Zm9vOmJhcg==";
const HEADER = `Authorization: Bearer ${BEARER}`;

const mockNpu = {
  probe: jest.fn(),
  deviceChipset: jest.fn(),
  load: jest.fn(),
  loadLlamaCpp: jest.fn(),
  generate: jest.fn(),
  resetSession: jest.fn(),
  unload: jest.fn(),
  pull: jest.fn(),
  importBundle: jest.fn(),
  removeBundle: jest.fn(),
  hubModels: jest.fn(),
  hubPullability: jest.fn(),
  hubCacheReport: jest.fn(),
  hubListProbe: jest.fn(),
  genieXLogReport: jest.fn(),
  installedReport: jest.fn(),
};

jest.mock("react-native", () => ({
  Platform: { OS: "android" },
  NativeModules: { LodnarbNpuModule: mockNpu },
  NativeEventEmitter: jest.fn(),
}));
// Reached through the backend registry; this suite never runs the CPU lane.
jest.mock("llama.rn", () => ({ initLlama: jest.fn(), loadLlamaModelInfo: jest.fn() }));
jest.mock("../../storage/compute-evidence-store", () => ({ saveComputeEvidence: jest.fn() }));

// Required, not imported: `npu.ts` reads `NativeModules.LodnarbNpuModule` once at
// module load, and a hoisted import would run before `mockNpu` exists.
const {
  npuGenerate,
  npuGenieXLogReport,
  npuHubModels,
  npuInstalledReport,
  npuLoad,
  npuLoadLlamaCpp,
  npuPull,
  npuResetSession,
  npuUnavailableReason,
  npuUnload,
  probeNpuRuntime,
  resetNpuProbeForTests,
} = require("../npu") as typeof import("../npu");
const { formatGenieXLog, formatInstalledReport } =
  require("../../models/npu-hub-probe") as typeof import("../../models/npu-hub-probe");
const { buildReports } = require("../../diagnostics/report") as typeof import("../../diagnostics/report");
const { readNativeFailure } =
  require("../../llm/backend-failure-classification") as typeof import("../../llm/backend-failure-classification");
const { GenieXLlamaCppBackend } =
  require("../../llm/backends/geniex-llamacpp-backend") as typeof import("../../llm/backends/geniex-llamacpp-backend");
const { backendModelRef } =
  require("../../llm/backends/registry") as typeof import("../../llm/backends/registry");

/** A React Native promise rejection: an Error carrying the native code. */
function rejection(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function expectNoSecret(text: string): void {
  expect(text).not.toContain(BEARER);
  expect(text).not.toContain(BASIC);
  expect(text).not.toContain("s3cr3tvalue");
}

const owned = () =>
  backendModelRef({
    filePath: "/files/geniex/models/local/gemma/gemma-4-E2B-it-q4_0.gguf",
    artifact: "gguf",
    contextSize: 4096,
    displayName: "gemma-4-E2B-it-q4_0",
    quant: "Q4_0",
    runtimeModelName: "local/gemma-4-e2b-it-q4_0",
  });

beforeEach(() => {
  jest.clearAllMocks();
  resetNpuProbeForTests();
});

describe("initError", () => {
  it("reaches the native-log report, its formatted section and both artefacts redacted", async () => {
    mockNpu.genieXLogReport.mockResolvedValue({
      tag: "GenieXSdk",
      sdkStarted: false,
      initError: `geniex_init failed: GET https://hub.example/x?hf_token=s3cr3tvalue ${HEADER}`,
      lines: [`10-25 E GenieXSdk: headers={Authorization: Basic ${BASIC}} status=401`],
      lineCount: 1,
    });
    const report = (await npuGenieXLogReport())!;
    expectNoSecret(JSON.stringify(report));
    // Useful surrounding text is kept, names and schemes included.
    expect(report.initError).toBe(
      "geniex_init failed: GET https://hub.example/x?hf_token=REDACTED Authorization: Bearer REDACTED",
    );
    expect(report.lines).toEqual([
      "10-25 E GenieXSdk: headers={Authorization: Basic REDACTED} status=401",
    ]);
    expect(report.sdkStarted).toBe(false);

    const section = formatGenieXLog(report, "full");
    expect(section).toContain("init error: geniex_init failed:");
    const built = buildReports([{ name: "native log", summary: formatGenieXLog(report), full: section }]);
    expectNoSecret(built.summary);
    expectNoSecret(built.full);
  });

  it("as the probe's reason, reaches a backend refusal and its Diagnostics lastError redacted", async () => {
    mockNpu.probe.mockResolvedValue({ available: false, error: `QAIRT init failed: ${HEADER}` });
    await probeNpuRuntime();
    expect(npuUnavailableReason()).toBe("QAIRT init failed: Authorization: Bearer REDACTED");

    const backend = new GenieXLlamaCppBackend();
    const thrown = await backend.load(owned()).then(() => null, (e: unknown) => e as Error);
    expect(thrown).toBeInstanceOf(Error);
    expectNoSecret(thrown!.message);
    expect(thrown!.message).toContain("QAIRT init failed: Authorization: Bearer REDACTED");
    const details = backend.getDiagnostics().details;
    expectNoSecret(String(details.lastError));
    expect(String(details.lastError)).toContain("QAIRT init failed");
  });

  it("from a probe that threw is redacted too", async () => {
    mockNpu.probe.mockRejectedValue(new Error(`probe failed: Authorization: Basic ${BASIC}`));
    await probeNpuRuntime();
    expect(npuUnavailableReason()).toBe("probe failed: Authorization: Basic REDACTED");
  });
});

describe("a native rejection", () => {
  it("keeps its identity and code, so classification still reads it", async () => {
    const err = rejection("NPU_LLAMA_CPP_LOAD_FAILED", `create failed: ${HEADER}`);
    mockNpu.loadLlamaCpp.mockRejectedValue(err);
    const thrown = await npuLoadLlamaCpp({ modelName: "local/x" }).then(() => null, (e) => e);
    expect(thrown).toBe(err);
    expect(thrown.code).toBe("NPU_LLAMA_CPP_LOAD_FAILED");
    expect(thrown.message).toBe("create failed: Authorization: Bearer REDACTED");
    expectNoSecret(thrown.stack ?? "");
    expect(readNativeFailure(thrown, { backend: "geniex_llama_cpp", operation: "load" })).toMatchObject({
      nativeCode: "NPU_LLAMA_CPP_LOAD_FAILED",
      shape: "rejection-with-code",
    });
  });

  it("reaches a backend's lastError redacted, after the runtime was asked", async () => {
    mockNpu.probe.mockResolvedValue({ available: true, version: "0.4.0", computeUnit: null, soc: "SM8850" });
    await probeNpuRuntime();
    mockNpu.loadLlamaCpp.mockRejectedValue(
      rejection("NPU_LLAMA_CPP_LOAD_FAILED", `pull: https://h/x?token=s3cr3tvalue failed`),
    );
    const backend = new GenieXLlamaCppBackend();
    await expect(backend.load(owned())).rejects.toThrow("pull: https://h/x?token=REDACTED failed");
    expect(backend.getDiagnostics().details.lastError).toBe("pull: https://h/x?token=REDACTED failed");
  });

  it.each([
    ["load", () => npuLoad({ modelName: "m" }), mockNpu.load],
    ["generate", () => npuGenerate([], {}), mockNpu.generate],
    ["resetSession", () => npuResetSession(), mockNpu.resetSession],
    ["pull", () => npuPull({ modelName: "m", chipset: "SM8850" }), mockNpu.pull],
  ])("from %s is redacted", async (_name, call, native) => {
    native.mockRejectedValue(rejection("NPU_X", `multi\nline: Authorization: Basic ${BASIC}`));
    await expect(call()).rejects.toThrow("multi\nline: Authorization: Basic REDACTED");
  });

  it("a clean rejection is passed through unchanged", async () => {
    const err = rejection("NPU_GENERATE_FAILED", "generation failed");
    mockNpu.generate.mockRejectedValue(err);
    await expect(npuGenerate([], {})).rejects.toBe(err);
    expect(err.message).toBe("generation failed");
  });
});

describe("resolved results the app acts on", () => {
  it("a load keeps every control-flow field and redacts only its device capture", async () => {
    mockNpu.loadLlamaCpp.mockResolvedValue({
      version: "0.4.0",
      computeUnit: "npu",
      soc: "SM8850",
      modelPath: "/files/geniex/models/local/basic modelsdir/x.gguf",
      deviceSelection: {
        lines: [`ggml-hex: HTP0 ${HEADER}`],
        sawHtpDevice: true,
        scopedToThisLoad: true,
        error: `capture failed: Basic ${BASIC}`,
      },
    });
    const info = await npuLoadLlamaCpp({ modelName: "local/x", computeUnit: "npu" });
    // A path that happens to read like "basic xxxxxxxx" is NOT a credential and
    // the next load would ask for a file that does not exist if it were treated as one.
    expect(info.modelPath).toBe("/files/geniex/models/local/basic modelsdir/x.gguf");
    expect(info.computeUnit).toBe("npu");
    expect(info.deviceSelection).toEqual({
      lines: ["ggml-hex: HTP0 Authorization: Bearer REDACTED"],
      sawHtpDevice: true,
      scopedToThisLoad: true,
      error: "capture failed: Basic REDACTED",
    });
  });

  it("generated text is the model's answer and is never touched", async () => {
    mockNpu.generate.mockResolvedValue({ text: `Here is a header: ${HEADER}` });
    expect((await npuGenerate([], {})).text).toBe(`Here is a header: ${HEADER}`);
  });

  it("the hub listing keeps its model names and redacts its error text", async () => {
    mockNpu.hubModels.mockResolvedValue({
      models: [{ name: "qualcomm/Qwen3-4B", modelType: "LLM", chipsets: ["sm8850"] }],
      error: `401 ${HEADER}`,
      nativeMessage: `hub error: ?hf_token=s3cr3tvalue`,
    });
    const result = (await npuHubModels())!;
    expect(result.models).toEqual([{ name: "qualcomm/Qwen3-4B", modelType: "LLM", chipsets: ["sm8850"] }]);
    expect(result.error).toBe("401 Authorization: Bearer REDACTED");
    expect(result.nativeMessage).toBe("hub error: ?hf_token=REDACTED");
  });

  it("a teardown report keeps its proof and redacts its free text", async () => {
    mockNpu.unload.mockResolvedValue({
      attempted: true,
      proof: "native-ownership",
      ownershipEmpty: false,
      steps: [{ step: "destroy-and-close-llm", ok: false, detail: `close threw: ${HEADER}` }],
      errorCode: "NPU_UNLOAD_FAILED",
      errorMessage: `close threw: Basic ${BASIC}`,
      details: { note: `?token=s3cr3tvalue`, held: 1 },
    });
    const report = await npuUnload();
    expect(report.proof).toBe("native-ownership");
    expect(report.ownershipEmpty).toBe(false);
    expect(report.errorCode).toBe("NPU_UNLOAD_FAILED");
    expect(report.steps[0]).toEqual({
      step: "destroy-and-close-llm",
      ok: false,
      detail: "close threw: Authorization: Bearer REDACTED",
    });
    expect(report.errorMessage).toBe("close threw: Basic REDACTED");
    expect(report.details).toEqual({ note: "?token=REDACTED", held: 1 });
  });

  it("a bridge that rejects the unload itself is redacted too", async () => {
    mockNpu.unload.mockRejectedValue(new Error(`bridge: ${HEADER}`));
    expect((await npuUnload()).errorMessage).toBe("bridge: Authorization: Bearer REDACTED");
  });
});

describe("diagnostic-only reports", () => {
  it("the installed report redacts getPathsError and threw-values, and its formatter carries none", async () => {
    mockNpu.installedReport.mockResolvedValue({
      installed: ["local/x"],
      probes: [{
        asked: "local/x",
        inList: true,
        getPaths: false,
        getPathsError: `IOException: ${HEADER}`,
        resolveAlias: `<threw: Authorization: Basic ${BASIC}>`,
      }],
    });
    const report = (await npuInstalledReport(["local/x"]))!;
    expectNoSecret(JSON.stringify(report));
    expect(report.probes![0].asked).toBe("local/x");
    expectNoSecret(formatInstalledReport(report, "full"));
  });

  it("a report call that threw becomes a redacted error, not a raw one", async () => {
    mockNpu.genieXLogReport.mockRejectedValue(new Error(`logcat: ${HEADER}`));
    expect(await npuGenieXLogReport()).toEqual({ error: "logcat: Authorization: Bearer REDACTED" });
  });
});
