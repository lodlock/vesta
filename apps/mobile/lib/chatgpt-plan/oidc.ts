/**
 * OpenAI OIDC discovery, JWKS, and ID-token validation. Pure apart from the injected `fetch`
 * and the injected RS256 verifier (the native `java.security` primitive on device, Node's
 * crypto in tests) — LODNARB carries no JS crypto/JWT dependency.
 *
 * Token acquisition is NOT identity. An identity is accepted only after every check below
 * passes: RS256 signature against a key from the published JWKS (looked up by `kid`), the
 * discovered issuer, `aud` == the issued client id, `exp` (with a small skew), this attempt's
 * `nonce`, and a non-empty `sub`. The validated `(iss, sub)` is the account identity; email is
 * display metadata only.
 */

import { base64UrlDecode, utf8Decode } from "../crypto/base64url";
import { ID_TOKEN_CLOCK_SKEW_SECONDS, OIDC_DISCOVERY_URL } from "./contract";

export type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text?(): Promise<string>; headers?: { get(name: string): string | null } }>;

/** `(n, e, signingInput, signature)`, the JWK fields and signature as base64url. */
export type Rs256Verifier = (n: string, e: string, signingInput: string, signature: string) => Promise<boolean>;

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export interface OidcDiscovery {
  readonly issuer: string;
  readonly jwksUri: string;
  /** Absent when the provider does not publish one. Sign-out then cannot revoke remotely. */
  readonly revocationEndpoint: string | null;
}

export class OidcError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "OidcError";
  }
}

const isHttpsUrl = (v: unknown): v is string => {
  if (typeof v !== "string") return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
};

/**
 * Parses a discovery document. The issuer must be the one this document was fetched for
 * (OIDC Discovery §4.3): `<issuer>/.well-known/openid-configuration` == the URL we asked.
 */
