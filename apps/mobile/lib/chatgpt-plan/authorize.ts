/**
 * The authorization request and the callback it comes back as. Pure.
 *
 * Two kinds of attempt:
 *
 *   new registration   client_id=dynamic_agent_client + agent_name_hint. The callback carries
 *                      the client id OpenAI issued, which is saved BEFORE the code is exchanged.
 *   reauthorization    client_id=<the profile's saved issued id>, no agent_name_hint. The
 *                      callback may omit client_id; if it names a DIFFERENT one it is refused.
 *
 * `ext_agent_host_id` is this installation's host id in both. It identifies the host, not the
 * registration: an issued client id may be used from several hosts.
 */

import {
  AGENT_NAME_HINT,
  AUTHORIZATION_ENDPOINT,
  DYNAMIC_CLIENT_ID,
  REQUESTED_SCOPES,
  RESOURCE,
  isIssuedClientId,
  parseScopes,
} from "./contract";

export type AttemptKind =
  | { readonly kind: "new" }
  | {
      readonly kind: "reauth";
      readonly profileId: string;
      readonly clientId: string;
      /** The retained ID token of THIS profile, when it still has one. */
      readonly idTokenHint: string | null;
      /** The saved email of THIS profile, when it has one. */
      readonly loginHint: string | null;
    };

export interface AuthorizationParams {
  readonly attempt: AttemptKind;
  readonly hostId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly challenge: string;
}

/**
 * The exact authorization URL. Parameter order is fixed so the test can pin it byte for byte.
 * Contains `id_token_hint` on a reauthorization: never log or persist the result.
 */
export function buildAuthorizationUrl(p: AuthorizationParams): string {
  const isNew = p.attempt.kind === "new";
  const fields: [string, string][] = [
    ["client_id", isNew ? DYNAMIC_CLIENT_ID : (p.attempt as Extract<AttemptKind, { kind: "reauth" }>).clientId],
    ...(isNew ? [["agent_name_hint", AGENT_NAME_HINT] as [string, string]] : []),
    ["ext_agent_host_id", p.hostId],
    ["response_type", "code"],
    ["redirect_uri", p.redirectUri],
    ["scope", REQUESTED_SCOPES.join(" ")],
    ["resource", RESOURCE],
    ["state", p.state],
    ["nonce", p.nonce],
    ["code_challenge_method", "S256"],
    ["code_challenge", p.challenge],
  ];
  if (p.attempt.kind === "reauth") {
    if (p.attempt.loginHint) fields.push(["login_hint", p.attempt.loginHint]);
    if (p.attempt.idTokenHint) fields.push(["id_token_hint", p.attempt.idTokenHint]);
  }
  return `${AUTHORIZATION_ENDPOINT}?${fields.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`;
}

/** What the native listener hands back for the ONE accepted callback request. */
export interface CallbackParams {
  readonly code?: string;
  readonly state?: string;
  readonly client_id?: string;
  readonly scope?: string;
  readonly error?: string;
  readonly error_description?: string;
}

export type CallbackOutcome =
  | {
      readonly kind: "code";
      readonly code: string;
      /** The issued client id to exchange with: the callback's (new) or the profile's (reauth). */
      readonly clientId: string;
      /** True when this callback is what issued the client id (a new registration). */
      readonly newlyIssued: boolean;
      readonly callbackScopes: string[] | null;
    }
  | { readonly kind: "oauth_error"; readonly error: string }
  | {
      readonly kind: "refused";
      readonly reason:
        | "state_mismatch"
        | "missing_code"
        | "missing_issued_client_id"
        | "invalid_issued_client_id"
        | "client_id_mismatch";
    };

const OAUTH_ERROR = /^[\x20-\x21\x23-\x5B\x5D-\x7E]{1,128}$/; // RFC 6749 error charset

/** Constant-time string comparison (the strings are not secret from each other, but cheap to do right). */
function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Interprets the callback for an attempt. The native listener already ignored requests with
 * the wrong state; this re-checks, because the transaction's owner is TypeScript.
 */
export function interpretCallback(attempt: AttemptKind, expectedState: string, p: CallbackParams): CallbackOutcome {
  if (typeof p.state !== "string" || !sameString(p.state, expectedState)) return { kind: "refused", reason: "state_mismatch" };
  if (typeof p.error === "string") {
    return { kind: "oauth_error", error: OAUTH_ERROR.test(p.error) ? p.error : "invalid_error_code" };
  }
  if (typeof p.code !== "string" || p.code.length === 0) return { kind: "refused", reason: "missing_code" };
  const callbackScopes = parseScopes(p.scope);

  if (attempt.kind === "new") {
    if (p.client_id === undefined) return { kind: "refused", reason: "missing_issued_client_id" };
    if (!isIssuedClientId(p.client_id)) return { kind: "refused", reason: "invalid_issued_client_id" };
    return { kind: "code", code: p.code, clientId: p.client_id, newlyIssued: true, callbackScopes };
  }
  if (p.client_id !== undefined && p.client_id !== attempt.clientId) return { kind: "refused", reason: "client_id_mismatch" };
  return { kind: "code", code: p.code, clientId: attempt.clientId, newlyIssued: false, callbackScopes };
}
