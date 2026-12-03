/**
 * Typed classification of what OpenAI's token endpoint and API answer. Pure.
 *
 * Nothing here retries, and nothing here moves a request to another billing mode: a
 * ChatGPT-plan failure is reported as a ChatGPT-plan failure. Whether a class is worth a
 * bounded retry is decided by the caller from {@link isTransient}.
 */

/** The plan-sharing error codes the current contract documents. */
export const PLAN_SHARING_ERROR_CODES = [
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_usage_unavailable",
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_unsupported_capability",
  "subscription_sharing_route_not_supported",
  "subscription_sharing_invalid_user",
  "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context",
  "subscription_sharing_user_unavailable",
] as const;
export type PlanSharingErrorCode = (typeof PLAN_SHARING_ERROR_CODES)[number];

export type ApiErrorClass =
  /** The plan's allowance is used up. Stop plan requests; offer Manage usage. No reset time is implied. */
  | "usage_limit"
  /** The plan service is temporarily unavailable. Bounded backoff is reasonable. */
  | "usage_unavailable"
  /** The account cannot use plan sharing (eligibility, user, scope). Not fixed by retrying. */
  | "not_eligible"
  /** The request asked for something plan sharing does not serve. A LODNARB request-shape issue. */
  | "unsupported"
  /** Credentials no longer authorize this: refresh once, then reauthorize. */
  | "auth"
  /** A 403 with no plan code: direct-route admission (policy, region) refused the request. */
  | "forbidden"
  | "rate_limited"
  | "server"
  | "network"
  | "unexpected";

export interface ApiError {
  readonly class: ApiErrorClass;
  /** The structured server code when one was given; never a message text. */
  readonly code: string | null;
  readonly status: number | null;
}

const PLAN_CLASS: Record<PlanSharingErrorCode, ApiErrorClass> = {
  subscription_sharing_usage_limit_exceeded: "usage_limit",
  subscription_sharing_usage_unavailable: "usage_unavailable",
  subscription_sharing_user_not_eligible: "not_eligible",
  subscription_sharing_unsupported_capability: "unsupported",
  subscription_sharing_route_not_supported: "unsupported",
  // A 401 credential failure: one forced refresh, then reconnect only on a terminal refresh
  // error (OpenAI's errors-and-recovery guidance).
  subscription_sharing_invalid_user: "auth",
  chatpass_v2_scope_not_authorized: "not_eligible",
  // Client/grant configuration. Not retried, never another billing mode.
  chatpass_v2_invalid_authorization_context: "not_eligible",
  // User or workspace information temporarily unavailable: bounded backoff.
  subscription_sharing_user_unavailable: "usage_unavailable",
};

/** `{ error: { code } }` or `{ error: "code" }` → the code, if it is a sane identifier. */
export function errorCodeOf(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const e = (body as { error?: unknown }).error;
  const raw = typeof e === "string" ? e : e && typeof e === "object" ? (e as { code?: unknown }).code : null;
  return typeof raw === "string" && /^[A-Za-z0-9_.-]{1,96}$/.test(raw) ? raw : null;
}

export function classifyApiError(status: number | null, body: unknown): ApiError {
  if (status === null) return { class: "network", code: null, status: null };
  const code = errorCodeOf(body);
  if (code && (PLAN_SHARING_ERROR_CODES as readonly string[]).includes(code)) {
    return { class: PLAN_CLASS[code as PlanSharingErrorCode], code, status };
  }
  if (status === 401) return { class: "auth", code, status };
  if (status === 403) return { class: "forbidden", code, status };
  if (status === 429) return { class: "rate_limited", code, status };
  if (status >= 500) return { class: "server", code, status };
  return { class: "unexpected", code, status };
}

export function isTransient(c: ApiErrorClass): boolean {
  return c === "network" || c === "server" || c === "usage_unavailable" || c === "rate_limited";
}

// ---------------------------------------------------------------------------
// Token endpoint (RFC 6749 §5.2)
// ---------------------------------------------------------------------------

export type TokenErrorClass =
  /** The grant (code or refresh token) is dead. A code is discarded; a refresh needs reauth. */
  | "invalid_grant"
  /** The client registration was refused. Reauthorization is required. */
  | "client_rejected"
  /** Another 4xx: the request was refused for a reason retrying will not change. */
  | "rejected"
  | "server"
  | "network"
  | "malformed_response";

export interface TokenError {
  readonly class: TokenErrorClass;
  readonly code: string | null;
  readonly status: number | null;
}

export function classifyTokenError(status: number | null, body: unknown): TokenError {
  if (status === null) return { class: "network", code: null, status };
  const code = errorCodeOf(body);
  if (status >= 500 || status === 429) return { class: "server", code, status };
  if (code === "invalid_grant") return { class: "invalid_grant", code, status };
  if (code === "invalid_client" || code === "unauthorized_client") return { class: "client_rejected", code, status };
  return { class: "rejected", code, status };
}

export function isTransientTokenError(c: TokenErrorClass): boolean {
  return c === "network" || c === "server";
}
