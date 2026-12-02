// The assistant's output limit, from the stored setting to each lane's native argument, and what
// the run record says about it (lib/llm/output-limit.ts).
//
// Build 1206: an assistant answer about Florida ended at 320 generated tokens with stop reason
// "length" on Qwen3 4B / GenieX QAIRT. The 320 was the orchestrator's fixed ASSIST_MAX_TOKENS.
// What these cases hold:
//
//   • the requested limit reaches every lane (llama.rn n_predict, both GenieX bridges' maxTokens);
//   • it is clamped only by the LOADED model's context capacity, and the record says so;
//   • requested and effective are recorded on the run and copied to the message metadata;
//   • a caller that sets no limit gets no recorded limit (the lane default is not restated);
//   • a length stop is recognised and announced; other stops are not.

const mockInitLlama = jest.fn(async () => mockLlamaContext);
const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    mockConfig[key] = value;
  }),
}));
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
  })),
  release: jest.fn(async () => {}),
  stopCompletion: jest.fn(async () => {}),
};
jest.mock("llama.rn", () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...(args as [])),
  loadLlamaModelInfo: jest.fn(),
}));

const npuResult = {
  text: "Providence.",
  generatedTokens: 3,
  promptTokens: 42,
  decodeSpeed: 31.4,
  prefillSpeed: 520,
  ttftMs: 180,
  stopReason: "eos",
};
const mockNpuGenerate = jest.fn(async () => npuResult);
const mockNpuLoad = jest.fn(async () => ({
  version: "0.6.1",
  computeUnit: "npu",
  runtimeId: "qairt",
  soc: "SM8850",
  manifestRuntimeId: "qairt",
}));
const mockNpuLoadLlamaCpp = jest.fn(async (config?: { computeUnit?: string }) => ({
  version: "0.6.1",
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
    version: "0.6.1",
    computeUnit: "npu",
    soc: "SM8850",
  })),
  npuLoad: (...args: unknown[]) => mockNpuLoad(...(args as [])),
  npuLoadLlamaCpp: (...args: unknown[]) =>
    mockNpuLoadLlamaCpp(...(args as [{ computeUnit?: string }])),
  npuGenerate: (...args: unknown[]) => mockNpuGenerate(...(args as [])),
  npuUnload: jest.fn(async () =>
    (require("./teardown-fixtures") as typeof import("./teardown-fixtures")).releasedTeardown()),
  npuResetSession: jest.fn(async () => {}),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

import { loadModel, generate, unloadModel } from "../llm-engine";
import { backendModelRef, setDeviceSoc, genieXLlamaCpp } from "../backends/registry";
import { getLastRun, clearLastRun } from "../run-record";

const cpuGguf = () =>
  backendModelRef({
    filePath: "/files/models/Qwen3-1.7B-Q4_K_M.gguf",
    artifact: "gguf",
    contextSize: 4096,
    displayName: "Qwen3 1.7B",
    quant: "Q4_K_M",
    id: "row-cpu",
  });

const genieXGguf = () =>
  backendModelRef({
    filePath: "/files/geniex/models/qwen3/Qwen3-1.7B-Q4_0.gguf",
    artifact: "gguf",
    backend: "geniex_llama_cpp",
    contextSize: 4096,
    displayName: "Qwen3 1.7B (GenieX)",
    quant: "Q4_0",
    runtimeModelName: "local/qwen3-1.7b-q4_0",
    id: "row-geniex",
  });

const bundle = () =>
  backendModelRef({
    filePath: "/files/geniex/models/qwen3/model",
    artifact: "qairt_context",
    contextSize: 4096,
    displayName: "Qwen3 1.7B (NPU)",
    targetSoc: "SM8850",
    quant: "w4a16",
    runtimeModelName: "ai-hub-models/Qwen3-1.7B",
    tokenizerPath: "/files/geniex/models/qwen3/tokenizer.json",
    id: "row-qairt",
  });

