// From the fault to the stored report: what is fixed, what survives, what must not happen.

import fs from "fs";
import path from "path";
import { memoryDatabase, incident, SECRETS, SECRET_TEXT } from "./fixtures";

const mockDb = memoryDatabase();
const mockConfig: Record<string, string> = {};
const mockPhone = { broken: false, exits: [] as object[] | null };
let mockVersion = 1223;
let mockLogOn = true;

let mockId = 0;
jest.mock("uuid", () => ({ v4: () => `id-${++mockId}` }));
jest.mock("expo-sqlite", () => ({ openDatabaseSync: (...a: [string, unknown, string]) => mockDb.open(...a) }));
jest.mock("../../native/bug-reports", () => ({
  noBackupDirectory: () => "/data/user/0/com.postcog.lodnarb/no_backup",
  phoneState: async () => {
    if (mockPhone.broken) throw new Error("no module");
    return { androidVersion: "16", sdk: 36, abi: "arm64-v8a", freeStorageMb: 1000.4, totalStorageMb: 200000, heat: "light", batteryPercent: 50, charging: false, powerSave: false };
  },
  appExits: async () => mockPhone.exits,
}));
jest.mock("../../native/system-actions", () => ({
  getDeviceInfo: async () => ({ totalMemMb: 12000, availMemMb: 3000, lowRam: false, model: "Invented Phone 9", manufacturer: "Inventor", soc: "SM8850" }),
}));
jest.mock("../../build/provenance", () => ({
  getBuildProvenance: () => ({ versionName: "0.4.1", versionCode: mockVersion, commitShort: "abc1234", dirty: false,
    features: { npu: "on", router: "off" }, signing: { mode: "official" } }),
}));
jest.mock("../../llm/llm-engine", () => ({ loadedSession: () => { throw new Error("engine is broken"); } }));
jest.mock("../../diagnostics/event-log", () => ({
  flushEventLog: async () => undefined,
  currentEventLogSettings: () => ({ enabled: mockLogOn, contentUntil: 0 }),
  loadEventLogSettings: async () => ({ enabled: mockLogOn, contentUntil: 0 }),
  readEvents: async () => Array.from({ length: 300 }, (_, i) => ({ at: i, n: i, content: "said something private" })),
  formatEvent: (e: { n: number; content: string | null }) => `event ${e.n} ${e.content ?? ""}`.trim(),
}));
jest.mock("../../storage/database", () => ({
  getConfig: async (key: string) => mockConfig[key] ?? null,
  getMessages: async () => [1, 2, 3, 4].map((n) => ({ createdAt: n, role: "user", content: `message ${n}` })),
  getAllMemories: async () => [{ content: "a memory" }],
}));

const mockCollect = jest.fn(async () => ({ at: 9_000, startedAt: 5_000, text: "the whole report" }));
jest.mock("../../diagnostics/collect", () => ({ collectForBugReport: () => mockCollect() }));

import { addCaptured, captureFault, notePhone, phoneAt, readChat, readDiagnostics, readLiveFigures, reportError, reportMessage, reportNow } from "../capture";
import { sampleOf } from "../../live/figures";
import { recordFigures } from "../../live/record";
import { __forgetRecorderForTests, checkLastRun, installCrashRecorder } from "../crash";
import {
  __forgetForTests, countRepeat, createReport, DEFAULT_SETTINGS, deleteReports, getMeta, getReport, getSettings, listReports,
  noteHandedOut, REPORT_MIGRATIONS, setMeta, setSettings, updateReport,
} from "../store";
import { LIMITS } from "../../limits";
import { nothingIncluded, type Fact } from "../types";

const fact = (id: string, facts: Fact[]) => facts.find((f) => f.id === id) as (Fact & { value?: unknown; missing?: string }) | undefined;
const all = () => listReports().map((r) => getReport(r.id)!);

beforeEach(() => {
  listReports();
  mockDb.raw.exec("DELETE FROM reports; DELETE FROM meta");
  Object.assign(mockPhone, { broken: false, exits: [] });
  mockVersion = 1223;
  mockLogOn = true;
  mockCollect.mockClear();
});

