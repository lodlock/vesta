// Token endpoint requests and responses, earliest_refresh_at, revocation, and the typed
// plan-sharing error classification.

import { PLAN_SHARING_ERROR_CODES, classifyApiError, classifyTokenError, isTransient } from "../errors";
import { exchangeCode, parseEarliestRefreshAt, refreshSession, revokeRefreshToken, sessionFromTokenResponse } from "../tokens";
import { recordingFetch } from "./helpers";

const TOKEN = "https://auth.openai.com/api/accounts/oauth/token";
const now = () => 1_000_000;

const tokenBody = (over: Record<string, unknown> = {}) => ({
  access_token: "AT1", refresh_token: "RT1", id_token: "IDT", token_type: "Bearer", expires_in: 3600,
  scope: "openid offline_access chatgpt.tokens.use.direct", earliest_refresh_at: 1_000_100, ...over,
});

describe("token responses", () => {
  it("keeps every field of the current response, including earliest_refresh_at", () => {
    const r = sessionFromTokenResponse(tokenBody(), 1_000_000, null);
    expect(r).toEqual({
      ok: true,
      session: {
        v: 1, accessToken: "AT1", refreshToken: "RT1", idToken: "IDT", tokenType: "Bearer",
        accessExpiresAt: 1_000_000 + 3_600_000, earliestRefreshAtRaw: "1000100", earliestRefreshAt: 1_000_100_000,
        scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"], receivedAt: 1_000_000,
      },
    });
  });

  it("earliest_refresh_at: epoch seconds, epoch ms, ISO, numeric string; anything else is kept raw, unparsed", () => {
    expect(parseEarliestRefreshAt(1_700_000_000)).toEqual({ raw: "1700000000", at: 1_700_000_000_000 });
    expect(parseEarliestRefreshAt(1_700_000_000_123)).toEqual({ raw: "1700000000123", at: 1_700_000_000_123 });
    expect(parseEarliestRefreshAt("2026-10-29T12:00:00Z")).toEqual({ raw: "2026-10-29T12:00:00Z", at: Date.parse("2026-10-29T12:00:00Z") });
    expect(parseEarliestRefreshAt("1700000000")).toEqual({ raw: "1700000000", at: 1_700_000_000_000 });
    expect(parseEarliestRefreshAt("soon")).toEqual({ raw: "soon", at: null });
    expect(parseEarliestRefreshAt(undefined)).toEqual({ raw: null, at: null });
    expect(parseEarliestRefreshAt({})).toEqual({ raw: null, at: null });
  });

  it("an omitted scope keeps the previous grant's scopes; an omitted refresh token keeps the current one", () => {
    const prev = (sessionFromTokenResponse(tokenBody(), 1, null) as { ok: true; session: never }).session;
    const r = sessionFromTokenResponse({ access_token: "AT2", expires_in: 60 }, 2, prev);
    expect(r).toMatchObject({ ok: true, session: { accessToken: "AT2", refreshToken: "RT1", idToken: "IDT",
      scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"], earliestRefreshAt: null } });
  });

  it("a first response without scope reports scopes as unknown, not as granted", () => {
    expect(sessionFromTokenResponse(tokenBody({ scope: undefined }), 1, null)).toMatchObject({ ok: true, session: { scopes: null } });
  });

  it("malformed: no access token, non-bearer type, non-string scope", () => {
    for (const b of [{}, tokenBody({ access_token: "" }), tokenBody({ token_type: "mac" }), tokenBody({ scope: 5 }), null]) {
      expect(sessionFromTokenResponse(b, 1, null)).toMatchObject({ ok: false, error: { class: "malformed_response" } });
    }
  });
});

describe("token endpoint requests", () => {
  it("code exchange: issued client id, original verifier, exact redirect URI, resource, no secret", async () => {
    const { fetch, calls } = recordingFetch({ [TOKEN]: () => ({ status: 200, body: tokenBody() }) });
    const r = await exchangeCode(fetch, { clientId: "oaiapp_1", code: "CODE", verifier: "V".repeat(43),
      redirectUri: "http://127.0.0.1:5000/auth/callback" }, now);
    expect(r.ok).toBe(true);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].form).toEqual({ grant_type: "authorization_code", code: "CODE", redirect_uri: "http://127.0.0.1:5000/auth/callback",
      client_id: "oaiapp_1", code_verifier: "V".repeat(43), resource: "https://api.openai.com/v1" });
  });

  it("invalid_grant on exchange is its own class", async () => {
    const { fetch } = recordingFetch({ [TOKEN]: () => ({ status: 400, body: { error: "invalid_grant" } }) });
    expect(await exchangeCode(fetch, { clientId: "c", code: "x", verifier: "v", redirectUri: "r" }, now))
      .toEqual({ ok: false, error: { class: "invalid_grant", code: "invalid_grant", status: 400 } });
  });

  it("refresh: issued client id, current refresh token, resource — and no scope", async () => {
    const { fetch, calls } = recordingFetch({ [TOKEN]: () => ({ status: 200, body: tokenBody({ access_token: "AT2", refresh_token: "RT2" }) }) });
    const current = (sessionFromTokenResponse(tokenBody(), 1, null) as { ok: true; session: never }).session;
    const r = await refreshSession(fetch, "oaiapp_1", current, now);
    expect(calls[0].form).toEqual({ grant_type: "refresh_token", client_id: "oaiapp_1", refresh_token: "RT1", resource: "https://api.openai.com/v1" });
    expect(calls[0].form).not.toHaveProperty("scope");
    expect(r).toMatchObject({ ok: true, session: { accessToken: "AT2", refreshToken: "RT2" } });
  });

  it("revocation: refresh token + hint + issued client id; outcomes are classified", async () => {
    const ep = "https://auth.openai.com/oauth/revoke";
    const { fetch, calls } = recordingFetch({ [ep]: () => ({ status: 200, body: {} }) });
    expect(await revokeRefreshToken(fetch, ep, "oaiapp_1", "RT")).toBe("confirmed");
    expect(calls[0].form).toEqual({ token: "RT", token_type_hint: "refresh_token", client_id: "oaiapp_1" });
    expect(await revokeRefreshToken(recordingFetch({ [ep]: () => ({ status: 503, body: null }) }).fetch, ep, "c", "RT")).toBe("not_confirmed");
    expect(await revokeRefreshToken(recordingFetch({ [ep]: () => "network_error" }).fetch, ep, "c", "RT")).toBe("not_confirmed");
    expect(await revokeRefreshToken(recordingFetch({ [ep]: () => ({ status: 400, body: {} }) }).fetch, ep, "c", "RT")).toBe("rejected");
    expect(await revokeRefreshToken(fetch, null, "c", "RT")).toBe("no_endpoint");
    expect(await revokeRefreshToken(fetch, ep, "c", null)).toBe("nothing_to_revoke");
  });
});

describe("error classification", () => {
  it("every documented plan-sharing code has a class; usage limit and unavailability are distinct", () => {
    const classes = Object.fromEntries(PLAN_SHARING_ERROR_CODES.map((c) => [c, classifyApiError(429, { error: { code: c } }).class]));
    expect(classes).toEqual({
      subscription_sharing_usage_limit_exceeded: "usage_limit",
      subscription_sharing_usage_unavailable: "usage_unavailable",
      subscription_sharing_user_not_eligible: "not_eligible",
      subscription_sharing_unsupported_capability: "unsupported",
      subscription_sharing_route_not_supported: "unsupported",
      subscription_sharing_invalid_user: "auth",
      chatpass_v2_scope_not_authorized: "not_eligible",
      chatpass_v2_invalid_authorization_context: "not_eligible",
      subscription_sharing_user_unavailable: "usage_unavailable",
    });
    expect(classifyApiError(403, { detail: "region" })).toEqual({ class: "forbidden", code: null, status: 403 });
  });

  it("only availability-type failures are transient; a usage limit is not retried", () => {
    expect(isTransient("usage_limit")).toBe(false);
    expect(isTransient("not_eligible")).toBe(false);
    expect(isTransient("usage_unavailable")).toBe(true);
    expect(isTransient("network")).toBe(true);
  });

  it("generic statuses, and a non-identifier code is not echoed", () => {
    expect(classifyApiError(401, {})).toEqual({ class: "auth", code: null, status: 401 });
    expect(classifyApiError(502, null)).toMatchObject({ class: "server" });
    expect(classifyApiError(null, null)).toMatchObject({ class: "network" });
    expect(classifyApiError(400, { error: { code: "has spaces <b>" } })).toEqual({ class: "unexpected", code: null, status: 400 });
  });

  it("token errors: invalid_grant / client refusal are terminal classes, 5xx and network transient", () => {
    expect(classifyTokenError(400, { error: "invalid_grant" }).class).toBe("invalid_grant");
    expect(classifyTokenError(401, { error: "invalid_client" }).class).toBe("client_rejected");
    expect(classifyTokenError(400, { error: "invalid_request" }).class).toBe("rejected");
    expect(classifyTokenError(503, null).class).toBe("server");
    expect(classifyTokenError(null, null).class).toBe("network");
  });
});
