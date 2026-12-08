// G22-M1: the GGUF KV walk that decides GenieX lane compatibility from the
// file's own `general.file_type`, never from its name.
//
// Fixtures are written by a small GGUF writer that follows the specification's
// layout byte for byte, including a tokenizer-sized string array placed BEFORE
// `general.file_type` (where llama-quantize leaves it when it appends the key),
// so the skip path is exercised across read-window boundaries.

import { readGgufMetadata, type ByteSource } from "../gguf-header";

type Kv =
  | { key: string; type: "u32"; value: number }
  | { key: string; type: "i32"; value: number }
  | { key: string; type: "u8"; value: number }
  | { key: string; type: "f32"; value: number }
  | { key: string; type: "bool"; value: boolean }
  | { key: string; type: "str"; value: string }
  | { key: string; type: "strs"; value: string[] }
  | { key: string; type: "i32s"; value: number[] }
  | { key: string; type: "nested"; value: number[][] };

class Writer {
  private parts: number[] = [];
  u8(v: number) { this.parts.push(v & 0xff); }
  u32(v: number) { for (let i = 0; i < 4; i++) this.parts.push((v >>> (8 * i)) & 0xff); }
  u64(v: number) { this.u32(v >>> 0); this.u32(Math.floor(v / 2 ** 32)); }
  str(s: string) { const b = Buffer.from(s, "utf8"); this.u64(b.length); b.forEach((x) => this.parts.push(x)); }
  bytes() { return Uint8Array.from(this.parts); }
}

function gguf(kvs: Kv[], opts: { version?: number; tensors?: number; padTo?: number; kvCount?: number } = {}): Uint8Array {
  const w = new Writer();
  "GGUF".split("").forEach((c) => w.u8(c.charCodeAt(0)));
  w.u32(opts.version ?? 3);
  w.u64(opts.tensors ?? 1);
  w.u64(opts.kvCount ?? kvs.length);
  for (const kv of kvs) {
    w.str(kv.key);
    switch (kv.type) {
      case "u8": w.u32(0); w.u8(kv.value); break;
      case "u32": w.u32(4); w.u32(kv.value); break;
      case "i32": w.u32(5); w.u32(kv.value); break;
      case "f32": w.u32(6); w.u32(0x3f800000); break;
      case "bool": w.u32(7); w.u8(kv.value ? 1 : 0); break;
      case "str": w.u32(8); w.str(kv.value); break;
      case "strs": w.u32(9); w.u32(8); w.u64(kv.value.length); kv.value.forEach((s) => w.str(s)); break;
      case "i32s": w.u32(9); w.u32(5); w.u64(kv.value.length); kv.value.forEach((v) => w.u32(v)); break;
      case "nested":
        w.u32(9); w.u32(9); w.u64(kv.value.length);
        kv.value.forEach((inner) => { w.u32(5); w.u64(inner.length); inner.forEach((v) => w.u32(v)); });
        break;
    }
  }
  const head = w.bytes();
  const out = new Uint8Array(Math.max(head.length, opts.padTo ?? head.length + 4096));
  out.set(head);
  return out;
}

/** A ByteSource over memory that counts reads, so bounded reading is checkable. */
function source(bytes: Uint8Array, size = bytes.length) {
  const reads: [number, number][] = [];
  const src: ByteSource = {
    size,
    async read(position, length) {
      reads.push([position, length]);
      return bytes.slice(position, Math.min(position + length, bytes.length));
    },
  };
  return { src, reads };
}

const vocab = Array.from({ length: 20000 }, (_, i) => `tok_${i}_ĠĠ`);

