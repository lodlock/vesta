// "Continue with ChatGPT" end to end, with a fake loopback/browser, a routed fetch, REAL RS256
// ID tokens and REAL SQLite: ordering (listener before browser, registration before exchange),
// invalid_grant, returning registrations, identity mismatch, plan scope, multi-profile, cancel.

/* eslint-disable @typescript-eslint/no-require-imports -- fresh modules per boot (jest.resetModules) */

import { DISCOVERY, FakeSecretStore, ISSUER, jwksRoute, nodeVerifier, recordingFetch, rsaKey, seededRandom, signJwt, sqliteHarness, type Route } from "./helpers";
import type { CallbackParams } from "../authorize";
import type { CallbackWait, SignInNativePort } from "../signin";

let mockDb: unknown = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

const TOKEN = "https://auth.openai.com/api/accounts/oauth/token";
const DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
const key = rsaKey("k1");
const db = sqliteHarness();
let clock = 1_800_000_000_000;

type Browser = (url: URL) => CallbackParams | "never";

function fakeNative(browser: { current: Browser }) {
  const events: string[] = [];
  // Mirrors the native CompletableFuture: an outcome reached before awaitCallback is kept.
  let pending: { txId: string; resolve: (w: CallbackWait) => void; state: string; done: CallbackWait | null } | null = null;
  const settle = (w: CallbackWait) => {
    if (!pending || pending.done) return;
    pending.done = w;
    pending.resolve(w);
  };
  let deliverOnAwait: CallbackWait | null = null;
  const port: SignInNativePort = {
    getHostId: async () => "urn:uuid:11111111-2222-4333-8444-555555555555",
    startCallbackListener: async (txId, state) => {
      events.push("listener");
      settle({ status: "superseded" });
      pending = { txId, state, resolve: () => undefined, done: null };
      return { port: 50123 };
    },
    awaitCallback: (txId) => new Promise((resolve) => {
      if (!pending || pending.txId !== txId) return resolve({ status: "unknown_transaction" });
      if (pending.done) return resolve(pending.done);
      if (deliverOnAwait) { const d = deliverOnAwait; deliverOnAwait = null; pending.done = d; return resolve(d); }
      pending.resolve = resolve;
    }),
    cancelCallbackListener: async (txId) => {
      events.push("cancel");
      if (pending?.txId === txId) settle({ status: "cancelled" });
    },
  };
  const openBrowser = async (url: string) => {
    events.push("browser");
    const r = browser.current(new URL(url));
    if (r !== "never") deliverOnAwait = { status: "callback", params: r };
  };
  return { port, openBrowser, events };
}

function idToken(url: URL, aud: string, over: Record<string, unknown> = {}) {
  return signJwt(key, { iss: ISSUER, aud, sub: "user-1", nonce: url.searchParams.get("nonce"), exp: clock / 1000 + 600,
    iat: clock / 1000, email: "me@example.com", ...over });
}

function boot() {
  jest.resetModules();
  mockDb = db.db();
  return {
    profiles: require("../profiles") as typeof import("../profiles"),
    credentials: require("../credentials") as typeof import("../credentials"),
    signin: require("../signin") as typeof import("../signin"),
    oidc: require("../oidc") as typeof import("../oidc"),
  };
}

function harness(opts: { browser: Browser; token: Route }) {
  const m = boot();
  const browser = { current: opts.browser };
  const native = fakeNative(browser);
  const store = new FakeSecretStore();
  const f = recordingFetch({
    [DISCOVERY_URL]: () => ({ status: 200, body: DISCOVERY }),
    [DISCOVERY.jwks_uri]: jwksRoute(key),
    [TOKEN]: opts.token,
    [DISCOVERY.revocation_endpoint]: () => ({ status: 200, body: {} }),
  });
  const now = () => clock;
  const oidc = m.oidc.createOidcClient(f.fetch, nodeVerifier, now);
  const credentials = m.credentials.createCredentialManager({ store, fetch: f.fetch, now, sleep: async () => undefined, discovery: () => oidc.discovery() });
  let n = 0;
  const coordinator = m.signin.createSignInCoordinator({
    native: native.port, openBrowser: native.openBrowser, fetch: f.fetch, oidc, credentials, now,
    random: seededRandom(42), newProfileId: () => `p${++n}`,
  });
  return { ...m, coordinator, store, calls: f.calls, events: native.events, browser, credentialsMgr: credentials };
}

