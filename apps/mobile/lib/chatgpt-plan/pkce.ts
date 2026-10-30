/**
 * Per-attempt secrets for one authorization: `state`, `nonce` and the PKCE pair (RFC 7636,
 * S256). Pure given a random source; the default reads `crypto.getRandomValues`, which
 * `react-native-get-random-values` provides on device.
 *
 * None of these values is ever logged, persisted or shown. They live in the in-memory sign-in
 * transaction and die with it.
 */

import { base64UrlEncode, hexToBytes } from "../crypto/base64url";
import { sha256Bytes, utf8Bytes } from "../crypto/sha256";

export type RandomBytes = (length: number) => Uint8Array;

export const defaultRandomBytes: RandomBytes = (length) => {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
};

/** 32 random bytes → 43 base64url characters: within RFC 7636's 43–128 and its charset. */
export function randomUrlToken(random: RandomBytes = defaultRandomBytes, bytes = 32): string {
  return base64UrlEncode(random(bytes));
}

/** `BASE64URL(SHA256(ASCII(code_verifier)))` — RFC 7636 §4.2. */
export function s256Challenge(verifier: string): string {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
    throw new Error("PKCE verifier must be 43-128 unreserved characters");
  }
  const digest = hexToBytes(sha256Bytes(utf8Bytes(verifier)));
  if (!digest) throw new Error("sha256 produced non-hex output");
  return base64UrlEncode(digest);
}

export interface AttemptSecrets {
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly challenge: string;
}

/** Fresh state, nonce and PKCE pair for ONE attempt. Never reused across attempts. */
export function newAttemptSecrets(random: RandomBytes = defaultRandomBytes): AttemptSecrets {
  const verifier = randomUrlToken(random);
  return {
    state: randomUrlToken(random),
    nonce: randomUrlToken(random),
    verifier,
    challenge: s256Challenge(verifier),
  };
}
