// Cheap structural check of a .gguf file, run BEFORE anything hands the path to
// llama.cpp.
//
// This is early rejection for obviously-bad files — a truncated download, a
// renamed .zip, a half-copied import — so the user gets "that isn't a GGUF"
// instead of whatever a native parser does with 3 GB of garbage. It is NOT a
// safety boundary: a well-formed header says nothing about the rest of the
// file, and parsing arbitrary model files natively stays inherently risky. Do
// not treat a pass here as "safe to load", only a fail as "definitely don't".
//
// GGUF header, little-endian:
//   0..3    magic "GGUF"
//   4..7    uint32 version
//   8..15   uint64 tensor_count
//   16..23  uint64 metadata_kv_count

import * as FileSystem from "expo-file-system/legacy";

export const GGUF_HEADER_BYTES = 24;

// llama.cpp reads v1-v3. A v0 or v9 file is either corrupt or something this
// build cannot load; either way, say so before the native parser tries.
const MIN_VERSION = 1;
const MAX_VERSION = 3;

// Counts this large mean the bytes aren't what we think they are (wrong
// endianness, or not a header at all) long before they mean a real model.
const MAX_PLAUSIBLE_COUNT = 1_000_000;

// A real GGUF carries weights. Anything this small is a stub or a truncation.
const MIN_PLAUSIBLE_FILE_BYTES = 1024;

export interface GgufHeaderCheck {
  ok: boolean;
  version?: number;
  tensorCount?: number;
  kvCount?: number;
  error?: string;
}

function readUint32LE(b: Uint8Array, off: number): number {
  return (
    (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0
  );
}

// uint64 as a JS number. Anything with a non-zero high word is already far past
// MAX_PLAUSIBLE_COUNT, so returning Infinity for it loses nothing.
function readUint64LE(b: Uint8Array, off: number): number {
  const lo = readUint32LE(b, off);
  const hi = readUint32LE(b, off + 4);
  return hi === 0 ? lo : Number.POSITIVE_INFINITY;
}

// Pure: the whole decision, given the first bytes and the file's size.
export function inspectGgufHeader(
  bytes: Uint8Array,
  fileSize: number,
): GgufHeaderCheck {
  if (fileSize < MIN_PLAUSIBLE_FILE_BYTES) {
    return { ok: false, error: `File is too small to be a model (${fileSize} bytes).` };
  }
  if (bytes.length < GGUF_HEADER_BYTES) {
    return { ok: false, error: "File is truncated — no complete GGUF header." };
  }
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== "GGUF") {
    return { ok: false, error: "Not a GGUF file (bad magic bytes)." };
  }
  const version = readUint32LE(bytes, 4);
  if (version < MIN_VERSION || version > MAX_VERSION) {
    return { ok: false, error: `Unsupported GGUF version ${version}.` };
  }
  const tensorCount = readUint64LE(bytes, 8);
  const kvCount = readUint64LE(bytes, 16);
  if (tensorCount > MAX_PLAUSIBLE_COUNT || kvCount > MAX_PLAUSIBLE_COUNT) {
    return { ok: false, error: "GGUF header is not readable (implausible counts)." };
  }
  if (tensorCount === 0) {
    return { ok: false, error: "GGUF file declares no tensors." };
  }
  return { ok: true, version, tensorCount, kvCount };
}

// Pure: base64 → bytes. Written out rather than relying on a global `atob`,
// which is not guaranteed across Hermes versions.
export function base64ToBytes(b64: string): Uint8Array {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = b64.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let outIndex = 0;
  let buffer = 0;
  let bits = 0;
  for (const ch of clean) {
    const value = alphabet.indexOf(ch);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outIndex++] = (buffer >> bits) & 0xff;
    }
  }
  return out.subarray(0, outIndex);
}

