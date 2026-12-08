// The local diagnostic event log (G24). One persisted, bounded, correlated record of what the
// app did, shared by every subsystem that emits into it. M1 covers the assistant surface:
// invocations, transcripts (as a content-free shape), scheduling parses, clarifications,
// confirmations, dispatches, Open chat and how each interaction ended.
//
// WHAT IT IS NOT
//
//   - Not a transmission channel. Nothing here sends anything anywhere. The log leaves the
//     device only inside a diagnostics export the user starts and shares themselves.
//   - Not an authority. Nothing in the app reads the log to decide anything; with logging off,
//     `emit` is a no-op and every flow behaves identically (asserted by a test).
//   - Not a place for credentials. Fields are a closed scalar map; a key that names a
//     credential is dropped, every string passes `redactSecrets`, and strings are capped.
//
// TWO LEVELS
//
//   operational  codes, counts, lengths, enums, durations, correlation ids. On by default
//                during development; the user can switch it off (Diagnostics → Event log).
//   content      what the user said (a transcript). Off by default. A separate explicit opt-in
//                that expires (CONTENT_WINDOW_MS); content is dropped at write time unless the
//                opt-in is live, and blanked in place once its own expiry passes.
//
// RETENTION
//
//   A ring bounded by age (MAX_AGE_MS) and row count (MAX_ROWS), pruned after each write
//   batch. A write failure is swallowed and counted; it never reaches a user flow.
//
// CORRELATION
//
//   `processId` names this JS runtime (a restart starts a new one, and the native invocation
//   counter restarts with it, so an invocation id is only unique within its process).
//   `invocationId` is the assistant invocation; `chainId` is the first invocation of a
//   clarification chain (an Answer starts a new invocation that continues the same request);
//   `actionId` names one dispatch attempt; `conversationId` the chat it was written to.

import { getConfig, getDatabase, setConfig } from "../storage/database";
import { redactSecrets } from "./secret-redaction";

export type EventCategory =
  | "lifecycle"
  | "assistant"
  | "scheduling"
  | "action"
  | "navigation"
  | "diagnostics"
  | "chat";

export type EventOutcome = "ok" | "refused" | "failed" | "cancelled" | "skipped" | "unknown";

export type EventFieldValue = string | number | boolean | null;
export type EventFields = Record<string, EventFieldValue>;

export interface EventInput {
  category: EventCategory;
  event: string;
  outcome?: EventOutcome;
  durationMs?: number;
  invocationId?: number | string | null;
  chainId?: number | string | null;
  actionId?: string | null;
  conversationId?: string | null;
  fields?: EventFields;
  /**
   * Interaction content (a transcript). Stored ONLY while the content opt-in is live, and then
   * only until it expires. Dropped otherwise, before anything is written.
   */
  content?: string | null;
}

export interface EventRecord {
  id: number;
  at: number;
  processId: string;
  seq: number;
  category: EventCategory;
  event: string;
  outcome: EventOutcome | null;
  durationMs: number | null;
  invocationId: string | null;
  chainId: string | null;
  actionId: string | null;
  conversationId: string | null;
  fields: EventFields;
  content: string | null;
}

export interface EventLogSettings {
  /** Operational logging. Default on. */
  enabled: boolean;
  /** Epoch ms until which interaction content may be recorded; 0 = not opted in. */
  contentUntil: number;
}

export const MAX_ROWS = 5_000;
export const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const CONTENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_STRING = 200;
const MAX_CONTENT = 2_000;
const MAX_FIELDS = 24;
// Keys that name a credential. Never stored, whatever their value.
const CREDENTIAL_KEY =
  /token|secret|passw|authoriz|cookie|verifier|api[_-]?key|credential|bearer|session[_-]?key|private[_-]?key/i;

export const SETTING_ENABLED = "diag_event_log_enabled";
export const SETTING_CONTENT_UNTIL = "diag_event_log_content_until";

/** When this JS runtime loaded the log module: the closest local reading of "process start". */
export const PROCESS_STARTED_AT = Date.now();

/** This JS runtime. A restart starts a new one. */
export const PROCESS_ID = `${Date.now().toString(36)}-${Math.floor(Math.random() * 0x10000)
  .toString(36)
  .padStart(4, "0")}`;

let seq = 0;
let settings: EventLogSettings | null = null;
let settingsPromise: Promise<EventLogSettings> | null = null;
let queue: { at: number; seq: number; input: EventInput }[] = [];
let flushScheduled = false;
let flushing: Promise<void> | null = null;
let writeFailures = 0;
let dropped = 0;
let startRecorded = false;
const QUEUE_LIMIT = 500;