export function parseDiscovery(doc: unknown, fetchedFrom: string = OIDC_DISCOVERY_URL): OidcDiscovery {
  if (!doc || typeof doc !== "object") throw new OidcError("discovery_malformed", "Discovery document is not an object");
  const d = doc as Record<string, unknown>;
  if (!isHttpsUrl(d.issuer)) throw new OidcError("discovery_malformed", "Discovery issuer is missing or not https");
  const expected = `${d.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
  if (expected !== fetchedFrom) throw new OidcError("discovery_issuer_mismatch", "Discovery issuer does not match its document URL");
  if (!isHttpsUrl(d.jwks_uri)) throw new OidcError("discovery_malformed", "Discovery jwks_uri is missing or not https");
  const revocation = d.revocation_endpoint;
  if (revocation !== undefined && revocation !== null && !isHttpsUrl(revocation)) {
    throw new OidcError("discovery_malformed", "Discovery revocation_endpoint is not https");
  }
  return { issuer: d.issuer, jwksUri: d.jwks_uri, revocationEndpoint: isHttpsUrl(revocation) ? revocation : null };
}

// ---------------------------------------------------------------------------
// JWKS
// ---------------------------------------------------------------------------

export interface RsaJwk {
  readonly kid: string;
  readonly n: string;
  readonly e: string;
}

/**
 * The RSA signing keys of a JWKS. A key that declares another use, another algorithm, or has
 * no `kid` cannot be selected by an ID token's header and is left out.
 */
export function parseJwks(doc: unknown): RsaJwk[] {
  if (!doc || typeof doc !== "object" || !Array.isArray((doc as { keys?: unknown }).keys)) {
    throw new OidcError("jwks_malformed", "JWKS has no keys array");
  }
  const out: RsaJwk[] = [];
  for (const k of (doc as { keys: unknown[] }).keys) {
    if (!k || typeof k !== "object") continue;
    const j = k as Record<string, unknown>;
    if (j.kty !== "RSA" || typeof j.kid !== "string" || typeof j.n !== "string" || typeof j.e !== "string") continue;
    if (j.use !== undefined && j.use !== "sig") continue;
    if (j.alg !== undefined && j.alg !== "RS256") continue;
    out.push({ kid: j.kid, n: j.n, e: j.e });
  }
  return out;
}

// ---------------------------------------------------------------------------
// JWT
// ---------------------------------------------------------------------------

export interface ParsedJwt {
  readonly header: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
  readonly signingInput: string;
  readonly signature: string;
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = base64UrlDecode(segment);
  if (!bytes) return null;
  const text = utf8Decode(bytes);
  if (text === null) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Splits a compact JWS. Null for anything that is not exactly three well-formed segments. */
export function parseJwt(token: string): ParsedJwt | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return null;
  const header = decodeJsonSegment(parts[0]);
  const payload = decodeJsonSegment(parts[1]);
  if (!header || !payload || !base64UrlDecode(parts[2])) return null;
  return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: parts[2] };
}

// ---------------------------------------------------------------------------
// ID-token validation
// ---------------------------------------------------------------------------

export type IdTokenFailure =
  | "malformed"
  | "unsupported_alg"
  | "unknown_kid"
  | "bad_signature"
  | "wrong_issuer"
  | "wrong_audience"
  | "expired"
  | "issued_in_future"
  | "nonce_mismatch"
  | "missing_sub";

export interface ValidatedIdentity {
  readonly issuer: string;
  readonly subject: string;
  /** Display metadata only — never an identity key. */
  readonly email: string | null;
  readonly name: string | null;
  readonly expiresAt: number;
}

export type IdTokenResult =
  | { readonly ok: true; readonly identity: ValidatedIdentity }
  | { readonly ok: false; readonly failure: IdTokenFailure };

export interface IdTokenExpectations {
  readonly issuer: string;
  /** The ISSUED client id — never `dynamic_agent_client`. */
  readonly audience: string;
  readonly nonce: string;
  readonly nowMs: number;
  readonly skewSeconds?: number;
}

const fail = (failure: IdTokenFailure): IdTokenResult => ({ ok: false, failure });

/**
 * Validates an ID token. The signature is checked FIRST among the claim checks' inputs —
 * nothing from an unverified payload is trusted, including which issuer it claims.
 */
export async function validateIdToken(
  token: string,
  keys: readonly RsaJwk[],
  expect: IdTokenExpectations,
  verify: Rs256Verifier,
): Promise<IdTokenResult> {
  const jwt = parseJwt(token);
  if (!jwt) return fail("malformed");
  // Only RS256. `none`, HS256 (a public JWKS used as an HMAC secret) and anything else refused.
  if (jwt.header.alg !== "RS256") return fail("unsupported_alg");
  if (jwt.header.crit !== undefined) return fail("malformed");
  const kid = jwt.header.kid;
  if (typeof kid !== "string") return fail("unknown_kid");
  const key = keys.find((k) => k.kid === kid);
  if (!key) return fail("unknown_kid");
  let verified = false;
  try {
    verified = await verify(key.n, key.e, jwt.signingInput, jwt.signature);
  } catch {
    verified = false;
  }
  if (!verified) return fail("bad_signature");

  const p = jwt.payload;
  if (p.iss !== expect.issuer) return fail("wrong_issuer");
  const aud = p.aud;
  const audiences = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : null;
  if (!audiences || !audiences.includes(expect.audience)) return fail("wrong_audience");
  // OIDC Core §3.1.3.7: with several audiences, `azp` must name this client.
  if (audiences.length > 1 && p.azp !== expect.audience) return fail("wrong_audience");
  if (p.azp !== undefined && p.azp !== expect.audience) return fail("wrong_audience");

  const skew = expect.skewSeconds ?? ID_TOKEN_CLOCK_SKEW_SECONDS;
  const nowS = Math.floor(expect.nowMs / 1000);
  if (typeof p.exp !== "number" || !Number.isFinite(p.exp)) return fail("malformed");
  if (nowS > p.exp + skew) return fail("expired");
  if (p.iat !== undefined && (typeof p.iat !== "number" || p.iat > nowS + skew)) return fail("issued_in_future");

  if (typeof p.nonce !== "string" || p.nonce !== expect.nonce) return fail("nonce_mismatch");
  if (typeof p.sub !== "string" || p.sub.trim().length === 0) return fail("missing_sub");

  return {
    ok: true,
    identity: {
      issuer: p.iss as string,
      subject: p.sub,
      email: typeof p.email === "string" ? p.email : null,
      name: typeof p.name === "string" ? p.name : null,
      expiresAt: p.exp * 1000,
    },
  };
}

// ---------------------------------------------------------------------------
// Fetching (with a small process cache)
// ---------------------------------------------------------------------------

const DISCOVERY_TTL_MS = 60 * 60 * 1000;

export interface OidcClient {
  discovery(): Promise<OidcDiscovery>;
  /** Keys for `kid`. A miss refetches the JWKS once, which is how a key rotation is picked up. */
  keysFor(kid: string | null): Promise<RsaJwk[]>;
  /** Validates an ID token against the discovered issuer and current JWKS. */
  validate(token: string, expect: Omit<IdTokenExpectations, "issuer">): Promise<IdTokenResult>;
}

async function getJson(fetchImpl: FetchLike, url: string, code: string): Promise<unknown> {
  let res;
  try {
    res = await fetchImpl(url, { method: "GET", headers: { Accept: "application/json" } });
  } catch {
    throw new OidcError(`${code}_network`, `Could not reach ${new URL(url).host}`);
  }
  if (!res.ok) throw new OidcError(`${code}_http_${res.status}`, `${new URL(url).host} answered HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new OidcError(`${code}_malformed`, "Response is not JSON");
  }
}

export function createOidcClient(fetchImpl: FetchLike, verify: Rs256Verifier, now: () => number): OidcClient {
  let cached: { at: number; value: OidcDiscovery } | null = null;
  let jwks: RsaJwk[] | null = null;

  const discovery = async () => {
    if (cached && now() - cached.at < DISCOVERY_TTL_MS) return cached.value;
    const value = parseDiscovery(await getJson(fetchImpl, OIDC_DISCOVERY_URL, "discovery"));
    cached = { at: now(), value };
    return value;
  };
  const loadJwks = async () => {
    const d = await discovery();
    jwks = parseJwks(await getJson(fetchImpl, d.jwksUri, "jwks"));
    return jwks;
  };
  const keysFor = async (kid: string | null) => {
    const keys = jwks ?? (await loadJwks());
    if (kid !== null && !keys.some((k) => k.kid === kid)) return loadJwks();
    return keys;
  };
  return {
    discovery,
    keysFor,
    async validate(token, expect) {
      const d = await discovery();
      const kid = parseJwt(token)?.header.kid;
      const keys = await keysFor(typeof kid === "string" ? kid : null);
      return validateIdToken(token, keys, { ...expect, issuer: d.issuer }, verify);
    },
  };
}
