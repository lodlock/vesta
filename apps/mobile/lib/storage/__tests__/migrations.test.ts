// Regression tests for the schema-migration runner (Fase 5 bug class C:
// "migrating from an empty DB reaches the current version with every table").
// The v2 RAG migration was the first real migration; nothing guarded that the
// runner applies pending migrations in order, exactly once, each atomically.
//
// We drive runMigrations against a faithful in-memory fake of the expo-sqlite
// surface it uses (getFirstAsync/execAsync/withTransactionAsync). A real engine
// isn't an option in CI: node:sqlite needs an experimental flag on the Node 22
// the workflow runs. The fake records an ordered event log so we can assert the
// chain, the ordering, and that each migration + its version bump run inside a
// transaction.

import { runMigrations, MIGRATIONS } from "../database";

// expo-sqlite is never actually opened here (we pass the fake straight to
// runMigrations); mock it so importing the module doesn't touch native.
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn() }));

type Event =
  | { type: "tx-start" }
  | { type: "tx-end" }
  | { type: "sql"; sql: string; inTx: boolean }
  | { type: "pragma"; version: number; inTx: boolean };

function makeFakeDb(startVersion: number) {
  let userVersion = startVersion;
  let txDepth = 0;
  const events: Event[] = [];

  const db = {
    async getFirstAsync<T>(sql: string): Promise<T | null> {
      if (/PRAGMA\s+user_version/i.test(sql)) {
        return { user_version: userVersion } as unknown as T;
      }
      return null;
    },
    async execAsync(sql: string): Promise<void> {
      const m = sql.match(/PRAGMA\s+user_version\s*=\s*(\d+)/i);
      if (m) {
        userVersion = parseInt(m[1], 10);
        events.push({ type: "pragma", version: userVersion, inTx: txDepth > 0 });
      } else {
        events.push({ type: "sql", sql, inTx: txDepth > 0 });
      }
    },
    async withTransactionAsync(cb: () => Promise<void>): Promise<void> {
      txDepth++;
      events.push({ type: "tx-start" });
      try {
        await cb();
      } finally {
        events.push({ type: "tx-end" });
        txDepth--;
      }
    },
  };

  return {
    db: db as unknown as import("expo-sqlite").SQLiteDatabase,
    events,
    version: () => userVersion,
  };
}

const LATEST = MIGRATIONS[MIGRATIONS.length - 1].version;

