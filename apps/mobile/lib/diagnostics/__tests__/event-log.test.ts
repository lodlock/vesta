// The local diagnostic event log (G24-M1), over a real SQLite engine.
//
//   • events persist and read back after a simulated restart, with a new process id;
//   • retention bounds the table by row count and by age;
//   • off means off: nothing is written, and queued events are discarded;
//   • content is stored only under the opt-in, expires, and is blanked on opt-out;
//   • credentials never land: credential-named keys are dropped, secret shapes redacted;
//   • the transcript shape is content-free and would have shown the 1212 incident.

import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

type Log = typeof import("../event-log");
let file: ReturnType<typeof tempSqliteFile>;

function boot(): Log {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("../event-log");
}

beforeEach(() => {
  file = tempSqliteFile();
});
afterEach(() => file.dispose());

describe("persistence", () => {
  it("survives a restart, and the new process has its own id", async () => {
    let log = boot();
    log.emit({ category: "assistant", event: "invocation", invocationId: 7, chainId: 7, fields: { foreground: true } });
    log.emit({ category: "scheduling", event: "parse", invocationId: 7, outcome: "ok", fields: { status: "ambiguous", reason: "missing-time" } });
    await log.flushEventLog();
    const firstProcess = log.PROCESS_ID;

    file.reopen();
    log = boot();
    const events = await log.readEvents();
    // #124: the export taken straight after the restart carries the NEW process's start too,
    // although the new process has emitted nothing yet.
    expect(events.map((e) => `${e.category}.${e.event}`)).toEqual([
      "lifecycle.process_start",
      "assistant.invocation",
      "scheduling.parse",
      "lifecycle.process_start",
    ]);
    expect(events[1]).toMatchObject({ invocationId: "7", chainId: "7", fields: { foreground: true }, processId: firstProcess });
    expect(events[2].fields).toEqual({ status: "ambiguous", reason: "missing-time" });
    expect(events[3].processId).toBe(log.PROCESS_ID);
    expect(events[3].processId).not.toBe(firstProcess);

    log.emit({ category: "assistant", event: "invocation", invocationId: 1 });
    const after = await log.readEvents();
    expect(after.at(-1)!.processId).not.toBe(firstProcess);
  });

  it("#124: records the process start at app init, before any other event or export", async () => {
    let log = boot();
    log.emit({ category: "assistant", event: "invocation", invocationId: 1 });
    await log.flushEventLog();
    const first = log.PROCESS_ID;

    // Restart; the app initializes and nothing else happens.
    file.reopen();
    log = boot();
    await log.startEventLog();
    const raw = file.raw.prepare("SELECT process_id, event FROM diagnostic_events ORDER BY id").all();
    expect(raw).toEqual([
      { process_id: first, event: "process_start" },
      { process_id: first, event: "invocation" },
      { process_id: log.PROCESS_ID, event: "process_start" },
    ]);
    const start = (await log.readEvents()).at(-1)!;
    expect(start.fields).toMatchObject({ startedAt: log.PROCESS_STARTED_AT, enabledLater: false, content: "off" });
    // Idempotent: a later event, flush and export add no second start.
    log.emit({ category: "assistant", event: "invocation", invocationId: 2 });
    await log.startEventLog();
    const starts = (await log.readEvents()).filter((e) => e.event === "process_start" && e.processId === log.PROCESS_ID);
    expect(starts).toHaveLength(1);
  });

  it("#124: logging off at launch records no start; switching it on records one, flagged late", async () => {
    let log = boot();
    await log.setEventLogEnabled(false);
    file.reopen();
    log = boot();
    await log.startEventLog();
    expect(await log.countEvents()).toBe(2); // the earlier process's start and log_disabled only
    await log.setEventLogEnabled(true);
    await log.flushEventLog();
    const mine = (await log.readEvents()).filter((e) => e.processId === log.PROCESS_ID);
    expect(mine.map((e) => e.event)).toEqual(["process_start", "log_enabled"]);
    expect(mine[0].fields).toMatchObject({ startedAt: log.PROCESS_STARTED_AT, enabledLater: true });
    expect(mine[0].fields.lateByMs).toBeGreaterThanOrEqual(0);
  });

  it("is bounded by row count and by age", async () => {
    const log = boot();
    const realNow = Date.now;
    const now = realNow();
    // An event older than the age bound.
    Date.now = () => now - log.MAX_AGE_MS - 1_000;
    log.emit({ category: "assistant", event: "old" });
    await log.flushEventLog();
    Date.now = () => now;
    try {
      for (let i = 0; i < log.MAX_ROWS + 25; i++) log.emit({ category: "assistant", event: `e${i}` });
      // The emit queue is bounded too; flush in slices so all of them are written.
      await log.flushEventLog();
      for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 200; j++) log.emit({ category: "assistant", event: `f${i}-${j}` });
        await log.flushEventLog();
      }
    } finally {
      Date.now = realNow;
    }
    expect(await log.countEvents()).toBe(log.MAX_ROWS);
    const events = await log.readEvents(log.MAX_ROWS);
    expect(events.some((e) => e.event === "old")).toBe(false);
    expect(events.at(-1)!.event).toBe("f29-199");
  });

  it("clears on request", async () => {
    const log = boot();
    log.emit({ category: "assistant", event: "invocation" });
    await log.flushEventLog();
    expect(await log.countEvents()).toBeGreaterThan(0);
    await log.clearEventLog();
    expect(await log.countEvents()).toBe(0);
  });
});