/** The options the last llama.rn completion was given. */
const lastCompletionParams = (): Record<string, unknown> =>
  (mockLlamaContext.completion.mock.calls.at(-1) as unknown as [
    Record<string, unknown>,
  ])[0];

/** The options the last GenieX bridge call was given. */
const lastBridgeOptions = (): Record<string, unknown> =>
  (mockNpuGenerate.mock.calls.at(-1) as unknown as [
    unknown,
    Record<string, unknown>,
  ])[1];

beforeEach(async () => {
  for (const key of Object.keys(mockConfig)) delete mockConfig[key];
  setDeviceSoc("SM8850");
  await unloadModel();
  genieXLlamaCpp().setComputeUnit("hybrid");
  clearLastRun();
  jest.clearAllMocks();
  mockNpuGenerate.mockResolvedValue(npuResult);
});


import {
  advisoryAssistLimit,
  estimatedDecodeSeconds,
  isLengthStop,
  parseAssistOutputLimit,
  resolveOutputLimit,
  DEFAULT_ASSIST_OUTPUT_TOKENS,
  ASSIST_OUTPUT_LIMIT_CHOICES,
} from "../output-limit";
import { generationMetadataFromRun, generationMetadataRows, lengthLimitNotice } from "../generation-metadata";

describe("the stored preference", () => {
  it("defaults to 320, the value the fixed constant had", () => {
    expect(DEFAULT_ASSIST_OUTPUT_TOKENS).toBe(320);
    expect(ASSIST_OUTPUT_LIMIT_CHOICES).toContain(320);
    expect(parseAssistOutputLimit(null)).toBe(320);
    expect(parseAssistOutputLimit(undefined)).toBe(320);
    expect(parseAssistOutputLimit("")).toBe(320);
  });

  it("accepts shorter and longer values, and refuses corrupt or out-of-range ones", () => {
    expect(parseAssistOutputLimit("128")).toBe(128);
    expect(parseAssistOutputLimit("2048")).toBe(2048);
    for (const bad of ["false", "-5", "0", "3.5", "1e3", "99999", "abc", "15"]) {
      expect(parseAssistOutputLimit(bad)).toBe(320);
    }
  });
});

describe("requested versus effective", () => {
  it("is the request when it fits the context", () => {
    expect(resolveOutputLimit(320, 4096)).toEqual({ requested: 320, effective: 320 });
  });
  it("is capped by context capacity, and says so", () => {
    expect(resolveOutputLimit(8192, 4096)).toEqual({ requested: 8192, effective: 4096, clampedBy: "context_capacity" });
  });
  it("an unknown capacity clamps nothing", () => {
    expect(resolveOutputLimit(2048, undefined)).toEqual({ requested: 2048, effective: 2048 });
    expect(resolveOutputLimit(2048, 0)).toEqual({ requested: 2048, effective: 2048 });
    expect(resolveOutputLimit(2048, Number.NaN)).toEqual({ requested: 2048, effective: 2048 });
  });
});

describe("the limit reaches the lane", () => {
  it("QAIRT: the bridge is sent the effective limit, and the run records both", async () => {
    const ref = bundle();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "tell me about Florida" }], {
      purpose: "foreground", conversationId: "c1", maxTokens: 1024,
    });
    expect(lastBridgeOptions().maxTokens).toBe(1024);
    expect(getLastRun("foreground")?.outputLimit).toEqual({ requested: 1024, effective: 1024 });
  });

  it("GenieX llama.cpp: same", async () => {
    const ref = genieXGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground", conversationId: "c1", maxTokens: 512 });
    expect(lastBridgeOptions().maxTokens).toBe(512);
    expect(getLastRun("foreground")?.outputLimit).toEqual({ requested: 512, effective: 512 });
  });

  it("llama.rn: n_predict is the effective limit", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground", maxTokens: 768 });
    expect(lastCompletionParams().n_predict).toBe(768);
    expect(getLastRun("foreground")?.outputLimit).toEqual({ requested: 768, effective: 768 });
  });

  it("a request above the loaded context is capped at it on every lane, never sent as asked", async () => {
    const ref = bundle();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground", conversationId: "c1", maxTokens: 8192 });
    expect(lastBridgeOptions().maxTokens).toBe(4096);
    expect(getLastRun("foreground")?.outputLimit).toEqual({ requested: 8192, effective: 4096, clampedBy: "context_capacity" });

    const cpu = cpuGguf();
    await loadModel(cpu.filePath, { backendModel: cpu, contextSize: 2048 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground", maxTokens: 8192 });
    expect(lastCompletionParams().n_predict).toBe(2048);
  });

  it("a caller that sets no limit gets no recorded limit; the lane's own default is not restated", async () => {
    const ref = bundle();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground", conversationId: "c1" });
    expect(lastBridgeOptions().maxTokens).toBeUndefined();
    expect(getLastRun("foreground")?.outputLimit).toBeUndefined();
  });
});

