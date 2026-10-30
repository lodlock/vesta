// ID-token validation with REAL RS256 signatures (Node crypto stands in for the native
// java.security primitive), discovery issuer binding, and JWKS key rotation.

import crypto from "crypto";

import { createOidcClient, parseDiscovery, parseJwks, parseJwt, validateIdToken, type IdTokenExpectations } from "../oidc";
import { DISCOVERY, ISSUER, jwksRoute, nodeVerifier, recordingFetch, rsaKey, signJwt } from "./helpers";

const key = rsaKey("k1");
const other = rsaKey("k2");
const NOW = 1_800_000_000_000;
const expect_: IdTokenExpectations = { issuer: ISSUER, audience: "oaiapp_1", nonce: "N", nowMs: NOW };
const claims = (over: Record<string, unknown> = {}) => ({
  iss: ISSUER, aud: "oaiapp_1", sub: "user-123", nonce: "N", exp: NOW / 1000 + 600, iat: NOW / 1000,
  email: "a@example.com", name: "A", ...over,
});
const validate = (token: string, keys = [key.jwk], exp = expect_) => validateIdToken(token, keys, exp, nodeVerifier);

describe("validateIdToken", () => {
  it("accepts a correctly signed token and returns (iss, sub) as identity, email as display only", async () => {
    expect(await validate(signJwt(key, claims()))).toEqual({
      ok: true,
      identity: { issuer: ISSUER, subject: "user-123", email: "a@example.com", name: "A", expiresAt: (NOW / 1000 + 600) * 1000 },
    });
  });

  it("bad signature: payload altered after signing", async () => {
    const [h, , s] = signJwt(key, claims()).split(".");
    const forged = `${h}.${Buffer.from(JSON.stringify(claims({ sub: "attacker" }))).toString("base64url")}.${s}`;
    expect(await validate(forged)).toEqual({ ok: false, failure: "bad_signature" });
  });

  it("bad signature: signed by a key that is not the one its kid names", async () => {
    expect(await validate(signJwt(other, claims(), { kid: "k1" }))).toEqual({ ok: false, failure: "bad_signature" });
  });

  it("wrong kid: no published key has it", async () => {
    expect(await validate(signJwt(other, claims()))).toEqual({ ok: false, failure: "unknown_kid" });
    expect(await validate(signJwt(key, claims(), { kid: undefined }))).toEqual({ ok: false, failure: "unknown_kid" });
  });

  it("wrong alg: none, HS256 (JWKS-as-HMAC-secret) and RS512 are refused before any key is used", async () => {
    const payload = Buffer.from(JSON.stringify(claims())).toString("base64url");
    const none = `${Buffer.from(JSON.stringify({ alg: "none", kid: "k1" })).toString("base64url")}.${payload}.AAAA`;
    expect(await validate(none)).toEqual({ ok: false, failure: "unsupported_alg" });
    const hsHeader = Buffer.from(JSON.stringify({ alg: "HS256", kid: "k1" })).toString("base64url");
    const hs = crypto.createHmac("sha256", key.jwk.n).update(`${hsHeader}.${payload}`).digest("base64url");
    expect(await validate(`${hsHeader}.${payload}.${hs}`)).toEqual({ ok: false, failure: "unsupported_alg" });
    expect(await validate(signJwt(key, claims(), { alg: "RS512" }))).toEqual({ ok: false, failure: "unsupported_alg" });
  });

  it("wrong issuer", async () => {
    expect(await validate(signJwt(key, claims({ iss: "https://evil.example" })))).toEqual({ ok: false, failure: "wrong_issuer" });
  });

  it("wrong audience: another client, the dynamic client, or a multi-audience token whose azp is not us", async () => {
    expect(await validate(signJwt(key, claims({ aud: "oaiapp_2" })))).toEqual({ ok: false, failure: "wrong_audience" });
    expect(await validate(signJwt(key, claims({ aud: "dynamic_agent_client" })))).toEqual({ ok: false, failure: "wrong_audience" });
    expect(await validate(signJwt(key, claims({ aud: ["oaiapp_1", "x"] })))).toEqual({ ok: false, failure: "wrong_audience" });
    expect(await validate(signJwt(key, claims({ aud: ["oaiapp_1", "x"], azp: "oaiapp_1" })))).toMatchObject({ ok: true });
    expect(await validate(signJwt(key, claims({ azp: "oaiapp_9" })))).toEqual({ ok: false, failure: "wrong_audience" });
  });

  it("expired beyond the clock tolerance; within it is accepted", async () => {
    expect(await validate(signJwt(key, claims({ exp: NOW / 1000 - 121 })))).toEqual({ ok: false, failure: "expired" });
    expect(await validate(signJwt(key, claims({ exp: NOW / 1000 - 60 })))).toMatchObject({ ok: true });
    expect(await validate(signJwt(key, claims({ exp: undefined })))).toEqual({ ok: false, failure: "malformed" });
    expect(await validate(signJwt(key, claims({ iat: NOW / 1000 + 3600 })))).toEqual({ ok: false, failure: "issued_in_future" });
  });

  it("wrong or missing nonce", async () => {
    expect(await validate(signJwt(key, claims({ nonce: "other" })))).toEqual({ ok: false, failure: "nonce_mismatch" });
    expect(await validate(signJwt(key, claims({ nonce: undefined })))).toEqual({ ok: false, failure: "nonce_mismatch" });
  });

  it("empty or missing sub", async () => {
    expect(await validate(signJwt(key, claims({ sub: "" })))).toEqual({ ok: false, failure: "missing_sub" });
    expect(await validate(signJwt(key, claims({ sub: "  " })))).toEqual({ ok: false, failure: "missing_sub" });
    expect(await validate(signJwt(key, claims({ sub: undefined })))).toEqual({ ok: false, failure: "missing_sub" });
  });

  it("malformed compact serializations", async () => {
    for (const t of ["", "a.b", "a.b.c.d", "!!.!!.!!", `${signJwt(key, claims())}=`]) {
      expect(await validate(t)).toEqual({ ok: false, failure: "malformed" });
    }
    expect(parseJwt("e30.e30.AA")).not.toBeNull();
  });

  it("a verifier that throws is a bad signature, never an acceptance", async () => {
    const throwing = async () => { throw new Error("native failure"); };
    expect(await validateIdToken(signJwt(key, claims()), [key.jwk], expect_, throwing)).toEqual({ ok: false, failure: "bad_signature" });
  });
});

