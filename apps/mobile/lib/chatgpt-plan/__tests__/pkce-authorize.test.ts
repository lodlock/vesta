// PKCE (RFC 7636 vectors), base64url strictness, the exact authorization URL, the loopback
// callback URI, and how a callback is interpreted for new vs returning registrations.

import crypto from "crypto";

import { base64UrlDecode, base64UrlEncode, utf8Decode } from "../../crypto/base64url";
import { buildAuthorizationUrl, interpretCallback, type AttemptKind } from "../authorize";
import { DYNAMIC_CLIENT_ID, callbackUri, isIssuedClientId, parseScopes, planStateFor } from "../contract";
import { newAttemptSecrets, randomUrlToken, s256Challenge } from "../pkce";
import { seededRandom } from "./helpers";

describe("PKCE", () => {
  it("matches RFC 7636 Appendix B", () => {
    const octets = new Uint8Array([116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212,
      37, 77, 105, 214, 191, 240, 91, 88, 5, 88, 83, 132, 141, 121]);
    const verifier = base64UrlEncode(octets);
    expect(verifier).toBe("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
    expect(s256Challenge(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("verifier and challenge are unpadded base64url within RFC 7636 bounds", () => {
    const s = newAttemptSecrets(seededRandom(7));
    expect(s.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.challenge).toBe(crypto.createHash("sha256").update(s.verifier).digest("base64url"));
  });

  it("every attempt gets fresh state, nonce and verifier", () => {
    const rnd = seededRandom(3);
    const a = newAttemptSecrets(rnd);
    const b = newAttemptSecrets(rnd);
    expect(new Set([a.state, a.nonce, a.verifier, b.state, b.nonce, b.verifier]).size).toBe(6);
  });

  it("refuses a verifier outside RFC 7636's length/charset", () => {
    expect(() => s256Challenge("short")).toThrow();
    expect(() => s256Challenge("a".repeat(129))).toThrow();
    expect(() => s256Challenge(`${"a".repeat(42)}=`)).toThrow();
  });

  it("randomUrlToken has 256 bits by default", () => {
    expect(randomUrlToken(seededRandom(1))).toHaveLength(43);
  });
});

describe("base64url", () => {
  it("round-trips against Node for every length mod 3", () => {
    for (let n = 0; n < 40; n += 1) {
      const bytes = crypto.randomBytes(n);
      const enc = base64UrlEncode(new Uint8Array(bytes));
      expect(enc).toBe(bytes.toString("base64url"));
      expect(Buffer.from(base64UrlDecode(enc)!)).toEqual(bytes);
    }
  });

  it("decoding is strict: padding, standard alphabet, impossible length and non-zero tail bits are refused", () => {
    expect(base64UrlDecode("YQ==")).toBeNull();
    expect(base64UrlDecode("a+b/")).toBeNull();
    expect(base64UrlDecode("abcde")).toBeNull();
    expect(base64UrlDecode("YR")).toBeNull(); // "YQ" is canonical for "a"
    expect(utf8Decode(new Uint8Array([0xc3]))).toBeNull();
    expect(utf8Decode(new Uint8Array([0xe2, 0x82, 0xac]))).toBe("€");
  });
});

describe("callback URI", () => {
  it("is http://127.0.0.1:<port>/auth/callback — never localhost; only the port varies", () => {
    expect(callbackUri(49152)).toBe("http://127.0.0.1:49152/auth/callback");
    expect(callbackUri(8080)).toBe("http://127.0.0.1:8080/auth/callback");
    expect(callbackUri(1)).not.toContain("localhost");
    expect(() => callbackUri(0)).toThrow();
    expect(() => callbackUri(70000)).toThrow();
  });
});

const BASE = {
  hostId: "urn:uuid:3f1c1a52-6a5e-4b6f-9a3b-2f0b8c5d7e91",
  redirectUri: "http://127.0.0.1:50123/auth/callback",
  state: "STATE_abc",
  nonce: "NONCE_def",
  challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
};

describe("authorization URL", () => {
  it("first registration: exact URL, dynamic client, agent_name_hint, every scope, resource", () => {
    expect(buildAuthorizationUrl({ ...BASE, attempt: { kind: "new" } })).toBe(
      "https://auth.openai.com/api/accounts/authorize" +
        "?client_id=dynamic_agent_client" +
        "&agent_name_hint=LODNARB" +
        "&ext_agent_host_id=urn%3Auuid%3A3f1c1a52-6a5e-4b6f-9a3b-2f0b8c5d7e91" +
        "&response_type=code" +
        "&redirect_uri=http%3A%2F%2F127.0.0.1%3A50123%2Fauth%2Fcallback" +
        "&scope=openid%20profile%20email%20offline_access%20resource.invoke%20chatgpt.tokens.use.direct" +
        "&resource=https%3A%2F%2Fapi.openai.com%2Fv1" +
        "&state=STATE_abc" +
        "&nonce=NONCE_def" +
        "&code_challenge_method=S256" +
        "&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("reauthorization: issued client id, no agent_name_hint, hints only when given", () => {
    const attempt: AttemptKind = { kind: "reauth", profileId: "p1", clientId: "oaiapp_123", idTokenHint: "eyJ.h.s", loginHint: "a@b.c" };
    const url = new URL(buildAuthorizationUrl({ ...BASE, attempt }));
    expect(url.searchParams.get("client_id")).toBe("oaiapp_123");
    expect(url.searchParams.has("agent_name_hint")).toBe(false);
    expect(url.searchParams.get("ext_agent_host_id")).toBe(BASE.hostId);
    expect(url.searchParams.get("login_hint")).toBe("a@b.c");
    expect(url.searchParams.get("id_token_hint")).toBe("eyJ.h.s");

    const bare = new URL(buildAuthorizationUrl({ ...BASE, attempt: { ...attempt, idTokenHint: null, loginHint: null } }));
    expect(bare.searchParams.has("id_token_hint")).toBe(false);
    expect(bare.searchParams.has("login_hint")).toBe(false);
  });

  it("never sends a client secret or a response_mode", () => {
    const url = new URL(buildAuthorizationUrl({ ...BASE, attempt: { kind: "new" } }));
    expect([...url.searchParams.keys()]).not.toContain("client_secret");
    expect([...url.searchParams.keys()]).not.toContain("response_mode");
  });
});

describe("callback interpretation", () => {
  const reauth: AttemptKind = { kind: "reauth", profileId: "p1", clientId: "oaiapp_saved", idTokenHint: null, loginHint: null };

  it("wrong or missing state is refused", () => {
    expect(interpretCallback({ kind: "new" }, "S", { state: "X", code: "c", client_id: "oaiapp_1" })).toEqual({ kind: "refused", reason: "state_mismatch" });
    expect(interpretCallback({ kind: "new" }, "S", { code: "c" })).toEqual({ kind: "refused", reason: "state_mismatch" });
  });

  it("an OAuth error is reported as such (after the state check)", () => {
    expect(interpretCallback({ kind: "new" }, "S", { state: "S", error: "access_denied" })).toEqual({ kind: "oauth_error", error: "access_denied" });
    expect(interpretCallback({ kind: "new" }, "S", { state: "S", error: "x\"<script>" })).toEqual({ kind: "oauth_error", error: "invalid_error_code" });
  });

  it("new registration: the callback's client_id is the issued id", () => {
    expect(interpretCallback({ kind: "new" }, "S", { state: "S", code: "c", client_id: "oaiapp_9" }))
      .toEqual({ kind: "code", code: "c", clientId: "oaiapp_9", newlyIssued: true, callbackScopes: null });
  });

  it("new registration without an issued id, or echoing dynamic_agent_client, is refused", () => {
    expect(interpretCallback({ kind: "new" }, "S", { state: "S", code: "c" })).toEqual({ kind: "refused", reason: "missing_issued_client_id" });
    expect(interpretCallback({ kind: "new" }, "S", { state: "S", code: "c", client_id: DYNAMIC_CLIENT_ID }))
      .toEqual({ kind: "refused", reason: "invalid_issued_client_id" });
    expect(interpretCallback({ kind: "new" }, "S", { state: "S", code: "c", client_id: "a b" }))
      .toEqual({ kind: "refused", reason: "invalid_issued_client_id" });
  });

  it("returning registration: a missing client_id uses the saved issued id", () => {
    expect(interpretCallback(reauth, "S", { state: "S", code: "c" }))
      .toEqual({ kind: "code", code: "c", clientId: "oaiapp_saved", newlyIssued: false, callbackScopes: null });
    expect(interpretCallback(reauth, "S", { state: "S", code: "c", client_id: "oaiapp_saved" })).toMatchObject({ kind: "code", clientId: "oaiapp_saved" });
  });

  it("returning registration: a different client_id is refused", () => {
    expect(interpretCallback(reauth, "S", { state: "S", code: "c", client_id: "oaiapp_other" }))
      .toEqual({ kind: "refused", reason: "client_id_mismatch" });
  });

  it("a callback without a code is refused", () => {
    expect(interpretCallback(reauth, "S", { state: "S" })).toEqual({ kind: "refused", reason: "missing_code" });
  });
});

describe("scopes and plan state", () => {
  it("plan usage is enabled only by the granted plan scope", () => {
    expect(planStateFor(parseScopes("openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"))).toBe("granted");
    expect(planStateFor(parseScopes("openid profile email offline_access"))).toBe("not_granted");
    expect(planStateFor(parseScopes(""))).toBe("not_granted");
    expect(planStateFor(null)).toBe("scope_unreported");
    expect(parseScopes("a  b a")).toEqual(["a", "b"]);
  });

  it("dynamic_agent_client is never an issued id", () => {
    expect(isIssuedClientId(DYNAMIC_CLIENT_ID)).toBe(false);
    expect(isIssuedClientId("oaiapp_abc-123")).toBe(true);
  });
});
