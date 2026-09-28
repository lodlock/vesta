// The slot store, in SQLite. One row per installed router model.
//
// WHY A ROW PER MODEL AND NOT A ROW PER SLOT
//
// A slot is a property OF a model, not a thing that owns one. Storing three
// pointer rows would make the model record itself homeless - and, worse, would
// let a pointer name a version with no row, which is the shape of a router
// configured to load a file nothing knows anything about. With `slot` as a
// nullable column on the model's own row, "active" is a fact about a model that
// demonstrably exists, and a model that is installed but in no slot (a failed
// candidate kept for its error message) is representable without inventing a
// fourth slot name for it.
//
// `(engine, slot)` is UNIQUE where slot is not null, so the database itself
// refuses two active models for one engine. That is the one invariant worth
// enforcing below the application: `checkSlotInvariants` catches the rest and
// reports them, but two rows both claiming `active` is not a report, it is a
// coin toss about which one `read()` returns.
//
// ONE WRITE, ONE TRANSACTION
//
// `write()` replaces a whole engine's slot assignment inside one
// `withTransactionAsync`. The lifecycle's atomicity claim rests on it: an
// activation clears three slots and sets three, and a half-applied version of
// that is the one state that can strand the router.
//
// THE MANIFEST IS STORED AS THE TEXT THAT VALIDATED
//
// Not re-serialized from the parsed object. A manifest may carry fields a later
// build understands and this one does not; re-serializing would silently drop
// them, and the row would stop being the document that was verified. It is
// re-parsed on read through the same validator, so a row written by a newer build
// and unreadable by this one is REFUSED rather than half-read - the same rule
// `manifestVersion` already enforces at the document level.

import { getDatabase } from "../storage/database";
import { parseRouterManifest } from "../router-model/manifest";
import type {
  InstalledRouterModel,
  RouterArtifactState,
  RouterModelSlots,
  RouterModelSource,
} from "../router-model/types";
import { emptySlots } from "../router-model/slots";
import type { RouterSlotStore } from "./ports";

interface Row {
  engine: string;
  model_version: string;
  slot: string | null;
  source: string;
  file_path: string;
  manifest_json: string;
  artifact_state: string;
  proven_loadable: number;
  last_activated_at: string | null;
  last_load_error: string | null;
}

const ARTIFACT_STATES: RouterArtifactState[] = [
  "incomplete",
  "unverified",
  "verified",
  "quarantined",
];

/**
 * A row, read back as a model - or null.
 *
 * Null rather than a partial model, and the caller DROPS it. A row whose manifest
 * no longer validates is not repaired and is not guessed at: it is left in the
 * table (so nothing is destroyed) and is invisible to this build, which is the
 * same direction every other refusal in this lane points.
 */
function toModel(row: Row): InstalledRouterModel | null {
  const parsed = parseRouterManifest(row.manifest_json);
  if (!parsed.ok) return null;
  if (!ARTIFACT_STATES.includes(row.artifact_state as RouterArtifactState)) return null;
  if (row.source !== "bundled" && row.source !== "downloaded") return null;
  return {
    manifest: parsed.manifest,
    source: row.source as RouterModelSource,
    filePath: row.file_path,
    artifactState: row.artifact_state as RouterArtifactState,
    provenLoadable: row.proven_loadable === 1,
    lastActivatedAt: row.last_activated_at,
    lastLoadError: row.last_load_error,
  };
}

/**
 * The manifest text for a model.
 *
 * `InstalledRouterModel` carries the PARSED manifest, so an update to an existing
 * row has to re-serialize. That is safe in exactly one case - the row already
 * exists and its text is on disk - so the writer reads the stored text back and
 * keeps it, and only a genuinely new row serializes. See the header.
 */
