// Shared fixtures for the ChatGPT-plan suites: a real RSA key pair and RS256 signer/verifier
// (Node's crypto — the device uses java.security), a secure-store fake with the native store's
// generation/CAS semantics, a recording fetch, and a real-SQLite boot.

import crypto from "crypto";

import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";
import type { SecretRead, SecretStorePort, SecretWrite } from "../credentials";
import type { Rs256Verifier } from "../oidc";

export const ISSUER = "https://auth.openai.com";
export const DISCOVERY = {
  issuer: ISSUER,
  jwks_uri: "https://auth.openai.com/.well-known/jwks.json",
  revocation_endpoint: "https://auth.openai.com/oauth/revoke",
};

export function rsaKey(kid: string) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as { n: string; e: string };
  return { kid, privateKey, jwk: { kty: "RSA", kid, use: "sig", alg: "RS256", n: jwk.n, e: jwk.e } };
}

export type Key = ReturnType<typeof rsaKey>;

const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

export function signJwt(key: Key, payload: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const input = `${b64u({ alg: "RS256", typ: "JWT", kid: key.kid, ...header })}.${b64u(payload)}`;
  const sig = crypto.sign("sha256", Buffer.from(input), key.privateKey).toString("base64url");
  return `${input}.${sig}`;
}

export const nodeVerifier: Rs256Verifier = async (n, e, input, sig) => {
  const pub = crypto.createPublicKey({ key: { kty: "RSA", n, e }, format: "jwk" });
  return crypto.verify("sha256", Buffer.from(input), pub, Buffer.from(sig, "base64url"));
};

/** Deterministic "random" bytes so state/nonce/verifier are reproducible per test. */
export function seededRandom(seed = 1) {
  let x = seed;
  return (n: number) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      out[i] = x & 0xff;
    }
    return out;
  };
}

/** The native store's contract: generation per ref, CAS on write, unreadable is reported. */
export class FakeSecretStore implements SecretStorePort {
  readonly blobs = new Map<string, { json: string; generation: number; unreadable?: string }>();
  writes: { ref: string; expected: number }[] = [];

  async read(ref: string): Promise<SecretRead> {
    const b = this.blobs.get(ref);
    if (!b) return { status: "missing" };
    if (b.unreadable) return { status: "unreadable", reason: b.unreadable, generation: b.generation };
    return { status: "ok", json: b.json, generation: b.generation };
  }

  async write(ref: string, json: string, expected: number): Promise<SecretWrite> {
    this.writes.push({ ref, expected });
    const current = this.blobs.get(ref)?.generation ?? 0;
    if (expected !== -1 && expected !== current) return { status: "conflict", currentGeneration: current };
    this.blobs.set(ref, { json, generation: current + 1 });
    return { status: "ok", generation: current + 1 };
  }

  async delete(ref: string): Promise<void> {
    this.blobs.delete(ref);
  }

  session(ref: string): Record<string, unknown> | null {
    const b = this.blobs.get(ref);
    return b ? JSON.parse(b.json) : null;
  }
}

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  form: Record<string, string> | null;
}

type RouteResult = { status: number; body: unknown } | "network_error";
export type Route = (call: FetchCall) => RouteResult | Promise<RouteResult>;

/** A fetch that routes by URL and records every call (with its form body decoded). */
export function recordingFetch(routes: Record<string, Route>) {
  const calls: FetchCall[] = [];
  const fetchImpl = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const form = init.body && init.headers?.["Content-Type"] === "application/x-www-form-urlencoded"
      ? Object.fromEntries(new URLSearchParams(init.body)) : null;
    const call: FetchCall = { url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body, form };
    calls.push(call);
    const route = routes[url];
    if (!route) throw new Error(`unrouted ${url}`);
    const r = await route(call);
    if (r === "network_error") throw new TypeError("Network request failed");
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
  return { fetch: fetchImpl, calls };
}

export function jwksRoute(...keys: Key[]): Route {
  return () => ({ status: 200, body: { keys: keys.map((k) => k.jwk) } });
}

/** Real SQLite behind `database.ts`, fresh modules per boot. */
export function sqliteHarness() {
  let file: ReturnType<typeof tempSqliteFile> | null = null;
  return {
    start(): void {
      file = tempSqliteFile();
    },
    stop(): void {
      file?.dispose();
      file = null;
    },
    get raw() {
      if (!file) throw new Error("harness not started");
      return file.raw;
    },
    db() {
      if (!file) throw new Error("harness not started");
      return expoSqliteOver(file.raw);
    },
  };
}
