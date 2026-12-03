// The per-model thinking choice, from the stored value to the rendered prompt.
//
// The capability work before this decided what LODNARB may CLAIM about a model's
// reasoning channel and changed no generation at all. This is the half that
// does change one, so the cases here are about the path rather than the claim:
//
//   • OFF reaches the chat template as `enable_thinking: false`, which is the
//     branch a Qwen3 template renders as an empty `<think></think>` — the
//     model is never asked to reason, rather than reasoning and being hidden.
//   • ON reaches it as `true`. It matters that this is SENT rather than
//     omitted: llama.rn's own default for an absent value happens to be `true`
//     today, so leaving it out would work by coincidence and break silently
//     against a template whose default is off.
//   • "Model default" sends NOTHING, which is what every model does until
//     somebody chooses, and is why this change is invisible by default.
//   • The preference belongs to the LOADED model, never to the registry's
//     `is_active` row — those come apart, and reading the wrong one applies
//     one model's choice to another model's prompt.
//   • LODNARB's own suppression (assist, extraction) wins over all of it.

const mockInitLlama = jest.fn(async () => mockLlamaContext);
const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => { mockConfig[key] = value; }),
}));
const mockLlamaContext = {
  completion: jest.fn(async () => ({
    text: "Providence.",
    content: "Providence.",
    tokens_predicted: 3,
    tokens_evaluated: 42,
    timings: { prompt_ms: 100, predicted_ms: 400, predicted_per_second: 7.5, cache_n: 0 },
    stopped_limit: 0,
  })),
  release: jest.fn(async () => {}),
  stopCompletion: jest.fn(async () => {}),
};
jest.mock("llama.rn", () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...(args as [])),
  loadLlamaModelInfo: jest.fn(),
}));

const mockNpuGenerate = jest.fn(async () => ({
  text: "Providence.", generatedTokens: 3, promptTokens: 42,
  decodeSpeed: 31.4, prefillSpeed: 520, ttftMs: 180, stopReason: "eos",
}));
const mockNpuLoadLlamaCpp = jest.fn(async () => ({
  version: "0.4.0", computeUnit: "cpu", runtimeId: "llama_cpp", soc: "SM8850",
  manifestRuntimeId: "llama_cpp", contextSize: 4096,
  deviceSelection: { sawHtpDevice: false, scopedToThisLoad: true },
}));
jest.mock("../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuRuntimeInfo: jest.fn(() => ({ version: "0.4.0", computeUnit: "cpu", soc: "SM8850" })),
  npuLoad: jest.fn(),
  npuLoadLlamaCpp: (...args: unknown[]) => mockNpuLoadLlamaCpp(...(args as [])),
  npuGenerate: (...args: unknown[]) => mockNpuGenerate(...(args as [])),
  npuUnload: jest.fn(async () =>
    (require("./teardown-fixtures") as typeof import("./teardown-fixtures")).releasedTeardown()),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "cpu",
}));

const mockReadPreference = jest.fn(async () => null as "on" | "off" | null);
jest.mock("../../storage/thinking-preference-store", () => ({
  readThinkingPreference: (...args: unknown[]) => mockReadPreference(...(args as [])),
  writeThinkingPreference: jest.fn(),
}));

import { loadModel, generate, unloadModel, loadedSession } from "../llm-engine";
import { backendModelRef, setDeviceSoc } from "../backends/registry";
import { loadedModelThinkingPreference, turnThinkingMode } from "../thinking-mode";

const cpuGguf = () =>
  backendModelRef({
    filePath: "/files/models/Qwen3-1.7B-Q4_K_M.gguf",
    artifact: "gguf",
    contextSize: 4096,
    displayName: "Qwen3 1.7B",
    quant: "Q4_K_M",
    id: "row-1",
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
    id: "row-2",
  });

/** The options the last llama.rn completion was given. */
const lastCompletionParams = (): Record<string, unknown> =>
  (mockLlamaContext.completion.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0];

beforeEach(async () => {
  setDeviceSoc("SM8850");
  await unloadModel();
  jest.clearAllMocks();
  mockReadPreference.mockResolvedValue(null);
});

describe("what reaches llama.rn", () => {
  it("sends enable_thinking: false for OFF", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground", enableThinking: false });
    expect(lastCompletionParams().enable_thinking).toBe(false);
  });

  it("sends enable_thinking: true for ON", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground", enableThinking: true });
    expect(lastCompletionParams().enable_thinking).toBe(true);
  });

  it("sends no such key at all when nothing was chosen", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    expect("enable_thinking" in lastCompletionParams()).toBe(false);
  });
});

describe("what reaches the GenieX bridge", () => {
  it("forwards both booleans, and `undefined` as the SDK's own default", async () => {
    const ref = genieXGguf();
    for (const value of [false, true, undefined] as const) {
      await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
      await generate([{ role: "user", content: "hi" }], { purpose: "foreground", enableThinking: value });
      const options = (mockNpuGenerate.mock.calls.at(-1) as unknown as
        [unknown, { enableThinking?: boolean }])[1];
      expect(options.enableThinking).toBe(value);
      await unloadModel();
    }
  });
});

describe("whose preference it is", () => {
  it("asks for the LOADED model's row, not the active one", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    mockReadPreference.mockResolvedValue("off");
    expect(await loadedModelThinkingPreference()).toBe("off");
    expect(mockReadPreference).toHaveBeenCalledWith(loadedSession()!.modelId);
    expect(loadedSession()!.modelId).toBe("row-1");
  });

  it("is null when nothing is loaded, so no row is consulted", async () => {
    await unloadModel();
    jest.clearAllMocks();
    expect(await loadedModelThinkingPreference()).toBeNull();
    expect(mockReadPreference).not.toHaveBeenCalled();
  });

  it("is null when the row cannot be read, and the turn still runs", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    mockReadPreference.mockRejectedValue(new Error("database is locked"));
    expect(await turnThinkingMode({ suppressed: false })).toBeUndefined();
    await expect(generate([{ role: "user", content: "hi" }], { purpose: "foreground" }))
      .resolves.toBeDefined();
  });
});

describe("the whole turn decision", () => {
  it("turns the stored preference into the value the runtime is told", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    for (const [stored, expected] of [["on", true], ["off", false], [null, undefined]] as const) {
      mockReadPreference.mockResolvedValue(stored);
      expect(await turnThinkingMode({ suppressed: false })).toBe(expected);
    }
  });

  it("suppresses regardless of the preference, and without reading it", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    jest.clearAllMocks();
    mockReadPreference.mockResolvedValue("on");
    expect(await turnThinkingMode({ suppressed: true })).toBe(false);
    // A suppressed surface does not even ask: the answer cannot change it, and
    // a spoken turn should not wait on a database read to stay silent.
    expect(mockReadPreference).not.toHaveBeenCalled();
  });
});