describe("the store", () => {
  it("lies in the folder without backup and has its version", () => {
    expect(mockDb.opened[0]).toBe("/data/user/0/com.postcog.lodnarb/no_backup/bug-reports.db");
    expect(mockDb.raw.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: REPORT_MIGRATIONS.length });
  });

  it("keeps several reports over a restart, without a credential in the file", () => {
    const a = createReport(incident(), "draft", "one");
    createReport(incident({ messageId: "m2" }), "captured", "two");
    __forgetForTests();
    expect(listReports()).toHaveLength(2);
    expect(getReport(a.id)).toEqual(a);
    const file = JSON.stringify(mockDb.raw.prepare("SELECT incident FROM reports").all());
    for (const secret of SECRETS) expect(file).not.toContain(secret);
  });

  it("starts every report with all private information off, whatever the last one had", () => {
    const first = createReport(incident(), "draft", "");
    updateReport(first.id, { include: { ...nothingIncluded(), chat: true, device: true } });
    expect(createReport(incident(), "draft", "").include).toEqual(nothingIncluded());
  });

  it("an edit changes the user's part only, and copying is not a state", () => {
    const { id, incident: before } = createReport(incident(), "captured", "");
    updateReport(id, { text: { title: "t", description: "", steps: "", expected: "", actual: "" } });
    noteHandedOut([id], "copied", 5);
    expect(getReport(id)).toMatchObject({ status: "draft", copiedAt: 5, exportedAt: null, incident: before });
    updateReport(id, { status: "ready" });
    expect(getReport(id)!.status).toBe("ready");
    deleteReports([id]);
    expect(getReport(id)).toBeNull();
  });

  it("counts the same fault up, and stops at the limit without deleting", () => {
    expect(addCaptured(incident())).toBe(addCaptured(incident({ at: incident().at + 1000 })));
    expect(all()[0].repeats).toBe(1);
    expect(countRepeat(incident({ message: "another fault" }))).toBeNull();
    for (let i = 1; i < LIMITS.bugReports.standard; i++) expect(addCaptured(incident({ code: `c${i}` }))).not.toBeNull();
    expect(addCaptured(incident({ code: "one too many" }))).toBeNull();
    expect(listReports()).toHaveLength(LIMITS.bugReports.standard);
    expect(createReport(incident(), "draft", "by hand")).toBeTruthy();
  });

  it("has settings with defaults", () => {
    expect(getSettings()).toEqual(DEFAULT_SETTINGS);
    setSettings({ ...DEFAULT_SETTINGS, format: "json" });
    expect(getSettings().format).toBe("json");
  });
});

describe("a snapshot", () => {
  it("keeps the version of that moment after an update", async () => {
    const id = await reportNow({ kind: "manual" });
    mockVersion = 1300;
    expect(fact("app.version", getReport(id)!.incident.facts)).toMatchObject({ value: "0.4.1.1223", when: "incident" });
  });

  it("works with a broken engine and phone module, and says what is missing", async () => {
    mockPhone.broken = true;
    const { facts, log, olderLog } = getReport(await reportNow({ kind: "manual" }))!.incident;
    expect(fact("engine.loadedModel", facts)!.missing).toBe("unavailable");
    expect(fact("phone.heat", facts)!.missing).toBe("unavailable");
    expect(fact("phone.chip", facts)!.value).toBe("SM8850");
    expect(fact("phone.model", facts)!.category).toBe("device");
    expect(log).toHaveLength(40);
    expect(olderLog).toHaveLength(160);
    expect(log.join()).not.toContain("private");
  });

  it("reports the same failed message once, and an older one without claiming its heat", async () => {
    const captured = await captureFault({ kind: "failedAnswer", messageId: "m9", message: SECRET_TEXT });
    const message = { id: "m9", conversationId: "c", role: "assistant" as const, content: "", createdAt: 100 };
    expect(await reportMessage(message)).toBe(captured);
    const old = getReport(await reportMessage({ ...message, id: "m10" }))!.incident;
    expect(old.at).toBe(100);
    expect(old.facts.filter((f) => f.id === "phone.heat").map((f) => [f.when, "missing" in f && f.missing])).toEqual([
      ["incident", "notCollected"], ["report", false],
    ]);
  });

  it("an answer without an error is reported as not wanted, with its thinking and the phone as it was", async () => {
    await notePhone();
    const generation = {
      v: 1, generatedAt: 1, backend: "bigmoe", backendLabel: "x", computeLabel: "y", stopReason: "stop", promptParts: [{ id: "own", tokens: 12 }],
      outputLimit: { requested: 4608, effective: 4608, thinking: 512, thought: { asked: 512, tokens: 530, end: "limit" } },
    } as never;
    const report = getReport(await reportMessage({ id: "m20", conversationId: "c", role: "assistant", content: "x", createdAt: Date.now(), generation }))!.incident;
    expect(report).toMatchObject({ kind: "unwanted", code: null });
    const told = JSON.stringify(report.facts);
    expect(told).toContain("530 tokens; ended at the limit, after a sentence; limit asked for: 512");
    expect(told).toContain("own 12");
    expect(report.facts.filter((f) => f.id === "phone.heat" && f.when === "incident")).toMatchObject([{ value: "light" }]);
    // No field twice, although the phone, the engines and the answer are each read in several places.
    const fields = report.facts.map((f) => `${f.when} ${f.id}`);
    expect(fields.filter((f, i) => fields.indexOf(f) !== i)).toEqual([]);
  });

  it("takes the last messages up to the fault", async () => {
    expect((await readChat(incident({ at: 3 - 5_000 }), 2)).map((m) => m.text)).toEqual(["message 2", "message 3"]);
    expect(await readChat(incident({ conversationId: null }), 2)).toEqual([]);
  });
});

