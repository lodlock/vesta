// The frontier catalog's user layer against REAL SQLite: `database.ts` boots exactly as on
// device (baseline schema + every migration) over a `node:sqlite` file, and `boot()` simulates
// an app restart (fresh modules, same file).

import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";
import { emptyPatch, setProviderToggle, setTransportToggle, setTransportValue } from "../overrides";
import type { CatalogError } from "../records";
import { getEffectiveModel, getEffectiveProvider, resolveModelReference, type EffectiveCatalog, type EffectiveProvider } from "../resolver";
import { SHIPPED_CATALOG, type BaseCatalog } from "../shipped-catalog";
import { customModelStub, customProviderFromTemplate } from "../templates";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

type Store = typeof import("../catalog-store");
type Database = typeof import("../../storage/database");

let file: ReturnType<typeof tempSqliteFile>;

function boot(): { store: Store; db: Database } {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return { store: require("../catalog-store"), db: require("../../storage/database") };
}

function provider(cat: EffectiveCatalog, id: string): EffectiveProvider {
  const r = getEffectiveProvider(cat, id);
  if (r.kind !== "found") throw new Error(`${id}: ${r.kind}`);
  return r.value;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    // `boot()` resets modules, so the store's CatalogError is a different class object.
    if (err instanceof Error && err.name === "CatalogError") return (err as CatalogError).code;
    throw err;
  }
  throw new Error("expected a CatalogError");
}

const lan = () => customProviderFromTemplate("openai_compatible_api", { id: "lan-qwen", displayName: "LAN Qwen", url: "http://192.168.1.20:8080" });

beforeEach(() => {
  file = tempSqliteFile();
});
afterEach(() => {
  file.dispose();
});