describe("runMigrations — migration chain", () => {
  it("from an empty DB (v0) applies every migration in order and reaches the latest version", async () => {
    const fake = makeFakeDb(0);
    await runMigrations(fake.db);

    expect(fake.version()).toBe(LATEST);

    // Each migration ran inside its own transaction, SQL before the version bump.
    const migrationSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(migrationSqls).toEqual(MIGRATIONS.map((m) => m.sql));
    for (const e of fake.events) {
      if (e.type === "sql" || e.type === "pragma") expect(e.inTx).toBe(true);
    }

    // Version bumps happened in ascending order, one per migration.
    const pragmas = fake.events
      .filter((e): e is Extract<Event, { type: "pragma" }> => e.type === "pragma")
      .map((e) => e.version);
    expect(pragmas).toEqual(MIGRATIONS.map((m) => m.version));
  });

  it("from a partially-migrated DB applies only the pending migrations", async () => {
    // Pretend the DB is already at version 1: only later migrations should run.
    const fake = makeFakeDb(1);
    await runMigrations(fake.db);

    expect(fake.version()).toBe(LATEST);
    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    const expected = MIGRATIONS.filter((m) => m.version > 1).map((m) => m.sql);
    expect(ranSqls).toEqual(expected);
  });

  // The upgrade a shipped install will actually perform. This test moves with
  // the schema on purpose — it is pinned to LATEST - 1 rather than to a number,
  // so it keeps describing "the step an existing phone takes when it gets this
  // build" instead of quietly becoming a test about an old one.
  it("from the previous schema applies only the newest migration", async () => {
    const previous = MIGRATIONS[MIGRATIONS.length - 2].version;
    const fake = makeFakeDb(previous);
    await runMigrations(fake.db);

    expect(fake.version()).toBe(LATEST);
    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(ranSqls).toEqual([MIGRATIONS[MIGRATIONS.length - 1].sql]);
    for (const e of fake.events) {
      if (e.type === "sql" || e.type === "pragma") expect(e.inTx).toBe(true);
    }
  });

  // Whatever the newest migration is, an upgrade must not be able to lose a
  // conversation. Asserted over EVERY migration rather than the newest one,
  // because the rule is about the chain and not about the most recent author.
  //
  // DROP and DELETE only. An UPDATE is NOT on this list, and deliberately: v4
  // backfills `trust` on existing model rows, which is a migration writing a
  // value it can honestly write. The rule being enforced is that no migration
  // removes a row or a table.
  it("no migration drops a table or deletes rows", () => {
    for (const migration of MIGRATIONS) {
      expect({
        version: migration.version,
        destructive: /\b(DROP|DELETE\s+FROM)\b/i.test(migration.sql),
      }).toEqual({ version: migration.version, destructive: false });
    }
  });

  // The two migrations that touch the hottest table in the app, from the
  // oldest version a phone in the field could still be on. Both are ADD
  // COLUMN, both are nullable, and NOTHING else in the chain names `messages`
  // — which is what keeps an upgraded install's existing rows intact.
  it("from v7 adds exactly five nullable columns to messages, and nothing else", async () => {
    const fake = makeFakeDb(7);
    await runMigrations(fake.db);

    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    const touchingMessages = ranSqls.filter((sql) => /\bmessages\b/i.test(sql));
    expect(touchingMessages).toHaveLength(5);
    expect(touchingMessages[0]).toMatch(/ALTER TABLE messages ADD COLUMN generation_meta TEXT/i);
    expect(touchingMessages[1]).toMatch(/ALTER TABLE messages ADD COLUMN reasoning TEXT/i);
    expect(touchingMessages[2]).toMatch(/ALTER TABLE messages ADD COLUMN turn_origin TEXT/i);
    expect(touchingMessages[3]).toMatch(/ALTER TABLE messages ADD COLUMN producer_meta TEXT/i);
    expect(touchingMessages[4]).toMatch(/ALTER TABLE messages ADD COLUMN unfinished TEXT/i);
  });

  // Retained reasoning for a turn whose visible answer is not the model's own
  // prose. Its own step, so the v13 database reaches it first.
  // The local diagnostic event log (G24). One new table and its index; no existing row is
  // touched and no column is named for a credential.
  it("from v19 creates only the diagnostic event table, with no credential column", async () => {
    const fake = makeFakeDb(19);
    await runMigrations(fake.db);

    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(ranSqls).toHaveLength(7); // v20 to v26
    const statements = ranSqls[0].split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS diagnostic_events/);
    expect(statements[1]).toMatch(/^CREATE INDEX IF NOT EXISTS idx_diagnostic_events_at/);
    expect(ranSqls[0]).not.toMatch(/\b(ALTER|INSERT|UPDATE|DELETE|messages|conversations|config)\b/i);
    expect(ranSqls[0]).not.toMatch(/token|secret|password|credential/i);
    expect(fake.version()).toBe(LATEST);
  });

  it("from v13 adds the reasoning column before anything later", async () => {
    const fake = makeFakeDb(13);
    await runMigrations(fake.db);

    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(ranSqls[0]).toMatch(/ALTER TABLE messages ADD COLUMN reasoning TEXT/i);
    // No backfill: a message taken before this column existed has no retained
    // reasoning, and NULL is the honest value for it.
    expect(ranSqls[0]).not.toMatch(/UPDATE/i);
    // The only later steps touching messages are v17's turn_origin and v19's producer_meta.
    expect(ranSqls.filter((sql) => /\bmessages\b/i.test(sql))).toHaveLength(4);
  });

  // A conversation's own model choice (thread routing override). One nullable
  // column on `conversations`, and nothing else — no backfill, so every
  // existing conversation keeps default routing.
  it("from v14 adds the routing_override column to conversations and touches nothing else", async () => {
    const fake = makeFakeDb(14);
    await runMigrations(fake.db);

    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(ranSqls[0]).toMatch(/ALTER TABLE conversations ADD COLUMN routing_override TEXT/i);
    expect(ranSqls[0]).not.toMatch(/UPDATE|DEFAULT|models|config/i);
    expect(fake.version()).toBe(LATEST);
  });

  // The frontier provider catalog's USER layer. New tables
  // only — no existing table altered, no row written — so an existing install
  // starts with no overrides and no custom providers. The shipped catalog is
  // source data and has no table.
  it("from v15 creates only the frontier catalog user-layer tables", async () => {
    const fake = makeFakeDb(15);
    await runMigrations(fake.db);

    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(ranSqls).toHaveLength(11); // v16 to v26
    const statements = ranSqls[0].split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(3);
    for (const s of statements) expect(s).toMatch(/^CREATE TABLE IF NOT EXISTS frontier_/);
    expect(ranSqls[0]).not.toMatch(/\b(ALTER|INSERT|UPDATE|DELETE|models|conversations|config)\b/i);
    expect(fake.version()).toBe(LATEST);
  });

  // Where a continued lock-screen turn came from. One nullable column on
  // messages; no row is written, so every existing message reads back as having run where it is.
  it("from v16 adds only messages.turn_origin", async () => {
    const fake = makeFakeDb(16);
    await runMigrations(fake.db);

    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(ranSqls).toHaveLength(10); // v17 to v26
    expect(ranSqls[0]).toMatch(/ALTER TABLE messages ADD COLUMN turn_origin TEXT/i);
    expect(ranSqls[0]).not.toMatch(/UPDATE|INSERT|DEFAULT|conversations|config/i);
    expect(fake.version()).toBe(LATEST);
  });

  // ChatGPT plan account registrations + account-scoped model cache. New tables only, no row
  // written, and no column that could hold a token.
  it("from v17 creates only the ChatGPT-plan profile and model-cache tables, with no token column", async () => {
    const fake = makeFakeDb(17);
    await runMigrations(fake.db);

    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(ranSqls).toHaveLength(9); // v18 to v26
    const statements = ranSqls[0].split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS chatgpt_plan_profiles/);
    expect(statements[1]).toMatch(/^CREATE TABLE IF NOT EXISTS chatgpt_plan_models/);
    expect(ranSqls[0]).not.toMatch(/\b(ALTER|INSERT|UPDATE|DELETE|messages|conversations|config)\b/i);
    expect(ranSqls[0]).not.toMatch(/access_token|refresh_token|id_token|\btoken\b|secret/i);
    expect(ranSqls[0]).toMatch(/CHECK \(client_id <> 'dynamic_agent_client'\)/);
    expect(fake.version()).toBe(LATEST);
  });

  // G22-M1: an alternate GenieX registration of an installed GGUF. Two nullable
  // columns on `models`, no default, no backfill, nothing else touched.
  it("from v20 adds first only models.shared_artifact_of and models.gguf_file_type", async () => {
    const fake = makeFakeDb(20);
    await runMigrations(fake.db);

    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(ranSqls).toHaveLength(6); // v21 to v26
    const statements = ranSqls[0].split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements).toEqual([
      "ALTER TABLE models ADD COLUMN shared_artifact_of TEXT",
      "ALTER TABLE models ADD COLUMN gguf_file_type INTEGER",
    ]);
    expect(ranSqls[0]).not.toMatch(/\b(UPDATE|INSERT|DELETE|DEFAULT|messages|conversations|config)\b/i);
    expect(fake.version()).toBe(LATEST);
  });

  // Official Music add-on song library (brief 042). Additive only: new table + index, no raw
  // style, lyrics, or ABC columns, and no existing table touched.
  it("from v25 adds only the music_songs table with no raw lyrics/style/abc columns", async () => {
    const fake = makeFakeDb(25);
    await runMigrations(fake.db);

    const ranSqls = fake.events
      .filter((e): e is Extract<Event, { type: "sql" }> => e.type === "sql")
      .map((e) => e.sql);
    expect(ranSqls).toHaveLength(1);
    const statements = ranSqls[0].split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS music_songs/);
    expect(statements[1]).toMatch(/^CREATE INDEX IF NOT EXISTS idx_music_songs_created/);
    expect(ranSqls[0]).not.toMatch(/\b(ALTER|INSERT|UPDATE|DELETE|messages|conversations|models|config)\b/i);
    expect(ranSqls[0]).not.toMatch(/\b(style|lyrics|abc)\s+(TEXT|BLOB)/i);
    expect(fake.version()).toBe(LATEST);
  });

  it("is idempotent: an already-current DB runs no migrations", async () => {
    const fake = makeFakeDb(LATEST);
    await runMigrations(fake.db);

    expect(fake.version()).toBe(LATEST);
    expect(fake.events).toHaveLength(0);
  });
});

describe("MIGRATIONS — well-formedness", () => {
  it("versions are contiguous starting at 1", () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect(versions).toEqual(versions.map((_, i) => i + 1));
  });

  it("each migration has non-empty SQL", () => {
    for (const m of MIGRATIONS) {
      expect(m.sql.trim().length).toBeGreaterThan(0);
    }
  });

  it("the v2 migration creates the RAG tables (documents + chunks with an embedding BLOB)", () => {
    const v2 = MIGRATIONS.find((m) => m.version === 2);
    expect(v2).toBeDefined();
    expect(v2!.sql).toMatch(/CREATE TABLE IF NOT EXISTS documents/i);
    expect(v2!.sql).toMatch(/CREATE TABLE IF NOT EXISTS chunks/i);
    expect(v2!.sql).toMatch(/embedding BLOB/i);
  });

  it("the v1 migration creates the models table", () => {
    const v1 = MIGRATIONS.find((m) => m.version === 1);
    expect(v1).toBeDefined();
    expect(v1!.sql).toMatch(/CREATE TABLE IF NOT EXISTS models/i);
  });
});
