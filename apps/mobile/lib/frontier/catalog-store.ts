/**
 * Persistence for the USER layer of the frontier catalog (migration 16). The only module that
 * touches the `frontier_*` tables.
 *
 * - The shipped base is never written: overrides of a shipped provider are a validated patch,
 *   and every user API refuses to create, update or delete a shipped record.
 * - Every write validates first. A refused write throws `CatalogError` and leaves the stored
 *   row exactly as it was — the previous valid configuration survives an invalid edit.
 * - Reads never repair or drop a bad row. An unreadable row is surfaced (`ok: false`) and its
 *   provider fails closed in the resolver until the user resets or deletes it.
 *
 * Callers that need the effective configuration use {@link getEffectiveCatalog}; nothing
 * outside this module reads these rows.
 */

import { getDatabase } from "../storage/database";
import {
  CatalogError,
  isEmptyPatch,
  normalizeAlias,
  parseCustomModel,
  parseCustomProvider,
  parseProviderPatch,
  type CustomModelRecord,
  type CustomProviderRecord,
  type ModelOwner,
  type ProviderPatch,
} from "./records";
import {
  resolveCatalog,
  type CatalogOverlay,
  type CustomModelEntry,
  type CustomProviderEntry,
  type EffectiveCatalog,
  type OverrideEntry,
} from "./resolver";
import { SHIPPED_CATALOG, type BaseCatalog } from "./shipped-catalog";
import { GLOBAL_SCOPE, type CatalogScope } from "./types";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function scopeKey(scope: CatalogScope): string {
  if (scope.kind !== "global") throw new CatalogError("unsupported_scope", "Only the global catalog scope exists (device scope is PLANNED)");
  return "global";
}

function shippedBase(base: BaseCatalog, providerId: string) {
  return base.providers.find((p) => p.id === providerId);
}

// ---------------------------------------------------------------------------
// Hydration
// ---------------------------------------------------------------------------

export async function loadCatalogOverlay(scope: CatalogScope = GLOBAL_SCOPE): Promise<CatalogOverlay> {
  const key = scopeKey(scope);
  const db = await getDatabase();
  const overrideRows = await db.getAllAsync<{ provider_id: string; patch: string; updated_at: number }>(
    "SELECT provider_id, patch, updated_at FROM frontier_provider_overrides WHERE scope = ? ORDER BY provider_id",
    key,
  );
  const providerRows = await db.getAllAsync<{ id: string; record: string }>(
    "SELECT id, record FROM frontier_custom_providers ORDER BY id",
  );
  const modelRows = await db.getAllAsync<{ provider_id: string; model_id: string; record: string }>(
    "SELECT provider_id, model_id, record FROM frontier_custom_models ORDER BY provider_id, model_id",
  );

  const overrides = new Map<string, OverrideEntry>();
  for (const r of overrideRows) {
    try {
      overrides.set(r.provider_id, { ok: true, patch: parseProviderPatch(JSON.parse(r.patch), null), updatedAt: r.updated_at });
    } catch (err) {
      overrides.set(r.provider_id, { ok: false, error: message(err) });
    }
  }
  const customProviders: CustomProviderEntry[] = providerRows.map((r) => {
    try {
      const record = parseCustomProvider(JSON.parse(r.record));
      if (record.id !== r.id) throw new Error("Stored record id does not match its row.");
      return { ok: true, record };
    } catch (err) {
      return { ok: false, id: r.id, error: message(err) };
    }
  });
  const customModels: CustomModelEntry[] = modelRows.map((r) => {
    try {
      const record = parseCustomModel(JSON.parse(r.record), null);
      if (record.id !== r.model_id || record.providerId !== r.provider_id) throw new Error("Stored record key does not match its row.");
      return { ok: true, record };
    } catch (err) {
      return { ok: false, providerId: r.provider_id, id: r.model_id, error: message(err) };
    }
  });
  return { overrides, customProviders, customModels };
}

