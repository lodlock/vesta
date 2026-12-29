// The BigMoE lane through the engine: one model at a time, and a switch in both directions.

const mockLlamaContext = {
  completion: jest.fn(async () => ({ text: "Hi", content: "Hi", tokens_predicted: 1, tokens_evaluated: 4, timings: {} })),
  release: jest.fn(async () => {}),
  stopCompletion: jest.fn(async () => {}),
};
const mockInitLlama = jest.fn(async () => mockLlamaContext);
// These are about the CPU; the choice itself is in gpu-start.test.ts.
jest.mock("../../storage/database", () => ({ getConfig: async () => null, setConfig: async () => {} }));
jest.mock("../../compute/current", () => ({ currentLlamaCompute: async () => "cpu" }));
jest.mock("llama.rn", () => ({ initLlama: () => mockInitLlama(), loadLlamaModelInfo: jest.fn() }));

const mockAsk = jest.fn();
const mockOrder: string[] = [];
let mockFree = (): number | null => 7e9;
let mockSaved: "npu_reads" | "cpu_only" | null = null;
jest.mock("../backends/bigmoe-instance", () => {
  const { BigMoeBackend } = require("../backends/bigmoe-backend");
  const { FakeEngine, nodeFetch } = require("../../bigmoe/__tests__/fixtures/fake-engine");
  const { computeOffers } = require("../../bigmoe/compute");
  const mockEngine = new FakeEngine();
  return {
    mockEngine,
    bigMoeBackend: new BigMoeBackend({
      native: () => mockEngine, fetch: nodeFetch, offers: computeOffers,
      savedCompute: async () => ({ compute: mockSaved, automatic: false }), npuCheck: { load: async () => null, save: async () => {} }, savedShape: async () => null, npuWaitSeconds: async () => 120, keepApps: async () => false, ask: (q: unknown) => mockAsk(q),
      releaseOthers: async () => { mockOrder.push("others"); }, freeBytes: async () => mockFree(), modelBytes: async () => 20e9,
      worked: { start: async () => {}, speed: async () => {}, weights: async () => {} }, sayLittle: (...a: unknown[]) => mockAsk(...a),
      prepareContext: async () => {}, totalBytes: async () => null, chatBytes: async () => 0, askOther: () => {},
      marked: (_m: unknown, _c: unknown, run: () => Promise<void>) => run(),
      contextExtra: async () => 0, contextSize: async (m: { contextSize: number }) => m.contextSize,
    }),
  };
});

import {
  generate, isLoaded, loadedBackendId, loadedSession, loadModel, resetConversationSession, sessionMatches, unloadModel,
} from "../llm-engine";
import { backendModelRef, setDeviceSoc } from "../backends/registry";
import type { FakeEngine } from "../../bigmoe/__tests__/fixtures/fake-engine";

const engine = (jest.requireMock("../backends/bigmoe-instance") as { mockEngine: FakeEngine }).mockEngine;
const PATH = "file:///data/models/expert.gguf";
const ref = (id: string, backend: "bigmoe" | "llama_cpp") => backendModelRef({
  id, filePath: PATH, artifact: "gguf", backend, contextSize: 2048, displayName: id, quant: "Q4_K_M",
});
const expert = () => ref("expert", "bigmoe");
const plain = () => ref("plain", "llama_cpp");
const say = [{ role: "user" as const, content: "Hello" }];
const caught = (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error("it did not fail"); }, (e) => e);

beforeEach(async () => {
  await unloadModel();
  setDeviceSoc("SM8850");
  mockSaved = null;
  mockFree = () => 7e9;
  mockOrder.length = 0;
  engine.starts = [];
  engine.npuLog = ["prefill-device HTP0 confirmation: 64 tokens"];
  engine.turn = (turn) => { turn.text("Hello"); turn.finish(); };
  jest.clearAllMocks();
});
afterAll(() => engine.stop());

