// Account-scoped model discovery against REAL SQLite, and the diagnostics section built from
// the same rows — which must carry no secret even when secrets are lying around.

/* eslint-disable @typescript-eslint/no-require-imports -- fresh modules per boot (jest.resetModules) */

import { FakeSecretStore, recordingFetch, sqliteHarness, type Route } from "./helpers";

let mockDb: unknown = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

const MODELS = "https://api.openai.com/v1/models";
const TOKEN = "https://auth.openai.com/api/accounts/oauth/token";
const db = sqliteHarness();
let clock = 2_000_000;

function boot() {
  jest.resetModules();
  mockDb = db.db();
  return {
    profiles: require("../profiles") as typeof import("../profiles"),
    credentials: require("../credentials") as typeof import("../credentials"),
    models: require("../models") as typeof import("../models"),
    diagnostics: require("../diagnostics") as typeof import("../diagnostics"),
    trace: require("../trace") as typeof import("../trace"),
  };
}

const catalog = (...m: [string, string, string][]) => ({ status: 200, body: { models: m.map(([slug, display_name, visibility]) =>
  ({ slug, display_name, visibility, extra: "ignored" })) } });

async function setup(routes: Record<string, Route>, planState: "granted" | "not_granted" = "granted") {
  const m = boot();
  const store = new FakeSecretStore();
  await m.profiles.createRegistration({ id: "a", clientId: "oaiapp_a", hostId: "urn:uuid:h", now: clock });
  store.blobs.set(m.profiles.credentialRefFor("a"), { generation: 1, json: JSON.stringify({ v: 1, accessToken: "AT1", refreshToken: "RT1",
    idToken: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln", tokenType: "Bearer", accessExpiresAt: clock + 3_600_000,
    earliestRefreshAtRaw: null, earliestRefreshAt: null, scopes: [], receivedAt: clock }) });
  await m.profiles.recordSignedIn("a", { issuer: "https://auth.openai.com", subject: "s", email: "me@example.com", displayName: null,
    session: { grantedScopes: [], planState, accessExpiresAt: clock + 3_600_000, earliestRefreshAt: clock + 60_000, earliestRefreshAtRaw: "2060" },
    hostId: "urn:uuid:h", outcome: "signed_in", now: clock });
  const f = recordingFetch(routes);
  const credentials = m.credentials.createCredentialManager({ store, fetch: f.fetch, now: () => clock, sleep: async () => undefined,
    discovery: async () => ({ issuer: "", jwksUri: "", revocationEndpoint: null }) });
  const discover = () => m.models.discoverModels({ fetch: f.fetch, credentials, now: () => clock }, "a");
  return { ...m, discover, calls: f.calls, store };
}

beforeEach(() => {
  db.start();
  clock = 2_000_000;
});
afterEach(() => db.stop());

