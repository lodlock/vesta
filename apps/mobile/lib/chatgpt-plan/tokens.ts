/**
 * OpenAI token endpoint calls (code exchange, refresh, revocation) and the SECRET session
 * shape they produce. Pure apart from the injected `fetch`.
 *
 * Public client: no client secret, no partner key. Every exchange and refresh carries the
 * `resource` indicator. A refresh never sends `scope`.
 *
 * The secret session is what goes into the native secure store as ONE blob per profile, so a
 * refresh replaces access token, rotated refresh token, expiry, `earliest_refresh_at` and
 * scopes together or not at all. It never goes to SQLite, a log, a diagnostic or a prompt.
 */

import { RESOURCE, TOKEN_ENDPOINT, parseScopes } from "./contract";
import { classifyTokenError, type TokenError } from "./errors";
import type { FetchLike } from "./oidc";

export const SECRET_SESSION_VERSION = 1;

/** The secret blob. Field names are short-lived inside the encrypted store only. */
export interface SecretSession {
  readonly v: typeof SECRET_SESSION_VERSION;
  readonly accessToken: string;
  readonly refreshToken: string | null;
  /** Retained for `id_token_hint` on reauthorization of THIS profile only. */
  readonly idToken: string | null;
  readonly tokenType: string | null;
  /** Epoch ms, computed from `expires_in` at receipt. Null when the server gave none. */
  readonly accessExpiresAt: number | null;
  /** The server's `earliest_refresh_at` exactly as received, plus its parsed instant if parseable. */
  readonly earliestRefreshAtRaw: string | null;
  readonly earliestRefreshAt: number | null;
  /** Granted scopes, null when the response did not report them. */
  readonly scopes: readonly string[] | null;
  readonly receivedAt: number;
}

export function parseSecretSession(json: string): SecretSession | null {
  try {
    const o = JSON.parse(json) as Partial<SecretSession>;
    if (!o || o.v !== SECRET_SESSION_VERSION || typeof o.accessToken !== "string" || !o.accessToken) return null;
    return o as SecretSession;
  } catch {
    return null;
  }
}

/**
 * `earliest_refresh_at` → epoch ms, without inventing a meaning. A number is read as epoch
 * seconds (or ms when already that large), a string as an ISO instant or a numeric string.
 * Anything else stays unparsed (null) and only the raw value is kept.
 */
export function parseEarliestRefreshAt(v: unknown): { raw: string | null; at: number | null } {
  if (v === undefined || v === null) return { raw: null, at: null };
  const raw = typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null;
  if (raw === null) return { raw: null, at: null };
  const num = typeof v === "number" ? v : /^\d+(\.\d+)?$/.test(v as string) ? Number(v) : NaN;
  if (Number.isFinite(num) && num > 0) return { raw, at: num >= 1e12 ? Math.round(num) : Math.round(num * 1000) };
  const parsed = Date.parse(raw);
  return { raw, at: Number.isFinite(parsed) ? parsed : null };
}

export type TokenResponseResult =
  | { readonly ok: true; readonly session: SecretSession }
  | { readonly ok: false; readonly error: TokenError };

/**
 * A successful token response → a secret session. `previous` supplies what a refresh may
 * legitimately omit: RFC 6749 §5.1 lets an omitted `scope` mean "unchanged", and a refresh
 * response without a new refresh token leaves the current one in place.
 */
