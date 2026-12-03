// The one redaction rule for diagnostic text, on the TypeScript side.
//
// Raw runtime errors are internal. Anything persisted, displayed or exported
// as diagnostic text must have passed through `redactSecrets` first.
//
// The rule is NOT new policy. Its first two patterns are `LodnarbNpuModule.redactSecrets` —
// the same patterns and the same replacements — so a line the native capture
// already blanked comes out of here unchanged, and a string the native side
// never blanked (an `initError`, a rejection's message, a probe's
// `error`) gets the treatment the captured log lines always had. The whole rule
// (those two plus the OAuth patterns) is `LodnarbSecretRedaction.redactSecrets`.
// Parity with both Kotlin files is asserted by `__tests__/secret-redaction.test.ts`
// against the source, so they cannot drift apart silently.
//
// What it blanks is deliberately narrow and pinned (the OAuth additions are listed beside
// their patterns below):
//
//   - a query parameter whose NAME says its value is a credential
//     (`?hf_token=…`, `&X-Amz-Signature=…`): the name survives, the value goes;
//   - `Bearer …` / `Basic …` followed by at least eight credential characters:
//     the scheme survives, the value goes.
//
// It never replaces a whole message, so an error class, a code, a stage and the
// prose around a credential all stay readable. It is idempotent — `REDACTED`
// is itself eight credential characters, so a second pass rewrites it to
// itself — which is what lets the bridge and the report builder both apply it
// without producing `REDACTED REDACTED` artefacts.

/** A credential-named query parameter. Same bytes as Kotlin `SECRET_QUERY_PARAM`. */
const SECRET_QUERY_PARAM =
  /([?&][A-Za-z0-9_-]*(?:token|signature|credential|secret|password|accesskey|apikey)[A-Za-z0-9_-]*)=[^&\s"']+/gi;

/** `Bearer …` / `Basic …`. Same pattern as Kotlin `AUTH_SCHEME_TOKEN`, with its `\b`. */
const AUTH_SCHEME_TOKEN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

// The three below exist for OAuth (Sign in with ChatGPT), and are the same bytes as
// `LodnarbSecretRedaction.kt` (the always-built native twin; `LodnarbNpuModule` keeps the two
// above, which is all GenieX log capture needs):
//
//   - an authorization-flow parameter whose value is a credential or ties one to an attempt
//     (`code`, `code_verifier`, `state`, `nonce`, `login_hint`) — in a URL, a fragment or a
//     form body, where the first field has no `?`/`&` before it;
//   - a credential field of a JSON token response (`"refresh_token": "…"`);
//   - a bare JWT (an ID token pasted without a parameter name around it).

/** An OAuth flow parameter. Same bytes as Kotlin `OAUTH_FLOW_PARAM`. */
const OAUTH_FLOW_PARAM = /((?:^|[?&#\s])(?:code|code_verifier|state|nonce|login_hint))=[^&\s"'#]+/gi;

/** A credential field in a JSON body. Same bytes as Kotlin `JSON_CREDENTIAL_FIELD`. */
const JSON_CREDENTIAL_FIELD = /"((?:access|refresh|id)_token|code|code_verifier)"\s*:\s*"[^"]*"/gi;

/** A compact JWS whose header starts `{"…` (base64url `eyJ`). Same bytes as Kotlin `BARE_JWT`. */
const BARE_JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;

/** Exported for the parity test only. */
export const REDACTION_PATTERNS = {
  SECRET_QUERY_PARAM: SECRET_QUERY_PARAM.source,
  AUTH_SCHEME_TOKEN: AUTH_SCHEME_TOKEN.source,
  OAUTH_FLOW_PARAM: OAUTH_FLOW_PARAM.source,
  JSON_CREDENTIAL_FIELD: JSON_CREDENTIAL_FIELD.source,
  BARE_JWT: BARE_JWT.source,
} as const;

/** Blanks anything credential-shaped in diagnostic text, keeping everything else. */
export function redactSecrets(text: string): string {
  return text
    .replace(SECRET_QUERY_PARAM, "$1=REDACTED")
    .replace(AUTH_SCHEME_TOKEN, "$1 REDACTED")
    .replace(OAUTH_FLOW_PARAM, "$1=REDACTED")
    .replace(JSON_CREDENTIAL_FIELD, '"$1":"REDACTED"')
    .replace(BARE_JWT, "REDACTED_JWT");
}

/** {@link redactSecrets} for an optional field: absent stays absent. */
export function redactOptional<T extends string | null | undefined>(text: T): T {
  return (typeof text === "string" ? redactSecrets(text) : text) as T;
}

/**
 * The same thrown value, with its text redacted.
 *
 * In place, on purpose: a native rejection's IDENTITY is what control flow
 * reads — its `code` (`NPU_LOAD_FAILED`, …), its class, and the SDK's own fixed
 * sentences that `backend-failure-classification.ts` matches exactly — and none
 * of those contain a credential, so none of them change. Only a credential
 * value is lost, and nothing in the app needs one. `stack` is redacted too,
 * because on Hermes and V8 it begins with the message.
 */
export function redactThrown(err: unknown): unknown {
  if (typeof err === "string") return redactSecrets(err);
  if (err instanceof Error) {
    const message = redactSecrets(err.message);
    if (message !== err.message) err.message = message;
    if (typeof err.stack === "string") {
      const stack = redactSecrets(err.stack);
      if (stack !== err.stack) err.stack = stack;
    }
  }
  return err;
}

/**
 * Every string inside a value that exists only to be shown, redacted.
 *
 * For a report whose sole purpose is diagnostics (a log capture, an installed
 * listing). NEVER for a result the app acts on: a model path or a hub name that
 * happened to read like `basic xxxxxxxx` would be rewritten, and the next load
 * would ask for a file that does not exist.
 */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) out[key] = redactDeep(v);
    return out as T;
  }
  return value;
}
