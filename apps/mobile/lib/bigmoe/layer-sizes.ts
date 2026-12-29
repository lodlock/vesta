// How many bytes of a model file belong to each layer, from the list of tensors in its header. No
// weight is read. llama.cpp puts the output layer on the NPU first, then layers from the last down.

import { fileByteSource, GGUF_HEADER_BYTES, ggufWalk, inspectGgufHeader, type ByteSource } from "../models/gguf-header";
import { keptOfFile } from "./kept-facts";

export interface LayerSizes {
  /** Bytes of each layer, by its number. */
  layers: number[];
  /** The output layer. Where the model has none of its own, the engine copies the word table for it. */
  output: number;
  /** How much more the NPU takes than the file, seen at a load. */
  factor?: number;
}

const WINDOW = 256 * 1024;

/** The size of a tensor is the distance to the next one, which holds for every quantization. */
async function addTensors(src: ByteSource, add: (name: string, bytes: number) => void): Promise<void> {
  const header = inspectGgufHeader(await src.read(0, GGUF_HEADER_BYTES), src.size);
  if (!header.ok || (header.version ?? 0) < 2) throw new Error(header.error ?? "not a GGUF file");
  const c = new ggufWalk.Cursor(src, GGUF_HEADER_BYTES, WINDOW);
  let alignment = 32;
  for (let i = 0; i < (header.kvCount ?? 0); i++) {
    const key = await c.str(ggufWalk.MAX_KEY_BYTES);
    const type = await c.u32();
    if (key === "general.alignment") alignment = Number(await ggufWalk.readScalar(c, type)) || 32;
    else await ggufWalk.skipValue(c, type);
  }
  const found: { name: string; at: number }[] = [];
  for (let i = 0; i < (header.tensorCount ?? 0); i++) {
    const name = await c.str(ggufWalk.MAX_KEY_BYTES);
    const dims = await c.u32();
    if (dims > 8) throw new Error("the list of tensors is damaged");
    for (let d = 0; d < dims; d++) await c.u64();
    await c.u32();
    found.push({ name, at: await c.u64() });
  }
  found.sort((a, b) => a.at - b.at);
  const end = src.size - Math.ceil(c.pos / alignment) * alignment;
  found.forEach(({ name, at }, i) => add(name, Math.max(0, (found[i + 1]?.at ?? end) - at)));
}

/** Null when a layer is missing: then the parts do not belong together, or the names are unknown. */
export async function readLayerSizes(parts: readonly ByteSource[], count: number): Promise<LayerSizes | null> {
  const layers = new Array<number>(count).fill(0);
  let output = 0;
  let own = false;
  let words = 0;
  for (const part of parts) {
    await addTensors(part, (name, bytes) => {
      const layer = /^blk\.(\d+)\./.exec(name);
      if (layer && Number(layer[1]) < count) layers[Number(layer[1])] += bytes;
      else if (name.startsWith("output")) {
        output += bytes;
        own ||= name === "output.weight";
      } else if (name === "token_embd.weight") words = bytes;
    });
  }
  return layers.every((b) => b > 0) ? { layers, output: own ? output : output + words } : null;
}

/** Null when the file does not say it. Rejects when the file could not be read. */
export async function layerSizesOfFiles(parts: readonly string[], count: number): Promise<LayerSizes | null> {
  return keptOfFile("gguf_layers:1", parts[0], async () => {
    const sources = await Promise.all(parts.map((p) => fileByteSource(p)));
    if (sources.some((s) => !s)) throw new Error("the file is not there");
    return readLayerSizes(sources as ByteSource[], count);
  });
}
