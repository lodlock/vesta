// Invented reports, and a real SQLite engine behind the synchronous calls of the report store.
// Every credential here is made up.

import { nothingIncluded, type BugReport, type Incident } from "../types";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

type Param = string | number | null;

/** One file, as the phone keeps it across restarts. `opened` lists where it was asked for. */
export function memoryDatabase() {
  const raw = new DatabaseSync(":memory:");
  const opened: string[] = [];
  const handle = {
    execSync: (sql: string) => raw.exec(sql),
    runSync: (sql: string, ...p: Param[]) => raw.prepare(sql).run(...p),
    getFirstSync: (sql: string, ...p: Param[]) => raw.prepare(sql).get(...p) ?? null,
    getAllSync: (sql: string, ...p: Param[]) => raw.prepare(sql).all(...p),
    withTransactionSync: (work: () => void) => {
      raw.exec("BEGIN");
      try {
        work();
        raw.exec("COMMIT");
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
  };
  return {
    raw,
    opened,
    open: (name: string, _options: unknown, directory: string) => {
      opened.push(`${directory}/${name}`);
      return handle;
    },
  };
}

export const SECRETS = [
  "hunter2-Tr0ub4dor", "sk-proj-abcdefghijklmnop1234", "ghp_abcdefghijklmnopqrstuvwxyz0123", "hf_abcdefghijklmnopqrst",
  "AKIAABCDEFGHIJKLMNOP", "c2VjcmV0LWNvb2tpZQ", "MIIEinventedkeybytes", "a1b2-c3d4-e5f6", "Zm9vYmFyYmF6cXV4",
] as const;

export const SECRET_TEXT = [
  `password: ${SECRETS[0]}`,
  `my key ${SECRETS[1]} and ${SECRETS[2]} and ${SECRETS[3]} and ${SECRETS[4]}`,
  `Cookie: session=${SECRETS[5]}`,
  `-----BEGIN PRIVATE KEY-----\n${SECRETS[6]}\n-----END PRIVATE KEY-----`,
  `recovery codes: ${SECRETS[7]}`,
  `Authorization: Bearer ${SECRETS[8]}`,
  `https://someone:${SECRETS[0]}@example.org/x`,
  `{"api_key": "${SECRETS[8]}", "password":"${SECRETS[0]}"}`,
].join("\n");

export const PATH = "/data/user/0/com.postcog.lodnarb/files/models/My private novel.gguf";

export const incident = (change: Partial<Incident> = {}): Incident => ({
  kind: "failedAnswer",
  at: Date.UTC(2026, 11, 28, 10, 0, 0),
  code: "runtime-error",
  message: `could not open ${PATH}\n${SECRET_TEXT}`,
  stack: "Error: x\n    at run (address at index.android.bundle:1:2345)",
  facts: [
    { id: "app.version", label: "version and build", section: "app", when: "incident", value: "0.4.1.1223" },
    { id: "engine.loadedModel", label: "loaded model", section: "engine", when: "incident", value: "Qwen3 4B" },
    { id: "phone.model", label: "model", section: "phone", when: "incident", category: "device", value: "Invented Phone 9" },
    { id: "phone.heat", label: "heat state", section: "phone", when: "incident", missing: "unavailable" },
    { id: "phone.memoryFreeMb", label: "free memory (MB)", section: "phone", when: "report", missing: "notCollected" },
  ],
  log: [`line with ${PATH} for someone@example.org`, SECRET_TEXT],
  olderLog: ["an older line", SECRET_TEXT],
  conversationId: "c1",
  messageId: "m1",
  ...change,
});

export const report = (change: Partial<BugReport> = {}): BugReport => ({
  id: "11111111-2222-3333-4444-555555555555",
  source: { app: "LODNARB", component: "app", module: null },
  status: "draft",
  createdAt: 1_800_000_000_000,
  modifiedAt: 1_800_000_001_000,
  text: { title: "It stopped", description: `I typed ${SECRET_TEXT}`, steps: "1. ask", expected: "an answer", actual: "" },
  include: nothingIncluded(),
  attached: {
    chat: [{ at: 1_800_000_000_000, role: "user", text: `the private question, ${SECRET_TEXT}` }],
    memories: ["likes invented tea"],
    prompts: ["[all chats, assistant, own:1] call me Captain"],
    figures: ["utc,batteryC", "2026-12-28T09:59:59.000Z,41.5"],
    diagnostics: { at: Date.UTC(2026, 11, 28, 11, 0, 0), afterRestart: false, text: `the whole report\nfile ${PATH} of someone@example.org\n${SECRET_TEXT}` },
    error: null,
  },
  incident: incident(),
  repeats: 0,
  copiedAt: null,
  exportedAt: null,
  ...change,
});