describe("a reply cut off by the limit", () => {
  const flRun = () => ({
    purpose: "foreground" as const, at: 1, backend: "qualcomm_npu" as const, backendLabel: "Qualcomm GenieX / QAIRT",
    computeLabel: "Hexagon HTP / NPU", modelName: "Qwen3 4B Instruct 2507", artifactLabel: "w4a16 context bundle",
    promptTokens: 1743, generatedTokens: 320, contextSize: 4096, stopReason: "length",
    outputLimit: { requested: 320, effective: 320 },
  });

  it("recognises both runtimes' length stop reasons, and nothing else", () => {
    expect(isLengthStop("length")).toBe(true);
    expect(isLengthStop("max_tokens")).toBe(true);
    for (const r of [undefined, "", "eos", "stop", "stopped", "user", "n/a"]) expect(isLengthStop(r)).toBe(false);
  });

  it("the message metadata keeps requested and effective, and the notice names the limit (build 1206's case)", () => {
    const meta = generationMetadataFromRun(flRun() as never);
    expect(meta.outputLimit).toEqual({ requested: 320, effective: 320 });
    expect(lengthLimitNotice(meta)).toBe("Cut off · reached the 320-token output limit");
    expect(lengthLimitNotice(meta, "it")).toBe("Troncata · raggiunto il limite di 320 token di output");
    expect(generationMetadataRows(meta)).toContainEqual({ label: "Output limit", value: "320 tokens" });
  });

  it("a capped limit is shown as such", () => {
    const meta = generationMetadataFromRun({ ...flRun(), outputLimit: { requested: 8192, effective: 4096, clampedBy: "context_capacity" } } as never);
    expect(generationMetadataRows(meta)).toContainEqual({
      label: "Output limit", value: "4096 tokens (requested 8192; capped by context capacity)",
    });
  });

  it("a length stop short of the limit (the context filled) is announced without a guessed number", () => {
    const meta = generationMetadataFromRun({ ...flRun(), generatedTokens: 200, outputLimit: { requested: 1024, effective: 1024 } } as never);
    expect(lengthLimitNotice(meta)).toBe("Cut off · reached a generation length limit");
  });

  it("a finished answer has no notice", () => {
    const meta = generationMetadataFromRun({ ...flRun(), stopReason: "eos", generatedTokens: 90 } as never);
    expect(lengthLimitNotice(meta)).toBeNull();
  });
});

describe("advisory recommendation", () => {
  it("comes only from a measured decode speed, and is never enforced", () => {
    expect(advisoryAssistLimit(undefined)).toBeNull();
    expect(advisoryAssistLimit(0)).toBeNull();
    // 18.7 tok/s (build 1206) × 30 s ≈ 561 → the largest offered choice under it.
    expect(advisoryAssistLimit(18.7)).toBe(512);
    expect(advisoryAssistLimit(1)).toBe(ASSIST_OUTPUT_LIMIT_CHOICES[0]);
    expect(estimatedDecodeSeconds(320, 18.7)).toBeCloseTo(17.1, 1);
    expect(estimatedDecodeSeconds(320, undefined)).toBeNull();
  });
});
