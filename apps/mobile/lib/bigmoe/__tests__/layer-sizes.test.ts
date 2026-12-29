import { layersThatFit, sharedCompute, type DenseShape } from "../compute";
import { readLayerSizes } from "../layer-sizes";
import { npuBytes, onNpuBytes } from "../npu-memory";
import { gguf } from "./fixtures/gguf";

const kv: Parameters<typeof gguf>[0] = [["general.architecture", "llama"], ["tokenizer.ggml.tokens", ["a", "bb"]], ["llama.block_count", 3]];
/** [name, offset]: the tensors need not be in the order of their data. */
const file = (tensors: [string, number][], room = 4096) =>
  gguf(kv, tensors.map(([name, at]) => [name, 1, 0, at]), room);

it("adds up the tensors of each layer, and the output layer", async () => {
  const src = file([["output.weight", 0], ["token_embd.weight", 640], ["blk.0.a.weight", 1024], ["blk.2.a.weight", 1536],
    ["blk.0.b.weight", 1280], ["blk.1.a.weight", 1792], ["output_norm.weight", 2048]]);
  const { layers, output } = (await readLayerSizes([src], 3))!;
  expect(layers).toEqual([512, 256, 256]);
  // The last tensor goes to the end of the file.
  expect(output).toBeGreaterThanOrEqual(640 + 4096 - 2048 - 32);
  expect(output).toBeLessThanOrEqual(640 + 4096 - 2048);
});

it("a model without an output layer of its own copies the word table for it, and parts are read together", async () => {
  const first = file([["token_embd.weight", 0], ["blk.0.a.weight", 512], ["output_norm.weight", 768], ["blk.1.a.weight", 800]]);
  const second = file([["blk.2.a.weight", 0]]);
  expect(await readLayerSizes([first, second], 3)).toMatchObject({ output: 512 + 32 });
  // A layer is missing.
  expect(await readLayerSizes([first], 3)).toBeNull();
  await expect(readLayerSizes([{ size: 40, read: async () => new Uint8Array(40) }], 3)).rejects.toThrow();
});

/** A 12B model as Q4_K_M: 6.6 GB, of which the word table stays with the CPU. */
const large: DenseShape = { layers: 40, sizeBytes: 6.61e9, sizes: { layers: Array(40).fill(144e6), output: 550e6 } };
const chat = 40 * 16.8e6;

it("a large model gets the output layer and as many of the last layers as the window holds", () => {
  const fits = layersThatFit(large, chat);
  expect(fits).toBeGreaterThanOrEqual(13);
  expect(fits).toBeLessThanOrEqual(15);
  expect(sharedCompute(large, { contextBytes: chat })).toBe(`npu_layers:${fits}`);
  // A longer chat leaves room for fewer.
  expect(layersThatFit(large, 4 * chat)).toBeLessThan(fits);
  expect(layersThatFit({ ...large, sizes: { layers: Array(40).fill(9e9), output: 9e9 } })).toBe(1);
  // Unknown sizes: the average.
  expect(layersThatFit({ ...large, sizes: null }, chat)).toBe(16);
  // Small enough for the NPU alone.
  expect(sharedCompute({ layers: 36, sizeBytes: 2.5e9 }, null)).toBe("npu_reads");
});

it("counts from the last layer down", () => {
  const sizes = { layers: [1e9, 2e9, 3e9], output: 5e8 };
  expect(onNpuBytes(sizes, 1, 3e8)).toBeCloseTo(5.4e8);
  expect(onNpuBytes(sizes, 2, 3e8)).toBeCloseTo(3.5e9 * 1.08 + 1e8);
  const memory = { modelBytes: 7e9, layers: 3, contextBytes: 3e8, sizes };
  expect(npuBytes("npu_only", memory)).toBeCloseTo(6.5e9 * 1.08 + 3e8 + 3e8);
  expect(npuBytes("npu_reads", memory)).toBeNull();
});