/** The canonical effective configuration. Routing/executor code starts here. */
export async function getEffectiveCatalog(opts: { base?: BaseCatalog; nowMs?: number } = {}): Promise<EffectiveCatalog> {
  return resolveCatalog(opts.base ?? SHIPPED_CATALOG, await loadCatalogOverlay(), opts.nowMs ?? Date.now());
}

// ---------------------------------------------------------------------------
// Overrides of shipped providers
// ---------------------------------------------------------------------------

/** The stored patch, `null` when none. Throws `override_unreadable` for a corrupt row. */
export async function readProviderOverride(providerId: string): Promise<ProviderPatch | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ patch: string }>(
    "SELECT patch FROM frontier_provider_overrides WHERE scope = ? AND provider_id = ?",
    scopeKey(GLOBAL_SCOPE),
    providerId,
  );
  if (!row) return null;
  try {
    return parseProviderPatch(JSON.parse(row.patch), null);
  } catch (err) {
    throw new CatalogError("override_unreadable", `Stored override for ${providerId} is unreadable (${message(err)}); reset it first`);
  }
}

/**
 * Replaces the user's override of a SHIPPED provider. Validated against the base before it is
 * written; an empty patch removes the row (everything inherits).
 */
export async function writeProviderOverride(
  providerId: string,
  patch: ProviderPatch,
  base: BaseCatalog = SHIPPED_CATALOG,
): Promise<void> {
  const provider = shippedBase(base, providerId);
  if (!provider) {
    throw new CatalogError("not_found", `Overrides apply to shipped providers only; "${providerId}" is not one (edit a custom provider directly)`);
  }
  const checked = parseProviderPatch(JSON.parse(JSON.stringify(patch)), {
    provider,
    modelIds: base.models.filter((m) => m.providerId === providerId).map((m) => m.id),
  });
  if (checked.aliases) await assertAliasesFree(providerId, checked.aliases, base);
  const db = await getDatabase();
  if (isEmptyPatch(checked)) {
    await db.runAsync("DELETE FROM frontier_provider_overrides WHERE scope = ? AND provider_id = ?", "global", providerId);
    return;
  }
  await db.runAsync(
    "INSERT OR REPLACE INTO frontier_provider_overrides (scope, provider_id, patch, updated_at) VALUES (?, ?, ?, ?)",
    "global",
    providerId,
    JSON.stringify(checked),
    Date.now(),
  );
}

/** Read-modify-write with the helpers in `overrides.ts`. Refuses while the stored row is unreadable. */
export async function editProviderOverride(
  providerId: string,
  edit: (current: ProviderPatch) => ProviderPatch,
  base: BaseCatalog = SHIPPED_CATALOG,
): Promise<ProviderPatch> {
  const current = (await readProviderOverride(providerId)) ?? { version: 1 as const };
  const next = edit(current);
  await writeProviderOverride(providerId, next, base);
  return next;
}

/** Removes every user choice for a shipped provider. Works on an unreadable row too. */
export async function resetProviderOverride(providerId: string): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("DELETE FROM frontier_provider_overrides WHERE scope = ? AND provider_id = ?", "global", providerId);
}

// ---------------------------------------------------------------------------
// User-created providers and models
// ---------------------------------------------------------------------------

/** Ids and aliases taken by every OTHER provider, as the effective catalog sees them. */
async function assertAliasesFree(selfId: string, names: readonly string[], base: BaseCatalog): Promise<void> {
  const cat = await getEffectiveCatalog({ base });
  const taken = new Map<string, string>();
  for (const p of cat.providers) {
    if (p.id === selfId) continue;
    taken.set(p.id, p.id);
    for (const a of p.aliases.value) taken.set(a, p.id);
    // Base aliases too: an override that hides one must not let another provider claim it.
    for (const a of p.aliases.base ?? []) taken.set(a, p.id);
  }
  for (const p of base.providers) {
    if (p.id === selfId) continue;
    taken.set(p.id, p.id);
    for (const a of p.aliases) taken.set(a, p.id);
  }
  const clashes = names.map(normalizeAlias).filter((n) => taken.has(n));
  if (clashes.length) {
    throw new CatalogError("id_collision", `Already used by another provider: ${clashes.map((c) => `"${c}" (${taken.get(c)})`).join(", ")}`);
  }
}

