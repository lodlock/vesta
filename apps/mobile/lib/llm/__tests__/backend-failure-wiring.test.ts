// The one hop the injection fixtures cannot cover: that each lane's own
// `catch` is wired to the classifier.
//
// `backend-failure-classification.test.ts` asserts the TABLE — what a given
// code or literal means. The `/fallback-inject native-*` fixtures assert that
// a classified failure travels through the executor to the screen. Neither of
// them proves that `qnn-backend`, `geniex-llamacpp-backend` and the llama.rn
// path in `llm-engine` actually call the classifier when the runtime rejects.
// This file does, by driving the REAL adapters through the REAL engine with
// the native bridges mocked to reject exactly as they do on device.
//
// Mock shapes follow generation-metadata-backends.test.ts, which drives the
// same three lanes. Jest module mocks are per-file, so the setup is repeated.

const mockLlamaContext = {
  completion: jest.fn(async () => ({
    text: "ok",
    content: "ok",
    tokens_predicted: 1,
    tokens_evaluated: 1,
    timings: { prompt_ms: 1, predicted_ms: 1, predicted_per_second: 1, cache_n: 0 },
    stopped_limit: 0,
    stopped_eos: true,
    stopped_word: "",
    stopping_word: "",
  })),
  release: jest.fn(async () => {}),
  stopCompletion: jest.fn(async () => {}),
};
const mockInitLlama = jest.fn(async () => mockLlamaContext);

// These are about the CPU; the choice itself is in gpu-start.test.ts.
jest.mock("../../storage/database", () => ({ getConfig: async () => null, setConfig: async () => {} }));
jest.mock("../../compute/current", () => ({ currentLlamaCompute: async () => "cpu" }));
jest.mock("llama.rn", () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...(args as [])),
  loadLlamaModelInfo: jest.fn(),
  // The real class, needed only so `llm-engine`'s value import resolves.
  LlamaContext: class {},
}));

const mockNpuLoad = jest.fn(async () => ({
  version: "0.4.0",
  computeUnit: "npu",
  runtimeId: "qairt",
  soc: "SM8850",
  manifestRuntimeId: "qairt",
  bundleContextTokens: 4096,
}));
const mockNpuLoadLlamaCpp = jest.fn(async () => ({
  version: "0.4.0",
  computeUnit: "hybrid",
  runtimeId: "llama_cpp",
  soc: "SM8850",
  manifestRuntimeId: "llama_cpp",
  contextSize: 4096,
}));
const mockNpuGenerate = jest.fn(async () => ({
  text: "ok",
  generatedTokens: 1,
  promptTokens: 1,
}));
const mockNpuResetSession = jest.fn(async () => {});

