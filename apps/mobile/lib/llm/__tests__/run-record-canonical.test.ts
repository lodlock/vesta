// One canonical foreground record, shared by every runtime.
//
// The device sequence this file exists for: Gemma answered a turn on
// QAIRT/NPU, the user switched to a Qwen GGUF on llama.cpp, Qwen answered
// several turns — and diagnostics still showed "Last turn (foreground):
// Qualcomm GenieX / QAIRT · Gemma" at the top, with live CPU numbers in a
// different card further down.
//
// The cause was not a display bug. `llm-engine.generate` delegates to the
// QAIRT and GenieX backends, which file their own `recordRun`; the llama.rn
// path ran `context.completion` inline and filed NOTHING, updating only the
// engine-local `lastCompletion`. So a CPU turn could not replace an NPU record,
// because a CPU turn wrote no record at all — and the stale one survived every
// model switch for the life of the process.
//
// What must hold now, for any pair of backends and in either order:
//
//   1. the newest FOREGROUND generation is the foreground record, whichever
//      lane produced it — chronology decides, never the runtime;
//   2. a background extraction never touches that record, and gets its own;
//   3. a benchmark touches neither;
//   4. each record names the backend that actually ran it, with that backend's
//      own measurements and nobody else's.
//
// The mock shapes here mirror npu-routing.test.ts, which drives the same three
// lanes through the same engine. Jest module mocks are per-file, so the setup
// is repeated rather than shared.

const mockInitLlama = jest.fn(async () => mockLlamaContext);
const mockLlamaContext = {
  completion: jest.fn(async () => ({
    text: "Providence.",
    content: "Providence.",
    tokens_predicted: 3,
    tokens_evaluated: 42,
    timings: {
      prompt_ms: 100,
      predicted_ms: 400,
      predicted_per_second: 7.5,
      prompt_per_second: 420,
      cache_n: 0,
    },
    stopped_limit: 0,
    stopped_eos: true,
    stopped_word: "",
    stopping_word: "",
  })),
  release: jest.fn(async () => {}),
  stopCompletion: jest.fn(async () => {}),
};

jest.mock("llama.rn", () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...(args as [])),
  loadLlamaModelInfo: jest.fn(),
}));

const mockNpuLoad = jest.fn(async () => ({
  version: "0.4.0",
  computeUnit: "npu",
  runtimeId: "qairt",
  soc: "SM8850",
  manifestRuntimeId: "qairt",
}));
const mockNpuGenerate = jest.fn(async () => ({
  text: "Providence.",
  generatedTokens: 3,
  promptTokens: 42,
  decodeSpeed: 31.4,
  prefillSpeed: 520,
  ttftMs: 180,
  stopReason: "eos",
}));
const mockNpuLoadLlamaCpp = jest.fn(async (config?: { computeUnit?: string }) => ({
  version: "0.4.0",
  computeUnit: config?.computeUnit ?? "hybrid",
  runtimeId: "llama_cpp",
  soc: "SM8850",
  manifestRuntimeId: "llama_cpp",
  contextSize: 4096,
  deviceSelection: { sawHtpDevice: true, scopedToThisLoad: true },
}));

jest.mock("../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuRuntimeInfo: jest.fn(() => ({
    version: "0.4.0",
    computeUnit: "npu",
    soc: "SM8850",
  })),
  npuLoad: (...args: unknown[]) => mockNpuLoad(...(args as [])),
  npuLoadLlamaCpp: (...args: unknown[]) =>
    mockNpuLoadLlamaCpp(...(args as [{ computeUnit?: string }])),
  npuGenerate: (...args: unknown[]) => mockNpuGenerate(...(args as [])),
  npuUnload: jest.fn(async () =>
    (require("./teardown-fixtures") as typeof import("./teardown-fixtures")).releasedTeardown()),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

import { loadModel, generate, unloadModel } from "../llm-engine";
import { backendModelRef, setDeviceSoc, genieXLlamaCpp } from "../backends/registry";
import { getLastRun, clearLastRun, type RunPurpose } from "../run-record";