describe("readGgufMetadata", () => {
  it("reads architecture, name and file_type from a v3 file", async () => {
    const { src } = source(gguf([
      { key: "general.architecture", type: "str", value: "qwen3" },
      { key: "general.name", type: "str", value: "Qwen3 4B Instruct 2507" },
      { key: "qwen3.context_length", type: "u32", value: 262144 },
      { key: "general.file_type", type: "u32", value: 15 },
      { key: "general.quantization_version", type: "u32", value: 2 },
    ]));
    await expect(readGgufMetadata(src)).resolves.toEqual({
      ok: true, version: 3, architecture: "qwen3", name: "Qwen3 4B Instruct 2507",
      fileType: 15, quantizationVersion: 2,
    });
  });

  it("finds file_type after a tokenizer-sized string array, across small read windows", async () => {
    const bytes = gguf([
      { key: "general.architecture", type: "str", value: "qwen3" },
      { key: "tokenizer.ggml.tokens", type: "strs", value: vocab },
      { key: "tokenizer.ggml.token_type", type: "i32s", value: vocab.map(() => 1) },
      { key: "some.nested", type: "nested", value: [[1, 2], [3]] },
      { key: "some.flag", type: "bool", value: true },
      { key: "some.float", type: "f32", value: 1 },
      { key: "general.file_type", type: "u32", value: 2 },
    ]);
    const { src, reads } = source(bytes);
    const meta = await readGgufMetadata(src, 4096);
    expect(meta).toMatchObject({ ok: true, architecture: "qwen3", fileType: 2 });
    // Windowed, not one read per value.
    expect(reads.length).toBeLessThan(bytes.length / 1024);
  });

  it("stops at the wanted keys without walking the rest", async () => {
    const bytes = gguf([
      { key: "general.architecture", type: "str", value: "llama" },
      { key: "general.name", type: "str", value: "x" },
      { key: "general.file_type", type: "u32", value: 7 },
      { key: "general.quantization_version", type: "u32", value: 2 },
      { key: "tokenizer.ggml.tokens", type: "strs", value: vocab },
    ]);
    const { src, reads } = source(bytes);
    await expect(readGgufMetadata(src, 1024)).resolves.toMatchObject({ ok: true, fileType: 7 });
    expect(Math.max(...reads.map(([p, l]) => p + l))).toBeLessThanOrEqual(24 + 1024);
  });

  it("reports an undeclared file_type as null, never a guess", async () => {
    const { src } = source(gguf([{ key: "general.architecture", type: "str", value: "qwen3" }]));
    await expect(readGgufMetadata(src)).resolves.toMatchObject({ ok: true, fileType: null });
  });

  it("refuses a file_type that is not an unsigned integer", async () => {
    const { src } = source(gguf([
      { key: "general.architecture", type: "str", value: "qwen3" },
      { key: "general.file_type", type: "str", value: "Q4_0" },
    ]));
    await expect(readGgufMetadata(src)).resolves.toMatchObject({ ok: false });
  });

  it("refuses v1 metadata rather than parsing it by the v2 rules", async () => {
    const { src } = source(gguf([{ key: "general.file_type", type: "u32", value: 2 }], { version: 1 }));
    await expect(readGgufMetadata(src)).resolves.toMatchObject({ ok: false, version: 1 });
  });

  it("refuses a file that is not a GGUF", async () => {
    const bytes = new Uint8Array(4096).fill(0x50);
    await expect(readGgufMetadata(source(bytes).src)).resolves.toMatchObject({ ok: false });
  });

  it("reports truncation inside the KV section", async () => {
    const full = gguf([
      { key: "general.architecture", type: "str", value: "qwen3" },
      { key: "tokenizer.ggml.tokens", type: "strs", value: vocab },
      { key: "general.file_type", type: "u32", value: 15 },
    ], { padTo: 0 });
    const cut = full.slice(0, 200_000);
    const meta = await readGgufMetadata(source(cut, cut.length).src);
    expect(meta.ok).toBe(false);
    expect(meta.error).toMatch(/truncated/);
  });

  it("refuses an implausible key length instead of allocating it", async () => {
    const bytes = gguf([{ key: "general.architecture", type: "str", value: "qwen3" }]);
    // Overwrite the first key's u64 length with 2^31.
    bytes.set([0, 0, 0, 0x80, 0, 0, 0, 0], 24);
    await expect(readGgufMetadata(source(bytes).src)).resolves.toMatchObject({ ok: false });
  });

  it("refuses an unknown value type", async () => {
    const w = gguf([{ key: "general.architecture", type: "u32", value: 1 }]);
    // value_type sits after the 24-byte header, the 8-byte length and the key.
    w.set([99, 0, 0, 0], 24 + 8 + "general.architecture".length);
    await expect(readGgufMetadata(source(w).src)).resolves.toMatchObject({ ok: false });
  });

  it("ignores a declared KV count larger than the file by reporting truncation", async () => {
    const bytes = gguf([{ key: "general.architecture", type: "str", value: "qwen3" }], { kvCount: 5, padTo: 0 });
    await expect(readGgufMetadata(source(bytes).src)).resolves.toMatchObject({ ok: false });
  });
});
