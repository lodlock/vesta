// Secret sessions against REAL SQLite (profile metadata) and a secure-store fake with the
// native store's generation/CAS contract: single-flight refresh, rotation, earliest_refresh_at,
// terminal vs transient failures, unreadable blobs, sign-out/revocation, profile isolation.

/* eslint-disable @typescript-eslint/no-require-imports -- fresh modules per boot (jest.resetModules) */

import { DISCOVERY, FakeSecretStore, recordingFetch, sqliteHarness, type Route } from "./helpers";

let mockDb: unknown = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

type Profiles = typeof import("../profiles");
type Credentials = typeof import("../credentials");

const TOKEN = "https://auth.openai.com/api/accounts/oauth/token";
const REVOKE = DISCOVERY.revocation_endpoint;
const db = sqliteHarness();
let clock = 1_000_000;
const now = () => clock;

function boot(): { profiles: Profiles; credentials: Credentials } {
  jest.resetModules();
  mockDb = db.db();
  return { profiles: require("../profiles"), credentials: require("../credentials") };
}

const session = (over: Record<string, unknown> = {}) => ({
  v: 1, accessToken: "AT1", refreshToken: "RT1", idToken: "IDT1", tokenType: "Bearer",
  accessExpiresAt: clock + 3_600_000, earliestRefreshAtRaw: null, earliestRefreshAt: null,
  scopes: ["openid", "chatgpt.tokens.use.direct"], receivedAt: clock, ...over,
});

async function signedIn(p: Profiles, store: FakeSecretStore, id: string, clientId: string, s = session()) {
  await p.createRegistration({ id, clientId, hostId: "urn:uuid:h", now: clock });
  store.blobs.set(p.credentialRefFor(id), { json: JSON.stringify(s), generation: 1 });
  await p.recordSignedIn(id, { issuer: "https://auth.openai.com", subject: `sub-${id}`, email: "same@example.com", displayName: null,
    session: { grantedScopes: s.scopes as string[], planState: "granted", accessExpiresAt: s.accessExpiresAt as number,
      earliestRefreshAt: null, earliestRefreshAtRaw: null }, hostId: "urn:uuid:h", outcome: "signed_in:granted", now: clock });
}

function manager(c: Credentials, store: FakeSecretStore, routes: Record<string, Route>) {
  const f = recordingFetch(routes);
  const sleeps: number[] = [];
  const m = c.createCredentialManager({
    store, fetch: f.fetch, now, sleep: async (ms) => { sleeps.push(ms); },
    discovery: async () => ({ issuer: DISCOVERY.issuer, jwksUri: DISCOVERY.jwks_uri, revocationEndpoint: REVOKE }),
  });
  return { m, calls: f.calls, sleeps };
}

const refreshed = (n: number) => ({ status: 200, body: { access_token: `AT${n}`, refresh_token: `RT${n}`, token_type: "Bearer",
  expires_in: 3600, scope: "openid chatgpt.tokens.use.direct", earliest_refresh_at: 1_000_000 + n } });

beforeEach(() => {
  db.start();
  clock = 1_000_000;
});
afterEach(() => db.stop());