/** Gemma on QAIRT — the model that was stuck at the top of the screen. */
const qairtBundle = () =>
  backendModelRef({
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

/** Qwen on the CPU — the model that was actually answering. */
const cpuGguf = () =>
  backendModelRef({
    filePath: "/files/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    artifact: "gguf",
    contextSize: 4096,
    displayName: "Qwen3 4B Instruct (2507)",
    quant: "Q4_K_M",
  });

/** The same GGUF, but owned by the GenieX model manager. */
const genieXGguf = () =>
  backendModelRef({
    filePath: "/files/geniex/models/qwen3-gguf/Qwen3-4B-Q4_0.gguf",
    artifact: "gguf",
    backend: "geniex_llama_cpp",
    contextSize: 4096,
    displayName: "Qwen3 4B (GenieX)",
    quant: "Q4_0",
    runtimeModelName: "local/qwen3-4b-q4_0",
  });

type Lane = "qualcomm_npu" | "geniex_llama_cpp" | "llama_cpp";

const refFor: Record<Lane, () => ReturnType<typeof backendModelRef>> = {
  qualcomm_npu: qairtBundle,
  geniex_llama_cpp: genieXGguf,
  llama_cpp: cpuGguf,
};

/** Load a lane's model and take one turn on it. */
async function turnOn(lane: Lane, purpose: RunPurpose = "foreground") {
  const ref = refFor[lane]();
  await loadModel(ref.filePath, { backendModel: ref, contextSize: ref.contextSize });
  await generate([{ role: "user", content: "hi" }], { purpose });
}

beforeEach(async () => {
  jest.clearAllMocks();
  clearLastRun();
  setDeviceSoc("SM8850");
  await unloadModel();
  genieXLlamaCpp().setComputeUnit("hybrid");
  jest.clearAllMocks();
});

describe("the newest foreground turn wins, whichever backend ran it", () => {
  // The captured device sequence, in the order it happened.
  it("QAIRT then CPU: the foreground record is the CPU turn", async () => {
    await turnOn("qualcomm_npu");
    expect(getLastRun("foreground")?.backend).toBe("qualcomm_npu");

    await turnOn("llama_cpp");

    const run = getLastRun("foreground");
    expect(run?.backend).toBe("llama_cpp");
    expect(run?.backendLabel).toBe("llama.cpp");
    expect(run?.computeLabel).toBe("CPU");
    // Not "Gemma 3n E4B it", which is what the screen kept showing.
    expect(run?.modelName).toBe("Qwen3 4B Instruct (2507)");
    expect(run?.artifactLabel).toBe("GGUF Q4_K_M");
  });

  it("CPU then QAIRT: the foreground record is the QAIRT turn", async () => {
    await turnOn("llama_cpp");
    expect(getLastRun("foreground")?.backend).toBe("llama_cpp");

    await turnOn("qualcomm_npu");

    const run = getLastRun("foreground");
    expect(run?.backend).toBe("qualcomm_npu");
    expect(run?.modelName).toBe("Gemma 3n E4B it");
    expect(run?.computeLabel).toBe("Hexagon HTP / NPU");
  });

  it("GenieX llama.cpp participates identically, in both directions", async () => {
    await turnOn("geniex_llama_cpp");
    expect(getLastRun("foreground")?.backend).toBe("geniex_llama_cpp");

    await turnOn("llama_cpp");
    expect(getLastRun("foreground")?.backend).toBe("llama_cpp");

    await turnOn("geniex_llama_cpp");
    expect(getLastRun("foreground")?.backend).toBe("geniex_llama_cpp");
    expect(getLastRun("foreground")?.modelName).toBe("Qwen3 4B (GenieX)");
  });

  // Order, not rank. An accelerated backend does not outrank the CPU for the
  // purposes of this record, and the CPU does not outrank it: whichever ran
  // last is the one being described.
  it("gives no backend priority — three lanes, last one wins each time", async () => {
    const order: Lane[] = [
      "llama_cpp",
      "qualcomm_npu",
      "geniex_llama_cpp",
      "llama_cpp",
      "geniex_llama_cpp",
      "qualcomm_npu",
    ];
    for (const lane of order) {
      await turnOn(lane);
      expect(getLastRun("foreground")?.backend).toBe(lane);
    }
  });

  it("stamps each record with when it was filed, in order", async () => {
    await turnOn("qualcomm_npu");
    const first = getLastRun("foreground")!.at;
    await turnOn("llama_cpp");
    const second = getLastRun("foreground")!.at;

    expect(typeof first).toBe("number");
    expect(second).toBeGreaterThanOrEqual(first);
  });
});

describe("purposes stay apart across backends", () => {
  it("a CPU extraction leaves a QAIRT foreground turn standing", async () => {
    await turnOn("qualcomm_npu");
    await turnOn("llama_cpp", "extraction");

    const fg = getLastRun("foreground");
    expect(fg?.backend).toBe("qualcomm_npu");
    expect(fg?.modelName).toBe("Gemma 3n E4B it");
  });

  it("a QAIRT extraction leaves a CPU foreground turn standing", async () => {
    await turnOn("llama_cpp");
    await turnOn("qualcomm_npu", "extraction");

    expect(getLastRun("foreground")?.backend).toBe("llama_cpp");
  });

  it("gives the extraction its own global latest record", async () => {
    await turnOn("qualcomm_npu", "extraction");
    expect(getLastRun("extraction")?.backend).toBe("qualcomm_npu");

    // And it is global too: a newer extraction on another lane replaces it.
    await turnOn("llama_cpp", "extraction");
    expect(getLastRun("extraction")?.backend).toBe("llama_cpp");
    // Still without inventing a foreground turn that never happened.
    expect(getLastRun("foreground")).toBeNull();
  });

  it("keeps a benchmark out of both", async () => {
    await turnOn("llama_cpp");
    await turnOn("qualcomm_npu", "benchmark");

    expect(getLastRun("foreground")?.backend).toBe("llama_cpp");
    expect(getLastRun("benchmark")?.backend).toBe("qualcomm_npu");
    expect(getLastRun("extraction")).toBeNull();
  });
});

describe("the CPU record carries llama.cpp's own measurements", () => {
  it("forwards the runtime's counts, speeds and stop reason", async () => {
    await turnOn("llama_cpp");

    const run = getLastRun("foreground");
    expect(run?.promptTokens).toBe(42);
    expect(run?.generatedTokens).toBe(3);
    expect(run?.generatedChars).toBe("Providence.".length);
    expect(run?.decodeTokensPerSecond).toBe(7.5);
    // Measured by llama.cpp itself, not derived from prompt_ms.
    expect(run?.prefillTokensPerSecond).toBe(420);
    expect(run?.prefillMs).toBe(100);
    expect(run?.cachedPromptTokens).toBe(0);
    expect(run?.stopReason).toBe("eos");
    // llama.cpp reports no time-to-first-token, and nothing invents one.
    expect(run?.ttftMs).toBeUndefined();
  });

  it("reports the load cost on the first turn and session reuse after it", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });

    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    expect(getLastRun("foreground")?.reusedSession).toBe(false);
    expect(getLastRun("foreground")?.coldLoadMs).toEqual(expect.any(Number));

    await generate([{ role: "user", content: "again" }], { purpose: "foreground" });
    expect(getLastRun("foreground")?.reusedSession).toBe(true);
    // The load happened once; a warm turn must not re-report its cost.
    expect(getLastRun("foreground")?.coldLoadMs).toBeUndefined();
  });

  it("names the model from its registry row, not from the filename", async () => {
    await turnOn("llama_cpp");
    expect(getLastRun("foreground")?.modelName).toBe("Qwen3 4B Instruct (2507)");
  });

  // Validation, the legacy migration and the dev benchmark load by path alone.
  // A name taken from the file is still a fact about the file; a display name
  // guessed from it would not be.
  it("falls back to the filename when the caller had no registry row", async () => {
    await loadModel("/files/models/mystery-model-Q4_K_M.gguf", {
      contextSize: 4096,
    });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });

    const run = getLastRun("foreground");
    expect(run?.modelName).toBe("mystery-model-Q4_K_M.gguf");
    expect(run?.artifactLabel).toBe("GGUF");
  });

  it("reports max_tokens when the runtime stopped at the limit", async () => {
    mockLlamaContext.completion.mockResolvedValueOnce({
      text: "Providence and",
      content: "Providence and",
      tokens_predicted: 4,
      tokens_evaluated: 42,
      timings: {
        prompt_ms: 100,
        predicted_ms: 400,
        predicted_per_second: 7.5,
        prompt_per_second: 420,
        cache_n: 0,
      },
      stopped_limit: 1,
      stopped_eos: false,
      stopped_word: "",
      stopping_word: "",
    });
    await turnOn("llama_cpp");

    expect(getLastRun("foreground")?.stopReason).toBe("max_tokens");
  });
});