function refuseShipped(id: string, base: BaseCatalog, verb: string): void {
  if (shippedBase(base, id)) {
    throw new CatalogError("shipped_immutable", `"${id}" is a shipped provider and cannot be ${verb}; use an override`);
  }
}

export async function createCustomProvider(draft: unknown, base: BaseCatalog = SHIPPED_CATALOG): Promise<CustomProviderRecord> {
  const record = parseCustomProvider(draft);
  if (shippedBase(base, record.id)) {
    throw new CatalogError("id_collision", `"${record.id}" is the id of a shipped provider`);
  }
  await assertAliasesFree(record.id, [record.id, ...record.aliases], base);
  const db = await getDatabase();
  const existing = await db.getFirstAsync<{ id: string }>("SELECT id FROM frontier_custom_providers WHERE id = ?", record.id);
  if (existing) throw new CatalogError("id_collision", `A custom provider "${record.id}" already exists`);
  const now = Date.now();
  await db.runAsync(
    "INSERT INTO frontier_custom_providers (id, record, created_at, updated_at) VALUES (?, ?, ?, ?)",
    record.id, JSON.stringify(record), now, now,
  );
  return record;
}

export async function updateCustomProvider(draft: unknown, base: BaseCatalog = SHIPPED_CATALOG): Promise<CustomProviderRecord> {
  const record = parseCustomProvider(draft);
  refuseShipped(record.id, base, "modified");
  const db = await getDatabase();
  const existing = await db.getFirstAsync<{ id: string }>("SELECT id FROM frontier_custom_providers WHERE id = ?", record.id);
  if (!existing) throw new CatalogError("not_found", `No custom provider "${record.id}"`);
  await assertAliasesFree(record.id, record.aliases, base);
  // A transport may not disappear from under a model that is reached through it.
  const models = await db.getAllAsync<{ model_id: string; record: string }>(
    "SELECT model_id, record FROM frontier_custom_models WHERE provider_id = ?", record.id,
  );
  const stranded = models.filter((m) => {
    try {
      parseCustomModel(JSON.parse(m.record), record);
      return false;
    } catch {
      return true;
    }
  }).map((m) => m.model_id);
  if (stranded.length) {
    throw new CatalogError("invalid", `Models would no longer be valid against this provider: ${stranded.join(", ")}`);
  }
  await db.runAsync(
    "UPDATE frontier_custom_providers SET record = ?, updated_at = ? WHERE id = ?",
    JSON.stringify(record), Date.now(), record.id,
  );
  return record;
}

/**
 * Deletes a user-created provider. If it still has models, the delete is refused unless
 * `cascade` is set, in which case the provider and its models go in one transaction.
 *
 * Targets the USER row only. A shipped provider that (after a catalog update) shares the id is
 * a different record: it never blocks deleting the user's own shadowed row, and is never
 * touched. While such a row exists, every user model with this provider id belongs to it —
 * creating a custom provider under a shipped id, and adding a model under a shipped id that
 * shadows a custom row, are both refused — so the cascade removes only the user's own models.
 * With no user row, a shipped id is still refused as `shipped_immutable`.
 */
