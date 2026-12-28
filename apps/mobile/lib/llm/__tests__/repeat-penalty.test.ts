// The repeat penalty, from the engine default to each lane's native argument.
//
// `docs/BUGS.md` #53: the build's only intra-generation loop control was set in
// `DEFAULT_GENERATE` and applied in exactly one place — llama.rn's own
// `completion` call — so the two lanes a loop had actually been observed on
// (QAIRT, and the GenieX llama.cpp lane beside it) decoded with the penalty at
// the plugin default of 1.0, which is off.
//
// GenieX 0.6.1's `SamplerConfig.repetitionPenalty` is the one knob that carries
// it to both, so what these cases hold is the WIRING and its limits:
//
//   • The default reaches all three lanes without a caller asking.
//   • A caller's own value is not overridden on any lane.
//   • The GenieX bridge is sent the SDK's field name, and GenieX's own
//     zero-sentinel is never the thing LODNARB sends.
//   • The prompt-too-long retry carries the same sampler as the first attempt.
//   • llama.rn is unchanged, `penalty_last_n` included.
//   • Nothing pretends a GenieX lane has a penalty window. There is no
//     argument for one in the SDK, so no key is sent and none is reported.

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

import {
  loadModel,
  generate,
  unloadModel,
  DEFAULT_PENALTY_REPEAT,
  DEFAULT_PENALTY_LAST_N,
  loadedSession,
} from "../llm-engine";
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

describe("the engine's anti-loop default", () => {
  it("is 1.1 over llama.rn's last 256 tokens, unchanged", () => {
    // Pinned because the point of this change is parity with these numbers,
    // not a new choice of them. A deliberate retune moves this assertion.
    expect(DEFAULT_PENALTY_REPEAT).toBe(1.1);
    expect(DEFAULT_PENALTY_LAST_N).toBe(256);
  });

  it("reaches llama.rn with its window, as it always did", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    expect(lastCompletionParams().penalty_repeat).toBe(1.1);
    expect(lastCompletionParams().penalty_last_n).toBe(256);
  });

  it("reaches the QAIRT lane, which it previously did not", async () => {
    const ref = bundle();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], {
      purpose: "foreground",
      conversationId: "c1",
    });
    expect(lastBridgeOptions().repetitionPenalty).toBe(1.1);
  });

  it("reaches the GenieX llama.cpp lane, which it previously did not", async () => {
    const ref = genieXGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], {
      purpose: "foreground",
      conversationId: "c1",
    });
    expect(lastBridgeOptions().repetitionPenalty).toBe(1.1);
  });
});

describe("a caller's own value", () => {
  it("is not overridden on llama.rn", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], {
      purpose: "foreground",
      penaltyRepeat: 1.35,
    });
    expect(lastCompletionParams().penalty_repeat).toBe(1.35);
  });

  it("is not overridden on either GenieX lane", async () => {
    for (const ref of [bundle(), genieXGguf()]) {
      await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
      await generate([{ role: "user", content: "hi" }], {
        purpose: "foreground",
        conversationId: "c1",
        penaltyRepeat: 1.35,
      });
      expect(lastBridgeOptions().repetitionPenalty).toBe(1.35);
      await unloadModel();
    }
  });

  // 1.0 is llama.cpp's "penalty off", and it is a value a caller may legitimately
  // mean. It must survive as 1.0 rather than being treated as "unset" and
  // replaced by the default — the engine's `??` only fills `undefined`.
  it("includes an explicit 1.0, which means OFF and not 'unset'", async () => {
    const ref = genieXGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], {
      purpose: "foreground",
      conversationId: "c1",
      penaltyRepeat: 1.0,
    });
    expect(lastBridgeOptions().repetitionPenalty).toBe(1.0);
  });
});