describe("discovery", () => {
  it("binds the issuer to the document URL", () => {
    expect(parseDiscovery(DISCOVERY)).toEqual({ issuer: ISSUER, jwksUri: DISCOVERY.jwks_uri, revocationEndpoint: DISCOVERY.revocation_endpoint });
    expect(() => parseDiscovery({ ...DISCOVERY, issuer: "https://evil.example" })).toThrow(/does not match/);
    expect(() => parseDiscovery({ ...DISCOVERY, jwks_uri: "http://auth.openai.com/jwks" })).toThrow(/jwks_uri/);
    expect(parseDiscovery({ issuer: ISSUER, jwks_uri: DISCOVERY.jwks_uri }).revocationEndpoint).toBeNull();
  });

  it("keeps only RSA signing keys that a header could select", () => {
    expect(parseJwks({ keys: [key.jwk, { ...other.jwk, use: "enc" }, { kty: "EC", kid: "e" }, { ...other.jwk, alg: "PS256" }] }))
      .toEqual([{ kid: "k1", n: key.jwk.n, e: key.jwk.e }]);
  });

  it("the client refetches the JWKS once on an unknown kid (key rotation)", async () => {
    let served = [key];
    const { fetch, calls } = recordingFetch({
      "https://auth.openai.com/.well-known/openid-configuration": () => ({ status: 200, body: DISCOVERY }),
      [DISCOVERY.jwks_uri]: () => jwksRoute(...served)({} as never) as { status: number; body: unknown },
    });
    const client = createOidcClient(fetch, nodeVerifier, () => NOW);
    expect(await client.validate(signJwt(key, claims()), { audience: "oaiapp_1", nonce: "N", nowMs: NOW })).toMatchObject({ ok: true });
    served = [key, other];
    expect(await client.validate(signJwt(other, claims()), { audience: "oaiapp_1", nonce: "N", nowMs: NOW })).toMatchObject({ ok: true });
    expect(calls.filter((c) => c.url === DISCOVERY.jwks_uri)).toHaveLength(2);
    expect(calls.filter((c) => c.url.endsWith("openid-configuration"))).toHaveLength(1);
  });
});