// Reads just the header off disk and inspects it. Never throws: an unreadable
// file is itself a failed check.
export async function checkGgufFile(path: string): Promise<GgufHeaderCheck> {
  try {
    const info = await FileSystem.getInfoAsync(path);
    if (!info.exists) return { ok: false, error: "File not found." };
    const b64 = await FileSystem.readAsStringAsync(path, {
      encoding: FileSystem.EncodingType.Base64,
      position: 0,
      length: GGUF_HEADER_BYTES,
    });
    return inspectGgufHeader(base64ToBytes(b64), info.size ?? 0);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not read the file: ${message}` };
  }
}

// ── Metadata (G22-M1) ────────────────────────────────────────────────────────
//
// The KV section after the 24-byte header, read far enough to answer two
// questions a FILENAME cannot: which quantization the file declares
// (`general.file_type`) and which architecture it is (`general.architecture`).
// GenieX lane compatibility is decided from these, never from the name.
//
// Layout (GGUF v2/v3, little-endian):
//   kv:     gguf_string key, uint32 value_type, value
//   string: uint64 length, bytes (UTF-8, no terminator)
//   array:  uint32 element_type, uint64 count, elements
//
// v1 used 32-bit lengths and counts; it predates `general.file_type` being
// written reliably and nothing current produces it, so its metadata is reported
// as unreadable rather than parsed by a second set of rules.
//
// Bounded: the walk stops at the wanted keys, at the declared KV count, or at
// METADATA_READ_LIMIT bytes, whichever comes first. A tokenizer vocabulary is
// several megabytes of string array and is skipped length-by-length, never
// decoded.

/** Value types, as numbered by the GGUF specification. */
const GGUF_TYPE = {
  UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5, FLOAT32: 6,
  BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12,
} as const;

const FIXED_SIZE: Record<number, number> = {
  0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8,
};

/** Far past any real KV section (a 150k-token vocabulary is under 10 MB). */
export const METADATA_READ_LIMIT = 64 * 1024 * 1024;
/** No real key is this long; a larger length means the bytes are not a KV. */
const MAX_KEY_BYTES = 64 * 1024;
const MAX_STRING_BYTES = 16 * 1024 * 1024;

/** A positioned reader. `read` may return fewer bytes only at end of file. */
export interface ByteSource {
  size: number;
  read(position: number, length: number): Promise<Uint8Array>;
}

export interface GgufMetadata {
  ok: boolean;
  version?: number;
  /** `general.architecture`, verbatim. */
  architecture?: string | null;
  /** `general.name`, verbatim, when present. */
  name?: string | null;
  /** `general.file_type` (llama_ftype), or null when the file does not declare one. */
  fileType?: number | null;
  /** `general.quantization_version`, when present. */
  quantizationVersion?: number | null;
  error?: string;
}

/** What a memory estimate needs, from the `<architecture>.*` keys. Null = not declared. */
export interface GgufShape {
  architecture: string;
  blockCount: number | null;
  headCount: number | null;
  /** Null also when the file declares one value per layer (an array). */
  headCountKv: number | null;
  embeddingLength: number | null;
  keyLength: number | null;
  valueLength: number | null;
  /** 0 when the file declares no experts: a dense model. */
  expertCount: number;
  /** For how many tokens the model was made. */
  contextLength?: number | null;
  /** Layers that keep one state of a fixed size instead of a history that grows. */
  recurrent?: { layers: number; bytesPerLayer: number };
}

/**
 * Qwen3-Next, Qwen3.5 and Qwen3.6: every fourth layer keeps a history, the others a state. The sizes
 * are llama.cpp's (`n_embd_r`, `n_embd_s` in llama-hparams.cpp, both kept as 32-bit floats). For a
 * family not named here every layer is counted as one with a history, which is the upper bound.
 */
const STATE_FAMILIES = /^qwen(3next|35|35moe)$/;

function recurrentLayers(
  architecture: string, layers: number | null, num: (name: string) => number | null,
): GgufShape["recurrent"] {
  if (!STATE_FAMILIES.test(architecture) || !layers) return undefined;
  const inner = num("ssm.inner_size");
  const state = num("ssm.state_size");
  if (!inner || !state) return undefined;
  const every = num("full_attention_interval") ?? 4;
  const conv = ((num("ssm.conv_kernel") ?? 1) - 1) * (inner + 2 * (num("ssm.group_count") ?? 0) * state);
  return { layers: layers - Math.floor(layers / every), bytesPerLayer: 4 * (state * inner + conv) };
}

const WANTED = new Set([
  "general.architecture",
  "general.name",
  "general.file_type",
  "general.quantization_version",
]);

class MetadataTruncated extends Error {}

/** A forward-only cursor over a ByteSource, reading in windows. */
class Cursor {
  private buf: Uint8Array = new Uint8Array(0);
  private bufStart = 0;
  constructor(
    private readonly src: ByteSource,
    public pos: number,
    private readonly window: number,
  ) {}

  private async ensure(n: number): Promise<void> {
    if (this.pos + n > this.src.size) throw new MetadataTruncated();
    if (this.pos + n > METADATA_READ_LIMIT) {
      throw new Error("GGUF metadata is larger than LODNARB reads.");
    }
    const end = this.bufStart + this.buf.length;
    if (this.pos >= this.bufStart && this.pos + n <= end) return;
    const len = Math.max(n, this.window);
    const chunk = await this.src.read(this.pos, Math.min(len, this.src.size - this.pos));
    if (chunk.length < n) throw new MetadataTruncated();
    this.buf = chunk;
    this.bufStart = this.pos;
  }

  async bytes(n: number): Promise<Uint8Array> {
    await this.ensure(n);
    const off = this.pos - this.bufStart;
    this.pos += n;
    return this.buf.subarray(off, off + n);
  }

  skip(n: number): void {
    if (!Number.isFinite(n) || n < 0 || this.pos + n > this.src.size) throw new MetadataTruncated();
    this.pos += n;
  }

  /**
   * Past `count` strings. Everything already in the buffer is walked without waiting: a vocabulary
   * has hundreds of thousands of them, and one promise for each would take seconds on a phone.
   */
  async skipStrings(count: number): Promise<void> {
    for (let left = count; left > 0; left--) {
      let at = this.pos - this.bufStart;
      while (left > 1 && at >= 0 && at + 8 <= this.buf.length) {
        this.skip(8 + readUint64LE(this.buf, at));
        at = this.pos - this.bufStart;
        left--;
      }
      this.skip(await this.u64());
    }
  }

  async u32(): Promise<number> {
    return readUint32LE(await this.bytes(4), 0);
  }

  async u64(): Promise<number> {
    return readUint64LE(await this.bytes(8), 0);
  }

  async str(max: number): Promise<string> {
    const len = await this.u64();
    if (len > max) throw new Error("GGUF metadata holds an implausible string length.");
    return utf8Decode(await this.bytes(len));
  }
}

function utf8Decode(b: Uint8Array): string {
  // Keys and the few values read are ASCII in practice; decode UTF-8 properly
  // anyway rather than assume it, without relying on a global TextDecoder.
  let out = "";
  for (let i = 0; i < b.length; ) {
    const c = b[i++];
    if (c < 0x80) out += String.fromCharCode(c);
    else if (c < 0xe0) out += String.fromCharCode(((c & 0x1f) << 6) | (b[i++] & 0x3f));
    else if (c < 0xf0) {
      out += String.fromCharCode(((c & 0x0f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f));
    } else {
      const cp = (((c & 0x07) << 18) | ((b[i++] & 0x3f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

async function readScalar(c: Cursor, type: number): Promise<number | string | boolean | null> {
  switch (type) {
    case GGUF_TYPE.UINT8: return (await c.bytes(1))[0];
    case GGUF_TYPE.INT8: { const v = (await c.bytes(1))[0]; return v > 127 ? v - 256 : v; }
    case GGUF_TYPE.UINT16: { const b = await c.bytes(2); return b[0] | (b[1] << 8); }
    case GGUF_TYPE.INT16: { const b = await c.bytes(2); const v = b[0] | (b[1] << 8); return v > 32767 ? v - 65536 : v; }
    case GGUF_TYPE.UINT32: return c.u32();
    case GGUF_TYPE.INT32: return (await c.u32()) | 0;
    case GGUF_TYPE.BOOL: return (await c.bytes(1))[0] !== 0;
    case GGUF_TYPE.STRING: return c.str(MAX_STRING_BYTES);
    case GGUF_TYPE.UINT64:
    case GGUF_TYPE.INT64: return c.u64();
    case GGUF_TYPE.FLOAT32:
    case GGUF_TYPE.FLOAT64: c.skip(FIXED_SIZE[type]); return null;
    default: throw new Error(`GGUF metadata uses an unknown value type ${type}.`);
  }
}

async function skipValue(c: Cursor, type: number): Promise<void> {
  if (type === GGUF_TYPE.STRING) {
    const len = await c.u64();
    c.skip(len);
    return;
  }
  if (type === GGUF_TYPE.ARRAY) {
    const elemType = await c.u32();
    const count = await c.u64();
    if (!Number.isFinite(count)) throw new Error("GGUF metadata holds an implausible array length.");
    if (elemType === GGUF_TYPE.STRING) {
      return c.skipStrings(count);
    }
    if (elemType === GGUF_TYPE.ARRAY) {
      for (let i = 0; i < count; i++) await skipValue(c, GGUF_TYPE.ARRAY);
      return;
    }
    const size = FIXED_SIZE[elemType];
    if (size === undefined) throw new Error(`GGUF metadata uses an unknown array type ${elemType}.`);
    c.skip(size * count);
    return;
  }
  const size = FIXED_SIZE[type];
  if (size === undefined) throw new Error(`GGUF metadata uses an unknown value type ${type}.`);
  c.skip(size);
}

/**
 * Pure over a ByteSource: the header check, then the KV walk. Never throws;
 * every failure is `ok: false` with a reason.
 *
 * `ok: true` with `fileType: null` means the file is a readable GGUF that does
 * not declare its quantization. Callers decide what an undeclared quantization
 * permits; this function does not guess one from the tensor types or the name.
 */
export async function readGgufMetadata(
  src: ByteSource,
  window = 1024 * 1024,
): Promise<GgufMetadata> {
  try {
    const head = await src.read(0, GGUF_HEADER_BYTES);
    const header = inspectGgufHeader(head, src.size);
    if (!header.ok) return { ok: false, error: header.error };
    if ((header.version ?? 0) < 2) {
      return { ok: false, version: header.version, error: "GGUF v1 metadata is not read by this build." };
    }
    const c = new Cursor(src, GGUF_HEADER_BYTES, window);
    const found: Record<string, number | string | boolean | null> = {};
    for (let i = 0; i < (header.kvCount ?? 0); i++) {
      const key = await c.str(MAX_KEY_BYTES);
      const type = await c.u32();
      if (WANTED.has(key) && type !== GGUF_TYPE.ARRAY) {
        found[key] = await readScalar(c, type);
        if (Object.keys(found).length === WANTED.size) break;
      } else {
        await skipValue(c, type);
      }
    }
    const architecture = found["general.architecture"];
    const name = found["general.name"];
    const fileType = found["general.file_type"];
    const qv = found["general.quantization_version"];
    if (fileType !== undefined && (typeof fileType !== "number" || !Number.isInteger(fileType) || fileType < 0)) {
      return { ok: false, version: header.version, error: "general.file_type is not an unsigned integer." };
    }
    return {
      ok: true,
      version: header.version,
      architecture: typeof architecture === "string" ? architecture : null,
      name: typeof name === "string" ? name : null,
      fileType: typeof fileType === "number" ? fileType : null,
      quantizationVersion: typeof qv === "number" ? qv : null,
    };
  } catch (err) {
    if (err instanceof MetadataTruncated) {
      return { ok: false, error: "File is truncated inside the GGUF metadata." };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The model's shape, for an estimate of the memory it needs. Never throws; null
 * when the metadata cannot be read or names no architecture.
 *
 * The walk ends at the first `tokenizer.` key: GGUF writers put every
 * architecture key before the vocabulary, which is megabytes of strings.
 */
export async function readGgufShape(src: ByteSource, window = 256 * 1024): Promise<GgufShape | null> {
  try {
    const header = inspectGgufHeader(await src.read(0, GGUF_HEADER_BYTES), src.size);
    if (!header.ok || (header.version ?? 0) < 2) return null;
    const c = new Cursor(src, GGUF_HEADER_BYTES, window);
    const found: Record<string, number | string | boolean | null> = {};
    for (let i = 0; i < (header.kvCount ?? 0); i++) {
      const key = await c.str(MAX_KEY_BYTES);
      if (key.startsWith("tokenizer.")) break;
      const type = await c.u32();
      if (type === GGUF_TYPE.ARRAY) await skipValue(c, type);
      else found[key] = await readScalar(c, type);
    }
    const architecture = found["general.architecture"];
    if (typeof architecture !== "string") return null;
    const num = (name: string): number | null => {
      const v = found[`${architecture}.${name}`];
      return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
    };
    // The extra layers for drafting several tokens at once are not part of the chat memory.
    const blocks = num("block_count");
    const layers = blocks && blocks - (num("nextn_predict_layers") ?? 0);
    const recurrent = recurrentLayers(architecture, layers, num);
    return {
      architecture,
      blockCount: layers,
      headCount: num("attention.head_count"),
      headCountKv: num("attention.head_count_kv"),
      embeddingLength: num("embedding_length"),
      keyLength: num("attention.key_length"),
      valueLength: num("attention.value_length"),
      expertCount: num("expert_count") ?? 0,
      contextLength: num("context_length"),
      ...(recurrent ? { recurrent } : {}),
    };
  } catch {
    return null;
  }
}

export async function readGgufFileShape(path: string): Promise<GgufShape | null> {
  try {
    const src = await fileByteSource(path);
    return src ? await readGgufShape(src) : null;
  } catch {
    return null;
  }
}

/** A ByteSource over a file, through expo-file-system's positioned base64 read. */
export async function fileByteSource(path: string): Promise<ByteSource | null> {
  const info = await FileSystem.getInfoAsync(path);
  if (!info.exists || info.isDirectory) return null;
  return {
    size: info.size ?? 0,
    async read(position: number, length: number) {
      const b64 = await FileSystem.readAsStringAsync(path, {
        encoding: FileSystem.EncodingType.Base64,
        position,
        length,
      });
      return base64ToBytes(b64);
    },
  };
}

/** Reads the metadata of a file on disk. Never throws. */
export async function readGgufFileMetadata(path: string): Promise<GgufMetadata> {
  try {
    const src = await fileByteSource(path);
    if (!src) return { ok: false, error: "File not found." };
    return await readGgufMetadata(src);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not read the file: ${message}` };
  }
}

/** The walk itself, for readers of other keys (lib/bigmoe/experts.ts). */
export const ggufWalk = { Cursor, readScalar, skipValue, GGUF_TYPE, MAX_KEY_BYTES } as const;