describe("what the GenieX bridge is NOT sent", () => {
  // `geniex_SamplerConfig` has no last-N field on either plugin: the llama.cpp
  // plugin's `build_sampling_params` never assigns `penalty_last_n`, and the
  // QAIRT plugin reads it from the context bundle only. A key here would be a
  // value that goes nowhere and reads as support.
  it("has no penalty-window key, on either lane, ever", async () => {
    for (const ref of [bundle(), genieXGguf()]) {
      await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
      await generate([{ role: "user", content: "hi" }], {
        purpose: "foreground",
        conversationId: "c1",
        penaltyLastN: 512,
      });
      const options = lastBridgeOptions();
      expect("penaltyLastN" in options).toBe(false);
      expect("penalty_last_n" in options).toBe(false);
      await unloadModel();
    }
  });

  // QAIRT's `generate` REFUSES a non-empty stop list with
  // GENIEX_ERROR_COMMON_PARAM_NOT_SUPPORTED, so a stop sequence there is not a
  // degraded feature but a failed generation. No lane is sent one today.
  it("has no stop-sequence key, even when the caller supplied some", async () => {
    for (const ref of [bundle(), genieXGguf()]) {
      await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
      await generate([{ role: "user", content: "hi" }], {
        purpose: "foreground",
        conversationId: "c1",
        stopSequences: ["</tool_call>"],
      });
      const options = lastBridgeOptions();
      expect("stopSequences" in options).toBe(false);
      expect("stop" in options).toBe(false);
      expect("stopWords" in options).toBe(false);
      await unloadModel();
    }
  });
});

describe("llama.rn's own behaviour", () => {
  // The whole point of defaulting only `penaltyRepeat` on the backend branch
  // rather than hoisting DEFAULT_GENERATE above it: these two would otherwise
  // start arriving at the GenieX bridge as 4096 / 0.7, which is a different
  // change from this one.
  it("still sends no stop list when nobody asked for one", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    expect(lastCompletionParams().stop).toBeUndefined();
  });

  it("still sends the full default bag, which the GenieX lanes do not get", async () => {
    const cpu = cpuGguf();
    await loadModel(cpu.filePath, { backendModel: cpu, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    expect(lastCompletionParams().n_predict).toBe(4096);
    expect(lastCompletionParams().temperature).toBe(0.7);
    expect(lastCompletionParams().top_p).toBe(0.95);
    await unloadModel();

    const gx = genieXGguf();
    await loadModel(gx.filePath, { backendModel: gx, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], {
      purpose: "foreground",
      conversationId: "c1",
    });
    // Unset, so the bridge's own defaults stand — as before this change.
    expect(lastBridgeOptions().maxTokens).toBeUndefined();
    expect(lastBridgeOptions().temperature).toBeUndefined();
  });
});

describe("the QAIRT prompt-too-long retry", () => {
  it("retries with the same sampler as the first attempt", async () => {
    const ref = bundle();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    // The first call refuses the way the plugin does; the lane trims and tries
    // once more. The retry is the generation most likely to loop, so it is the
    // one that must not quietly lose the penalty.
    mockNpuGenerate
      .mockRejectedValueOnce(
        new Error("GENIEX_ERROR_LLM_GENERATION_PROMPT_TOO_LONG: input prompt too long"),
      )
      .mockResolvedValue(npuResult);
    await generate(
      [
        { role: "user", content: "a".repeat(400) },
        { role: "assistant", content: "b".repeat(400) },
        { role: "user", content: "hi" },
      ],
      { purpose: "foreground", conversationId: "c1" },
    );
    expect(mockNpuGenerate).toHaveBeenCalledTimes(2);
    for (const call of mockNpuGenerate.mock.calls) {
      const options = (call as unknown as [unknown, Record<string, unknown>])[1];
      expect(options.repetitionPenalty).toBe(1.1);
    }
  });
});

describe("what the run record reports", () => {
  it("names the sent penalty on llama.rn, with its window", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    const sampling = getLastRun("foreground")!.requestedSampling!;
    expect(sampling.penaltyRepeat).toBe(1.1);
    expect(sampling.penaltyLastN).toBe(256);
    expect(sampling.temperature).toBe(0.7);
    expect(sampling.stopSequenceCount).toBe(0);
  });

  it("names the sent penalty on QAIRT, and no window", async () => {
    const ref = bundle();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], {
      purpose: "foreground",
      conversationId: "c1",
    });
    const sampling = getLastRun("foreground")!.requestedSampling!;
    expect(sampling.penaltyRepeat).toBe(1.1);
    expect("penaltyLastN" in sampling).toBe(false);
    // LODNARB sent none, so the bridge's own 0.3 stood. Reporting 0.3 here would
    // be inventing a value LODNARB did not send.
    expect("temperature" in sampling).toBe(false);
  });

  it("names the sent penalty on the GenieX llama.cpp lane, and no window", async () => {
    const ref = genieXGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], {
      purpose: "foreground",
      conversationId: "c1",
      temperature: 0.4,
    });
    const sampling = getLastRun("foreground")!.requestedSampling!;
    expect(sampling.penaltyRepeat).toBe(1.1);
    expect(sampling.temperature).toBe(0.4);
    expect("penaltyLastN" in sampling).toBe(false);
  });

  it("reports what was SENT on the retry path too", async () => {
    const ref = bundle();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    mockNpuGenerate
      .mockRejectedValueOnce(
        new Error("GENIEX_ERROR_LLM_GENERATION_PROMPT_TOO_LONG: input prompt too long"),
      )
      .mockResolvedValue(npuResult);
    await generate(
      [
        { role: "user", content: "a".repeat(400) },
        { role: "user", content: "hi" },
      ],
      { purpose: "foreground", conversationId: "c1", penaltyRepeat: 1.2 },
    );
    expect(getLastRun("foreground")!.requestedSampling!.penaltyRepeat).toBe(1.2);
  });
});

