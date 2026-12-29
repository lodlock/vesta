// Which files may go to the BigMoE engine: by what the file says, whole or in parts.

import { readExperts } from "../experts";
import { modelParts } from "../parts";
import { planRegistration, registrationOffer, type RegistrationPorts } from "../registration";
import { computeOffers, defaultCompute, untested } from "../compute";
import type { InstalledModel } from "../../models/types";
import type { ByteSource } from "../../models/gguf-header";
import { gguf, type Value } from "./fixtures/gguf";

const expert: [string, Value][] = [
  ["general.architecture", "gemma4"], ["general.file_type", 15],
  ["gemma4.block_count", 40], ["gemma4.expert_count", 64], ["gemma4.expert_used_count", 4],
  ["tokenizer.ggml.tokens", ["a", "b", "c"]],
];

const dir = "file:///app/models/";
const row = (over: Partial<InstalledModel> = {}) => ({
  id: "a", displayName: "Expert", filePath: `${dir}expert.gguf`, sizeBytes: 100, backend: "llama_cpp", artifact: "gguf",
  role: "primary", state: "ready", contextSize: 4096, bundleFiles: [], quant: null, ...over,
}) as unknown as InstalledModel;

function ports(source: ByteSource, sizes: Record<string, number> = { "expert.gguf": 100 }, dense = false): RegistrationPorts {
  return {
    modelsDir: dir,
    readExperts: (_path, split) => readExperts(source, split),
    layerSizes: async () => null,
    fileSize: async (path) => sizes[path.slice(dir.length)] ?? null,
    denseAllowed: async () => dense,
  };
}
const plan = (m: InstalledModel, p: RegistrationPorts, all = [m]) => planRegistration(m, all, p);

it("accepts a model with experts", async () => {
  const verdict = await plan(row(), ports(gguf(expert)));
  if (!verdict.ok) throw new Error(verdict.reason);
  expect(verdict.facts).toEqual({ architecture: "gemma4", expertCount: 64, expertUsedCount: 4, layers: 40, width: null, splitCount: null, fileType: 15 });
});

it.each([
  ["no expert key", [["general.architecture", "llama"]] as [string, Value][]],
  ["one expert", [["general.architecture", "llama"], ["llama.expert_count", 1]] as [string, Value][]],
  ["another architecture's key", [["general.architecture", "llama"], ["gemma4.expert_count", 8]] as [string, Value][]],
])("refuses an ordinary model: %s", async (_name, kv) => {
  const verdict = await plan(row(), ports(gguf(kv)));
  expect(verdict).toMatchObject({ ok: false, reason: expect.stringContaining("switched on") });
});

describe("ordinary models", () => {
  const dense = gguf([["general.architecture", "qwen3"], ["qwen3.block_count", 36]]);
  it("are refused until the switch is on, and then carry their shape", async () => {
    expect((await plan(row(), ports(dense))).ok).toBe(false);
    expect(await plan(row(), ports(dense, undefined, true))).toMatchObject({ ok: true, dense: { layers: 36, sizeBytes: 100 } });
    expect(await plan(row(), ports(gguf(expert), undefined, true))).toMatchObject({ ok: true, dense: null });
  });

  it("get NPU only, and part of the layers when they are large", () => {
    const probe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
    const slow = (sizeBytes: number) => computeOffers(probe, { layers: 40, sizeBytes })[0].warning;
    const modes = (sizeBytes: number) => computeOffers(probe, { layers: 40, sizeBytes }).map((o) => o.compute);
    expect(modes(2.2e9)).toEqual(["npu_reads", "npu_only", "cpu_only"]);
    // The engine package's own runs: 16 of 40 layers stayed mapped, 18 did not.
    expect(modes(6.9e9)).toEqual(["npu_reads", "npu_only", "npu_layers:16", "cpu_only"]);
    expect(modes(5.9e9)[2]).toBe("npu_layers:18");
    // Reading alone was more than twenty times slower with a large one.
    expect([slow(2.2e9), slow(6.9e9)]).toEqual([undefined, expect.stringMatching(/0\.24 tokens.*14\.1 GB/)]);
    expect(defaultCompute(computeOffers(probe, { layers: 40, sizeBytes: 6.9e9 }), { layers: 40, sizeBytes: 6.9e9 })).toBe("npu_layers:16");
    // An expert model on the NPU alone is offered, with a warning; so is a phone that does not name its chip.
    expect(computeOffers(probe).map((o) => [o.compute, !!o.warning])).toEqual([["npu_reads", false], ["npu_only", true], ["cpu_only", false]]);
    expect(computeOffers({ ...probe, soc: null })[0]).toMatchObject({ reason: null, warning: expect.stringContaining("which chip") });
    expect(computeOffers({ ...probe, soc: "SM8650" })[0].reason).toContain("SM8650");
  });
});

it("knows a tested model by its file: family, layers, width and quantization", () => {
  const shape = { layers: 32, sizeBytes: 2.6e9, architecture: "qwen35", width: 2560, fileType: 2 };
  expect(untested(shape)).toBe(false);
  // Same family and layers, but the 9B; and the same model in another quantization.
  expect(untested({ ...shape, width: 4096 })).toBe(true);
  expect(untested({ ...shape, fileType: 15 })).toBe(true);
  // An expert model, and an entry from before the facts were kept: nothing is claimed.
  expect(untested(null)).toBe(false);
  expect(untested({ layers: 32, sizeBytes: 1 })).toBe(false);
});

