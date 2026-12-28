import { Alert } from "react-native";

import { inspectGgufHeader, readGgufShape, type ByteSource, type GgufShape } from "../gguf-header";
import { estimateNpuFit, kvCacheMib } from "../npu-fit";
import { confirmNpuUse, resetAcceptedNpuUse } from "../npu-fit-prompt";

const mockConfig = new Map<string, string>();
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockConfig.get(k) ?? null),
  setConfig: jest.fn(async (k: string, v: string) => void mockConfig.set(k, v)),
}));
jest.mock("../model-registry", () => ({ getModelById: jest.fn() }));

const MIB = 1024 * 1024;
// A 12B dense model of the kind that said nothing for 292 s, and a 4B that works.
const DENSE_12B: GgufShape = {
  architecture: "llama", blockCount: 40, headCount: 32, headCountKv: 8,
  embeddingLength: 5120, keyLength: 128, valueLength: 128, expertCount: 0,
};
const DENSE_4B: GgufShape = {
  architecture: "qwen3", blockCount: 36, headCount: 20, headCountKv: 8,
  embeddingLength: 2560, keyLength: 128, valueLength: 128, expertCount: 0,
};
const MOE: GgufShape = { ...DENSE_4B, architecture: "gemma4", expertCount: 128 };
const row = (sizeMib: number) => ({
  id: "m1", displayName: "Model", filePath: "/models/m.gguf", sizeBytes: sizeMib * MIB,
  contextSize: 4096, backend: "geniex_llama_cpp" as const, artifact: "gguf" as const,
});

describe("estimate", () => {
  it("gives the chat memory the runtime reported for the 12B", () => {
    expect(kvCacheMib(DENSE_12B, 4096)).toBe(640);
  });
  it("above the window: too large", () => {
    expect(estimateNpuFit({ sizeBytes: 5873 * MIB, contextSize: 4096, shape: DENSE_12B })).toEqual({
      kind: "too-large", neededMib: 5873 + 640 + 124,
    });
  });
  it("below the window: fits", () => {
    expect(estimateNpuFit({ sizeBytes: 2300 * MIB, contextSize: 4096, shape: DENSE_4B })).toEqual({
      kind: "fits", neededMib: 2300 + 576 + 124,
    });
  });
  it("counts the chat memory: the same file with a longer context no longer fits", () => {
    expect(estimateNpuFit({ sizeBytes: 2300 * MIB, contextSize: 8192, shape: DENSE_4B }).kind).toBe("too-large");
  });
  it("an expert model above the window is not called too large", () => {
    expect(estimateNpuFit({ sizeBytes: 16000 * MIB, contextSize: 4096, shape: MOE })).toEqual({
      kind: "moe", weightsMib: 16000,
    });
  });
  it("unknown size or shape stays unknown, never fits", () => {
    expect(estimateNpuFit({ sizeBytes: 0, contextSize: 4096, shape: DENSE_4B }).kind).toBe("unknown");
    expect(estimateNpuFit({ sizeBytes: 100 * MIB, contextSize: 4096, shape: null }).kind).toBe("unknown");
    expect(
      estimateNpuFit({ sizeBytes: 100 * MIB, contextSize: 4096, shape: { ...DENSE_4B, blockCount: null } }).kind,
    ).toBe("unknown");
  });
});

