// The two boundaries BEHIND the bridge: what is durable, and what leaves the
// device as a report.
//
// The bridge (lib/native/npu.ts) redacts native text as it enters TypeScript.
// These hold the rule where it matters most even if some future path builds
// diagnostic text that never crossed the bridge:
//
//   - `compute_evidence.device_lines` is the one SQLite column that stores
//     native log text. It is redacted before it is written, and a row written
//     before that existed is redacted on the way out without being rewritten.
//   - `buildReports` is the one producer of both artefacts — the clipboard
//     summary and the shared full report (and the logcat copy). Every section
//     body is redacted there, whatever its formatter did.

import fs from "fs";
import os from "os";
import path from "path";

import { MIGRATIONS } from "../../storage/database";
import {
  listComputeEvidenceForDiagnostics,
  saveComputeEvidence,
} from "../../storage/compute-evidence-store";
import { buildReports } from "../report";
import { copySummary } from "../deliver";
import { evidence, model } from "./execution-plan-fixtures";

const BEARER = "abcdef123456";
const BASIC = "Zm9vOmJhcg==";

let mockSqlite: any;
const mockSetString = jest.fn();
jest.mock("react-native", () => ({
  Clipboard: { setString: (t: string) => mockSetString(t) },
  Platform: { OS: "android" },
  NativeModules: {},
}));
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn() }));
jest.mock("../../storage/database", () => ({ ...jest.requireActual("../../storage/database"),
  getDatabase: async () => ({ runAsync: async (sql: string, ...params: unknown[]) =>
    mockSqlite.prepare(sql).run(...params) }),
  getInitializedDatabase: () => mockSqlite ? { getAllAsync: async (sql: string) => mockSqlite.prepare(sql).all() } : null,
}));

const Sqlite = require("node:sqlite").DatabaseSync;
let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-redaction-"));
  file = path.join(dir, "evidence.sqlite");
  mockSqlite = new Sqlite(file);
  mockSqlite.exec(MIGRATIONS.find((m) => m.version === 11)!.sql);
  mockSetString.mockReset();
});
afterEach(() => { mockSqlite?.close(); mockSqlite = null; fs.unlinkSync(file); fs.rmdirSync(dir); });

const row = () => model("188f5b6f-2579-4321-ad41-e315059beb4c", {
  backend: "geniex_llama_cpp", runtimeModelName: "local/exact-hifi", sha256: "recorded-artifact-digest",
});
const LINES = [
  "10-25 12:00:01.123 4242 4243 I GenieXSdk: Found device: HTP0",
  `10-25 12:00:01.124 4242 4243 W GenieXSdk: ggml-hex: retry with Authorization: Bearer ${BEARER}`,
].join("\n");

describe("compute_evidence.device_lines", () => {
  it("is persisted redacted, keeping the evidence lines themselves", async () => {
    await saveComputeEvidence(evidence(row(), "npu", { deviceLines: LINES }));
    const raw = mockSqlite.prepare("SELECT device_lines FROM compute_evidence").get().device_lines as string;
    expect(raw).not.toContain(BEARER);
    expect(raw).toBe([
      "10-25 12:00:01.123 4242 4243 I GenieXSdk: Found device: HTP0",
      "10-25 12:00:01.124 4242 4243 W GenieXSdk: ggml-hex: retry with Authorization: Bearer REDACTED",
    ].join("\n"));
  });

  it("is redacted on the way out for a row written before the rule, which is never rewritten", async () => {
    // Exactly the shape of a row an older build wrote: the secret in the column.
    await saveComputeEvidence(evidence(row(), "npu", { deviceLines: "" }));
    mockSqlite.prepare("UPDATE compute_evidence SET device_lines = ?").run(LINES);
    const listed = await listComputeEvidenceForDiagnostics();
    expect(listed).toHaveLength(1);
    expect(listed![0].deviceLines).not.toContain(BEARER);
    expect(listed![0].deviceLines).toContain("Found device: HTP0");
    // A read, not a repair.
    expect(mockSqlite.prepare("SELECT device_lines FROM compute_evidence").get().device_lines).toBe(LINES);
  });

  it("stores clean lines byte for byte", async () => {
    const clean = "I GenieXSdk: Found device: HTP0\nI GenieXSdk: ggml-hex: basic setup complete";
    await saveComputeEvidence(evidence(row(), "npu", { deviceLines: clean }));
    expect(mockSqlite.prepare("SELECT device_lines FROM compute_evidence").get().device_lines).toBe(clean);
  });
});

describe("buildReports", () => {
  const sections = () => [
    { name: "backends", summary: `qnn lastError: load failed: Authorization: Basic ${BASIC}`, essential: true },
    {
      name: "native log",
      summary: "GenieX native log\ninit error: GET https://h/x?hf_token=s3cr3tvalue",
      full: `GenieX native log\ninit error: GET https://h/x?hf_token=s3cr3tvalue\nE GenieXSdk: Bearer ${BEARER}`,
    },
  ];

  it("redacts the clipboard summary and the shared full report", () => {
    const built = buildReports(sections());
    for (const text of [built.summary, built.full]) {
      expect(text).not.toContain(BEARER);
      expect(text).not.toContain(BASIC);
      expect(text).not.toContain("s3cr3tvalue");
    }
    expect(built.summary).toContain("qnn lastError: load failed: Authorization: Basic REDACTED");
    expect(built.full).toContain("init error: GET https://h/x?hf_token=REDACTED");
    expect(built.full).toContain("E GenieXSdk: Bearer REDACTED");
  });

  it("reaches the clipboard redacted", () => {
    const built = buildReports(sections());
    expect(copySummary(built.summary).copied).toBe(true);
    const copied = mockSetString.mock.calls[0][0] as string;
    expect(copied).not.toContain(BASIC);
    expect(copied).not.toContain("s3cr3tvalue");
  });

  it("changes nothing in a report with no secret in it", () => {
    const clean = [{ name: "a", summary: "the bearer of bad news\nbasic setup complete\nNPU_LOAD_FAILED rc=-1" }];
    expect(buildReports(clean).summary).toContain("the bearer of bad news\nbasic setup complete\nNPU_LOAD_FAILED rc=-1");
  });

  it("does not double-redact text the bridge already redacted", () => {
    const built = buildReports([{ name: "a", summary: "Authorization: Bearer REDACTED ?hf_token=REDACTED" }]);
    expect(built.summary).toContain("Authorization: Bearer REDACTED ?hf_token=REDACTED");
    expect(built.full).not.toContain("REDACTED REDACTED");
  });
});