describe("migration", () => {
  it("an install at v15 with data migrates to v16 with no overrides and every existing row intact", async () => {
    // Build a v15 database by running every migration up to 15.
    const raw = file.raw;
    mockDb = expoSqliteOver(raw);
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const database: Database = require("../../storage/database");
    const all = database.MIGRATIONS;
    const v15 = all.filter((m) => m.version <= 15);
    raw.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, message_count INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
      tool_call TEXT, tool_result TEXT, model_used TEXT, latency_ms INTEGER, created_at INTEGER NOT NULL)`);
    for (const m of v15) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 15");
    raw.exec("INSERT INTO conversations (id, title, created_at, updated_at, routing_override) VALUES ('c1', 't', 1, 1, NULL)");
    raw.exec(`INSERT INTO models (id, display_name, hf_repo, hf_file, file_path, size_bytes, state, created_at)
      VALUES ('m1', 'M', 'r', 'f', '/p', 1, 'ready', 1)`);

    const { store, db } = boot();
    await db.getDatabase();
    expect((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
      database.MIGRATIONS[database.MIGRATIONS.length - 1].version,
    );
    expect(raw.prepare("SELECT id FROM conversations").all()).toEqual([{ id: "c1" }]);
    expect(raw.prepare("SELECT id FROM models").all()).toEqual([{ id: "m1" }]);
    const overlay = await store.loadCatalogOverlay();
    expect(overlay.overrides.size).toBe(0);
    expect(overlay.customProviders).toEqual([]);
    const cat = await store.getEffectiveCatalog();
    expect(cat.providers.map((p) => p.id)).toEqual(["chatgpt", "claude", "gemini", "perplexity", "grok", "deepseek"]);
  });
});

describe("overrides", () => {
  it("round-trips across restart, and reset returns to inherited defaults", async () => {
    let { store } = boot();
    await store.editProviderOverride("chatgpt", (p) => setTransportToggle(p, "app_voice", "enabled", "disabled"));
    ({ store } = boot());
    let voice = provider(await store.getEffectiveCatalog(), "chatgpt").transports.find((t) => t.id === "app_voice")!;
    expect(voice.policy.enabled).toMatchObject({ effective: false, base: true, override: "disabled", origin: "user_override" });
    // Stored as a patch, not a copy of the record.
    const row = file.raw.prepare("SELECT patch FROM frontier_provider_overrides").get() as { patch: string };
    expect(JSON.parse(row.patch)).toEqual({ version: 1, transports: { app_voice: { enabled: "disabled" } } });

    await store.resetProviderOverride("chatgpt");
    ({ store } = boot());
    voice = provider(await store.getEffectiveCatalog(), "chatgpt").transports.find((t) => t.id === "app_voice")!;
    expect(voice.policy.enabled).toMatchObject({ effective: true, override: "inherit", origin: "base" });
    expect(file.raw.prepare("SELECT COUNT(*) AS n FROM frontier_provider_overrides").get()).toEqual({ n: 0 });
  });

  it("setting the last field back to inherit deletes the row", async () => {
    const { store } = boot();
    await store.editProviderOverride("claude", (p) => setProviderToggle(p, "enabled", "disabled"));
    await store.editProviderOverride("claude", (p) => setProviderToggle(p, "enabled", "inherit"));
    expect(file.raw.prepare("SELECT COUNT(*) AS n FROM frontier_provider_overrides").get()).toEqual({ n: 0 });
  });

  it("an invalid edit is refused and the previous valid override survives", async () => {
    const { store } = boot();
    await store.editProviderOverride("chatgpt", (p) => setTransportToggle(p, "app_voice", "enabled", "disabled"));
    expect(await code(store.editProviderOverride("chatgpt", (p) => setTransportValue(p, "app_voice", "dataUri", "tel:112")))).toBe("invalid");
    expect(await code(store.writeProviderOverride("chatgpt", { version: 1, transports: { nope: { enabled: "disabled" } } }))).toBe("invalid");
    expect(await store.readProviderOverride("chatgpt")).toEqual({ version: 1, transports: { app_voice: { enabled: "disabled" } } });
  });

  it("overrides are only for shipped providers; shipped records cannot be updated or deleted as custom", async () => {
    const { store } = boot();
    expect(await code(store.writeProviderOverride("nope", emptyPatch()))).toBe("not_found");
    expect(await code(store.updateCustomProvider({ ...lan(), id: "chatgpt" }))).toBe("shipped_immutable");
    expect(await code(store.deleteCustomProvider("chatgpt"))).toBe("shipped_immutable");
  });

  it("a corrupt stored override fails closed, refuses edits, and can be reset", async () => {
    const { store } = boot();
    await store.editProviderOverride("grok", (p) => setProviderToggle(p, "enabled", "disabled"));
    file.raw.exec("UPDATE frontier_provider_overrides SET patch = '{\"version\":9}' WHERE provider_id = 'grok'");
    const g = provider(await store.getEffectiveCatalog(), "grok");
    expect(g.override.kind).toBe("unreadable");
    expect(g.eligibility.eligible).toBe(false);
    expect(await code(store.editProviderOverride("grok", (p) => p))).toBe("override_unreadable");
    // The row is preserved untouched until the user resets it.
    expect(file.raw.prepare("SELECT patch FROM frontier_provider_overrides").get()).toEqual({ patch: '{"version":9}' });
    await store.resetProviderOverride("grok");
    expect(provider(await store.getEffectiveCatalog(), "grok").eligibility.eligible).toBe(true);
  });

  it("an alias override may not claim another provider's id or alias", async () => {
    const { store } = boot();
    expect(await code(store.writeProviderOverride("grok", { version: 1, aliases: ["chat gpt"] }))).toBe("id_collision");
    expect(await code(store.writeProviderOverride("grok", { version: 1, aliases: ["Claude"] }))).toBe("id_collision");
  });
});

describe("custom providers and models", () => {
  it("create / read / update / delete, persisted across restart", async () => {
    let { store } = boot();
    await store.createCustomProvider(lan());
    await store.upsertCustomModel({ ...customModelStub(lan(), { id: "qwen2.5:7b", displayName: "Qwen", contextWindowTokens: 32768 }),
      capabilities: { tool_calling: true } });
    ({ store } = boot());
    let cat = await store.getEffectiveCatalog();
    expect(provider(cat, "lan-qwen").origin).toBe("custom");
    const m = getEffectiveModel(cat, "lan-qwen", "qwen2.5:7b");
    expect(m).toMatchObject({ kind: "found", value: { contextWindowTokens: { fact: { value: 32768 } } } });

    await store.updateCustomProvider({ ...lan(), displayName: "LAN box", aliases: ["home server"] });
    ({ store } = boot());
    cat = await store.getEffectiveCatalog();
    expect(provider(cat, "lan-qwen").displayName.value).toBe("LAN box");
    expect((await store.readCustomProvider("lan-qwen"))!.aliases).toEqual(["home server"]);

    await store.deleteCustomModel("lan-qwen", "qwen2.5:7b");
    await store.deleteCustomProvider("lan-qwen");
    ({ store } = boot());
    cat = await store.getEffectiveCatalog();
    expect(getEffectiveProvider(cat, "lan-qwen")).toEqual({ kind: "not_found" });
  });

  it("deleting a provider with models is refused unless cascaded, and cascade removes both atomically", async () => {
    const { store } = boot();
    await store.createCustomProvider(lan());
    await store.upsertCustomModel(customModelStub(lan(), { id: "a", displayName: "A" }));
    await store.upsertCustomModel(customModelStub(lan(), { id: "b", displayName: "B" }));
    expect(await code(store.deleteCustomProvider("lan-qwen"))).toBe("has_models");
    expect(await store.readCustomProvider("lan-qwen")).not.toBeNull();
    expect(await store.deleteCustomProvider("lan-qwen", { cascade: true })).toEqual({ deletedModels: ["a", "b"] });
    expect(file.raw.prepare("SELECT COUNT(*) AS n FROM frontier_custom_models").get()).toEqual({ n: 0 });
  });

  it("refuses an id or alias colliding with a shipped provider, and duplicates", async () => {
    const { store } = boot();
    expect(await code(store.createCustomProvider({ ...lan(), id: "chatgpt" }))).toBe("id_collision");
    expect(await code(store.createCustomProvider({ ...lan(), aliases: ["Deep Seek"] }))).toBe("id_collision");
    await store.createCustomProvider(lan());
    expect(await code(store.createCustomProvider(lan()))).toBe("id_collision");
  });

  it("an update that would strand a model's transport is refused and the stored record kept", async () => {
    const { store } = boot();
    await store.createCustomProvider(lan());
    await store.upsertCustomModel(customModelStub(lan(), { id: "a", displayName: "A" }));
    const renamed = { ...lan(), transports: lan().transports.map((t) => ({ ...t, id: "http2" })) };
    expect(await code(store.updateCustomProvider(renamed))).toBe("invalid");
    expect((await store.readCustomProvider("lan-qwen"))!.transports[0].id).toBe("http");
  });

  it("a user-created model can attach to a SHIPPED provider without touching the shipped record", async () => {
    let { store } = boot();
    const chatgpt = SHIPPED_CATALOG.providers.find((p) => p.id === "chatgpt")!;
    const before = JSON.stringify(chatgpt);
    await store.upsertCustomModel({ ...customModelStub(chatgpt, { id: "new-model", displayName: "New model", contextWindowTokens: 200000 }),
      aliases: ["newest"], transportIds: ["app_text_send"] });
    // Restart: the relationship persists as its own row.
    ({ store } = boot());
    const cat = await store.getEffectiveCatalog();
    const p = provider(cat, "chatgpt");
    expect(p.origin).toBe("shipped");
    expect(p.models).toHaveLength(1);
    expect(p.models[0]).toMatchObject({ id: "new-model", origin: "custom", providerId: "chatgpt",
      contextWindowTokens: { origin: "custom", fact: { value: 200000, provenance: { source: "custom" } } },
      policy: { enabled: { origin: "custom", provenance: { source: "custom" } } } });
    expect(p.models[0].eligibility.eligible).toBe(true);
    expect(resolveModelReference(cat, "chatgpt", "Newest")).toMatchObject({ kind: "found", value: { id: "new-model" } });
    expect(JSON.stringify(chatgpt)).toBe(before);
    expect(p.transports.map((t) => t.id)).toEqual(["app_text_send", "app_voice", "plan_oauth"]);

    // Provider overrides and provider reset leave the user model alone.
    await store.editProviderOverride("chatgpt", (x) => setTransportToggle(x, "app_voice", "enabled", "disabled"));
    await store.resetProviderOverride("chatgpt");
    expect(provider(await store.getEffectiveCatalog(), "chatgpt").models.map((m) => m.id)).toEqual(["new-model"]);

    // Its transports are validated against the shipped provider's.
    expect(await code(store.upsertCustomModel({ ...customModelStub(chatgpt, { id: "x", displayName: "X" }), transportIds: ["http"] })))
      .toBe("invalid");
    // The shipped provider still cannot be deleted; the user model can.
    expect(await code(store.deleteCustomProvider("chatgpt", { cascade: true }))).toBe("shipped_immutable");
    await store.deleteCustomModel("chatgpt", "new-model");
    expect(provider(await store.getEffectiveCatalog(), "chatgpt").models).toEqual([]);
  });

  it("a catalog update that ships a custom provider's id shadows its models without rewriting stored rows", async () => {
    const { store } = boot();
    const mine = customProviderFromTemplate("android_app_handoff", { id: "newco", displayName: "Mine", packageName: "com.example.mine" });
    await store.createCustomProvider(mine);
    await store.upsertCustomModel(customModelStub(mine, { id: "m", displayName: "M" }));
    const rows = () => JSON.stringify([
      file.raw.prepare("SELECT * FROM frontier_custom_providers").all(),
      file.raw.prepare("SELECT * FROM frontier_custom_models").all(),
    ]);
    const before = rows();

    const newer: BaseCatalog = { ...SHIPPED_CATALOG, providers: [...SHIPPED_CATALOG.providers,
      { ...SHIPPED_CATALOG.providers[1], id: "newco", displayName: "NewCo" }] };
    const cat = await store.getEffectiveCatalog({ base: newer });
    expect(provider(cat, "newco")).toMatchObject({ origin: "shipped", models: [] });
    expect(getEffectiveModel(cat, "newco", "m").kind).toBe("invalid");
    // While the shadowed row exists, a new model under the shipped id would be ambiguous: refused.
    expect(await code(store.upsertCustomModel(customModelStub(newer.providers.at(-1)!, { id: "n", displayName: "N" }), newer)))
      .toBe("id_collision");
    expect(rows()).toBe(before);

    // Without the collision the original relationship is back, from the same rows.
    expect(provider(await store.getEffectiveCatalog(), "newco")).toMatchObject({ origin: "custom", models: [{ id: "m" }] });
  });

  it("a shadowed custom provider can still be deleted, touching only user rows", async () => {
    const { store } = boot();
    const newer: BaseCatalog = { ...SHIPPED_CATALOG, providers: [...SHIPPED_CATALOG.providers,
      { ...SHIPPED_CATALOG.providers[1], id: "newco", displayName: "NewCo" }] };
    const shippedNewco = JSON.stringify(newer.providers.at(-1));
    const shippedAll = JSON.stringify(newer);
    const mine = (id: string) => customProviderFromTemplate("android_app_handoff",
      { id, displayName: id, packageName: "com.example.mine" });
    const count = (table: string, where = "") =>
      (file.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get() as { n: number }).n;

    // 1. Ordinary deletion with no collision.
    await store.createCustomProvider(mine("newco"));
    expect(await store.deleteCustomProvider("newco")).toEqual({ deletedModels: [] });

    // Unrelated user data that must survive everything below.
    await store.createCustomProvider(customProviderFromTemplate("custom_local", { id: "other", displayName: "O" }));
    await store.upsertCustomModel(customModelStub(customProviderFromTemplate("custom_local", { id: "other", displayName: "O" }),
      { id: "keep", displayName: "Keep" }));
    const chatgpt = SHIPPED_CATALOG.providers.find((p) => p.id === "chatgpt")!;
    await store.upsertCustomModel(customModelStub(chatgpt, { id: "gpt-mine", displayName: "Mine" }));

    // 2-4. Recreated before the newer catalog, then shadowed by it: still stored, still deletable.
    await store.createCustomProvider(mine("newco"));
    let cat = await store.getEffectiveCatalog({ base: newer });
    expect(provider(cat, "newco").origin).toBe("shipped");
    expect(count("frontier_custom_providers", "WHERE id = 'newco'")).toBe(1);
    expect(await store.deleteCustomProvider("newco", {}, newer)).toEqual({ deletedModels: [] });
    expect(count("frontier_custom_providers", "WHERE id = 'newco'")).toBe(0);
    // 5. The shipped provider is untouched and still resolves.
    expect(JSON.stringify(newer.providers.at(-1))).toBe(shippedNewco);
    expect(provider(await store.getEffectiveCatalog({ base: newer }), "newco")).toMatchObject({ origin: "shipped", displayName: { value: "NewCo" } });

    // 6-8. With user models: refused without cascade, cascade removes only the user's rows.
    await store.createCustomProvider(mine("newco"));
    await store.upsertCustomModel(customModelStub(mine("newco"), { id: "m1", displayName: "M1" }));
    await store.upsertCustomModel(customModelStub(mine("newco"), { id: "m2", displayName: "M2" }));
    expect(await code(store.deleteCustomProvider("newco", {}, newer))).toBe("has_models");
    expect(count("frontier_custom_models", "WHERE provider_id = 'newco'")).toBe(2);
    expect(await store.deleteCustomProvider("newco", { cascade: true }, newer)).toEqual({ deletedModels: ["m1", "m2"] });
    expect(count("frontier_custom_providers", "WHERE id = 'newco'")).toBe(0);
    expect(count("frontier_custom_models", "WHERE provider_id = 'newco'")).toBe(0);
    expect(JSON.stringify(newer)).toBe(shippedAll);
    cat = await store.getEffectiveCatalog({ base: newer });
    expect(provider(cat, "newco")).toMatchObject({ origin: "shipped", models: [] });
    expect(cat.invalidRecords).toEqual([]);

    // 9. Unrelated custom provider/model and the user model under ChatGPT are unaffected.
    expect(provider(cat, "other").models.map((m) => m.id)).toEqual(["keep"]);
    expect(provider(cat, "chatgpt").models.map((m) => m.id)).toEqual(["gpt-mine"]);

    // With no user row, a shipped id is still refused.
    expect(await code(store.deleteCustomProvider("newco", { cascade: true }, newer))).toBe("shipped_immutable");
    expect(await code(store.deleteCustomProvider("chatgpt", { cascade: true }))).toBe("shipped_immutable");

    // 10. Collision removed before deletion: ordinary behavior.
    await store.createCustomProvider(mine("newco"));
    await store.upsertCustomModel(customModelStub(mine("newco"), { id: "m1", displayName: "M1" }));
    expect(await code(store.deleteCustomProvider("newco"))).toBe("has_models");
    expect(await store.deleteCustomProvider("newco", { cascade: true })).toEqual({ deletedModels: ["m1"] });
    expect(await code(store.deleteCustomProvider("newco"))).toBe("not_found");
    expect(count("frontier_custom_models")).toBe(2);
  });

  it("a user model may not reuse a shipped model id of the same provider", async () => {
    const { store } = boot();
    const chatgpt = SHIPPED_CATALOG.providers.find((p) => p.id === "chatgpt")!;
    const shippedModel = { id: "gpt-x", providerId: "chatgpt" } as unknown as BaseCatalog["models"][number];
    const base: BaseCatalog = { ...SHIPPED_CATALOG, models: [shippedModel] };
    expect(await code(store.upsertCustomModel(customModelStub(chatgpt, { id: "gpt-x", displayName: "X" }), base))).toBe("id_collision");
  });

  it("a model needs an existing provider", async () => {
    const { store } = boot();
    expect(await code(store.upsertCustomModel(customModelStub(lan(), { id: "a", displayName: "A" })))).toBe("not_found");
  });

  it("a corrupt custom row is surfaced as invalid and does not take other records down", async () => {
    const { store } = boot();
    await store.createCustomProvider(lan());
    await store.createCustomProvider(customProviderFromTemplate("custom_local", { id: "other", displayName: "O" }));
    file.raw.exec("UPDATE frontier_custom_providers SET record = 'not json' WHERE id = 'other'");
    const cat = await store.getEffectiveCatalog();
    expect(getEffectiveProvider(cat, "other").kind).toBe("invalid");
    expect(provider(cat, "lan-qwen").eligibility.eligible).toBe(true);
    // The user can still delete it.
    await store.deleteCustomProvider("other");
    expect(getEffectiveProvider(await store.getEffectiveCatalog(), "other")).toEqual({ kind: "not_found" });
  });
});
