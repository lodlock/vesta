// A small GGUF with the given metadata and room for tensors.

import type { ByteSource } from "../../../models/gguf-header";

export type Value = number | string | string[];

/** `tensors`: name, number of values, `ggml_type` and place of each. */
export function gguf(kv: [string, Value][], tensors: [string, number, number, number?][] = [["t", 1, 999]], room = 4096): ByteSource {
  const out: number[] = [];
  const u32 = (n: number) => out.push(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255);
  const u64 = (n: number) => { u32(n); u32(0); };
  const str = (s: string) => { const b = new TextEncoder().encode(s); u64(b.length); out.push(...b); };
  out.push(...new TextEncoder().encode("GGUF"));
  u32(3); u64(tensors.length); u64(kv.length);
  for (const [key, value] of kv) {
    str(key);
    if (typeof value === "number") { u32(4); u32(value); }
    else if (typeof value === "string") { u32(8); str(value); }
    else { u32(9); u32(8); u64(value.length); value.forEach(str); }
  }
  for (const [name, values, type, at = 0] of tensors) { str(name); u32(2); u64(values); u64(1); u32(type); u64(at); }
  // Room for tensors, so that the size is plausible.
  const bytes = new Uint8Array(out.length + room);
  bytes.set(out);
  return { size: bytes.length, read: async (at, n) => bytes.slice(at, at + n) };
}