// ── Diagnostic stores other than this table ──────────────────────────────────
//
// The privacy rule (lib/diagnostics/privacy-policy.ts) covers every diagnostic store, and a
// content opt-out or a Clear has to reach all of them at once. Process-local stores (the turn
// trace) register here instead of this module importing them, so the dependency points one way.

export interface DiagnosticStore {
  name: string;
  /** Remove every piece of interaction content this store holds; keep its shapes. */
  purgeContent(): void;
  /** Forget everything (Clear log). */
  clear(): void;
}

const stores = new Map<string, DiagnosticStore>();

export function registerDiagnosticStore(store: DiagnosticStore): void {
  stores.set(store.name, store);
}

function eachStore(fn: (s: DiagnosticStore) => void): void {
  for (const s of stores.values()) {
    try {
      fn(s);
    } catch {
      // A store that fails to purge must not stop the others.
    }
  }
}

/**
 * The settings as this process currently knows them, synchronously; `null` before the first
 * read. Callers that must decide on content treat `null` as "no content" (fail closed) and as
 * "logging on" (the default) for operational records.
 */
export function currentEventLogSettings(): EventLogSettings | null {
  return settings;
}

function str(v: string, max = MAX_STRING): string {
  const r = redactSecrets(v);
  return r.length > max ? `${r.slice(0, max - 1)}…` : r;
}

/** The fields as stored: scalars only, no credential-named keys, strings redacted and capped. */
export function sanitizeFields(fields: EventFields | undefined): EventFields {
  const out: EventFields = {};
  if (!fields) return out;
  let n = 0;
  for (const [key, value] of Object.entries(fields)) {
    if (n >= MAX_FIELDS) break;
    if (CREDENTIAL_KEY.test(key)) continue;
    if (value === undefined) continue;
    if (typeof value === "string") out[key] = str(value);
    else if (typeof value === "number") out[key] = Number.isFinite(value) ? value : null;
    else if (typeof value === "boolean" || value === null) out[key] = value;
    else continue;
    n += 1;
  }
  return out;
}

function idOf(v: number | string | null | undefined): string | null {
  if (v === undefined || v === null || v === "" || v === 0) return null;
  return str(String(v), 64);
}

async function readSettings(): Promise<EventLogSettings> {
  try {
    const [enabled, until] = await Promise.all([getConfig(SETTING_ENABLED), getConfig(SETTING_CONTENT_UNTIL)]);
    return { enabled: enabled !== "false", contentUntil: Number(until) || 0 };
  } catch {
    // Unreadable settings are the defaults: operational on, content off.
    return { enabled: true, contentUntil: 0 };
  }
}

/** The current settings, read once per process and then kept current by the setters. */
export function loadEventLogSettings(): Promise<EventLogSettings> {
  if (settings) return Promise.resolve(settings);
  if (!settingsPromise) {
    settingsPromise = readSettings().then((s) => {
      settings = settings ?? s;
      return settings;
    });
  }
  return settingsPromise;
}

export function contentOptInLive(s: EventLogSettings, now = Date.now()): boolean {
  return s.contentUntil > now;
}

/**
 * Records one event. Synchronous, never throws, never awaits: the write happens in a batch
 * after the caller has moved on. With logging off the event is discarded at flush time.
 */
export function emit(input: EventInput): void {
  try {
    if (settings && !settings.enabled) return;
    if (queue.length >= QUEUE_LIMIT) {
      dropped += 1;
      return;
    }
    // Content is admitted at the moment it is said, never retroactively: an opt-in that
    // arrives later must not pick up a transcript spoken before it. Unknown settings (not yet
    // read in this process) admit none.
    const at = Date.now();
    const admitContent = settings !== null && contentOptInLive(settings, at);
    const { content, ...rest } = input;
    queue.push({ at, seq: ++seq, input: admitContent && content ? { ...rest, content } : rest });
    scheduleFlush();
  } catch {
    dropped += 1;
  }
}

function scheduleFlush(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  setTimeout(() => {
    flushScheduled = false;
    void flushEventLog();
  }, 0);
}