export function sessionFromTokenResponse(body: unknown, receivedAt: number, previous: SecretSession | null): TokenResponseResult {
  const malformed: TokenResponseResult = { ok: false, error: { class: "malformed_response", code: null, status: 200 } };
  if (!body || typeof body !== "object") return malformed;
  const b = body as Record<string, unknown>;
  if (typeof b.access_token !== "string" || b.access_token.length === 0) return malformed;
  if (b.token_type !== undefined && (typeof b.token_type !== "string" || b.token_type.toLowerCase() !== "bearer")) return malformed;
  const expiresIn = typeof b.expires_in === "number" && Number.isFinite(b.expires_in) && b.expires_in > 0 ? b.expires_in : null;
  const scopes = b.scope === undefined ? (previous ? previous.scopes : null) : parseScopes(b.scope);
  if (b.scope !== undefined && scopes === null) return malformed;
  const earliest = parseEarliestRefreshAt(b.earliest_refresh_at);
  return {
    ok: true,
    session: {
      v: SECRET_SESSION_VERSION,
      accessToken: b.access_token,
      refreshToken: typeof b.refresh_token === "string" && b.refresh_token ? b.refresh_token : previous?.refreshToken ?? null,
      idToken: typeof b.id_token === "string" && b.id_token ? b.id_token : previous?.idToken ?? null,
      tokenType: typeof b.token_type === "string" ? b.token_type : null,
      accessExpiresAt: expiresIn === null ? null : receivedAt + expiresIn * 1000,
      earliestRefreshAtRaw: earliest.raw,
      earliestRefreshAt: earliest.at,
      scopes,
      receivedAt,
    },
  };
}

const form = (fields: Record<string, string>) =>
  Object.entries(fields).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");

interface RawResponse {
  status: number | null;
  body: unknown;
}

async function postForm(fetchImpl: FetchLike, url: string, fields: Record<string, string>): Promise<RawResponse> {
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form(fields),
    });
  } catch {
    return { status: null, body: null };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

export interface CodeExchange {
  readonly clientId: string;
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
}

/** Authorization-code exchange (RFC 6749 §4.1.3 + PKCE + RFC 8707 resource). */
export async function exchangeCode(fetchImpl: FetchLike, x: CodeExchange, now: () => number): Promise<TokenResponseResult> {
  const r = await postForm(fetchImpl, TOKEN_ENDPOINT, {
    grant_type: "authorization_code",
    code: x.code,
    redirect_uri: x.redirectUri,
    client_id: x.clientId,
    code_verifier: x.verifier,
    resource: RESOURCE,
  });
  if (r.status !== 200) return { ok: false, error: classifyTokenError(r.status, r.body) };
  return sessionFromTokenResponse(r.body, now(), null);
}

/** Refresh (RFC 6749 §6). No `scope`: the grant keeps what it had. */
export async function refreshSession(fetchImpl: FetchLike, clientId: string, current: SecretSession, now: () => number): Promise<TokenResponseResult> {
  if (!current.refreshToken) return { ok: false, error: { class: "invalid_grant", code: "no_refresh_token", status: null } };
  const r = await postForm(fetchImpl, TOKEN_ENDPOINT, {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: current.refreshToken,
    resource: RESOURCE,
  });
  if (r.status !== 200) return { ok: false, error: classifyTokenError(r.status, r.body) };
  return sessionFromTokenResponse(r.body, now(), current);
}

export type RevocationOutcome =
  /** The endpoint answered 200. */
  | "confirmed"
  /** The endpoint refused the request (4xx). The token is cleared locally anyway. */
  | "rejected"
  /** Network failure or 5xx: remote revocation is NOT confirmed. */
  | "not_confirmed"
  /** Discovery published no revocation endpoint. */
  | "no_endpoint"
  /** There was no refresh token to revoke. */
  | "nothing_to_revoke";

/** RFC 7009 revocation of the refresh token. */
export async function revokeRefreshToken(
  fetchImpl: FetchLike,
  endpoint: string | null,
  clientId: string,
  refreshToken: string | null,
): Promise<RevocationOutcome> {
  if (!refreshToken) return "nothing_to_revoke";
  if (!endpoint) return "no_endpoint";
  const r = await postForm(fetchImpl, endpoint, { token: refreshToken, token_type_hint: "refresh_token", client_id: clientId });
  if (r.status === 200) return "confirmed";
  if (r.status === null || r.status >= 500 || r.status === 429) return "not_confirmed";
  return "rejected";
}