describe("model discovery", () => {
  it("GET /v1/models with the profile's bearer token; listed = visibility list, server order kept", async () => {
    const s = await setup({ [MODELS]: () => catalog(["gpt-b", "GPT B", "list"], ["hidden", "Hidden", "hide"], ["gpt-a", "GPT A", "list"]) });
    expect(await s.discover()).toEqual({ status: "ok", listed: 2, total: 3, skipped: 0 });
    expect(s.calls[0]).toMatchObject({ url: MODELS, method: "GET", headers: { Authorization: "Bearer AT1" } });
    const cached = await s.profiles.listCachedModels("a");
    expect(cached.map((m) => m.slug)).toEqual(["gpt-b", "hidden", "gpt-a"]);
    expect(s.models.pickerModels(cached).map((m) => [m.slug, m.displayName])).toEqual([["gpt-b", "GPT B"], ["gpt-a", "GPT A"]]);
    expect((await s.profiles.getProfile("a"))!).toMatchObject({ modelsStatus: "ok", modelsFetchedAt: clock });
  });

  it("malformed entries are skipped, never invented; a body without .models[] is malformed and keeps the cache", async () => {
    let body: unknown = { models: [{ slug: "ok", display_name: "OK", visibility: "list" }, { slug: "", display_name: "x", visibility: "list" },
      { slug: "noname", visibility: "list" }, { slug: "ok", display_name: "dup", visibility: "list" }, "junk"] };
    const s = await setup({ [MODELS]: () => ({ status: 200, body }) });
    expect(await s.discover()).toEqual({ status: "ok", listed: 1, total: 1, skipped: 4 });
    body = { data: [{ id: "gpt" }] };
    expect(await s.discover()).toEqual({ status: "malformed" });
    expect((await s.profiles.listCachedModels("a")).map((m) => m.slug)).toEqual(["ok"]);
    expect((await s.profiles.getProfile("a"))!.modelsStatus).toBe("malformed");
  });

  it("a selected model that disappears is UNAVAILABLE, not substituted", async () => {
    let models = catalog(["gpt-a", "GPT A", "list"], ["gpt-b", "GPT B", "list"]);
    const s = await setup({ [MODELS]: () => models });
    await s.discover();
    await s.profiles.setSelectedModel("a", "gpt-b", clock);
    let p = (await s.profiles.getProfile("a"))!;
    expect(s.models.selectedModelStatus(p, await s.profiles.listCachedModels("a"))).toMatchObject({ kind: "available", model: { slug: "gpt-b" } });
    models = catalog(["gpt-a", "GPT A", "list"], ["gpt-b", "GPT B", "hide"]);
    await s.discover();
    p = (await s.profiles.getProfile("a"))!;
    expect(p.selectedModelSlug).toBe("gpt-b");
    expect(s.models.selectedModelStatus(p, await s.profiles.listCachedModels("a"))).toEqual({ kind: "unavailable", slug: "gpt-b" });
  });

  it("401 → one forced refresh, then one retry with the new token", async () => {
    let n = 0;
    const s = await setup({
      [MODELS]: (c) => (c.headers.Authorization === "Bearer AT1" ? { status: 401, body: {} } : catalog(["m", "M", "list"])),
      [TOKEN]: () => ({ status: 200, body: { access_token: `AT${++n + 1}`, refresh_token: "RT2", token_type: "Bearer", expires_in: 3600 } }),
    });
    expect(await s.discover()).toMatchObject({ status: "ok", listed: 1 });
    expect(s.calls.map((c) => c.url)).toEqual([MODELS, TOKEN, MODELS]);
    expect(s.calls[2].headers.Authorization).toBe("Bearer AT2");
  });

  it("usage limit is recorded as OBSERVED state only — no reset time — and the cache stays", async () => {
    let limited = false;
    const s = await setup({ [MODELS]: () => (limited
      ? { status: 429, body: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "resets at 5pm" } } }
      : catalog(["m", "M", "list"])) });
    await s.discover();
    limited = true;
    clock += 1000;
    expect(await s.discover()).toEqual({ status: "api_error", class: "usage_limit", code: "subscription_sharing_usage_limit_exceeded", httpStatus: 429 });
    const p = (await s.profiles.getProfile("a"))!;
    expect(p).toMatchObject({ usageLimited: true, lastUsageLimitAt: clock, lastErrorCode: "subscription_sharing_usage_limit_exceeded",
      modelsStatus: "error:usage_limit:subscription_sharing_usage_limit_exceeded" });
    const columns = (db.raw.prepare("PRAGMA table_info(chatgpt_plan_profiles)").all() as { name: string }[]).map((c) => c.name);
    expect(columns.filter((c) => /reset/i.test(c))).toEqual([]);
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM chatgpt_plan_profiles").all())).not.toContain("5pm");
    expect((await s.profiles.listCachedModels("a")).map((m) => m.slug)).toEqual(["m"]);
  });

  it("not discovered without plan authorization; no request is made", async () => {
    const s = await setup({}, "not_granted");
    expect(await s.discover()).toEqual({ status: "not_authorized", reason: "plan_not_granted" });
    expect(s.calls).toHaveLength(0);
  });

  it("the shipped/global catalog is never touched by discovery", async () => {
    const s = await setup({ [MODELS]: () => catalog(["gpt-x", "GPT X", "list"]) });
    await s.discover();
    const { SHIPPED_CATALOG } = require("../../frontier/shipped-catalog") as typeof import("../../frontier/shipped-catalog");
    expect(SHIPPED_CATALOG.models).toEqual([]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM frontier_custom_models").get()).toEqual({ n: 0 });
  });
});

describe("diagnostics section", () => {
  it("reports states, fingerprints and outcomes — and no secret, code, state, nonce or hint", async () => {
    const s = await setup({ [MODELS]: () => catalog(["gpt-a", "GPT A", "list"]) });
    await s.discover();
    await s.profiles.setActiveProfileId("a");
    // Even a careless trace outcome cannot leak: the trace passes through redactSecrets.
    s.trace.recordChatGptPlanTrace({ event: "sign_in_result", profileId: "a",
      outcome: "debug code=AUTHCODE123 state=STATEVAL nonce=NONCEVAL eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl Bearer AT1-abcdefgh" });
    const d = await s.diagnostics.loadChatGptPlanDiagnostics(true, clock);
    const text = s.diagnostics.formatChatGptPlanSection(d);
    expect(text).toContain("profiles: 1; active: a");
    expect(text).toContain("identity validated: yes; plan scope: granted; plan usage enabled: yes");
    expect(text).toContain("credentials: present");
    expect(text).toMatch(/earliest_refresh_at: .* \(raw 2060\)/);
    expect(text).toContain("listed 1 of 1");
    expect(text).toMatch(/client: oaiapp_…#[0-9a-f]{8}/);
    for (const secret of ["oaiapp_a", "AT1", "RT1", "AUTHCODE123", "STATEVAL", "NONCEVAL", "eyJhbGciOiJSUzI1NiJ9", "c2ln"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("no data → an explicit 'not loaded', never an invented profile", () => {
    const { diagnostics } = boot();
    expect(diagnostics.formatChatGptPlanSection(null)).toContain("not loaded");
  });
});

describe("usage-limit pause (real SQLite)", () => {
  it("is recorded as observed, and lifted only by clearUsageLimited (success or the user's Try again)", async () => {
    const s = await setup({});
    await s.profiles.recordApiError("a", "subscription_sharing_usage_limit_exceeded", true, clock + 5);
    expect(await s.profiles.getProfile("a")).toMatchObject({ usageLimited: true, lastUsageLimitAt: clock + 5 });
    await s.profiles.recordApiError("a", "server_error", false, clock + 6);
    expect((await s.profiles.getProfile("a"))!.usageLimited).toBe(true);
    await s.profiles.clearUsageLimited("a", clock + 7);
    expect((await s.profiles.getProfile("a"))!.usageLimited).toBe(false);
  });
});
