// Where bug reports are kept: a small database of their own.
//
// Not a table in lodnarb.db, for two reasons. Android backs files up whole, so a table there
// could not be left out; this file lies in the folder that no backup or phone-to-phone copy
// takes. And reports still open when the main database does not.
//
// The calls are synchronous: the crash recorder has no time to wait, and the rows are few.

import { limit } from "../limits";
import * as SQLite from "expo-sqlite";
import { noBackupDirectory } from "../native/bug-reports";
import { removeCredentials } from "./sanitize";
import {
  nothingIncluded,
  OUTPUT_FORMATS,
  type Attached,
  type BugReport,
  type Included,
  type Incident,
  type IncidentKind,
  type OutputFormat,
  type ReportStatus,
  type UserText,
} from "./types";

/** Append only, like the main database's: reports must survive every update. */
export const REPORT_MIGRATIONS: readonly string[] = [
  `CREATE TABLE reports (
     id TEXT PRIMARY KEY,
     source TEXT NOT NULL,
     status TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     modified_at INTEGER NOT NULL,
     user_text TEXT NOT NULL,
     include TEXT NOT NULL,
     attached TEXT NOT NULL,
     incident TEXT NOT NULL,
     incident_at INTEGER NOT NULL,
     kind TEXT NOT NULL,
     code TEXT,
     message_id TEXT,
     repeats INTEGER NOT NULL DEFAULT 0,
     copied_at INTEGER,
     exported_at INTEGER
   );
   CREATE INDEX reports_by_time ON reports (incident_at DESC);
   CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // The record of the live figures (lib/live/record.ts).
  "CREATE TABLE figures (at INTEGER PRIMARY KEY, sample TEXT NOT NULL);",
];

/** The same fault again within this time counts up instead of filling the list. */
const REPEAT_MS = 10 * 60 * 1000;

let db: SQLite.SQLiteDatabase | null = null;

function open(): SQLite.SQLiteDatabase {
  if (db) return db;
  const database = SQLite.openDatabaseSync("bug-reports.db", undefined, noBackupDirectory());
  let version = database.getFirstSync<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0;
  for (; version < REPORT_MIGRATIONS.length; version++) {
    database.withTransactionSync(() => {
      database.execSync(REPORT_MIGRATIONS[version]);
      database.execSync(`PRAGMA user_version = ${version + 1}`);
    });
  }
  db = database;
  return database;
}

export function getMeta<T>(key: string): T | null {
  const row = open().getFirstSync<{ value: string }>("SELECT value FROM meta WHERE key = ?", key);
  return row ? (JSON.parse(row.value) as T) : null;
}

export function setMeta(key: string, value: unknown): void {
  open().runSync("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, JSON.stringify(value));
}

export function clearMeta(key: string): void {
  open().runSync("DELETE FROM meta WHERE key = ?", key);
}

interface Row {
  id: string;
  source: string;
  status: ReportStatus;
  created_at: number;
  modified_at: number;
  user_text: string;
  include: string;
  attached: string;
  incident: string;
  repeats: number;
  copied_at: number | null;
  exported_at: number | null;
}

function fromRow(r: Row): BugReport {
  return {
    id: r.id,
    source: JSON.parse(r.source),
    status: r.status,
    createdAt: r.created_at,
    modifiedAt: r.modified_at,
    text: JSON.parse(r.user_text),
    include: { ...nothingIncluded(), ...JSON.parse(r.include) },
    attached: JSON.parse(r.attached),
    incident: JSON.parse(r.incident),
    repeats: r.repeats,
    copiedAt: r.copied_at,
    exportedAt: r.exported_at,
  };
}

/** Credentials are not even stored: the incident is cleaned of them before it is written. */
function clean(incident: Incident): Incident {
  const text = (s: string | null) => (s === null ? null : removeCredentials(s));
  return {
    ...incident,
    code: text(incident.code),
    message: text(incident.message),
    stack: text(incident.stack),
    log: incident.log.map(removeCredentials),
    olderLog: incident.olderLog.map(removeCredentials),
    facts: incident.facts.map((f) =>
      "value" in f && typeof f.value === "string" ? { ...f, value: removeCredentials(f.value) } : f),
  };
}

export function createReport(incident: Incident, status: "captured" | "draft", title: string, now = Date.now()): BugReport {
  // Loaded only when creating a report, so reading settings never pulls in the ESM uuid package.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { v4: uuid } = require("uuid") as typeof import("uuid");
  const report: BugReport = {
    id: uuid(),
    source: { app: "LODNARB", component: "app", module: null },
    status,
    createdAt: now,
    modifiedAt: now,
    text: { title, description: "", steps: "", expected: "", actual: "" },
    include: nothingIncluded(),
    attached: { chat: null, memories: null, prompts: null, figures: null, diagnostics: null, error: null },
    incident: clean(incident),
    repeats: 0,
    copiedAt: null,
    exportedAt: null,
  };
  open().runSync(
    `INSERT INTO reports (id, source, status, created_at, modified_at, user_text, include, attached, incident,
       incident_at, kind, code, message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    report.id, JSON.stringify(report.source), status, now, now, JSON.stringify(report.text),
    JSON.stringify(report.include), JSON.stringify(report.attached), JSON.stringify(report.incident),
    incident.at, incident.kind, report.incident.code, incident.messageId,
  );
  return report;
}

