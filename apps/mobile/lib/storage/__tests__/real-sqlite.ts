// A real SQLite engine behind the expo-sqlite surface `database.ts` uses, for
// tests where the SQL itself is the thing under test.
//
// `node:sqlite` is unflagged from Node 22.13; CI's `node-version: 22` resolves
// to a current 22.x, and `durable-compute-evidence.test.ts` already depends on
// it. It is required unconditionally: a suite that needs it FAILS when it is
// missing, never skips.

import fs from "fs";
import os from "os";
import path from "path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

type Param = string | number | bigint | null | Uint8Array;
type Raw = InstanceType<typeof DatabaseSync>;

function params(args: unknown[]): Param[] {
  // expo-sqlite accepts either spread values or one array of them.
  const list = args.length === 1 && Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  return list as Param[];
}

const plain = <T>(row: unknown): T => ({ ...(row as object) }) as T;

/** The subset of `SQLiteDatabase` that `database.ts` calls, over a real engine. */
export function expoSqliteOver(raw: Raw) {
  return {
    async execAsync(sql: string): Promise<void> {
      raw.exec(sql);
    },
    async runAsync(sql: string, ...args: unknown[]) {
      const r = raw.prepare(sql).run(...params(args));
      return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
    },
    async getFirstAsync<T>(sql: string, ...args: unknown[]): Promise<T | null> {
      const row = raw.prepare(sql).get(...params(args));
      return row === undefined ? null : plain<T>(row);
    },
    async getAllAsync<T>(sql: string, ...args: unknown[]): Promise<T[]> {
      return raw.prepare(sql).all(...params(args)).map((r) => plain<T>(r));
    },
    async withTransactionAsync(cb: () => Promise<void>): Promise<void> {
      raw.exec("BEGIN");
      try {
        await cb();
        raw.exec("COMMIT");
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

/** A database file in a fresh temp directory; `reopen` simulates a restart. */
export function tempSqliteFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-sqlite-"));
  const file = path.join(dir, "lodnarb.db");
  let raw: Raw | null = new DatabaseSync(file);
  return {
    get raw(): Raw {
      if (!raw) throw new Error("database closed");
      return raw;
    },
    reopen(): Raw {
      raw?.close();
      raw = new DatabaseSync(file);
      return raw;
    },
    dispose(): void {
      raw?.close();
      raw = null;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
