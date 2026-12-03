/**
 * The official OpenAI "Sign in with ChatGPT" contract, as LODNARB uses it. Constants and pure
 * helpers only. See `docs/chatgpt-plan-oauth.md`.
 *
 * Endpoints that OpenAI publishes through OIDC discovery (issuer, JWKS, revocation) are NOT
 * duplicated here: they are read from {@link OIDC_DISCOVERY_URL} at runtime. The values below
 * are the ones the contract fixes for an agent client and that LODNARB must not let a catalog
 * override or a user patch re-point (a bearer token sent to a typed-in URL is a leaked token).
 */

import { PLATFORM } from "../brand";

export const AUTHORIZATION_ENDPOINT = "https://auth.openai.com/api/accounts/authorize";
export const TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";
export const OIDC_DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
/** The `resource` indicator (RFC 8707) every authorization, exchange and refresh carries. */
export const RESOURCE = "https://api.openai.com/v1";
/** Account-scoped model catalog. Read as `.models[]`. */
export const MODELS_ENDPOINT = "https://api.openai.com/v1/models";

/**
 * The client id of a FIRST authorization. The callback then returns the client id OpenAI
 * issued for this registration, which is what is saved. This value is never persisted as a
 * registration's id — the profile table refuses it outright.
 */
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const AGENT_NAME_HINT = PLATFORM.productName;

export const CALLBACK_HOST = "127.0.0.1";
export const CALLBACK_PATH = "/auth/callback";

export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const REQUESTED_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  PLAN_SCOPE,
] as const;

/** Clock tolerance for `exp`/`iat`. Within the range OIDC implementations conventionally allow. */
export const ID_TOKEN_CLOCK_SKEW_SECONDS = 120;
/** How long one sign-in waits for the browser before the listener is shut down. */
export const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
/** An access token this close to expiry is refreshed before use, if the server allows it yet. */
export const ACCESS_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * Where "Manage usage" goes: ChatGPT's usage settings, the destination OpenAI's Sign in with
 * ChatGPT UI/UX guidance names. Opened in the system browser. LODNARB shows no reset time.
 */
export const MANAGE_USAGE_URL = "https://chatgpt.com/settings/usage";

/** `http://127.0.0.1:<port>/auth/callback` — only the port varies between attempts. */
export function callbackUri(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid loopback port ${port}`);
  return `http://${CALLBACK_HOST}:${port}${CALLBACK_PATH}`;
}

/** Shape of an issued client id. Deliberately loose on content, strict on charset and length. */
const ISSUED_CLIENT_ID = /^[A-Za-z0-9._~-]{1,256}$/;

export function isIssuedClientId(v: unknown): v is string {
  return typeof v === "string" && v !== DYNAMIC_CLIENT_ID && ISSUED_CLIENT_ID.test(v);
}

/** A space-delimited OAuth `scope` value → a deduplicated list, server order kept. */
export function parseScopes(v: unknown): string[] | null {
  if (typeof v !== "string") return null;
  return [...new Set(v.split(" ").filter((s) => s.length > 0))];
}

/**
 * Whether ChatGPT-plan inference is authorized: ONLY when the scopes the server actually
 * granted include {@link PLAN_SCOPE}. A valid identity, an email, a client id or an assumed
 * subscription tier says nothing about it.
 */
export type PlanState =
  /** The granted scopes include the plan scope. */
  | "granted"
  /** The granted scopes were reported and do not include it. */
  | "not_granted"
  /** The token response carried no `scope`, so what was granted is not known. Not enabled. */
  | "scope_unreported";

export function planStateFor(granted: readonly string[] | null): PlanState {
  if (granted === null) return "scope_unreported";
  return granted.includes(PLAN_SCOPE) ? "granted" : "not_granted";
}

/** A short, non-reversible label for a client id in diagnostics: prefix + digest fragment. */
export function clientIdFingerprint(clientId: string, sha256Hex: (s: string) => string): string {
  const prefix = clientId.includes("_") ? clientId.slice(0, clientId.indexOf("_") + 1) : "";
  return `${prefix}…#${sha256Hex(clientId).slice(0, 8)}`;
}
