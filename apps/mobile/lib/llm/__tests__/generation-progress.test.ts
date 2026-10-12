// WHERE a generation is, inside one `generate()` call.
//
// The question build 1085 could not answer. A fallback run sat at stage
// `fallback-generate` with the engine owner reporting `generating`, no token
// ever arrived, the promise never settled, and nothing in the process could say
// whether the call was queued on the engine's mutex (a JS-side answer, which
// rules the native layer out) or dispatched to a lane that had not come back (a
// native answer). `lib/llm/generation-progress.ts` is that distinction; these
// cases hold it end to end, over the real engine and both token paths.

const mockInitLlama = jest.fn(async () => mockLlamaContext);
const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    mockConfig[key] = value;
  }),
}));
const completionResult = {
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
};
const mockLlamaContext = {
  completion: jest.fn(
    async (
      _params: unknown,
      onToken?: (data: { token: string }) => void,
    ) => {
      onToken?.({ token: "Provi" });
      onToken?.({ token: "dence." });
      return completionResult;
    },
  ),
  release: jest.fn(async () => {}),
  stopCompletion: jest.fn(async () => {}),
};
jest.mock("llama.rn", () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...(args as [])),
  loadLlamaModelInfo: jest.fn(),
}));
jest.mock("../../native/npu", () => ({
  isNpuBuild: jest.fn(() => false),
  isNpuRuntimeAvailable: jest.fn(() => false),
  npuUnavailableReason: jest.fn(() => "no bridge in this test build"),
  npuRuntimeInfo: jest.fn(() => null),
  npuLoad: jest.fn(),
  npuLoadLlamaCpp: jest.fn(),
  npuGenerate: jest.fn(),
  npuUnload: jest.fn(async () =>
    (require("./teardown-fixtures") as typeof import("./teardown-fixtures")).releasedTeardown()),
  npuResetSession: jest.fn(async () => {}),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

import { generate, loadModel, unloadModel } from "../llm-engine";
import { backendModelRef, setDeviceSoc } from "../backends/registry";
import { clearLastRun } from "../run-record";
import {
  __resetGenerationProgressForTests,
  beginGenerationProgress,
  currentGenerationProgress,
  describeGenerationProgress,
  noteGenerationPhase,
  noteGenerationToken,
} from "../generation-progress";

const cpuGguf = () =>
  backendModelRef({
    filePath: "/files/models/Qwen3-1.7B-Q4_K_M.gguf",
    artifact: "gguf",
    contextSize: 4096,
    displayName: "Qwen3 1.7B",
    quant: "Q4_K_M",
    id: "row-cpu",
  });

const settle = () => new Promise((r) => setImmediate(r));

beforeEach(async () => {
  for (const key of Object.keys(mockConfig)) delete mockConfig[key];
  setDeviceSoc("SM8850");
  await unloadModel();
  clearLastRun();
  jest.clearAllMocks();
  mockLlamaContext.completion.mockImplementation(
    async (_params: unknown, onToken?: (data: { token: string }) => void) => {
      onToken?.({ token: "Provi" });
      onToken?.({ token: "dence." });
      return completionResult;
    },
  );
  __resetGenerationProgressForTests();
});

describe("the cursor itself", () => {
  it("is null until something generates, which is not the same as idle", () => {
    expect(currentGenerationProgress()).toBeNull();
    expect(describeGenerationProgress(null)).toMatch(/no generation has run/);
  });

  it("opens in lock-wait, with no lane named", () => {
    beginGenerationProgress("foreground");
    const progress = currentGenerationProgress();
    expect(progress?.phase).toBe("lock-wait");
    // Null rather than a guess: the lane is read from the engine at dispatch,
    // and the loaded session can be replaced before the lock is granted.
    expect(progress?.backend).toBeNull();
    expect(progress?.tokens).toBe(0);
  });

  it("refuses a write from a generation the slot has moved past", () => {
    const first = beginGenerationProgress("foreground");
    const second = beginGenerationProgress("extraction");
    noteGenerationPhase(first, "settled");
    noteGenerationToken(first);
    const progress = currentGenerationProgress();
    expect(progress?.sequence).toBe(second);
    expect(progress?.phase).toBe("lock-wait");
    expect(progress?.purpose).toBe("extraction");
    expect(progress?.tokens).toBe(0);
  });

  it("keeps a settled cursor rather than clearing it", () => {
    const seq = beginGenerationProgress("foreground");
    noteGenerationPhase(seq, "settled");
    // "the last generation finished" and "nothing has ever generated" are
    // different facts, and only the second is null.
    expect(currentGenerationProgress()?.phase).toBe("settled");
  });

  it("does not let a later phase blank the lane the dispatch recorded", () => {
    const seq = beginGenerationProgress("foreground");
    noteGenerationPhase(seq, "lane-dispatch", "llama_cpp");
    noteGenerationPhase(seq, "settled");
    expect(currentGenerationProgress()?.backend).toBe("llama_cpp");
  });
});

describe("the engine writes it, and is the only writer", () => {
  it("advances through dispatch, streaming and settled on a real generation", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    __resetGenerationProgressForTests();
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" }, () => {});
    const progress = currentGenerationProgress();
    expect(progress?.phase).toBe("settled");
    expect(progress?.purpose).toBe("foreground");
    expect(progress?.backend).toBe("llama_cpp");
    // Both tokens the mocked lane emitted were counted, through the engine's
    // own single observer wrapper rather than per lane.
    expect(progress?.tokens).toBe(2);
  });

  it("counts no tokens for a caller that supplied no observer, and still settles", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    __resetGenerationProgressForTests();
    await generate([{ role: "user", content: "hi" }], { purpose: "extraction" });
    expect(currentGenerationProgress()?.phase).toBe("settled");
    expect(currentGenerationProgress()?.tokens).toBe(0);
  });

  /**
   * The strand, reproduced: a lane whose promise never settles.
   *
   * This is the case the device hit. What the cursor must say is that the lane
   * WAS entered — so the wait is the runtime's and not the engine mutex's —
   * which is exactly the sentence a stalled fallback run now quotes in its own
   * terminal detail.
   */
  it("stops at lane-dispatch when the lane never comes back", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    __resetGenerationProgressForTests();
    // Parked rather than never-resolving, and released at the end, because a
    // generation that truly never settles holds the engine's mutex for the
    // life of the process — which is the real consequence this case describes
    // and must not inflict on the rest of the suite.
    let release!: () => void;
    const parked = new Promise<typeof completionResult>((resolve) => {
      release = () => resolve(completionResult);
    });
    mockLlamaContext.completion.mockImplementation(() => parked);
    const run = generate(
      [{ role: "user", content: "hi" }],
      { purpose: "foreground" },
      () => {},
    );
    await settle();
    await settle();
    const progress = currentGenerationProgress();
    expect(progress?.phase).toBe("lane-dispatch");
    expect(progress?.backend).toBe("llama_cpp");
    expect(progress?.tokens).toBe(0);
    expect(describeGenerationProgress(progress)).toMatch(/lane-dispatch/);
    expect(describeGenerationProgress(progress)).toMatch(/no tokens observed/);
    release();
    await run;
    expect(currentGenerationProgress()?.phase).toBe("settled");
  });

  /**
   * The other half of the distinction, and the one that rules the native layer
   * out entirely: a call that cannot get the engine's mutex has not asked any
   * lane for anything.
   */
  it("stays in lock-wait while another engine operation holds the mutex", async () => {
    const ref = cpuGguf();
    await loadModel(ref.filePath, { backendModel: ref, contextSize: 4096 });
    let release!: () => void;
    const parked = new Promise<typeof completionResult>((resolve) => {
      release = () => resolve(completionResult);
    });
    mockLlamaContext.completion.mockImplementation(() => parked);
    const first = generate([{ role: "user", content: "first" }], { purpose: "foreground" });
    await settle();
    expect(currentGenerationProgress()?.phase).toBe("lane-dispatch");
    // A second call queues behind the first, which has not released.
    const second = generate([{ role: "user", content: "second" }], { purpose: "foreground" });
    await settle();
    await settle();
    const progress = currentGenerationProgress();
    expect(progress?.phase).toBe("lock-wait");
    // Nothing has been asked of any lane yet, which is what rules a native
    // wait out for this generation.
    expect(progress?.backend).toBeNull();
    expect(describeGenerationProgress(progress)).toMatch(/lock-wait/);
    release();
    await Promise.all([first, second]);
  });
});