describe("getAccessToken", () => {
  it("returns the stored token without a network call while it is not due", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a");
    const { m, calls } = manager(credentials, store, {});
    expect(await m.getAccessToken("a")).toEqual({ ok: true, accessToken: "AT1", refreshed: false });
    expect(calls).toHaveLength(0);
  });

  it("single-flight: concurrent callers for one profile present the rotating refresh token ONCE", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a", session({ accessExpiresAt: clock - 1 }));
    let n = 1;
    const { m, calls } = manager(credentials, store, { [TOKEN]: async () => { await new Promise((r) => setTimeout(r, 5)); return refreshed(++n); } });
    const results = await Promise.all([m.getAccessToken("a"), m.getAccessToken("a"), m.getAccessToken("a")]);
    expect(calls.filter((c) => c.url === TOKEN)).toHaveLength(1);
    expect(results.map((r) => r.ok && r.accessToken)).toEqual(["AT2", "AT2", "AT2"]);
  });

  it("rotation: the replacement refresh token, expiry, earliest_refresh_at and scopes replace the old ones atomically", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a", session({ accessExpiresAt: clock - 1 }));
    const { m, calls } = manager(credentials, store, { [TOKEN]: () => refreshed(2) });
    await m.getAccessToken("a");
    const ref = profiles.credentialRefFor("a");
    expect(store.session(ref)).toMatchObject({ accessToken: "AT2", refreshToken: "RT2", idToken: "IDT1",
      accessExpiresAt: clock + 3_600_000, earliestRefreshAt: 1_000_002_000, earliestRefreshAtRaw: "1000002" });
    expect(store.blobs.get(ref)!.generation).toBe(2);
    // One write, with CAS on the generation that was read.
    expect(store.writes).toEqual([{ ref, expected: 1 }]);
    const p = (await profiles.getProfile("a"))!;
    expect(p).toMatchObject({ accessExpiresAt: clock + 3_600_000, earliestRefreshAt: 1_000_002_000, earliestRefreshAtRaw: "1000002",
      lastRefreshOutcome: "refreshed", credentialState: "present", planState: "granted" });
    // The next refresh presents the NEW refresh token.
    clock += 3_600_001;
    const again = manager(credentials, store, { [TOKEN]: () => refreshed(3) });
    await again.m.getAccessToken("a");
    expect(again.calls[0].form!.refresh_token).toBe("RT2");
    expect(calls[0].form!.refresh_token).toBe("RT1");
  });

  it("a refresh that drops the plan scope disables plan usage", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a", session({ accessExpiresAt: clock - 1 }));
    const { m } = manager(credentials, store, { [TOKEN]: () => ({ status: 200, body: { access_token: "AT2", token_type: "Bearer", expires_in: 60, scope: "openid" } }) });
    await m.getAccessToken("a");
    expect((await profiles.getProfile("a"))!.planState).toBe("not_granted");
  });

  it("earliest_refresh_at: a due-but-valid token is not refreshed before it; an expired one is", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a", session({ accessExpiresAt: clock + 60_000, earliestRefreshAt: clock + 120_000 }));
    const { m, calls } = manager(credentials, store, { [TOKEN]: () => refreshed(2) });
    expect(await m.getAccessToken("a")).toEqual({ ok: true, accessToken: "AT1", refreshed: false });
    expect(calls).toHaveLength(0);
    clock += 60_001;
    expect(await m.getAccessToken("a")).toMatchObject({ ok: true, accessToken: "AT2", refreshed: true });
  });

  it("a 401'd token forces a refresh only if it is still the stored token", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a");
    const { m, calls } = manager(credentials, store, { [TOKEN]: () => refreshed(2) });
    expect(await m.getAccessToken("a", { rejectedAccessToken: "AT1" })).toMatchObject({ accessToken: "AT2", refreshed: true });
    expect(await m.getAccessToken("a", { rejectedAccessToken: "AT1" })).toMatchObject({ accessToken: "AT2", refreshed: false });
    expect(calls).toHaveLength(1);
  });

  it("terminal failure (invalid_grant) → needs_reauth; registration and blob are kept", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a", session({ accessExpiresAt: clock - 1 }));
    const { m, calls } = manager(credentials, store, { [TOKEN]: () => ({ status: 400, body: { error: "invalid_grant" } }) });
    expect(await m.getAccessToken("a")).toEqual({ ok: false, reason: "needs_reauth", code: "invalid_grant" });
    expect(calls).toHaveLength(1); // no retry of a dead grant
    const p = (await profiles.getProfile("a"))!;
    expect(p).toMatchObject({ credentialState: "needs_reauth", clientId: "oaiapp_a", subject: "sub-a",
      lastRefreshOutcome: "terminal:invalid_grant:invalid_grant" });
    expect(store.blobs.has(profiles.credentialRefFor("a"))).toBe(true);
    expect(await m.getAccessToken("a")).toEqual({ ok: false, reason: "needs_reauth" });
  });

  it("transient failure → bounded retries with backoff, credentials preserved", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a", session({ accessExpiresAt: clock - 1 }));
    const { m, calls, sleeps } = manager(credentials, store, { [TOKEN]: () => ({ status: 503, body: null }) });
    expect(await m.getAccessToken("a")).toMatchObject({ ok: false, reason: "transient" });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 3000]);
    expect(store.session(profiles.credentialRefFor("a"))).toMatchObject({ refreshToken: "RT1" });
    expect((await profiles.getProfile("a"))!.credentialState).toBe("present");

    const net = manager(credentials, store, { [TOKEN]: () => "network_error" });
    expect(await net.m.getAccessToken("a")).toMatchObject({ ok: false, reason: "transient" });
  });

  it("an unreadable blob (Keystore invalidated) → needs_reauth, nothing deleted, no network", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a");
    const ref = profiles.credentialRefFor("a");
    store.blobs.get(ref)!.unreadable = "key_invalidated";
    const { m, calls } = manager(credentials, store, {});
    expect(await m.getAccessToken("a")).toEqual({ ok: false, reason: "secret_unreadable" });
    expect(calls).toHaveLength(0);
    expect(store.blobs.has(ref)).toBe(true);
    expect((await profiles.getProfile("a"))!).toMatchObject({ credentialState: "needs_reauth", lastRefreshOutcome: "secret_unreadable:key_invalidated" });
  });

  it("a missing blob for a row that says present → needs_reauth", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a");
    store.blobs.clear();
    const { m } = manager(credentials, store, {});
    expect(await m.getAccessToken("a")).toEqual({ ok: false, reason: "secret_unreadable" });
    expect((await profiles.getProfile("a"))!.credentialState).toBe("needs_reauth");
  });

  it("CAS: a writer whose generation went stale cannot overwrite rotated credentials", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a", session({ accessExpiresAt: clock - 1 }));
    const ref = profiles.credentialRefFor("a");
    const { m } = manager(credentials, store, {
      [TOKEN]: () => {
        // Another writer rotates the blob while this refresh is on the network.
        store.blobs.set(ref, { json: JSON.stringify(session({ accessToken: "OTHER", refreshToken: "RT_OTHER" })), generation: 2 });
        return refreshed(5);
      },
    });
    expect(await m.getAccessToken("a")).toEqual({ ok: false, reason: "storage_failed" });
    expect(store.session(ref)).toMatchObject({ accessToken: "OTHER", refreshToken: "RT_OTHER" });
    expect((await profiles.getProfile("a"))!.lastRefreshOutcome).toBe("refresh_write_conflict");
  });
});