/** The captured report that this fault repeats, now counted once more; null when it is a new one. */
export function countRepeat(incident: Incident): string | null {
  const { code, message } = clean(incident);
  const row = open().getAllSync<{ id: string; incident: string }>(
    `SELECT id, incident FROM reports WHERE status = 'captured' AND kind = ? AND code IS ? AND incident_at BETWEEN ? AND ?
     ORDER BY incident_at DESC`,
    incident.kind, code, incident.at - REPEAT_MS, incident.at,
  ).find((r) => (JSON.parse(r.incident) as Incident).message === message);
  if (!row) return null;
  // The newest message, so that its own "report" button finds this report.
  open().runSync("UPDATE reports SET repeats = repeats + 1, message_id = ? WHERE id = ?", incident.messageId, row.id);
  return row.id;
}

/** Untouched automatic reports. At the user\'s limit nothing is deleted; no new ones are made. */
export function capturedCount(): number {
  return open().getFirstSync<{ n: number }>("SELECT COUNT(*) AS n FROM reports WHERE status = 'captured'")?.n ?? 0;
}

export function getReport(id: string): BugReport | null {
  const row = open().getFirstSync<Row>("SELECT * FROM reports WHERE id = ?", id);
  return row ? fromRow(row) : null;
}

export function reportForMessage(messageId: string): string | null {
  return open().getFirstSync<{ id: string }>(
    "SELECT id FROM reports WHERE message_id = ? ORDER BY incident_at DESC LIMIT 1", messageId,
  )?.id ?? null;
}

export interface ReportListItem {
  id: string;
  title: string;
  status: ReportStatus;
  kind: IncidentKind;
  incidentAt: number;
  repeats: number;
  copiedAt: number | null;
  exportedAt: number | null;
}

export function listReports(): ReportListItem[] {
  return open().getAllSync<Omit<ReportListItem, "title"> & { user_text: string }>(
    `SELECT id, user_text, status, kind, incident_at AS incidentAt, repeats, copied_at AS copiedAt,
       exported_at AS exportedAt FROM reports ORDER BY incident_at DESC`,
  ).map(({ user_text, ...row }) => ({ ...row, title: (JSON.parse(user_text) as UserText).title }));
}

/** The user's part. There is no way to change an incident once it is recorded. */
export function updateReport(
  id: string,
  change: { text?: UserText; include?: Included; attached?: Attached; status?: ReportStatus },
  now = Date.now(),
): void {
  const current = getReport(id);
  if (!current) throw new Error("This report no longer exists.");
  const next = { ...current, ...change };
  open().runSync(
    "UPDATE reports SET user_text = ?, include = ?, attached = ?, status = ?, modified_at = ? WHERE id = ?",
    JSON.stringify(next.text), JSON.stringify(next.include), JSON.stringify(next.attached),
    next.status === "captured" ? "draft" : next.status, now, id,
  );
}

