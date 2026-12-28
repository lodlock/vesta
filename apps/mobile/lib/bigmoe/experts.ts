// What a GGUF says about its experts, read from its metadata and never from its name.

import * as FileSystem from "expo-file-system/legacy";
import { fileByteSource, GGUF_HEADER_BYTES, ggufWalk, inspectGgufHeader, type ByteSource } from "../models/gguf-header";

export interface ExpertFacts {
  architecture: string;
  /** Experts per layer. 0 or 1: not an expert model. */
  expertCount: number;
  expertUsedCount: number | null;
  layers: number | null;
  /** Embedding length. With the layers it tells the sizes of a model family apart. */
  width: number | null;
  /** How many files the model is split into, as the file says. Null when that was not read. */
  splitCount: number | null;
  /** `general.file_type`, or what most of the weights are when the file does not state it. */
  fileType: number | null;
  /** The file does not state it. Then the exact mix is not known, only the kind of most weights. */
  fileTypeFromWeights?: boolean;
}

export type ExpertRead = { ok: true; facts: ExpertFacts } | { ok: false; error: string };

/**
 * The file type that llama.cpp assumes for a file whose weights are mostly of one tensor type
 * (`llama_model_loader`), by `ggml_type`.
 */
const FILE_TYPE_OF_WEIGHTS: Readonly<Record<number, number>> = {
  0: 0, 1: 1, 2: 2, 3: 3, 6: 8, 7: 9, 8: 7, 10: 10, 11: 12, 12: 15, 13: 17, 14: 18, 16: 19, 17: 20, 18: 23,
  19: 24, 20: 25, 21: 26, 22: 28, 23: 30, 29: 31, 30: 32, 34: 36, 35: 37,
};

/** The list of tensors stands right behind the metadata. No weight is read. */
async function typeOfMostWeights(c: InstanceType<typeof ggufWalk.Cursor>, tensors: number): Promise<number | null> {
  const values = new Map<number, number>();
  for (let i = 0; i < tensors; i++) {
    await c.str(ggufWalk.MAX_KEY_BYTES);
    const dims = await c.u32();
    if (dims > 8) return null;
    let size = 1;
    for (let d = 0; d < dims; d++) size *= await c.u64();
    const type = await c.u32();
    await c.u64();
    values.set(type, (values.get(type) ?? 0) + size);
  }
  const most = [...values].sort((a, b) => b[1] - a[1])[0];
  return most ? FILE_TYPE_OF_WEIGHTS[most[0]] ?? null : null;
}

/**
 * `general.file_type` stands before the vocabulary in some files and behind it in others, and
 * `split.count` always behind it. The vocabulary is megabytes of strings: it is walked through
 * only when something is still missing, and never decoded.
 */
export async function readExperts(src: ByteSource, readSplit: boolean, window = 256 * 1024): Promise<ExpertRead> {
  try {
    const header = inspectGgufHeader(await src.read(0, GGUF_HEADER_BYTES), src.size);
    if (!header.ok) return { ok: false, error: header.error ?? "not a GGUF file" };
    if ((header.version ?? 0) < 2) return { ok: false, error: "GGUF version 1 is not supported" };
    const c = new ggufWalk.Cursor(src, GGUF_HEADER_BYTES, window);
    const found: Record<string, number | string | boolean | null> = {};
    for (let i = 0; i < (header.kvCount ?? 0); i++) {
      const key = await c.str(ggufWalk.MAX_KEY_BYTES);
      if (!readSplit && key.startsWith("tokenizer.") && "general.file_type" in found) break;
      const type = await c.u32();
      const wanted = /\.(expert_(used_)?count|block_count|embedding_length)$/.test(key) || key === "general.architecture" ||
        key === "general.file_type" || key === "split.count";
      if (wanted && type !== ggufWalk.GGUF_TYPE.ARRAY) found[key] = await ggufWalk.readScalar(c, type);
      else await ggufWalk.skipValue(c, type);
    }
    const fromWeights = !("general.file_type" in found);
    if (fromWeights) found["general.file_type"] = await typeOfMostWeights(c, header.tensorCount ?? 0).catch(() => null);
    const architecture = found["general.architecture"];
    if (typeof architecture !== "string") return { ok: false, error: "the file names no architecture" };
    const count = (key: string): number | null => {
      const v = found[key];
      return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
    };
    return {
      ok: true,
      facts: {
        architecture,
        expertCount: count(`${architecture}.expert_count`) ?? 0,
        expertUsedCount: count(`${architecture}.expert_used_count`),
        layers: count(`${architecture}.block_count`),
        width: count(`${architecture}.embedding_length`),
        splitCount: readSplit ? Math.max(1, count("split.count") ?? 1) : null,
        fileType: count("general.file_type"),
        ...(fromWeights ? { fileTypeFromWeights: true } : {}),
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const reading = new Map<string, Promise<ExpertRead>>();

/** The answer is kept for this very file, because the vocabulary can take a second or two on a phone. */
export async function readExpertsOfFile(path: string, readSplit: boolean): Promise<ExpertRead> {
  try {
    const info = await FileSystem.getInfoAsync(path);
    if (!info.exists || info.isDirectory) return { ok: false, error: "the file is not there" };
    const key = `gguf_facts:1:${path.slice(path.lastIndexOf("/") + 1)}:${info.size ?? 0}:${info.modificationTime ?? 0}:${readSplit}`;
    let work = reading.get(key);
    if (!work) {
      work = readOnce(path, readSplit, key).finally(() => reading.delete(key));
      reading.set(key, work);
    }
    return await work;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function readOnce(path: string, readSplit: boolean, key: string): Promise<ExpertRead> {
  const { getConfig, setConfig } = require("../storage/database") as typeof import("../storage/database");
  const kept = await getConfig(key).catch(() => null);
  if (kept) return { ok: true, facts: JSON.parse(kept) as ExpertFacts };
  const src = await fileByteSource(path);
  if (!src) return { ok: false, error: "the file is not there" };
  const read = await readExperts(src, readSplit);
  // Not kept: read again next time, which only costs time.
  if (read.ok) await setConfig(key, JSON.stringify(read.facts)).catch(() => undefined);
  return read;
}
