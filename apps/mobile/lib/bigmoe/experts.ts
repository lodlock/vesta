// What a GGUF says about its experts, read from its metadata and never from its name.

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
  fileType: number | null;
}

export type ExpertRead = { ok: true; facts: ExpertFacts } | { ok: false; error: string };

/**
 * `split.count` stands behind the vocabulary, which is megabytes to walk through. So it is read
 * only for a file whose name says that it is a part.
 */
export async function readExperts(src: ByteSource, readSplit: boolean, window = 1024 * 1024): Promise<ExpertRead> {
  try {
    const header = inspectGgufHeader(await src.read(0, GGUF_HEADER_BYTES), src.size);
    if (!header.ok) return { ok: false, error: header.error ?? "not a GGUF file" };
    if ((header.version ?? 0) < 2) return { ok: false, error: "GGUF version 1 is not supported" };
    const c = new ggufWalk.Cursor(src, GGUF_HEADER_BYTES, window);
    const found: Record<string, number | string | boolean | null> = {};
    for (let i = 0; i < (header.kvCount ?? 0); i++) {
      const key = await c.str(ggufWalk.MAX_KEY_BYTES);
      if (!readSplit && key.startsWith("tokenizer.")) break;
      const type = await c.u32();
      const wanted = /\.(expert_(used_)?count|block_count|embedding_length)$/.test(key) || key === "general.architecture" ||
        key === "general.file_type" || key === "split.count";
      if (wanted && type !== ggufWalk.GGUF_TYPE.ARRAY) found[key] = await ggufWalk.readScalar(c, type);
      else await ggufWalk.skipValue(c, type);
    }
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
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function readExpertsOfFile(path: string, readSplit: boolean): Promise<ExpertRead> {
  try {
    const src = await fileByteSource(path);
    return src ? await readExperts(src, readSplit) : { ok: false, error: "the file is not there" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