/** A browser that completes consent: returns code + state (+ issued client id for a new registration). */
const consent = (clientId: string | null = "oaiapp_new", extra: Record<string, string> = {}): Browser => (url) => ({
  code: "AUTH_CODE", state: url.searchParams.get("state")!, ...(clientId ? { client_id: clientId } : {}), ...extra,
});

let lastAuthUrl: URL | null = null;
const tokenOk = (aud: string, scope = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct", over: Record<string, unknown> = {}): Route =>
  () => ({ status: 200, body: { access_token: "AT", refresh_token: "RT", id_token: idToken(lastAuthUrl!, aud, over), token_type: "Bearer",
    expires_in: 3600, scope, earliest_refresh_at: clock / 1000 + 60 } });
const capture = (b: Browser): Browser => (url) => { lastAuthUrl = url; return b(url); };

beforeEach(() => {
  db.start();
  clock = 1_800_000_000_000;
  lastAuthUrl = null;
});
afterEach(() => db.stop());

describe("new registration", () => {
  it("listener first, then browser; issued client id saved BEFORE the exchange; validated; stored; active", async () => {
    let registeredAtExchange: unknown = "unchecked";
    const h = harness({
      browser: capture(consent("oaiapp_new")),
      token: async (call) => {
        registeredAtExchange = db.raw.prepare("SELECT client_id, subject FROM chatgpt_plan_profiles").all();
        expect(call.form).toMatchObject({ grant_type: "authorization_code", code: "AUTH_CODE", client_id: "oaiapp_new",
          redirect_uri: "http://127.0.0.1:50123/auth/callback", resource: "https://api.openai.com/v1" });
        expect(call.form!.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
        return tokenOk("oaiapp_new")(call);
      },
    });
    const r = await h.coordinator.signIn({ kind: "new" });
    expect(r).toEqual({ kind: "signed_in", profileId: "p1", planState: "granted", newRegistration: true });
    expect(h.events).toEqual(["listener", "browser"]);
    expect(registeredAtExchange).toEqual([{ client_id: "oaiapp_new", subject: null }]);
    expect(lastAuthUrl!.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(lastAuthUrl!.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:50123/auth/callback");

    const p = (await h.profiles.getProfile("p1"))!;
    expect(p).toMatchObject({ clientId: "oaiapp_new", issuer: ISSUER, subject: "user-1", email: "me@example.com",
      planState: "granted", credentialState: "present", earliestRefreshAt: (clock / 1000 + 60) * 1000,
      lastAuthorizedHostId: "urn:uuid:11111111-2222-4333-8444-555555555555" });
    expect(h.profiles.planUsageEnabled(p)).toBe(true);
    expect(await h.profiles.getActiveProfileId()).toBe("p1");
    expect(h.store.session(h.profiles.credentialRefFor("p1"))).toMatchObject({ accessToken: "AT", refreshToken: "RT" });
    // dynamic_agent_client is never persisted.
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM chatgpt_plan_profiles").all())).not.toContain("dynamic_agent_client");
  });

  it("invalid_grant discards the code but KEEPS the issued registration for a fresh attempt", async () => {
    const h = harness({ browser: capture(consent("oaiapp_new")), token: () => ({ status: 400, body: { error: "invalid_grant" } }) });
    expect(await h.coordinator.signIn({ kind: "new" })).toMatchObject({ kind: "exchange_failed", class: "invalid_grant", profileId: "p1" });
    const p = (await h.profiles.getProfile("p1"))!;
    expect(p).toMatchObject({ clientId: "oaiapp_new", subject: null, credentialState: "none",
      lastOAuthOutcome: "exchange_failed:invalid_grant:invalid_grant" });
    expect(await h.profiles.getActiveProfileId()).toBeNull();
    expect(h.store.blobs.size).toBe(0);

    // The retry reuses the issued client id, and the callback may omit it.
    h.browser.current = capture(consent(null));
    lastAuthUrl = null;
    const r2 = await h.coordinator.signIn({ kind: "reauth", profileId: "p1" });
    expect(lastAuthUrl!.searchParams.get("client_id")).toBe("oaiapp_new");
    expect(lastAuthUrl!.searchParams.has("agent_name_hint")).toBe(false);
    expect(r2).toMatchObject({ kind: "exchange_failed" }); // the token route still answers invalid_grant
    expect(h.calls.filter((c) => c.url === TOKEN).map((c) => c.form!.client_id)).toEqual(["oaiapp_new", "oaiapp_new"]);
    expect(await h.profiles.listProfiles()).toHaveLength(1);
  });

  it("identity that fails validation saves no credentials and leaves the registration unvalidated", async () => {
    const h = harness({ browser: capture(consent("oaiapp_new")), token: (c) => tokenOk("oaiapp_new", undefined, { nonce: "replayed" })(c) });
    expect(await h.coordinator.signIn({ kind: "new" })).toMatchObject({ kind: "identity_rejected", failure: "nonce_mismatch", profileId: "p1" });
    expect(h.store.blobs.size).toBe(0);
    expect((await h.profiles.getProfile("p1"))!).toMatchObject({ subject: null, credentialState: "none" });
    expect(await h.profiles.getActiveProfileId()).toBeNull();
  });

  it("an ID token for the DYNAMIC client (not the issued one) is refused as wrong audience", async () => {
    const h = harness({ browser: capture(consent("oaiapp_new")), token: (c) => tokenOk("dynamic_agent_client")(c) });
    expect(await h.coordinator.signIn({ kind: "new" })).toMatchObject({ kind: "identity_rejected", failure: "wrong_audience" });
  });

  it("identity connected but plan NOT granted: connected, plan usage disabled", async () => {
    const h = harness({ browser: capture(consent("oaiapp_new")), token: (c) => tokenOk("oaiapp_new", "openid profile email offline_access")(c) });
    expect(await h.coordinator.signIn({ kind: "new" })).toMatchObject({ kind: "signed_in", planState: "not_granted" });
    const p = (await h.profiles.getProfile("p1"))!;
    expect(h.profiles.identityConnected(p)).toBe(true);
    expect(h.profiles.planUsageEnabled(p)).toBe(false);
  });

  it("the callback's own scope parameter does not grant plan usage — the token response decides", async () => {
    const h = harness({
      browser: capture(consent("oaiapp_new", { scope: "chatgpt.tokens.use.direct" })),
      token: (c) => tokenOk("oaiapp_new", "openid")(c),
    });
    expect(await h.coordinator.signIn({ kind: "new" })).toMatchObject({ planState: "not_granted" });
  });

  it("an OAuth error or a refused callback creates no profile", async () => {
    const h = harness({ browser: (url) => ({ state: url.searchParams.get("state")!, error: "access_denied" }), token: () => ({ status: 500, body: null }) });
    expect(await h.coordinator.signIn({ kind: "new" })).toEqual({ kind: "oauth_error", error: "access_denied", profileId: null });
    h.browser.current = (url) => ({ state: url.searchParams.get("state")!, code: "c" });
    expect(await h.coordinator.signIn({ kind: "new" })).toMatchObject({ kind: "callback_refused", reason: "missing_issued_client_id" });
    expect(await h.profiles.listProfiles()).toEqual([]);
    expect(h.calls.filter((c) => c.url === TOKEN)).toHaveLength(0);
  });

  it("a wrong state reaching TS is refused (native normally drops it first)", async () => {
    const h = harness({ browser: () => ({ state: "forged", code: "c", client_id: "oaiapp_x" }), token: () => ({ status: 500, body: null }) });
    expect(await h.coordinator.signIn({ kind: "new" })).toMatchObject({ kind: "callback_refused", reason: "state_mismatch" });
    expect(await h.profiles.listProfiles()).toEqual([]);
  });
});

describe("returning registration (reconnect)", () => {
  async function signedInProfile() {
    const h = harness({ browser: capture(consent("oaiapp_a")), token: (c) => tokenOk(c.form!.client_id)(c) });
    await h.coordinator.signIn({ kind: "new" });
    return h;
  }

  it("uses the saved issued id, the profile's own hints, and accepts a callback without client_id", async () => {
    const h = await signedInProfile();
    h.browser.current = capture(consent(null));
    expect(await h.coordinator.signIn({ kind: "reauth", profileId: "p1" })).toMatchObject({ kind: "signed_in", profileId: "p1", newRegistration: false });
    expect(lastAuthUrl!.searchParams.get("client_id")).toBe("oaiapp_a");
    expect(lastAuthUrl!.searchParams.get("login_hint")).toBe("me@example.com");
    expect(lastAuthUrl!.searchParams.get("id_token_hint")).toMatch(/^eyJ/);
    expect(lastAuthUrl!.searchParams.has("agent_name_hint")).toBe(false);
  });

  it("reauthorizing a HEALTHY profile stays in place: one profile, same registration, credentials replaced", async () => {
    // The account screen's Reauthorize button, on a connected account, takes exactly this path.
    const h = await signedInProfile();
    const before = (await h.profiles.getProfile("p1"))!;
    expect(before.credentialState).toBe("present");
    h.browser.current = capture(consent(null));
    expect(await h.coordinator.signIn({ kind: "reauth", profileId: "p1" })).toMatchObject({
      kind: "signed_in", profileId: "p1", newRegistration: false,
    });
    const profiles = await h.profiles.listProfiles();
    expect(profiles.map((p) => [p.id, p.clientId])).toEqual([["p1", "oaiapp_a"]]);
    expect(profiles[0]).toMatchObject({ credentialState: "present", subject: before.subject, issuer: before.issuer });
    // No second registration was requested: both token exchanges used the one issued id.
    expect(h.calls.filter((c) => c.url === TOKEN).map((c) => c.form!.client_id)).toEqual(["oaiapp_a", "oaiapp_a"]);
  });

  it("refuses a callback naming a different client id; credentials untouched", async () => {
    const h = await signedInProfile();
    const before = h.store.blobs.get(h.profiles.credentialRefFor("p1"))!.json;
    h.browser.current = capture(consent("oaiapp_other"));
    expect(await h.coordinator.signIn({ kind: "reauth", profileId: "p1" })).toMatchObject({ kind: "callback_refused", reason: "client_id_mismatch" });
    expect(h.store.blobs.get(h.profiles.credentialRefFor("p1"))!.json).toBe(before);
  });

  it("identity mismatch: a different subject is rejected and the old credentials stay exactly as they were", async () => {
    const h = await signedInProfile();
    const ref = h.profiles.credentialRefFor("p1");
    const before = h.store.blobs.get(ref)!.json;
    h.browser.current = capture(consent(null));
    // The next exchange returns a validly signed token for ANOTHER user.
    const mismatch = await (async () => {
      const route = (c: Parameters<Route>[0]) => tokenOk("oaiapp_a", undefined, { sub: "someone-else" })(c);
      // Replace the token route for this attempt.
      const f = recordingFetch({
        [DISCOVERY_URL]: () => ({ status: 200, body: DISCOVERY }),
        [DISCOVERY.jwks_uri]: jwksRoute(key),
        [TOKEN]: route,
        [DISCOVERY.revocation_endpoint]: () => ({ status: 200, body: {} }),
      });
      const now = () => clock;
      const oidc = h.oidc.createOidcClient(f.fetch, nodeVerifier, now);
      const credentials = h.credentials.createCredentialManager({ store: h.store, fetch: f.fetch, now, sleep: async () => undefined, discovery: () => oidc.discovery() });
      const native = fakeNative(h.browser);
      const c = h.signin.createSignInCoordinator({ native: native.port, openBrowser: native.openBrowser, fetch: f.fetch, oidc, credentials,
        now, random: seededRandom(9), newProfileId: () => "unused" });
      const r = await c.signIn({ kind: "reauth", profileId: "p1" });
      // The unused grant is given back.
      expect(f.calls.some((x) => x.url === DISCOVERY.revocation_endpoint && x.form!.token === "RT")).toBe(true);
      return r;
    })();
    expect(mismatch).toEqual({ kind: "identity_mismatch", profileId: "p1" });
    expect(h.store.blobs.get(ref)!.json).toBe(before);
    expect((await h.profiles.getProfile("p1"))!).toMatchObject({ subject: "user-1", credentialState: "present", lastOAuthOutcome: "identity_mismatch" });
  });

  it("after sign-out a reconnect sends no id_token_hint", async () => {
    const h = await signedInProfile();
    await h.credentialsMgr.signOut("p1");
    h.browser.current = capture(consent(null));
    await h.coordinator.signIn({ kind: "reauth", profileId: "p1" });
    expect(lastAuthUrl!.searchParams.has("id_token_hint")).toBe(false);
    expect(lastAuthUrl!.searchParams.get("client_id")).toBe("oaiapp_a");
  });

  it("a reconnect of an inactive profile does not switch the active account", async () => {
    const h = await signedInProfile();
    h.browser.current = capture(consent("oaiapp_b"));
    await h.coordinator.signIn({ kind: "new" }); // Add account → p2 becomes active
    expect(await h.profiles.getActiveProfileId()).toBe("p2");
    h.browser.current = capture(consent(null));
    expect(await h.coordinator.signIn({ kind: "reauth", profileId: "p1" })).toMatchObject({ kind: "signed_in" });
    expect(await h.profiles.getActiveProfileId()).toBe("p2");
  });
});

describe("multiple registrations", () => {
  it("Add account creates a second registration with the same email; both are kept and isolated", async () => {
    const h = harness({ browser: capture(consent("oaiapp_a")), token: (c) => tokenOk(c.form!.client_id)(c) });
    await h.coordinator.signIn({ kind: "new" });
    h.browser.current = capture(consent("oaiapp_b"));
    await h.coordinator.signIn({ kind: "new" });
    const all = await h.profiles.listProfiles();
    expect(all.map((p) => [p.id, p.clientId, p.email])).toEqual([["p1", "oaiapp_a", "me@example.com"], ["p2", "oaiapp_b", "me@example.com"]]);
    expect(h.profiles.credentialRefFor("p1")).not.toBe(h.profiles.credentialRefFor("p2"));
    expect(h.store.blobs.size).toBe(2);
  });

  it("a new attempt that returns an ALREADY-KNOWN issued id reuses that registration", async () => {
    const h = harness({ browser: capture(consent("oaiapp_a")), token: (c) => tokenOk("oaiapp_a")(c) });
    await h.coordinator.signIn({ kind: "new" });
    expect(await h.coordinator.signIn({ kind: "new" })).toMatchObject({ kind: "signed_in", profileId: "p1", newRegistration: false });
    expect(await h.profiles.listProfiles()).toHaveLength(1);
  });
});

describe("transaction lifecycle", () => {
  it("cancel shuts the listener down and invalidates the attempt; nothing is saved", async () => {
    const h = harness({ browser: () => "never", token: () => ({ status: 500, body: null }) });
    const p = h.coordinator.signIn({ kind: "new" });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.coordinator.activeTransaction()).not.toBeNull();
    await h.coordinator.cancel();
    expect(await p).toEqual({ kind: "cancelled" });
    expect(h.events).toContain("cancel");
    expect(h.coordinator.activeTransaction()).toBeNull();
    expect(await h.profiles.listProfiles()).toEqual([]);
  });

  it("a second attempt supersedes the first (one active transaction)", async () => {
    const h = harness({ browser: () => "never", token: () => ({ status: 500, body: null }) });
    const first = h.coordinator.signIn({ kind: "new" });
    await new Promise((r) => setTimeout(r, 0));
    const second = h.coordinator.signIn({ kind: "new" });
    expect(await first).toEqual({ kind: "superseded" });
    await h.coordinator.cancel();
    expect(await second).toEqual({ kind: "cancelled" });
  });

  it("a browser that cannot open shuts the listener and reports it", async () => {
    const h = harness({ browser: () => { throw new Error("no browser"); }, token: () => ({ status: 500, body: null }) });
    expect(await h.coordinator.signIn({ kind: "new" })).toEqual({ kind: "browser_failed" });
    expect(h.events).toEqual(["listener", "browser", "cancel"]);
  });
});
