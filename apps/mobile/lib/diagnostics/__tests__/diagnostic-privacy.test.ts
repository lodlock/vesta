// The one diagnostic privacy rule (G24, BUGS #126), across every diagnostic store, over a real
// SQLite engine.
//
// Every test plants SYNTHETIC IDENTIFIABLE STRINGS (canaries) in the places a user's words, a
// model's output or a tool's free text could reach a diagnostic store, and then reads every
// export block the Diagnostics screen assembles. With the content opt-in off none may appear;
// lengths, shapes, fingerprints and outcomes must.

import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

const USER = "CANARY-USER-7731 set an alarm and text Ottoline Quibble";
const RAW = '{"tool":"send_sms","parameters":{"contact":"CANARY-RAW-4410 Ottoline"}}';
const RENDERED = "CANARY-RENDERED-9002 I will text Ottoline Quibble.";
const DETAIL = 'send_sms was given contact "CANARY-DETAIL-5120 Ottoline", and the request offers another';
const ERROR = "CANARY-ERROR-3381: contact Ottoline not found";
const SECRET = "Bearer sk-live-CANARYSECRET0123456789abcdef";
const CANARIES = /CANARY|Ottoline|Quibble|sk-live/;

type Log = typeof import("../event-log");
type Trace = typeof import("../../orchestrator/turn-trace");
type TraceReport = typeof import("../turn-trace-report");
type Handoff = typeof import("../../frontier-handoff/trace");
type Events = typeof import("../../assist/assist-events");

let file: ReturnType<typeof tempSqliteFile>;
let log: Log;
let trace: Trace;
let report: TraceReport;
let handoff: Handoff;
let events: Events;

function boot(): void {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  /* eslint-disable @typescript-eslint/no-require-imports */
  log = require("../event-log");
  trace = require("../../orchestrator/turn-trace");
  report = require("../turn-trace-report");
  handoff = require("../../frontier-handoff/trace");
  events = require("../../assist/assist-events");
  /* eslint-enable @typescript-eslint/no-require-imports */
}

beforeEach(() => {
  file = tempSqliteFile();
  boot();
});
afterEach(() => file.dispose());

/** One chat turn that touches every content-bearing field of the trace. */
function recordTurn(): void {
  trace.beginTurn({ surface: "chat", conversationId: "conv-1", userMessageId: "m-1", userText: USER });
  trace.noteTurnPass("chat", { kind: "primary", raw: RAW });
  trace.noteTurnParse("chat", { tool: "send_sms", parameters: { contact: "CANARY-RAW-4410" } });
  trace.noteTurnTool("chat", { name: "send_sms", fingerprint: "abcdef012345", hop: 1, loop: "not-reached" });
  trace.noteTurnToolOutcome("chat", "refused by lib/guards (ambiguous-contact); not dispatched", DETAIL);
  trace.finishTurn("chat", { kind: "text", content: RENDERED, source: "guard-refusal" });
}

/** Everything the Diagnostics export assembles from the diagnostic stores. */
async function fullExport(): Promise<string> {
  const snap = await log.gatherEventLog();
  const traceSnap = report.gatherTurnTraceReport();
  return [
    report.turnTraceReportSummary(traceSnap),
    report.turnTraceReportBlock(traceSnap),
    log.eventLogReportSummary(snap),
    log.eventLogReportBlock(snap),
    handoff.handoffTraceReport(),
  ].join("\n");
}

function emitAssistantEvents(): void {
  const ids = { invocationId: 3, chainId: 3 };
  events.assistTranscript(ids, USER, "en");
  events.actionDispatch(ids, "a1", { tool: "send_sms", attempted: true, success: false, errorCode: "not_found", error: ERROR, source: "model" });
  log.emit({ category: "diagnostics", event: "probe", fields: { authorization: SECRET, note: SECRET } });
}

describe("content opt-in OFF (the default)", () => {
  it("captures no words in any store, and the export carries shapes, lengths and outcomes", async () => {
    await log.loadEventLogSettings();
    recordTurn();
    emitAssistantEvents();
    const out = await fullExport();

    expect(out).not.toMatch(CANARIES);
    // What remains is operational.
    expect(out).toContain(`[withheld: ${USER.length} chars; content recording off]`);
    expect(out).toContain(`[withheld: ${RAW.length} chars; content recording off]`);
    expect(out).toContain(`[withheld: ${RENDERED.length} chars; content recording off]`);
    expect(out).toContain("refused by lib/guards (ambiguous-contact); not dispatched");
    expect(out).toContain("send_sms(contact)");
    expect(out).toMatch(/assistant\.transcript .*length=55 shape="W+( W)*"/);
    expect(out).toMatch(/action\.dispatch failed .*errorCode="not_found" errorLength=45/);

    // Not hidden at export time: the stores themselves never held the words.
    const stored = trace.turnTraces()[0];
    expect(JSON.stringify(stored)).not.toMatch(CANARIES);
    const rows = file.raw.prepare("SELECT fields, content FROM diagnostic_events").all();
    expect(JSON.stringify(rows)).not.toMatch(CANARIES);
  });

  it("fails closed before the settings are known in this process", () => {
    // No loadEventLogSettings(): a turn at app start, before the first read.
    recordTurn();
    expect(JSON.stringify(trace.turnTraces())).not.toMatch(CANARIES);
  });

  it("keeps a raw-argument fingerprint fallback out of the trace", async () => {
    await log.loadEventLogSettings();
    trace.beginTurn({ surface: "chat", conversationId: null, userMessageId: null, userText: "x" });
    trace.noteTurnPass("chat", { kind: "primary", raw: "{}" });
    trace.noteTurnTool("chat", { name: "send_sms", fingerprint: `raw:{"contact":"CANARY-FP"}`, hop: 1, loop: "admitted" });
    expect(JSON.stringify(trace.turnTraces())).not.toMatch(CANARIES);
  });
});

