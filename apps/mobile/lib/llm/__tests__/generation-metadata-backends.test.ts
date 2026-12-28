// Where a message's metadata comes from, and why that source is race-safe.
//
// The tempting source is `getLastRun("foreground")` right after the generation
// returns. It is wrong, and not subtly: that slot is a single mutable global
// shared by every backend, and the window between "generate resolved" and "the
// assistant message is written to SQLite" contains an `await` on a database
// write. A second foreground turn, or a background extraction on a purpose the
// reader did not consider, can file its own record inside that window — and the
// message would then be stamped with a model that did not produce it. Exactly
// the class of bug that produced "GenieX reports 1 generated token for a
// 42-character answer" (see [RunPurpose] in run-record).
//
// So the record travels BY VALUE: `recordRun` returns what it stored, each
// backend puts it on its `BackendGenerateResult`, and `llm-engine.generate`
// forwards it as `CompletionResult.run`. A value cannot be overwritten. These
// tests drive the three real lanes through the real engine and assert that
//
//   • every lane hands back a record for its own generation;
//   • the record names the lane that actually ran it, with that lane's own
//     measurements and nobody else's;
//   • a metric a runtime does not report is absent rather than zero;
//   • later runs — another turn, a background extraction — change nothing
//     about a record already handed out.
//
// Mock shapes mirror run-record-canonical.test.ts, which drives the same three
// lanes. Jest module mocks are per-file, so the setup is repeated, not shared.