it("refuses a type of model the engine does not know", async () => {
  const verdict = await plan(row(), ports(gguf([["general.architecture", "newthing"], ["newthing.block_count", 9]]), undefined, true));
  expect(verdict).toMatchObject({ ok: false, reason: expect.stringContaining("newthing") });
});

describe("a model in two parts", () => {
  const first = row({ filePath: `${dir}big-00001-of-00002.gguf` });
  const both = { "big-00001-of-00002.gguf": 100, "big-00002-of-00002.gguf": 50 };
  const split = gguf([...expert, ["split.count", 2]]);

  it("is accepted when both are there", async () => {
    expect(await plan(first, ports(split, both))).toMatchObject({ ok: true, totalBytes: 150, parts: { length: 2 } });
  });
  it("names the missing part", async () => {
    const verdict = await plan(first, ports(split, { "big-00001-of-00002.gguf": 100 }));
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringContaining("Part 2 of 2") });
  });
  it("is offered on part 1 only", async () => {
    const second = row({ id: "b", filePath: `${dir}big-00002-of-00002.gguf` });
    expect(registrationOffer(first, [first, second], true).show).toBe("action");
    expect(registrationOffer(second, [first, second], true).show).toBe("none");
    expect((await plan(second, ports(split, both))).ok).toBe(false);
  });
  it("refuses names that do not fit the file", async () => {
    expect((await plan(first, ports(gguf([...expert, ["split.count", 3]]), both))).ok).toBe(false);
  });
});

it("is not offered without the engine, for other lanes, or twice", async () => {
  const done = row({ id: "b", backend: "bigmoe", displayName: "Expert (BigMoE)" });
  expect(registrationOffer(row(), [row()], false).show).toBe("none");
  expect(registrationOffer(done, [row(), done], true).show).toBe("none");
  expect(registrationOffer(row({ backend: "geniex_llama_cpp" }), [], true).show).toBe("none");
  expect(registrationOffer(row(), [row(), done], true)).toEqual({ show: "already", name: "Expert (BigMoE)" });
  expect((await plan(row(), ports(gguf(expert)), [row(), done])).ok).toBe(false);
});

it("refuses a file outside the model folder, and a broken one", async () => {
  expect((await plan(row({ filePath: "file:///sdcard/expert.gguf" }), ports(gguf(expert)))).ok).toBe(false);
  const broken: ByteSource = { size: 5000, read: async (_at, n) => new Uint8Array(n) };
  expect((await plan(row(), ports(broken))).ok).toBe(false);
});

it("knows part names only in the split tool's form", () => {
  expect(modelParts("a-1-of-2.gguf")).toEqual(["a-1-of-2.gguf"]);
  expect(modelParts("a-00001-of-00001.gguf")).toHaveLength(1);
});

it("offers the NPU where the phone has it, and never picks CPU only by itself", () => {
  const probe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
  expect(defaultCompute(computeOffers(probe), null)).toBe("npu_reads");
  expect(computeOffers(probe).every((o) => o.reason === null)).toBe(true);
  expect(defaultCompute(computeOffers({ ...probe, npuFile: false }), null)).toBeNull();
  expect(defaultCompute(computeOffers({ ...probe, cpuSupported: false }), null)).toBeNull();
  expect(defaultCompute(computeOffers(null), null)).toBeNull();
});

describe("the quantization", () => {
  const vocabulary: [string, Value] = ["tokenizer.ggml.tokens", Array.from({ length: 5000 }, (_, i) => "x".repeat(i % 40))];
  const head: [string, Value][] = [["general.architecture", "qwen3"], ["qwen3.block_count", 36]];
  const weights: [string, number, number][] = [["token_embd", 100, 14], ["blk.0.a", 900, 12], ["norm", 5, 0]];
  const read = async (kv: [string, Value][], window?: number) => {
    const found = await readExperts(gguf(kv, weights), false, window);
    if (!found.ok) throw new Error(found.error);
    return found.facts;
  };

  // Windows smaller than a token's length field, than a token, and larger than the file.
  it.each([5, 64, 1000, 1 << 20])("is found before and behind the vocabulary (window %d)", async (window) => {
    expect(await read([...head, ["general.file_type", 2], vocabulary], window)).toMatchObject({ fileType: 2 });
    const behind = await read([...head, vocabulary, ["general.file_type", 2]], window);
    expect(behind).toMatchObject({ fileType: 2, layers: 36 });
    expect(behind.fileTypeFromWeights).toBeUndefined();
  });

  it("comes from the weights when the file does not state it, and then does not count as tested", async () => {
    expect(await read([...head, vocabulary])).toMatchObject({ fileType: 15, fileTypeFromWeights: true });
    const kv: [string, Value][] = [...head, ["qwen3.embedding_length", 2560], vocabulary];
    const found = await plan(row(), ports(gguf(kv, weights), undefined, true));
    expect(found).toMatchObject({ ok: true, facts: { fileType: 15 }, dense: { fileType: null } });
    expect(untested(found.ok ? found.dense : null)).toBe(true);
  });

  it("stays unknown with weights of an unknown kind", async () => {
    const found = await readExperts(gguf(head), false);
    expect(found).toMatchObject({ ok: true, facts: { fileType: null } });
  });
});