// What the user can set for a chat (lib/llm/chat-sampling.ts), as each runtime is handed it.
describe("the user's sampling on the wire", () => {
  const chosen = { topP: 0.8, topK: 20, minP: 0.1, seed: 7, penaltyLastN: 64 };
  const run = async (ref: ReturnType<typeof cpuGguf>, sampling = {}) => {
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground", conversationId: "c1", ...sampling });
    return getLastRun("foreground")?.requestedSampling;
  };

  it("llama.rn gets all of it", async () => {
    expect(await run(cpuGguf(), chosen)).toMatchObject(chosen);
    expect(lastCompletionParams()).toMatchObject({ top_p: 0.8, top_k: 20, min_p: 0.1, seed: 7, penalty_last_n: 64 });
  });

  it("GenieX llama.cpp gets all but the window", async () => {
    const { penaltyLastN: _, ...taken } = chosen;
    expect(await run(genieXGguf(), chosen)).not.toHaveProperty("penaltyLastN");
    expect(lastBridgeOptions()).toMatchObject(taken);
    expect(lastBridgeOptions()).not.toHaveProperty("penaltyLastN");
  });

  it("QAIRT gets neither the window nor min-p, and the record does not claim it", async () => {
    const sent = await run(bundle(), chosen);
    expect(lastBridgeOptions()).toMatchObject({ topP: 0.8, topK: 20, seed: 7 });
    for (const missing of ["minP", "penaltyLastN"]) {
      expect(lastBridgeOptions()).not.toHaveProperty(missing);
      expect(sent).not.toHaveProperty(missing);
    }
  });

  it("nothing is sent when nothing is set", async () => {
    await run(cpuGguf());
    for (const key of ["top_k", "min_p", "seed"]) expect(lastCompletionParams()).not.toHaveProperty(key);
    await run(genieXGguf());
    for (const key of Object.keys(chosen)) expect(lastBridgeOptions()).not.toHaveProperty(key);
  });

  it("changing it loads nothing again", async () => {
    const ref = cpuGguf();
    await run(ref, chosen);
    const before = loadedSession()?.serial;
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground", conversationId: "c1", topK: 90 });
    expect(loadedSession()?.serial).toBe(before);
  });
});