describe("profile isolation", () => {
  it("each profile refreshes with its OWN client id and refresh token, even with the same email", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a", session({ accessExpiresAt: clock - 1, refreshToken: "RT_A" }));
    await signedIn(profiles, store, "b", "oaiapp_b", session({ accessExpiresAt: clock - 1, refreshToken: "RT_B" }));
    const { m, calls } = manager(credentials, store, { [TOKEN]: (c) => refreshed(c.form!.client_id === "oaiapp_a" ? 10 : 20) });
    const [a, b] = await Promise.all([m.getAccessToken("a"), m.getAccessToken("b")]);
    expect(calls.map((c) => [c.form!.client_id, c.form!.refresh_token]).sort()).toEqual([["oaiapp_a", "RT_A"], ["oaiapp_b", "RT_B"]]);
    expect([a, b].map((r) => r.ok && r.accessToken)).toEqual(["AT10", "AT20"]);
    expect(store.session(profiles.credentialRefFor("a"))).toMatchObject({ refreshToken: "RT10" });
    expect(store.session(profiles.credentialRefFor("b"))).toMatchObject({ refreshToken: "RT20" });
    expect((await profiles.listProfiles()).map((p) => p.email)).toEqual(["same@example.com", "same@example.com"]);
  });
});

describe("sign-out", () => {
  it("revokes the refresh token, deletes the secret, keeps the registration; no hint afterwards", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a");
    const { m, calls } = manager(credentials, store, { [REVOKE]: () => ({ status: 200, body: {} }) });
    expect(await m.idTokenHint("a")).toBe("IDT1");
    expect(await m.signOut("a")).toEqual({ revocation: "confirmed" });
    expect(calls[0].form).toEqual({ token: "RT1", token_type_hint: "refresh_token", client_id: "oaiapp_a" });
    expect(store.blobs.has(profiles.credentialRefFor("a"))).toBe(false);
    const p = (await profiles.getProfile("a"))!;
    expect(p).toMatchObject({ clientId: "oaiapp_a", subject: "sub-a", credentialState: "none", accessExpiresAt: null,
      lastRevocationOutcome: "confirmed", lastOAuthOutcome: "signed_out" });
    expect(await m.idTokenHint("a")).toBeNull();
    expect(await m.getAccessToken("a")).toEqual({ ok: false, reason: "signed_out" });
  });

  it("an unconfirmed remote revocation still signs out locally, and says so", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a");
    const { m } = manager(credentials, store, { [REVOKE]: () => "network_error" });
    expect(await m.signOut("a")).toEqual({ revocation: "not_confirmed" });
    expect(store.blobs.size).toBe(0);
    expect((await profiles.getProfile("a"))!).toMatchObject({ credentialState: "none", lastRevocationOutcome: "not_confirmed" });
  });

  it("waits for an in-flight refresh and revokes the ROTATED token; blocks new requests meanwhile", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a", session({ accessExpiresAt: clock - 1 }));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { m, calls } = manager(credentials, store, {
      [TOKEN]: async () => { await gate; return refreshed(2); },
      [REVOKE]: () => ({ status: 200, body: {} }),
    });
    const pending = m.getAccessToken("a");
    await new Promise((r) => setTimeout(r, 0));
    const out = m.signOut("a");
    expect(await m.getAccessToken("a")).toEqual({ ok: false, reason: "signing_out" });
    release();
    await pending;
    await out;
    expect(calls.find((c) => c.url === REVOKE)!.form!.token).toBe("RT2");
  });

  it("signing out profile A leaves profile B untouched", async () => {
    const { profiles, credentials } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a");
    await signedIn(profiles, store, "b", "oaiapp_b");
    const { m } = manager(credentials, store, { [REVOKE]: () => ({ status: 200, body: {} }) });
    await m.signOut("a");
    expect(store.blobs.has(profiles.credentialRefFor("b"))).toBe(true);
    expect((await profiles.getProfile("b"))!.credentialState).toBe("present");
  });
});

