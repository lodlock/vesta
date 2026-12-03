// SHA-256 over a string, in JavaScript.
//
// WHY THIS EXISTS WHEN `lib/native/file-hash.ts` ALREADY HASHES
//
// That one hashes FILES, natively, because model files are multi-GB and
// streaming one through the bridge would be absurd. It cannot hash a string,
// and it returns `null` on any platform without the native module — which is
// the correct answer for a file and the wrong one here.
//
// What needs hashing here is a few kilobytes of model input that LODNARB itself
// composed: the router model's system prompt and the canonical tool surface.
// Both are already in memory as JS strings, both are small, and the digest has
// to be computable in exactly the same way in three places — on device, in
// Jest, and in the build-time freeze test that reads the committed bytes off
// disk. A native-only digest would make the first two disagree with the third
// on any platform the module is missing from, and "cannot verify" would become
// the normal answer on the very check that is supposed to fail closed.
//
// There is no dependency to reach for. The app carries no `expo-crypto`, no
// `js-sha256` and no polyfill, and adding one for 4 KB of input would put a
// transitive dependency in the path of a safety check. So: ~70 lines of FIPS
// 180-4, pinned by test vectors.
//
// UTF-8 IS ENCODED BY HAND, DELIBERATELY
//
// `TextEncoder` is present in Node and in recent Hermes and absent in older
// React Native runtimes. A digest that silently differs between the device and
// CI is worse than no digest at all — it would make a correct artifact look
// tampered with — so the encoder is written out rather than detected. It is the
// standard three-case encoder plus surrogate-pair handling, and a lone
// surrogate becomes U+FFFD, which is what every conforming encoder does.
//
// NOT FOR SECRETS. This is an integrity digest over bytes LODNARB produced and
// can reproduce. It is not a MAC, there is no key, and nothing here resists an
// attacker who can change both the bytes and the digest they are compared
// against — that is what `artifact.sha256` and the manifest's own provenance
// are for.

/** FIPS 180-4 §4.2.2 — the first 32 bits of the fractional parts of the cube roots of the first 64 primes. */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** The UTF-8 bytes of `text`. Written out rather than detecting `TextEncoder` — see the header. */
export function utf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);

    // A high surrogate followed by a low one is one code point above U+FFFF.
    // Either half on its own is unpaired and becomes U+FFFD, which is what a
    // conforming encoder does and what keeps this total.
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : NaN;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }

    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** SHA-256 of the given bytes, as 64 lowercase hex characters. */
export function sha256Bytes(bytes: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  // Padding: 0x80, then zeros to 56 mod 64, then the 64-bit big-endian bit length.
  const bitLength = bytes.length * 8;
  // `ceil`, not `floor(...) + 1`: the padded length is the SMALLEST multiple of
  // 64 that holds the message, the 0x80 and the 8-byte length. When
  // `length + 9` is already a multiple of 64 — every length ≡ 55 (mod 64) —
  // adding a block anyway puts the length field in a block the 0x80 is not in
  // and silently produces a different digest. Caught by the block-boundary test,
  // which is why it tests 55 and 119 rather than only 56 and 64.
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  // The length is written as two 32-bit halves: a single `>>> 32` is not
  // meaningful in JS, and `bitLength` can exceed 2^32 for a 512 MB input.
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  const tail = padded.length - 8;
  padded[tail] = (high >>> 24) & 0xff;
  padded[tail + 1] = (high >>> 16) & 0xff;
  padded[tail + 2] = (high >>> 8) & 0xff;
  padded[tail + 3] = high & 0xff;
  padded[tail + 4] = (low >>> 24) & 0xff;
  padded[tail + 5] = (low >>> 16) & 0xff;
  padded[tail + 6] = (low >>> 8) & 0xff;
  padded[tail + 7] = low & 0xff;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] =
        ((padded[j] << 24) | (padded[j + 1] << 16) | (padded[j + 2] << 8) | padded[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  let hex = "";
  for (let i = 0; i < 8; i += 1) hex += h[i].toString(16).padStart(8, "0");
  return hex;
}

/**
 * SHA-256 of a string's UTF-8 bytes, as 64 lowercase hex characters.
 *
 * Lowercase and unpadded, so the output is directly comparable with a manifest's
 * digest fields, which `manifest.ts` requires in exactly that form and
 * deliberately does not normalize.
 */
export function sha256Utf8(text: string): string {
  return sha256Bytes(utf8Bytes(text));
}