const mockLlamaContext = {
  completion: jest.fn(async () => ({
    text: "Providence.",
    content: "Providence.",
    tokens_predicted: 25,
    tokens_evaluated: 1629,
    timings: {
      prompt_ms: 3870,
      predicted_ms: 2700,
      predicted_per_second: 9.2,
      prompt_per_second: 421,
      cache_n: 1580,
    },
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
}));

const mockNpuLoad = jest.fn(async () => ({
  version: "0.4.0",
  computeUnit: "npu",
  runtimeId: "qairt",
  soc: "SM8850",
  manifestRuntimeId: "qairt",
}));
// What the GenieX bridge actually reports: TTFT and a prefill RATE, a decode
// rate, token counts and a stop reason — and NO prompt-eval wall time, which
// is the absence the "nothing is invented" claim turns on.
const mockNpuGenerate = jest.fn(async () => ({
  text: "Providence.",
  generatedTokens: 18,
  promptTokens: 142,
  decodeSpeed: 13.9,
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

// The persisted per-model GenieX compute preference.
//
// Mocked because `loadModel` hydrates it for any row that carries an `id`, and
// the GenieX ref below carries one (the test asserts `meta.modelId`). The real
// module reaches `lib/storage/database` → `expo-sqlite`, which does not resolve
// under Jest — so this suite failed at the GenieX case with "Cannot find module
// 'expo-asset'" from the moment per-model compute selection landed, and the one
// assertion that this lane's metadata is never QAIRT's went unasserted for 17
// commits. `null` is what the real reader returns for a model with no stored
// preference, which leaves the backend's own pending unit (`hybrid`) standing —
// the state `beforeEach` sets up and the case asserts.
jest.mock("../../models/geniex-compute", () => ({
  chosenGenieXUnit: jest.fn(async () => null),
  saveGenieXModelComputeUnit: jest.fn(),
  genieXModelComputeKey: (id: string) => `geniex_compute_unit:${id}`,
}));

import { loadModel, generate, unloadModel } from "../llm-engine";
import { backendModelRef, setDeviceSoc, genieXLlamaCpp } from "../backends/registry";
import { clearLastRun, getLastRun, recordRun } from "../run-record";
import { generationMetadataFromRun } from "../generation-metadata";

const qairtBundle = () =>
  backendModelRef({
    id: "row-gemma",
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

const cpuGguf = () =>
  backendModelRef({
    id: "row-qwen",
    filePath: "/files/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    artifact: "gguf",
    contextSize: 4096,
    displayName: "Qwen3 4B Instruct (2507)",
    quant: "Q4_K_M",
  });

const genieXGguf = () =>
  backendModelRef({
    id: "row-qwen-geniex",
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

async function loadLane(lane: Lane) {
  const ref = refFor[lane]();
  await loadModel(ref.filePath, { backendModel: ref, contextSize: ref.contextSize });
}

/** Load a lane and take one turn, returning the completion (record included). */
async function turnOn(lane: Lane, purpose: "foreground" | "extraction" = "foreground") {
  await loadLane(lane);
  return generate([{ role: "user", content: "hi" }], { purpose });
}

beforeEach(async () => {
  jest.clearAllMocks();
  clearLastRun();
  setDeviceSoc("SM8850");
  await unloadModel();
  genieXLlamaCpp().setComputeUnit("hybrid");
  jest.clearAllMocks();
});

describe("every lane hands its own record back with the completion", () => {
  it("llama.cpp / CPU: the CPU's own measurements, including KV reuse", async () => {
    const result = await turnOn("llama_cpp");
    const meta = generationMetadataFromRun(result.run!);

    expect(meta.backend).toBe("llama_cpp");
    expect(meta.backendLabel).toBe("llama.cpp");
    expect(meta.computeLabel).toBe("CPU");
    expect(meta.modelName).toBe("Qwen3 4B Instruct (2507)");
    expect(meta.modelId).toBe("row-qwen");
    expect(meta.artifactLabel).toBe("GGUF Q4_K_M");
    expect(meta.promptTokens).toBe(1629);
    expect(meta.generatedTokens).toBe(25);
    expect(meta.decodeTokensPerSecond).toBe(9.2);
    expect(meta.prefillMs).toBe(3870);
    expect(meta.prefillTokensPerSecond).toBe(421);
    expect(meta.cachedPromptTokens).toBe(1580);
    expect(meta.stopReason).toBe("eos");
    expect(meta.contextSize).toBe(4096);
    expect(meta.historyTrimmed).toBe(false);
    expect(typeof meta.totalMs).toBe("number");

    // llama.cpp does not report a TTFT in this shape. Absent, not derived
    // from the prompt time, and certainly not 0.
    expect("ttftMs" in meta).toBe(false);
  });

  it("QAIRT / NPU: TTFT and a prefill rate, and no prompt-eval wall time at all", async () => {
    const result = await turnOn("qualcomm_npu");
    const meta = generationMetadataFromRun(result.run!);

    expect(meta.backend).toBe("qualcomm_npu");
    expect(meta.backendLabel).toBe("Qualcomm GenieX / QAIRT");
    expect(meta.computeLabel).toBe("Hexagon HTP / NPU");
    expect(meta.modelName).toBe("Gemma 3n E4B it");
    expect(meta.modelId).toBe("row-gemma");
    expect(meta.artifactLabel).toBe("w4a16 context bundle");
    expect(meta.soc).toBe("SM8850");
    expect(meta.runtimeVersion).toBe("0.4.0");
    expect(meta.ttftMs).toBe(180);
    expect(meta.prefillTokensPerSecond).toBe(520);
    expect(meta.decodeTokensPerSecond).toBe(13.9);
    expect(meta.promptTokens).toBe(142);
    expect(meta.generatedTokens).toBe(18);
    expect(meta.historyTrimmed).toBe(false);

    // The two things this lane genuinely cannot say.
    expect("prefillMs" in meta).toBe(false);
    expect("cachedPromptTokens" in meta).toBe(false);
  });

  it("GenieX llama.cpp: its own labels, never the QAIRT ones", async () => {
    const result = await turnOn("geniex_llama_cpp");
    const meta = generationMetadataFromRun(result.run!);

    expect(meta.backend).toBe("geniex_llama_cpp");
    expect(meta.backendLabel).toBe("Qualcomm GenieX / llama.cpp");
    // Hybrid is HTP *and* CPU, and this lane says so rather than claiming NPU.
    expect(meta.computeLabel).toBe("Hexagon HTP + CPU (hybrid)");
    expect(meta.modelName).toBe("Qwen3 4B (GenieX)");
    expect(meta.modelId).toBe("row-qwen-geniex");
    expect(meta.artifactLabel).toBe("GGUF Q4_0");
    expect(meta.ttftMs).toBe(180);
    expect(meta.contextSize).toBe(4096);
    expect("prefillMs" in meta).toBe(false);
    expect("cachedPromptTokens" in meta).toBe(false);
  });

  it("a runtime that reports no metrics produces a record of absences, not of zeros", async () => {
    mockNpuGenerate.mockResolvedValueOnce({
      text: "Providence.",
    } as unknown as Awaited<ReturnType<typeof mockNpuGenerate>>);

    const result = await turnOn("qualcomm_npu");
    const meta = generationMetadataFromRun(result.run!);

    // Identity is still known — this backend ran it, on this model.
    expect(meta.computeLabel).toBe("Hexagon HTP / NPU");
    expect(meta.modelName).toBe("Gemma 3n E4B it");
    for (const key of [
      "ttftMs",
      "promptTokens",
      "generatedTokens",
      "decodeTokensPerSecond",
      "prefillTokensPerSecond",
      "stopReason",
    ]) {
      expect(key in meta).toBe(false);
    }
  });
});

describe("the record is a value, so nothing later can change it", () => {
  it("a rapid second foreground turn does not touch the first turn's record", async () => {
    const first = await turnOn("qualcomm_npu");
    const firstMeta = generationMetadataFromRun(first.run!);

    // The exact sequence the global slot cannot survive: the next turn starts,
    // on a different runtime, before anything has finished writing the first.
    const second = await turnOn("llama_cpp");

    expect(second.run!.backend).toBe("llama_cpp");
    expect(getLastRun("foreground")!.backend).toBe("llama_cpp");

    // The first turn's record, and the metadata copied from it, are unmoved.
    expect(first.run!.backend).toBe("qualcomm_npu");
    expect(firstMeta.backendLabel).toBe("Qualcomm GenieX / QAIRT");
    expect(firstMeta.modelName).toBe("Gemma 3n E4B it");
    expect(firstMeta.decodeTokensPerSecond).toBe(13.9);
  });

  it("a background extraction afterwards does not touch it either", async () => {
    const turn = await turnOn("llama_cpp");
    const meta = generationMetadataFromRun(turn.run!);

    // An extraction is a full second generation through the same engine.
    await turnOn("qualcomm_npu", "extraction");

    expect(getLastRun("extraction")!.backend).toBe("qualcomm_npu");
    expect(meta.backend).toBe("llama_cpp");
    expect(meta.modelName).toBe("Qwen3 4B Instruct (2507)");
    expect(meta.generatedTokens).toBe(25);
  });

  it("unloading the model — which clears the global slots — leaves it intact", async () => {
    const turn = await turnOn("qualcomm_npu");
    const meta = generationMetadataFromRun(turn.run!);

    await unloadModel();
    clearLastRun();

    expect(getLastRun("foreground")).toBeNull();
    expect(meta.modelName).toBe("Gemma 3n E4B it");
    expect(meta.computeLabel).toBe("Hexagon HTP / NPU");
  });

  it("would have been wrong the other way: the global slot really does move", async () => {
    // The counter-example, kept explicit so the reason for the design is
    // visible in the suite rather than only in a comment. This is what a
    // `getLastRun()` read after the fact would have returned.
    await turnOn("qualcomm_npu");
    const asIfReadLater = getLastRun("foreground")!;
    expect(asIfReadLater.backend).toBe("qualcomm_npu");

    await turnOn("llama_cpp");
    expect(getLastRun("foreground")!.backend).toBe("llama_cpp");
    expect(getLastRun("foreground")).not.toBe(asIfReadLater);
  });
});

describe("recordRun hands back exactly what it stored", () => {
  it("returns the stamped record, and it is the same object the slot holds", () => {
    clearLastRun();
    const returned = recordRun({
      purpose: "foreground",
      backend: "llama_cpp",
      backendLabel: "llama.cpp",
      computeLabel: "CPU",
      modelName: "Qwen",
      artifactLabel: "GGUF",
    });

    expect(typeof returned.at).toBe("number");
    expect(getLastRun("foreground")).toBe(returned);
  });

  it("respects a caller-supplied timestamp rather than restamping it", () => {
    const returned = recordRun({
      purpose: "benchmark",
      at: 12345,
      backend: "llama_cpp",
      backendLabel: "llama.cpp",
      computeLabel: "CPU",
      modelName: "Qwen",
      artifactLabel: "GGUF",
    });
    expect(returned.at).toBe(12345);
  });
});