jest.mock("../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuRuntimeInfo: jest.fn(() => ({ version: "0.4.0", computeUnit: "npu", soc: "SM8850" })),
  npuLoad: (...args: unknown[]) => mockNpuLoad(...(args as [])),
  npuLoadLlamaCpp: (...args: unknown[]) => mockNpuLoadLlamaCpp(...(args as [])),
  npuGenerate: (...args: unknown[]) => mockNpuGenerate(...(args as [])),
  npuResetSession: (...args: unknown[]) => mockNpuResetSession(...(args as [])),
  npuUnload: jest.fn(async () =>
    (require("./teardown-fixtures") as typeof import("./teardown-fixtures")).releasedTeardown()),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

import { generate, loadModel, unloadModel } from "../llm-engine";
import { backendModelRef, setDeviceSoc, genieXLlamaCpp } from "../backends/registry";
import { clearLastRun } from "../run-record";
import { classifyAttemptFailure, isAttemptFailureError } from "../attempt-failure";
import { clearGenieXScope } from "../backends/geniex-session-scope";

/** A promise rejection as React Native delivers one. */
function rejection(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

const qairtBundle = () =>
  backendModelRef({
    id: "row-qairt",
    filePath: "/files/geniex/models/gemma/model",
    artifact: "qairt_context",
    backend: "qualcomm_npu",
    contextSize: 4096,
    displayName: "Gemma 3n E4B it",
    targetSoc: "SM8850",
    quant: "w4a16",
    runtimeModelName: "ai-hub-models/Gemma-3n-E4B-it",
    tokenizerPath: "/files/geniex/models/gemma/tokenizer.json",
  });

const genieXGguf = () =>
  backendModelRef({
    id: "row-geniex",
    filePath: "/files/geniex/models/qwen3-gguf/Qwen3-4B-Q4_0.gguf",
    artifact: "gguf",
    backend: "geniex_llama_cpp",
    contextSize: 4096,
    displayName: "Qwen3 4B (GenieX)",
    quant: "Q4_0",
    runtimeModelName: "local/qwen3-4b-q4_0",
  });

const cpuGguf = () =>
  backendModelRef({
    id: "row-cpu",
    filePath: "/files/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    artifact: "gguf",
    contextSize: 4096,
    displayName: "Qwen3 4B Instruct (2507)",
    quant: "Q4_K_M",
  });

/**
 * Load a lane. `computeUnit` is pinned for the GenieX GGUF on purpose: without
 * it the engine lazily requires `models/geniex-compute` for the persisted
 * preference, which pulls in `expo-sqlite` and is not what this file is about.
 */
async function load(ref: ReturnType<typeof backendModelRef>) {
  await loadModel(ref.filePath, {
    backendModel: ref,
    contextSize: ref.contextSize,
    ...(ref.backend === "geniex_llama_cpp" ? { computeUnit: "hybrid" as const } : {}),
  });
}

async function failureFrom(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (err) {
    expect(isAttemptFailureError(err)).toBe(true);
    return classifyAttemptFailure(err);
  }
  throw new Error("expected the call to reject");
}

beforeEach(async () => {
  jest.clearAllMocks();
  clearLastRun();
  clearGenieXScope();
  setDeviceSoc("SM8850");
  await unloadModel();
  genieXLlamaCpp().setComputeUnit("hybrid");
  jest.clearAllMocks();
});

describe("the QAIRT lane classifies its own failures", () => {
  it("a load rejection keeps its code, its lane and the runtime's words", async () => {
    mockNpuLoad.mockRejectedValueOnce(
      rejection("NPU_LOAD_FAILED", "rc=-200003: qwen3::makePipeline failed"),
    );
    const failure = await failureFrom(() => load(qairtBundle()));
    expect(failure.kind).toBe("native-load-failed");
    expect(failure.nativeCode).toBe("NPU_LOAD_FAILED");
    // Verbatim: `model-store` renders this through `describeGenieXFailure`,
    // which reads `rc=` out of it, so not one character may move.
    expect(failure.reason).toBe("rc=-200003: qwen3::makePipeline failed");
    expect(failure.evidence).toMatchObject({
      backend: "qualcomm_npu",
      operation: "load",
      source: "native-code",
      recognised: true,
    });
  });

  it("a generate rejection is eligible, and the SDK's prefill sentence is not", async () => {
    await load(qairtBundle());
    mockNpuGenerate.mockRejectedValueOnce(
      rejection("NPU_GENERATE_FAILED", "LLM generate failed: Text generation failed"),
    );
    const real = await failureFrom(() =>
      generate([{ role: "user", content: "hi" }], { purpose: "foreground", conversationId: "c1" }),
    );
    expect(real.kind).toBe("generation-failed-before-output");
    expect(real.evidence).toMatchObject({ operation: "generate", source: "native-code" });

    // The prompt-too-long path retries ONCE with the history trimmed, so both
    // calls have to reject for the failure to surface. That retry is existing
    // behaviour and is deliberately left in place.
    mockNpuGenerate
      .mockRejectedValueOnce(
        rejection("NPU_GENERATE_FAILED", "LLM generate failed: Input prompt too long"),
      )
      .mockRejectedValueOnce(
        rejection("NPU_GENERATE_FAILED", "LLM generate failed: Input prompt too long"),
      );
    const refused = await failureFrom(() =>
      generate([{ role: "user", content: "hi" }], { purpose: "foreground", conversationId: "c1" }),
    );
    expect(refused.kind).toBe("request-invalid");
  });

  it("a failed session reset is a reset failure, not a generation failure", async () => {
    await load(qairtBundle());
    // One turn on conversation A, then a turn on B — which is what forces the
    // reset this test is about.
    await generate([{ role: "user", content: "a" }], {
      purpose: "foreground",
      conversationId: "conv-a",
    });
    const generatesBefore = mockNpuGenerate.mock.calls.length;
    mockNpuResetSession.mockRejectedValueOnce(
      rejection("NPU_RESET_FAILED", "Llm reset returned -1"),
    );
    const failure = await failureFrom(() =>
      generate([{ role: "user", content: "b" }], {
        purpose: "foreground",
        conversationId: "conv-b",
      }),
    );
    expect(failure.kind).toBe("unknown");
    expect(failure.evidence).toMatchObject({
      operation: "session-reset",
      recognised: true,
      source: "native-code",
    });
    // Recognised and terminal, which is a different finding from unidentified.
    expect(failure.reason).toBe("Llm reset returned -1");
    // And the point of refusing here: nothing was generated into a session
    // still holding the previous conversation's tokens.
    expect(mockNpuGenerate.mock.calls.length).toBe(generatesBefore);
  });

  it("a pre-flight refusal is a refusal, with no invented native code", async () => {
    setDeviceSoc("SM7325");
    const failure = await failureFrom(() => load(qairtBundle()));
    expect(failure.kind).toBe("compatibility-refused");
    expect(failure.nativeCode).toBeUndefined();
    expect(failure.evidence).toMatchObject({
      backend: "qualcomm_npu",
      operation: "load",
      source: "adapter-refusal",
    });
    expect(mockNpuLoad).not.toHaveBeenCalled();
  });
});

describe("the GenieX llama.cpp lane classifies its own failures", () => {
  it("a load rejection is classified on this lane, not the QAIRT one", async () => {
    mockNpuLoadLlamaCpp.mockRejectedValueOnce(
      rejection("NPU_LLAMA_CPP_LOAD_FAILED", "llama_model_load: failed"),
    );
    const failure = await failureFrom(() => load(genieXGguf()));
    expect(failure.kind).toBe("native-load-failed");
    expect(failure.evidence).toMatchObject({
      backend: "geniex_llama_cpp",
      operation: "load",
      source: "native-code",
    });
  });

  it("a missing plugin is a whole-lane fault", async () => {
    mockNpuLoadLlamaCpp.mockRejectedValueOnce(
      rejection(
        "NPU_LLAMA_CPP_PLUGIN_MISSING",
        "libgeniex_llama_cpp.so is not present as a file in /lib/arm64",
      ),
    );
    const failure = await failureFrom(() => load(genieXGguf()));
    expect(failure.kind).toBe("backend-unavailable");
  });

  it("a generate rejection is eligible and names this lane", async () => {
    await load(genieXGguf());
    mockNpuGenerate.mockRejectedValueOnce(
      rejection("NPU_GENERATE_FAILED", "LLM generate failed: Text generation failed"),
    );
    const failure = await failureFrom(() =>
      generate([{ role: "user", content: "hi" }], { purpose: "foreground", conversationId: "c1" }),
    );
    expect(failure.kind).toBe("generation-failed-before-output");
    expect(failure.evidence).toMatchObject({
      backend: "geniex_llama_cpp",
      operation: "generate",
    });
  });

  it("a failed reset keeps its own operation through the generate catch", async () => {
    await load(genieXGguf());
    await generate([{ role: "user", content: "a" }], {
      purpose: "foreground",
      conversationId: "conv-a",
    });
    mockNpuResetSession.mockRejectedValueOnce(
      rejection("NPU_RESET_FAILED", "Llm reset returned -1"),
    );
    const failure = await failureFrom(() =>
      generate([{ role: "user", content: "b" }], {
        purpose: "foreground",
        conversationId: "conv-b",
      }),
    );
    // The outer generate catch is idempotent, so this is not relabelled.
    expect(failure.evidence).toMatchObject({ operation: "session-reset" });
    expect(failure.kind).toBe("unknown");
  });
});

describe("the llama.rn lane classifies its own failures", () => {
  it("a bare-string load rejection is classified by literal", async () => {
    // A STRING, not an Error: `cpp/jsi/JSIUtils.cpp` rejects with one.
    mockInitLlama.mockRejectedValueOnce("Failed to load model");
    const failure = await failureFrom(() => load(cpuGguf()));
    expect(failure.kind).toBe("native-load-failed");
    expect(failure.nativeCode).toBeUndefined();
    expect(failure.evidence).toMatchObject({
      backend: "llama_cpp",
      operation: "load",
      source: "pinned-runtime-message",
      recognised: true,
    });
  });

  it("a bare-string completion rejection is classified by literal", async () => {
    await load(cpuGguf());
    mockLlamaContext.completion.mockRejectedValueOnce("Context is full");
    const failure = await failureFrom(() =>
      generate([{ role: "user", content: "hi" }], { purpose: "foreground" }),
    );
    expect(failure.kind).toBe("request-invalid");
    expect(failure.evidence).toMatchObject({ operation: "generate" });
  });

  it("an unrecognised rejection stays unknown and says nothing matched", async () => {
    await load(cpuGguf());
    mockLlamaContext.completion.mockRejectedValueOnce(
      "slot unavailable: something this build has never seen",
    );
    const failure = await failureFrom(() =>
      generate([{ role: "user", content: "hi" }], { purpose: "foreground" }),
    );
    expect(failure.kind).toBe("unknown");
    expect(failure.evidence).toMatchObject({ recognised: false, source: "unrecognised" });
  });

  it("generating with nothing loaded is the engine's own refusal", async () => {
    const failure = await failureFrom(() =>
      generate([{ role: "user", content: "hi" }], { purpose: "foreground" }),
    );
    expect(failure.kind).toBe("backend-unavailable");
    expect(failure.evidence).toMatchObject({ source: "adapter-refusal", backend: "llama_cpp" });
  });
});

describe("classification is done once, by the layer that saw the error", () => {
  it("does not re-wrap or relabel a failure on its way up through the engine", async () => {
    await load(qairtBundle());
    mockNpuGenerate.mockRejectedValueOnce(
      rejection("NPU_GENERATE_FAILED", "LLM generate failed: Text generation failed"),
    );
    const failure = await failureFrom(() =>
      generate([{ role: "user", content: "hi" }], { purpose: "foreground", conversationId: "c1" }),
    );
    // If the engine had re-classified it, the lane would read `llama_cpp`
    // (the engine's own lane) rather than the lane that observed the failure.
    expect(failure.evidence?.backend).toBe("qualcomm_npu");
    // And the reason would have acquired the "[unclassified…]" suffix.
    expect(failure.reason).not.toContain("unclassified");
  });
});