describe("the question", () => {
  let alert: jest.SpyInstance;
  const press = (label: string) =>
    alert.mockImplementation((_t, _b, buttons) =>
      buttons.find((b: { text: string }) => b.text === label).onPress());
  beforeEach(() => {
    mockConfig.clear();
    resetAcceptedNpuUse();
    alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  });
  afterEach(() => alert.mockRestore());

  it("is not asked for the CPU, the GPU, a Qualcomm bundle or a model that fits", async () => {
    const big = async () => DENSE_12B;
    expect(await confirmNpuUse(row(5873), "cpu", big)).toBe(true);
    expect(await confirmNpuUse(row(5873), "gpu", big)).toBe(true);
    expect(await confirmNpuUse({ ...row(5873), backend: "qualcomm_npu" }, "npu", big)).toBe(true);
    expect(await confirmNpuUse(row(2300), "npu", async () => DENSE_4B)).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });
  it("Cancel keeps the NPU unused and is asked again", async () => {
    press("Cancel");
    expect(await confirmNpuUse(row(5873), "npu", async () => DENSE_12B)).toBe(false);
    expect(await confirmNpuUse(row(5873), "hybrid", async () => DENSE_12B)).toBe(false);
    expect(alert).toHaveBeenCalledTimes(2);
    expect(alert.mock.calls[0][1]).toMatch(/about 6\.5 GB.*about 3\.1 GB/);
  });
  it("Use anyway goes on, and counts until a restart only", async () => {
    press("Use anyway");
    expect(await confirmNpuUse(row(5873), "npu", async () => DENSE_12B)).toBe(true);
    expect(await confirmNpuUse(row(5873), "npu", async () => DENSE_12B)).toBe(true);
    expect(alert).toHaveBeenCalledTimes(1);
    resetAcceptedNpuUse();
    await confirmNpuUse(row(5873), "npu", async () => DENSE_12B);
    expect(alert).toHaveBeenCalledTimes(2);
  });
  it("don't show again is kept for this model only", async () => {
    press("Use, don't show again");
    await confirmNpuUse(row(5873), "npu", async () => DENSE_12B);
    resetAcceptedNpuUse();
    expect(await confirmNpuUse(row(5873), "npu", async () => DENSE_12B)).toBe(true);
    expect(alert).toHaveBeenCalledTimes(1);
    await confirmNpuUse({ ...row(5873), id: "m2" }, "npu", async () => DENSE_12B);
    expect(alert).toHaveBeenCalledTimes(2);
  });
  it("says what is not known for an expert model and for an unreadable one", async () => {
    press("Cancel");
    await confirmNpuUse(row(16000), "npu", async () => MOE);
    await confirmNpuUse(row(16000), "npu", async () => null);
    expect(alert.mock.calls[0][1]).toMatch(/expert \(MoE\).*not known/);
    expect(alert.mock.calls[1][1]).toMatch(/could not read/);
  });
});

describe("reading the shape", () => {
  const u32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
  const u64 = (n: number) => [...u32(n), 0, 0, 0, 0];
  const str = (s: string) => [...u64(s.length), ...[...s].map((c) => c.charCodeAt(0))];
  const file = (kvs: number[][]): ByteSource => {
    const head = [71, 71, 85, 70, ...u32(3), ...u64(1), ...u64(kvs.length), ...kvs.flat()];
    const bytes = Uint8Array.from([...head, ...new Array(2048).fill(0)]);
    return { size: bytes.length, read: async (p, n) => bytes.slice(p, p + n) };
  };
  const s = (k: string, v: string) => [...str(k), ...u32(8), ...str(v)];
  const n = (k: string, v: number) => [...str(k), ...u32(4), ...u32(v)];

  it("reads the architecture's own keys, and stops at the vocabulary", async () => {
    const src = file([
      s("general.architecture", "gemma4"), n("gemma4.block_count", 30), n("gemma4.attention.head_count", 8),
      n("gemma4.embedding_length", 2816), n("gemma4.expert_count", 128), n("other.block_count", 99),
      // An impossible value after the vocabulary starts: never reached.
      [...str("tokenizer.ggml.tokens"), ...u32(99)],
    ]);
    expect(inspectGgufHeader(await src.read(0, 24), src.size).ok).toBe(true);
    expect(await readGgufShape(src)).toEqual({
      architecture: "gemma4", blockCount: 30, headCount: 8, headCountKv: null,
      embeddingLength: 2816, keyLength: null, valueLength: null, expertCount: 128,
      contextLength: null,
    });
  });
  it("is null without an architecture or for something that is not a GGUF", async () => {
    expect(await readGgufShape(file([n("x.block_count", 1)]))).toBeNull();
    expect(await readGgufShape({ size: 4096, read: async () => new Uint8Array(24) })).toBeNull();
  });
});