describe("content opt-in ON", () => {
  it("keeps the words, secret-redacted, and still never a credential field", async () => {
    await log.setContentOptIn(true);
    recordTurn();
    trace.beginTurn({ surface: "assist", conversationId: null, userMessageId: null, userText: `token ${SECRET}` });
    trace.finishTurn("assist", null);
    emitAssistantEvents();
    const out = await fullExport();

    expect(out).toContain("CANARY-USER-7731");
    expect(out).toContain("CANARY-RAW-4410");
    expect(out).toContain("CANARY-RENDERED-9002");
    expect(out).toContain("CANARY-DETAIL-5120");
    expect(out).toContain("CANARY-ERROR-3381");
    // Credentials: redacted in content, and a credential-named field never stored.
    expect(out).not.toContain("sk-live-CANARYSECRET");
    expect(out).not.toMatch(/authorization=/);
  });

  it("an opt-out purges every store at once", async () => {
    await log.setContentOptIn(true);
    recordTurn();
    emitAssistantEvents();
    await log.flushEventLog();
    expect(await fullExport()).toMatch(CANARIES);

    await log.setContentOptIn(false);
    const out = await fullExport();
    expect(out).not.toMatch(CANARIES);
    expect(out).toContain(`[withheld: ${USER.length} chars; content recording off]`);
    const rows = file.raw.prepare("SELECT content FROM diagnostic_events WHERE content IS NOT NULL").all();
    expect(rows).toEqual([]);
  });

  it("expiry removes the words from every store without an opt-out", async () => {
    const realNow = Date.now;
    const start = realNow();
    try {
      Date.now = () => start;
      await log.setContentOptIn(true, start);
      recordTurn();
      emitAssistantEvents();
      await log.flushEventLog();
      expect(await fullExport()).toMatch(CANARIES);

      Date.now = () => start + log.CONTENT_WINDOW_MS + 1_000;
      const out = await fullExport();
      expect(out).not.toMatch(CANARIES);
      // Blanked in the stores too, not only in what a reader got back.
      expect(JSON.stringify(trace.turnTraces())).not.toMatch(CANARIES);
      log.emit({ category: "diagnostics", event: "tick" });
      await log.flushEventLog();
      const rows = file.raw.prepare("SELECT content FROM diagnostic_events WHERE content IS NOT NULL").all();
      expect(rows).toEqual([]);
    } finally {
      Date.now = realNow;
    }
  });

  it("content said before an opt-in is not picked up by it", async () => {
    await log.loadEventLogSettings();
    trace.beginTurn({ surface: "chat", conversationId: null, userMessageId: null, userText: USER });
    await log.setContentOptIn(true);
    trace.noteTurnPass("chat", { kind: "primary", raw: RAW });
    trace.finishTurn("chat", { kind: "text", content: RENDERED });
    expect(JSON.stringify(trace.turnTraces())).not.toMatch(CANARIES);
  });
});

describe("diagnostic recording OFF", () => {
  it("records nothing new in any store, and the app path is unaffected", async () => {
    await log.setEventLogEnabled(false);
    const id = trace.beginTurn({ surface: "chat", conversationId: null, userMessageId: null, userText: USER });
    expect(typeof id).toBe("string");
    trace.noteTurnPass("chat", { kind: "primary", raw: RAW });
    trace.finishTurn("chat", { kind: "text", content: RENDERED });
    emitAssistantEvents();
    await log.flushEventLog();
    expect(trace.turnTraces()).toEqual([]);
    const names = (await log.readEvents()).map((e) => `${e.category}.${e.event}`);
    expect(names).toEqual(["lifecycle.process_start", "diagnostics.log_disabled"]);
  });
});

describe("clearing diagnostics", () => {
  it("empties every diagnostic store and leaves the conversation history alone", async () => {
    await log.setContentOptIn(true);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const db = await (require("../../storage/database") as typeof import("../../storage/database")).getDatabase();
    await db.runAsync(
      "INSERT INTO conversations (id, title, message_count, created_at, updated_at) VALUES (?, ?, 1, 1, 1)",
      "conv-1",
      "Ottoline",
    );
    await db.runAsync(
      "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, 1)",
      "m-1",
      "conv-1",
      USER,
    );
    recordTurn();
    emitAssistantEvents();
    await log.flushEventLog();

    await log.setContentOptIn(false);
    await log.clearEventLog();

    expect(trace.turnTraces()).toEqual([]);
    expect(await log.countEvents()).toBe(0);
    // The chat the user sees is not a diagnostic store.
    expect(file.raw.prepare("SELECT content FROM messages").all()).toEqual([{ content: USER }]);
    expect(file.raw.prepare("SELECT title FROM conversations").all()).toEqual([{ title: "Ottoline" }]);
  });
});