describe("automatic reports", () => {
  it("keep the places in the code but not the words, until the user asks for the report", async () => {
    const id = (await captureFault({
      kind: "error", code: "TypeError", message: "no contact named Invented Person", conversationId: "c",
      stack: "TypeError: no contact named Invented Person\n    at find (address at index.android.bundle:1:9)",
    }))!;
    expect(JSON.stringify(getReport(id))).not.toContain("Invented Person");
    expect(getReport(id)!.incident.stack).toContain("at find");
    const before = getReport(id)!.incident;
    expect(await reportError("no contact named Invented Person", "c")).toBe(id);
    expect(getReport(id)).toMatchObject({ attached: { error: "no contact named Invented Person" }, incident: before, status: "draft" });
    expect(await reportError("another error", "c")).not.toBe(id);
  });

  it("need both switches", async () => {
    mockLogOn = false;
    expect(await captureFault({ kind: "error" })).toBeNull();
    mockLogOn = true;
    setSettings({ ...DEFAULT_SETTINGS, autoCapture: false });
    expect(await captureFault({ kind: "error" })).toBeNull();
    expect(listReports()).toEqual([]);
  });

  it("a fault in the reporter is swallowed, and none starts inside another", async () => {
    const [first, second] = await Promise.all([captureFault({ kind: "error", code: "a" }), captureFault({ kind: "error", code: "b" })]);
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    mockDb.raw.exec("ALTER TABLE reports RENAME TO gone");
    try {
      expect(await captureFault({ kind: "error" })).toBeNull();
    } finally {
      mockDb.raw.exec("ALTER TABLE gone RENAME TO reports");
    }
    expect(await captureFault({ kind: "error", code: "c" })).not.toBeNull();
  });
});

describe("after a crash", () => {
  const exit = (at: number, reason: string, importance = 100) => ({ at, reason, status: 6, importance, memoryMb: 900.2, description: null });

  it("the recorder notes it, passes it on, and survives its own fault", () => {
    __forgetRecorderForTests();
    const before = jest.fn();
    let handler: (e: unknown, fatal?: boolean) => void = before;
    const utils = { getGlobalHandler: () => handler, setGlobalHandler: (h: typeof handler) => { handler = h; } };
    installCrashRecorder(utils);
    installCrashRecorder(utils);
    handler(new Error("not fatal"), false);
    expect(getMeta("crash")).toBeNull();
    handler(new TypeError(SECRET_TEXT), true);
    for (const secret of SECRETS) expect(JSON.stringify(getMeta("crash"))).not.toContain(secret);
    expect(getMeta("crash")).toMatchObject({ name: "TypeError" });
    mockDb.raw.exec("ALTER TABLE meta RENAME TO gone");
    expect(() => handler(new Error("x"), true)).not.toThrow();
    mockDb.raw.exec("ALTER TABLE gone RENAME TO meta");
    expect(before).toHaveBeenCalledTimes(3);
  });

  it("makes one report of the app's note and Android's entry, with the version that crashed", async () => {
    await checkLastRun(1_000);
    setMeta("crash", { at: 5_000, name: "TypeError", message: "x is not a function", stack: null });
    mockPhone.exits = [exit(5_100, "crash")];
    mockVersion = 1300;
    const ids = await checkLastRun(9_000);
    expect(ids).toHaveLength(1);
    const { incident: i } = getReport(ids[0])!;
    expect(i).toMatchObject({ kind: "jsCrash", at: 5_000, code: "TypeError" });
    expect(i.facts.filter((f) => f.id === "app.version").map((f) => [f.when, "value" in f && f.value])).toEqual([
      ["incident", "0.4.1.1223"], ["report", "0.4.1.1300"],
    ]);
    expect(fact("app.exitMemoryMb", i.facts)!.value).toBe(900);
    expect(await checkLastRun(10_000)).toEqual([]);
  });

  it("reports native crashes, but no ordinary end and nothing from before the first start", async () => {
    mockPhone.exits = [exit(500, "native_crash")];
    expect(await checkLastRun(1_000)).toEqual([]);
    mockPhone.exits = [exit(500, "native_crash"), exit(2_000, "user_request"), exit(3_000, "low_memory", 125), exit(4_000, "native_crash"), exit(4_500, "low_memory")];
    const ids = await checkLastRun(5_000);
    expect(ids.map((id) => getReport(id)!.incident.code)).toEqual(["low_memory", "native_crash"]);
  });

  it("lets the app start when it cannot read anything", async () => {
    mockPhone.exits = null;
    expect(await checkLastRun(1_000)).toEqual([]);
    mockDb.raw.exec("ALTER TABLE meta RENAME TO gone");
    expect(await checkLastRun(2_000)).toEqual([]);
    mockDb.raw.exec("ALTER TABLE gone RENAME TO meta");
  });
});