export async function deleteCustomProvider(
  id: string,
  opts: { cascade?: boolean } = {},
  base: BaseCatalog = SHIPPED_CATALOG,
): Promise<{ deletedModels: string[] }> {
  const db = await getDatabase();
  const existing = await db.getFirstAsync<{ id: string }>("SELECT id FROM frontier_custom_providers WHERE id = ?", id);
  if (!existing) {
    refuseShipped(id, base, "deleted");
    throw new CatalogError("not_found", `No custom provider "${id}"`);
  }
  const models = (await db.getAllAsync<{ model_id: string }>(
    "SELECT model_id FROM frontier_custom_models WHERE provider_id = ? ORDER BY model_id", id,
  )).map((m) => m.model_id);
  if (models.length && !opts.cascade) {
    throw new CatalogError("has_models", `"${id}" still has ${models.length} model(s): ${models.join(", ")}`);
  }
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM frontier_custom_models WHERE provider_id = ?", id);
    await db.runAsync("DELETE FROM frontier_custom_providers WHERE id = ?", id);
  });
  return { deletedModels: models };
}

/**
 * Creates or replaces a user-created model. It may attach to a SHIPPED provider (e.g. a model
 * the shipped catalog does not know yet) or to a readable user-created provider. Either way the
 * model is its own row; the shipped provider record is never modified. A user model may not
 * reuse the id of a shipped model of the same provider — that one is changed by override.
 */
export async function upsertCustomModel(draft: unknown, base: BaseCatalog = SHIPPED_CATALOG): Promise<CustomModelRecord> {
  const shape = parseCustomModel(draft, null);
  const db = await getDatabase();
  let owner: ModelOwner;
  const shipped = shippedBase(base, shape.providerId);
  if (shipped) {
    // A custom provider row with this id predates the shipped one (a catalog update introduced
    // the collision). Its models own this provider id; a new model here would be ambiguous.
    const shadowedRow = await db.getFirstAsync<{ id: string }>("SELECT id FROM frontier_custom_providers WHERE id = ?", shipped.id);
    if (shadowedRow) {
      throw new CatalogError("id_collision", `A custom provider "${shipped.id}" is shadowed by the shipped one; resolve that first`);
    }
    if (base.models.some((m) => m.providerId === shipped.id && m.id === shape.id)) {
      throw new CatalogError("id_collision", `"${shape.id}" is a shipped model of "${shipped.id}"; use an override`);
    }
    owner = shipped;
  } else {
    const row = await db.getFirstAsync<{ record: string }>("SELECT record FROM frontier_custom_providers WHERE id = ?", shape.providerId);
    if (!row) throw new CatalogError("not_found", `No provider "${shape.providerId}"`);
    try {
      owner = parseCustomProvider(JSON.parse(row.record));
    } catch (err) {
      throw new CatalogError("invalid", `Provider "${shape.providerId}" is unreadable (${message(err)})`);
    }
  }
  const record = parseCustomModel(draft, owner);
  const now = Date.now();
  await db.runAsync(
    `INSERT INTO frontier_custom_models (provider_id, model_id, record, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(provider_id, model_id) DO UPDATE SET record = excluded.record, updated_at = excluded.updated_at`,
    record.providerId, record.id, JSON.stringify(record), now, now,
  );
  return record;
}

/** Deletes a USER-CREATED model row, under a shipped or a user-created provider. */
export async function deleteCustomModel(providerId: string, modelId: string): Promise<void> {
  const db = await getDatabase();
  const r = await db.runAsync("DELETE FROM frontier_custom_models WHERE provider_id = ? AND model_id = ?", providerId, modelId);
  if (!r.changes) throw new CatalogError("not_found", `No user-created model "${modelId}" on "${providerId}"`);
}

/** The stored user-created record, for an editor. `null` when absent; throws when unreadable. */
export async function readCustomProvider(id: string): Promise<CustomProviderRecord | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ record: string }>("SELECT record FROM frontier_custom_providers WHERE id = ?", id);
  return row ? parseCustomProvider(JSON.parse(row.record)) : null;
}

export async function readCustomModel(providerId: string, modelId: string): Promise<CustomModelRecord | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ record: string }>(
    "SELECT record FROM frontier_custom_models WHERE provider_id = ? AND model_id = ?", providerId, modelId,
  );
  return row ? parseCustomModel(JSON.parse(row.record), null) : null;
}