export function deleteReports(ids: readonly string[]): void {
  open().withTransactionSync(() => {
    for (const id of ids) open().runSync("DELETE FROM reports WHERE id = ?", id);
  });
}

/** Copied or saved on this phone. It does not mean that anyone received it. */
export function noteHandedOut(ids: readonly string[], how: "copied" | "exported", now = Date.now()): void {
  const column = how === "copied" ? "copied_at" : "exported_at";
  for (const id of ids) open().runSync(`UPDATE reports SET ${column} = ? WHERE id = ?`, now, id);
}

export type ShakeSensitivity = "light" | "normal" | "strong";
export const SHAKE_SENSITIVITIES: readonly ShakeSensitivity[] = ["light", "normal", "strong"];

export interface BugReportSettings {
  /** Record failed answers and crashes as reports on this phone. */
  autoCapture: boolean;
  /** Ask at the next start after a crash. */
  offerAfterCrash: boolean;
  /** Add the diagnostic report to every report the user asks for. */
  diagnostics: boolean;
  format: OutputFormat;
  /** Ask to start a report when the phone is shaken while LODNARB is in front. */
  shakeToReport: boolean;
  /** Acceleration strength needed to trigger the shake question. */
  shakeSensitivity: ShakeSensitivity;
}

export const DEFAULT_SETTINGS: BugReportSettings = {
  autoCapture: true,
  offerAfterCrash: true,
  diagnostics: false,
  format: "markdown",
  shakeToReport: true,
  shakeSensitivity: "normal",
};

const settingsListeners = new Set<(settings: BugReportSettings) => void>();

export function subscribeBugReportSettings(listener: (settings: BugReportSettings) => void): () => void {
  settingsListeners.add(listener);
  return () => settingsListeners.delete(listener);
}

export function getSettings(): BugReportSettings {
  const saved = getMeta<Partial<BugReportSettings>>("settings") ?? {};
  const settings = { ...DEFAULT_SETTINGS, ...saved };
  const format = OUTPUT_FORMATS.includes(settings.format) ? settings.format : DEFAULT_SETTINGS.format;
  const shakeToReport = typeof settings.shakeToReport === "boolean" ? settings.shakeToReport : DEFAULT_SETTINGS.shakeToReport;
  const shakeSensitivity = SHAKE_SENSITIVITIES.includes(settings.shakeSensitivity)
    ? settings.shakeSensitivity
    : DEFAULT_SETTINGS.shakeSensitivity;
  return { ...settings, format, shakeToReport, shakeSensitivity };
}

export function setSettings(settings: BugReportSettings): void {
  setMeta("settings", settings);
  settingsListeners.forEach((l) => l(settings));
}

/** At the user's limit the oldest make room. */
export function addFigures(samples: readonly { at: number }[]): void {
  const database = open();
  database.withTransactionSync(() => {
    for (const s of samples) database.runSync("INSERT OR REPLACE INTO figures (at, sample) VALUES (?, ?)", s.at, JSON.stringify(s));
    database.runSync("DELETE FROM figures WHERE at <= (SELECT at FROM figures ORDER BY at DESC LIMIT 1 OFFSET ?)", limit("liveFigures"));
  });
}

export function readFigures<T>(from: number, to: number): T[] {
  return open().getAllSync<{ sample: string }>("SELECT sample FROM figures WHERE at BETWEEN ? AND ? ORDER BY at", from, to)
    .map((r) => JSON.parse(r.sample) as T);
}

export function countFigures(): number {
  return open().getFirstSync<{ n: number }>("SELECT COUNT(*) AS n FROM figures")?.n ?? 0;
}

export function deleteFigures(): void {
  open().runSync("DELETE FROM figures");
}

/** Tests only: what a new process starts with. */
export function __forgetForTests(): void {
  db = null;
}