describe("the diagnostic report", () => {
  it("knows whether the app was started again since the fault", async () => {
    expect(await readDiagnostics(incident({ at: 4_000 }))).toEqual({ at: 9_000, afterRestart: true, text: "the whole report" });
    expect((await readDiagnostics(incident({ at: 6_000 }))).afterRestart).toBe(false);
  });

  it("is made for every report the user asks for only when the setting says so", async () => {
    expect(getReport(await reportNow({ kind: "manual" }))!.include.diagnostics).toBe(false);
    expect(mockCollect).not.toHaveBeenCalled();
    setSettings({ ...DEFAULT_SETTINGS, diagnostics: true });
    const asked = getReport(await reportNow({ kind: "manual" }))!;
    expect([asked.include.diagnostics, asked.attached.diagnostics?.text]).toEqual([true, "the whole report"]);
    expect(getReport(await reportNow({ kind: "wish" }))!.attached.diagnostics).toBeNull();
  });

  it("is not in an automatic report until the user asks for that one", async () => {
    setSettings({ ...DEFAULT_SETTINGS, diagnostics: true });
    const id = (await captureFault({ kind: "error", message: "broken", conversationId: "c1" }))!;
    expect(getReport(id)!.attached.diagnostics).toBeNull();
    expect(await reportError("broken", "c1")).toBe(id);
    expect(getReport(id)!.include.diagnostics).toBe(true);
  });

  it("costs no report when it cannot be made", async () => {
    setSettings({ ...DEFAULT_SETTINGS, diagnostics: true });
    mockCollect.mockRejectedValueOnce(new Error("broken"));
    expect(getReport(await reportNow({ kind: "manual" }))!.include.diagnostics).toBe(false);
  });
});

it("has no way to send anything", () => {
  const mobile = path.join(__dirname, "..", "..", "..");
  const files = [
    ...fs.readdirSync(path.join(mobile, "lib/bug-reports")).filter((f) => f.endsWith(".ts")).map((f) => `lib/bug-reports/${f}`),
    "lib/native/bug-reports.ts", "components/BugReportParts.tsx",
    "app/bug-reports.tsx", "app/bug-report.tsx", "app/bug-report-preview.tsx",
    "native/android/src/main/java/com/postcog/lodnarb/LodnarbBugReportModule.kt",
  ];
  expect(files.length).toBeGreaterThan(10);
  for (const file of files) {
    const source = fs.readFileSync(path.join(mobile, file), "utf8");
    expect([file, source.match(/\bfetch\b|XMLHttpRequest|WebSocket|EventSource|sendBeacon|https?:\/\/(?!schemas)|okhttp|java\.net|HttpURL|Socket|ACTION_SEND|shareFile|openURL|Share\b/g)])
      .toEqual([file, null]);
  }
});

it("asks for no new permission", () => {
  const { expo } = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "..", "app.json"), "utf8"));
  expect(expo.android.permissions.filter((p: string) => /STORAGE|MEDIA|INTERNET|READ_LOGS|DUMP/.test(p))).toEqual([]);
});

it("takes heat and memory at a fault from the user's own record", async () => {
  const at = Date.UTC(2026, 11, 1);
  const phone = { heat: "severe", headroom: 1.1, batteryC: 46, batteryPercent: 1, batteryMa: 1, freeMemoryMb: 123, appMemoryMb: 1, appCpuMs: 1, cores: 8, gpuPct: null, freeStorageMb: 9 };
  recordFigures(sampleOf({ at, phone, session: null, loading: false, progress: null, promptTokens: null, activity: null, run: null, tokens: null, processor: null, batterySince: null }, []));
  const near = phoneAt(at + 5_000);
  expect(fact("phone.heat", near)!.value).toBe("severe");
  expect(fact("phone.batteryC", near)!.value).toBe(46);
  expect(fact("phone.memoryFreeMb", near)!.value).toBe(123);
  expect(fact("phone.cpuC", near)!.missing).toBe("unavailable");
  expect(fact("phone.heat", phoneAt(at + 60_000))!.missing).toBe("notCollected");
  expect(readLiveFigures(incident({ at }))).toHaveLength(2);
  expect(readLiveFigures(incident({ at: at - 3_600_000 }))).toBeNull();
});