async function storedManifestText(
  db: Awaited<ReturnType<typeof getDatabase>>,
  engine: string,
  modelVersion: string,
): Promise<string | null> {
  const row = await db.getFirstAsync<{ manifest_json: string }>(
    "SELECT manifest_json FROM router_models WHERE engine = ? AND model_version = ?",
    [engine, modelVersion],
  );
  return row?.manifest_json ?? null;
}

export const sqliteRouterSlotStore: RouterSlotStore = {
  async read(engine: string): Promise<RouterModelSlots> {
    const db = await getDatabase();
    const rows = await db.getAllAsync<Row>(
      "SELECT * FROM router_models WHERE engine = ? AND slot IS NOT NULL",
      [engine],
    );
    const slots = emptySlots();
    for (const row of rows) {
      const model = toModel(row);
      if (!model) continue;
      if (row.slot === "active") slots.active = model;
      else if (row.slot === "previous") slots.previous = model;
      else if (row.slot === "candidate") slots.candidate = model;
    }
    return slots;
  },

  async write(engine: string, slots: RouterModelSlots): Promise<void> {
    const db = await getDatabase();
    const assignments: [string, InstalledRouterModel][] = [];
    if (slots.active) assignments.push(["active", slots.active]);
    if (slots.previous) assignments.push(["previous", slots.previous]);
    if (slots.candidate) assignments.push(["candidate", slots.candidate]);

    // Read the stored text for every model BEFORE the transaction, so the
    // transaction itself is writes only and cannot be made long by a read that
    // has to parse a manifest.
    const texts = new Map<string, string>();
    for (const [, model] of assignments) {
      const existing = await storedManifestText(db, engine, model.manifest.modelVersion);
      texts.set(model.manifest.modelVersion, existing ?? JSON.stringify(model.manifest));
    }

    await db.withTransactionAsync(async () => {
      // Every slot for this engine is cleared first. Clearing then setting, rather
      // than moving one at a time, is what keeps the UNIQUE index from refusing a
      // legitimate swap - promoting `candidate` to `active` while the outgoing
      // `active` becomes `previous` transiently needs two rows to hold the same
      // slot, and there is no ordering of single updates that avoids it.
      await db.runAsync("UPDATE router_models SET slot = NULL WHERE engine = ?", [engine]);
      for (const [slot, model] of assignments) {
        await db.runAsync(
          `INSERT INTO router_models
             (engine, model_version, slot, source, file_path, manifest_json,
              artifact_state, proven_loadable, last_activated_at, last_load_error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(engine, model_version) DO UPDATE SET
             slot = excluded.slot,
             source = excluded.source,
             file_path = excluded.file_path,
             artifact_state = excluded.artifact_state,
             proven_loadable = excluded.proven_loadable,
             last_activated_at = excluded.last_activated_at,
             last_load_error = excluded.last_load_error`,
          [
            engine,
            model.manifest.modelVersion,
            slot,
            model.source,
            model.filePath,
            texts.get(model.manifest.modelVersion) ?? JSON.stringify(model.manifest),
            model.artifactState,
            model.provenLoadable ? 1 : 0,
            model.lastActivatedAt,
            model.lastLoadError,
          ],
        );
      }
    });
  },

  async list(engine: string): Promise<InstalledRouterModel[]> {
    const db = await getDatabase();
    const rows = await db.getAllAsync<Row>(
      "SELECT * FROM router_models WHERE engine = ? ORDER BY model_version",
      [engine],
    );
    return rows.map(toModel).filter((m): m is InstalledRouterModel => m !== null);
  },

  async forget(engine: string, modelVersion: string): Promise<void> {
    const db = await getDatabase();
    await db.runAsync("DELETE FROM router_models WHERE engine = ? AND model_version = ?", [
      engine,
      modelVersion,
    ]);
  },

  async engines(): Promise<string[]> {
    const db = await getDatabase();
    const rows = await db.getAllAsync<{ engine: string }>(
      "SELECT DISTINCT engine FROM router_models ORDER BY engine",
    );
    return rows.map((r) => r.engine);
  },
};