describe("profile table", () => {
  it("refuses dynamic_agent_client as a registration's client id, at the repository and at the schema", async () => {
    const { profiles } = boot();
    await profiles.listProfiles(); // migrate
    await expect(profiles.createRegistration({ id: "x", clientId: "dynamic_agent_client", hostId: "h", now: 1 })).rejects.toThrow();
    expect(() => db.raw.exec(`INSERT INTO chatgpt_plan_profiles (id, client_id, plan_state, credential_state, created_at, updated_at)
      VALUES ('y', 'dynamic_agent_client', 'unknown', 'none', 1, 1)`)).toThrow(/CHECK/);
  });

  it("stores no token-shaped value in SQLite", async () => {
    const { profiles } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a");
    const dump = JSON.stringify(db.raw.prepare("SELECT * FROM chatgpt_plan_profiles").all());
    for (const secret of ["AT1", "RT1", "IDT1"]) expect(dump).not.toContain(secret);
  });

  it("switching the active profile keeps every other profile", async () => {
    const { profiles } = boot();
    const store = new FakeSecretStore();
    await signedIn(profiles, store, "a", "oaiapp_a");
    await signedIn(profiles, store, "b", "oaiapp_b");
    await profiles.setActiveProfileId("a");
    await profiles.setActiveProfileId("b");
    expect(await profiles.getActiveProfileId()).toBe("b");
    expect((await profiles.listProfiles()).map((p) => p.id)).toEqual(["a", "b"]);
    await expect(profiles.setActiveProfileId("nope")).rejects.toThrow();
  });
});