it("loads, answers and unloads", async () => {
  await loadModel(PATH, { backendModel: expert(), contextSize: 2048 });
  expect(loadedBackendId()).toBe("bigmoe");
  expect(loadedSession()).toMatchObject({ backend: "bigmoe", modelId: "expert", computeUnit: "hybrid" });
  expect(sessionMatches(expert())).toBe(true);
  expect(sessionMatches(plain())).toBe(false);
  const tokens: string[] = [];
  const result = await generate(say, { purpose: "chat", conversationId: "c1" } as never, (x) => tokens.push(x));
  expect(result.text).toBe("Hello");
  expect(tokens.join("")).toBe("Hello");
  expect(await resetConversationSession()).toMatchObject({ reset: false, reason: "stateless-lane", backend: "bigmoe" });
  await unloadModel();
  expect(isLoaded()).toBe(false);
  expect(engine.running).toBe(false);
  expect(mockInitLlama).not.toHaveBeenCalled();
});

it("loading the same row again keeps the engine", async () => {
  await loadModel(PATH, { backendModel: expert() });
  await loadModel(PATH, { backendModel: expert() });
  expect(engine.starts).toHaveLength(1);
});

it("a changed compute choice loads again, on the other compute", async () => {
  await loadModel(PATH, { backendModel: expert() });
  mockSaved = "cpu_only";
  await loadModel(PATH, { backendModel: expert() });
  expect(engine.starts.map((s) => s.compute)).toEqual(["npu_reads", "cpu_only"]);
  expect(engine.maxAlive).toBe(1);
});

it("switching to another model and back never holds two at once", async () => {
  await loadModel(PATH, { backendModel: expert() });
  mockInitLlama.mockImplementationOnce(async () => {
    expect(engine.running).toBe(false);
    return mockLlamaContext;
  });
  await loadModel(PATH, { backendModel: plain() });
  expect(loadedBackendId()).toBe("llama_cpp");
  await loadModel(PATH, { backendModel: expert() });
  expect(mockLlamaContext.release).toHaveBeenCalledTimes(1);
  expect(loadedBackendId()).toBe("bigmoe");
});

it("a failed NPU loads nothing else in its place", async () => {
  engine.npuLog = ["prefill device 'HTP0' did not open; prefill stays on the CPU"];
  expect((await caught(loadModel(PATH, { backendModel: expert() }))).message).toMatch(/NPU could not be used/);
  expect(loadedBackendId()).toBeNull();
  expect(isLoaded()).toBe(false);
  expect(mockInitLlama).not.toHaveBeenCalled();
  expect(engine.starts).toHaveLength(1);
  expect(mockAsk).toHaveBeenCalledTimes(1);
});

it("after a crash nothing counts as loaded, and the next load works", async () => {
  await loadModel(PATH, { backendModel: expert() });
  engine.turn = (turn) => { turn.text("Once"); setTimeout(() => turn.die(9), 10); };
  await caught(generate(say, { purpose: "chat" } as never));
  expect(isLoaded()).toBe(false);
  engine.turn = (turn) => { turn.text("Back"); turn.finish(); };
  await loadModel(PATH, { backendModel: expert() });
  expect((await generate(say, { purpose: "chat" } as never)).text).toBe("Back");
});

it("starts only after the other model is gone and its memory has come back", async () => {
  await loadModel(PATH, { backendModel: plain() });
  let released = false;
  mockLlamaContext.release.mockImplementationOnce(async () => { released = true; });
  const readings = [1.7e9, 3e9, 5e9, 6.9e9, 6.9e9, 6.9e9, 6.9e9];
  const left: number[] = [];
  mockFree = () => {
    expect(released).toBe(true);
    expect(engine.starts).toHaveLength(0);
    left.push(readings.length);
    return readings.length > 1 ? readings.shift()! : readings[0];
  };
  await loadModel(PATH, { backendModel: expert() });
  expect(left).toHaveLength(7);
  expect(mockOrder).toEqual(["others"]);
  expect(engine.starts).toHaveLength(1);
  expect(mockAsk).not.toHaveBeenCalled();
});

it("the other way round, the next model waits for the engine's memory", async () => {
  await loadModel(PATH, { backendModel: expert() });
  const readings = [2e9, 6e9, 6e9, 6e9, 6e9];
  let read = 0;
  mockFree = () => { expect(engine.running).toBe(false); return readings[Math.min(read++, 4)]; };
  mockInitLlama.mockImplementationOnce(async () => { expect(read).toBe(5); return mockLlamaContext; });
  await loadModel(PATH, { backendModel: plain() });
  expect(loadedBackendId()).toBe("llama_cpp");
});