/** Writes everything queued. Exported for tests and for an export that wants the latest rows. */
export function flushEventLog(): Promise<void> {
  if (flushing) return flushing.then(() => (queue.length ? flushEventLog() : undefined));
  flushing = (async () => {
    try {
      const s = await loadEventLogSettings();
      const batch = queue;
      queue = [];
      if (!s.enabled) return;
      // #124: the process's start is written even when nothing else is queued, so an export
      // taken straight after a restart shows the new process.
      if (batch.length === 0 && startRecorded) return;
      const now = Date.now();
      const contentLive = contentOptInLive(s, now);
      const db = await getDatabase();
      if (!startRecorded) {
        startRecorded = true;
        batch.unshift({ at: now, seq: 0, input: processStartEvent(s, now) });
      }
      await db.withTransactionAsync(async () => {
        for (const { at, seq: n, input } of batch) {
          const content =
            contentLive && typeof input.content === "string" && input.content.length > 0
              ? str(input.content, MAX_CONTENT)
              : null;
          await db.runAsync(
            `INSERT INTO diagnostic_events
               (at, process_id, seq, category, event, outcome, duration_ms, invocation_id, chain_id,
                action_id, conversation_id, fields, content, content_expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            at,
            PROCESS_ID,
            n,
            input.category,
            str(input.event, 64),
            input.outcome ?? null,
            typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
              ? Math.max(0, Math.round(input.durationMs))
              : null,
            idOf(input.invocationId),
            idOf(input.chainId),
            idOf(input.actionId),
            idOf(input.conversationId),
            JSON.stringify(sanitizeFields(input.fields)),
            content,
            content ? s.contentUntil : null,
          );
        }
        await prune(db, now);
      });
    } catch {
      writeFailures += 1;
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/**
 * The process-start record. `at` is when it was written; `startedAt` is when this runtime
 * loaded the log, so a start recorded late (logging was off at launch and switched on later,
 * or the first write failed) says how late instead of pretending the process began then.
 */
function processStartEvent(s: EventLogSettings, now: number): EventInput {
  const lateBy = Math.max(0, now - PROCESS_STARTED_AT);
  return {
    category: "lifecycle",
    event: "process_start",
    fields: {
      startedAt: PROCESS_STARTED_AT,
      lateByMs: lateBy,
      // Logging was off when this process began and was switched on later.
      enabledLater: enabledAtLaunch === false,
      content: contentOptInLive(s, now) ? "opted_in" : "off",
    },
  };
}

/** What the settings said at launch; `null` until `startEventLog` has read them. */
let enabledAtLaunch: boolean | null = null;

/**
 * Called once at app start (chat-store `init`): reads the settings and records this process's
 * start at once, independent of any later event or export (#124). With logging off nothing is
 * written; if logging is switched on later in the same process, the start is recorded then,
 * flagged `enabledLater` with its real `startedAt`. Never throws.
 */
export async function startEventLog(): Promise<void> {
  try {
    const s = await loadEventLogSettings();
    if (enabledAtLaunch === null) enabledAtLaunch = s.enabled;
    if (s.enabled) await flushEventLog();
  } catch {
    writeFailures += 1;
  }
}

type Db = Awaited<ReturnType<typeof getDatabase>>;

async function prune(db: Pick<Db, "runAsync">, now: number): Promise<void> {
  await db.runAsync("DELETE FROM diagnostic_events WHERE at < ?", now - MAX_AGE_MS);
  await db.runAsync(
    `DELETE FROM diagnostic_events WHERE id <= (
       SELECT id FROM diagnostic_events ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    MAX_ROWS,
  );
  await db.runAsync(
    "UPDATE diagnostic_events SET content = NULL, content_expires_at = NULL WHERE content_expires_at IS NOT NULL AND content_expires_at <= ?",
    now,
  );
}

interface Row {
  id: number;
  at: number;
  process_id: string;
  seq: number;
  category: string;
  event: string;
  outcome: string | null;
  duration_ms: number | null;
  invocation_id: string | null;
  chain_id: string | null;
  action_id: string | null;
  conversation_id: string | null;
  fields: string | null;
  content: string | null;
}

function parseFields(raw: string | null): EventFields {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? sanitizeFields(v as EventFields) : {};
  } catch {
    return {};
  }
}

/** The newest `limit` events, oldest first. Expired content is never returned. */
export async function readEvents(limit = 500): Promise<EventRecord[]> {
  await flushEventLog();
  const db = await getDatabase();
  const now = Date.now();
  const rows = await db.getAllAsync<Row & { content_expires_at: number | null }>(
    "SELECT * FROM diagnostic_events ORDER BY id DESC LIMIT ?",
    limit,
  );
  return rows.reverse().map((r) => ({
    id: r.id,
    at: r.at,
    processId: r.process_id,
    seq: r.seq,
    category: r.category as EventCategory,
    event: r.event,
    outcome: (r.outcome as EventOutcome | null) ?? null,
    durationMs: r.duration_ms,
    invocationId: r.invocation_id,
    chainId: r.chain_id,
    actionId: r.action_id,
    conversationId: r.conversation_id,
    fields: parseFields(r.fields),
    content: r.content !== null && (r.content_expires_at ?? 0) > now ? r.content : null,
  }));
}

export async function countEvents(): Promise<number> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ n: number }>("SELECT COUNT(*) AS n FROM diagnostic_events");
  return row?.n ?? 0;
}

/**
 * Deletes every recorded event, pending ones too, and clears the process-local diagnostic
 * stores (the turn trace). Conversation history is not a diagnostic store and is untouched.
 */
export async function clearEventLog(): Promise<void> {
  queue = [];
  await flushing;
  eachStore((s) => s.clear());
  const db = await getDatabase();
  await db.runAsync("DELETE FROM diagnostic_events");
}

/** Operational logging on/off. Turning it off also discards anything still queued. */
export async function setEventLogEnabled(enabled: boolean): Promise<void> {
  const current = await loadEventLogSettings();
  if (!enabled) {
    // Recorded before the switch takes effect, so the log says why it stops.
    emit({ category: "diagnostics", event: "log_disabled" });
    await flushEventLog();
  }
  settings = { ...current, enabled };
  if (!enabled) queue = [];
  await setConfig(SETTING_ENABLED, enabled ? "true" : "false");
  if (enabled) emit({ category: "diagnostics", event: "log_enabled" });
}

/**
 * Interaction content opt-in. `true` opens a window of CONTENT_WINDOW_MS from now; `false`
 * closes it and blanks every stored content value at once.
 */
export async function setContentOptIn(on: boolean, now = Date.now()): Promise<void> {
  const current = await loadEventLogSettings();
  const contentUntil = on ? now + CONTENT_WINDOW_MS : 0;
  settings = { ...current, contentUntil };
  await setConfig(SETTING_CONTENT_UNTIL, String(contentUntil));
  if (!on) {
    // Every diagnostic store at once: the persisted rows and the process-local traces.
    eachStore((st) => st.purgeContent());
    await flushEventLog();
    const db = await getDatabase();
    await db.runAsync("UPDATE diagnostic_events SET content = NULL, content_expires_at = NULL");
  }
  emit({ category: "diagnostics", event: on ? "content_opt_in" : "content_opt_out", fields: on ? { until: contentUntil } : {} });
}

/** A marker the user places before reproducing a problem, so the export can be read from it. */
export function markReproductionStart(): void {
  emit({ category: "diagnostics", event: "reproduction_start" });
}

/** How the log itself has fared in this process. Never persisted. */
export function eventLogHealth(): { writeFailures: number; dropped: number; queued: number } {
  return { writeFailures, dropped, queued: queue.length };
}

// ── Content-free transcript shape ─────────────────────────────────────────────

const MERIDIEM = new Set(["am", "pm", "a.m.", "p.m.", "a.m", "p.m"]);
const NUMBER_WORDS = new Set(
  (
    "zero oh one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen " +
    "sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty " +
    "uno due tre quattro cinque sei sette otto nove dieci undici dodici tredici quattordici quindici " +
    "sedici diciassette diciotto diciannove venti trenta quaranta cinquanta mezzogiorno mezzanotte"
  ).split(" "),
);
// Words kept verbatim in the shape: grammar the parser anchors on, never anything personal.
const SHAPE_WORDS = new Set([
  "at", "for", "by", "around", "in", "to", "past", "half", "quarter", "o'clock", "oclock", "o", "clock",
  "tomorrow", "today", "tonight", "alle", "ore", "domani", "oggi", "e", "mezza",
]);

/**
 * A transcript reduced to its shape: digits become `N<len>`, number words `NUM`, am/pm `MER`,
 * a handful of anchoring words are kept, and every other word is `W`. "Set an alarm for 701
 * p.m." → `W W W for N3 MER`. Enough to tell "the time was there but unreadable" from "there
 * was no time", without recording what was said.
 */
export function transcriptShape(text: string): string {
  const raw = text.toLowerCase().replace(/[,;!?]/g, " ");
  const tokens = raw.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (MERIDIEM.has(t)) {
      out.push("MER");
    } else if ((t === "p." || t === "a." || t === "p" || t === "a") && /^m\.?$/.test(tokens[i + 1] ?? "")) {
      out.push("MER");
      i += 1;
    } else if (/^\d{1,2}:\d{2}$/.test(t)) {
      out.push("HH:MM");
    } else if (/^\d+(?:[.:]\d+)?(?:am|pm|a\.m\.|p\.m\.)$/.test(t)) {
      out.push(`N${t.replace(/[^\d]/g, "").length}MER`);
    } else if (/^\d+$/.test(t)) {
      out.push(`N${t.length}`);
    } else if (/^\d/.test(t)) {
      out.push("NX");
    } else if (NUMBER_WORDS.has(t.replace(/\.$/, ""))) {
      out.push("NUM");
    } else if (SHAPE_WORDS.has(t.replace(/\.$/, ""))) {
      out.push(t.replace(/\.$/, ""));
    } else {
      out.push("W");
    }
    if (out.length >= 40) {
      out.push("…");
      break;
    }
  }
  return out.join(" ");
}

// ── Export ────────────────────────────────────────────────────────────────────

function hhmmss(at: number): string {
  const d = new Date(at);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function formatFields(f: EventFields): string {
  const parts = Object.entries(f).map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : String(v)}`);
  return parts.length ? ` ${parts.join(" ")}` : "";
}

export function formatEvent(e: EventRecord): string {
  const ids = [
    e.invocationId ? `inv=${e.invocationId}` : null,
    e.chainId && e.chainId !== e.invocationId ? `chain=${e.chainId}` : null,
    e.actionId ? `action=${e.actionId}` : null,
    e.conversationId ? `conv=${e.conversationId.slice(0, 8)}` : null,
  ].filter(Boolean);
  const head = `${hhmmss(e.at)} [${e.processId}#${e.seq}] ${e.category}.${e.event}`;
  const outcome = e.outcome ? ` ${e.outcome}` : "";
  const dur = e.durationMs !== null ? ` ${e.durationMs}ms` : "";
  const content = e.content !== null ? ` content=${JSON.stringify(e.content)}` : "";
  return `${head}${outcome}${dur}${ids.length ? ` ${ids.join(" ")}` : ""}${formatFields(e.fields)}${content}`;
}

export interface EventLogSnapshot {
  settings: EventLogSettings;
  total: number;
  events: EventRecord[];
  health: ReturnType<typeof eventLogHealth>;
  error: string | null;
}

export async function gatherEventLog(limit = 500): Promise<EventLogSnapshot> {
  const s = await loadEventLogSettings();
  try {
    const events = await readEvents(limit);
    return { settings: s, total: await countEvents(), events, health: eventLogHealth(), error: null };
  } catch (err) {
    return {
      settings: s,
      total: 0,
      events: [],
      health: eventLogHealth(),
      error: str(err instanceof Error ? err.message : String(err)),
    };
  }
}

function header(s: EventLogSnapshot, shown: number): string[] {
  const content = contentOptInLive(s.settings)
    ? `ON until ${hhmmss(s.settings.contentUntil)} (interaction content is included below)`
    : "off (no interaction content recorded)";
  return [
    `logging: ${s.settings.enabled ? "on" : "OFF"}; content: ${content}`,
    `events: ${s.total} stored, ${shown} shown; this process: ${PROCESS_ID}; write failures ${s.health.writeFailures}, dropped ${s.health.dropped}`,
    ...(s.error ? [`read error: ${s.error}`] : []),
  ];
}

/** The clipboard summary: the newest few events. */
export function eventLogReportSummary(s: EventLogSnapshot, last = 40): string {
  const shown = s.events.slice(-last);
  return [...header(s, shown.length), ...shown.map(formatEvent)].join("\n");
}

/** The full report: everything read. */
export function eventLogReportBlock(s: EventLogSnapshot): string {
  return [...header(s, s.events.length), ...s.events.map(formatEvent)].join("\n");
}

/** Tests only: put the settings this process believes in, without a database. */
export function __setEventLogSettingsForTests(s: EventLogSettings | null): void {
  settings = s;
  settingsPromise = s ? Promise.resolve(s) : null;
}

/** Tests only. */
export function __resetEventLogForTests(): void {
  seq = 0;
  settings = null;
  settingsPromise = null;
  queue = [];
  flushScheduled = false;
  flushing = null;
  writeFailures = 0;
  dropped = 0;
  startRecorded = false;
  enabledAtLaunch = null;
}