describe("off means off", () => {
  it("writes nothing while disabled, including what was already queued", async () => {
    const log = boot();
    log.emit({ category: "assistant", event: "before" });
    await log.flushEventLog();
    log.emit({ category: "assistant", event: "queued-then-disabled" });
    await log.setEventLogEnabled(false);
    log.emit({ category: "assistant", event: "while-off" });
    await log.flushEventLog();
    const names = (await log.readEvents()).map((e) => e.event);
    expect(names).toContain("before");
    expect(names).toContain("log_disabled");
    expect(names).not.toContain("while-off");
    // The disable notice is the last thing written.
    expect(names.at(-1)).toBe("log_disabled");
  });

  it("the setting persists across a restart", async () => {
    let log = boot();
    await log.setEventLogEnabled(false);
    file.reopen();
    log = boot();
    log.emit({ category: "assistant", event: "after-restart" });
    await log.flushEventLog();
    expect((await log.readEvents()).map((e) => e.event)).not.toContain("after-restart");
    await log.setEventLogEnabled(true);
    log.emit({ category: "assistant", event: "back-on" });
    expect((await log.readEvents()).map((e) => e.event)).toContain("back-on");
  });
});

describe("content opt-in", () => {
  it("drops content unless opted in, keeps it while the window is live, blanks it on opt-out", async () => {
    const log = boot();
    log.emit({ category: "assistant", event: "transcript", content: "set an alarm for 701 p.m." });
    await log.setContentOptIn(true);
    log.emit({ category: "assistant", event: "transcript", content: "set an alarm for 7 o'clock" });
    let events = (await log.readEvents()).filter((e) => e.event === "transcript");
    expect(events.map((e) => e.content)).toEqual([null, "set an alarm for 7 o'clock"]);

    await log.setContentOptIn(false);
    events = (await log.readEvents()).filter((e) => e.event === "transcript");
    expect(events.map((e) => e.content)).toEqual([null, null]);
  });

  it("content past its expiry is never returned and is blanked by the next write", async () => {
    const log = boot();
    const realNow = Date.now;
    const now = realNow();
    try {
      Date.now = () => now;
      await log.setContentOptIn(true, now);
      log.emit({ category: "assistant", event: "transcript", content: "secret plans" });
      await log.flushEventLog();
      Date.now = () => now + log.CONTENT_WINDOW_MS + 1;
      expect((await log.readEvents()).find((e) => e.event === "transcript")!.content).toBeNull();
      log.emit({ category: "assistant", event: "later", content: "not stored: window closed" });
      await log.flushEventLog();
    } finally {
      Date.now = realNow;
    }
    const rows = file.raw.prepare("SELECT content FROM diagnostic_events WHERE content IS NOT NULL").all();
    expect(rows).toEqual([]);
  });
});

describe("credentials never land", () => {
  it("drops credential-named keys and redacts secret shapes in values and content", async () => {
    const log = boot();
    await log.setContentOptIn(true);
    log.emit({
      category: "action",
      event: "dispatch",
      fields: {
        access_token: "abc",
        refreshToken: "abc",
        apiKey: "abc",
        code_verifier: "abc",
        Authorization: "Bearer abcdefghijklmnop",
        password: "hunter2",
        error: "GET https://x.test/a?hf_token=supersecretvalue failed: Bearer abcdefghijklmnopq",
        jwt: "eyJhbGciOi.eyJzdWIiOiIx.sig",
        tool: "set_alarm",
      },
      content: "my code is Bearer abcdefghijklmnop",
    });
    const e = (await log.readEvents()).find((x) => x.event === "dispatch")!;
    expect(Object.keys(e.fields).sort()).toEqual(["error", "jwt", "tool"]);
    expect(e.fields.error).not.toMatch(/supersecretvalue|abcdefghijklmnopq/);
    expect(e.fields.jwt).toBe("REDACTED_JWT");
    expect(e.content).not.toMatch(/abcdefghijklmnop/);
    const raw = JSON.stringify(file.raw.prepare("SELECT * FROM diagnostic_events").all());
    expect(raw).not.toMatch(/hunter2|supersecretvalue|abcdefghijklmnop/);
  });

  it("caps long strings and ignores non-scalar values", () => {
    const log = boot();
    const out = log.sanitizeFields({
      long: "x".repeat(1_000),
      nested: { a: 1 } as unknown as string,
      n: Number.NaN,
      ok: 3,
    });
    expect((out.long as string).length).toBeLessThanOrEqual(200);
    expect(out).not.toHaveProperty("nested");
    expect(out.n).toBeNull();
    expect(out.ok).toBe(3);
  });
});

describe("transcript shape", () => {
  it("keeps the shape of a time and none of the words", () => {
    const log = boot();
    expect(log.transcriptShape("Set an alarm for 701 p.m.")).toBe("W W W for N3 MER");
    expect(log.transcriptShape("Set an alarm for 7:01 PM")).toBe("W W W for HH:MM MER");
    expect(log.transcriptShape("seven oh one PM")).toBe("NUM NUM NUM MER");
    expect(log.transcriptShape("7 o'clock")).toBe("N1 o'clock");
    expect(log.transcriptShape("remind me to call Noemi at 1901")).toBe("W W to W W at N4");
  });
});

describe("export", () => {
  it("formats correlated lines and states the content setting", async () => {
    const log = boot();
    log.emit({ category: "assistant", event: "clarify", outcome: "ok", invocationId: 12, chainId: 11, fields: { transition: "reasked", reason: "unreadable-time" } });
    const snap = await log.gatherEventLog();
    const block = log.eventLogReportBlock(snap);
    expect(block).toMatch(/logging: on; content: off/);
    expect(block).toMatch(/assistant\.clarify ok inv=12 chain=11 transition="reasked" reason="unreadable-time"/);
  });
});
