// What may leave the phone: nothing private unless chosen, never a credential, in all formats.

import { utf8ByteLength } from "../../diagnostics/clipboard-safe";
import { approve, serialize, splitForClipboard } from "../render";
import { removeCredentials, removePaths } from "../sanitize";
import { categoriesOf, nothingIncluded, OUTPUT_FORMATS, type BugReport, type Category } from "../types";
import { PATH, report, SECRETS, SECRET_TEXT } from "./fixtures";

const only = (...on: Category[]) => {
  const include = nothingIncluded();
  for (const c of on) include[c] = true;
  return include;
};
const CATEGORIES = categoriesOf("manual");
const PRIVATE: Partial<Record<Category, string>> = {
  chat: "the private question",
  memories: "likes invented tea",
  prompts: "call me Captain",
  files: "My private novel",
  device: "Invented Phone 9",
  logs: "an older line",
  figures: "2026-12-28T09:59:59.000Z,41.5",
  diagnostics: "the whole report",
};

describe.each(OUTPUT_FORMATS)("as %s", (format) => {
  const write = (include = nothingIncluded()) => serialize([approve(report({ include }))], format);

  it("leaves out everything private by default, and says so", () => {
    const text = write();
    for (const c of CATEGORIES) expect(text).not.toContain(PRIVATE[c]!);
    expect(text).not.toContain("someone@example.org");
    expect(text).toContain(format === "json" ? "excludedByUser" : "excluded by the user");
    expect(text).toContain(format === "json" ? "unavailable" : "not available");
    expect(text).toContain(format === "json" ? "notCollected" : "not collected");
    for (const kept of ["0.4.1.1223", "Qwen3 4B", "2026-12-28T10:00:00.000Z", "runtime-error", report().id]) expect(text).toContain(kept);
  });

  it.each(CATEGORIES)("adds %s and nothing else when it is chosen", (chosen) => {
    const text = write(only(chosen));
    for (const c of CATEGORIES) {
      if (c === chosen) expect(text).toContain(PRIVATE[c]!);
      else expect(text).not.toContain(PRIVATE[c]!);
    }
  });

  it("never contains a credential, also with everything chosen", () => {
    const text = write(only(...CATEGORIES));
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });
});

describe("the diagnostic report", () => {
  const made = Date.UTC(2026, 11, 28, 11, 0, 0);
  const write = (format: "markdown" | "text" | "json", on: Category[], diagnostics: BugReport["attached"]["diagnostics"] = { at: made, afterRestart: false, text: `line one\nfile ${PATH} of someone@example.org` }) =>
    serialize([approve(report({ include: only(...on), attached: { ...report().attached, diagnostics } }))], format);

  it.each(["markdown", "text", "json"] as const)("is cleaned like everything the app recorded, as %s", (format) => {
    const text = write(format, ["diagnostics"]);
    expect(text).toContain("line one");
    expect(text).toContain("2026-12-28T11:00:00.000Z");
    expect(text).not.toContain("someone@example.org");
    expect(text).not.toContain("My private novel");
    expect(write(format, ["diagnostics", "files"])).toContain("My private novel");
  });

  it("says when LODNARB was started again since the fault", () => {
    expect(write("markdown", ["diagnostics"])).toContain("not at the fault");
    expect(write("markdown", ["diagnostics"], { at: made, afterRestart: true, text: "x" })).toContain("started again between the fault and this report");
  });

  it("leaves reports from before it existed as they were", () => {
    const { diagnostics: _none, ...attached } = report().attached;
    const { diagnostics: _off, ...include } = nothingIncluded();
    const text = serialize([approve(report({ attached, include: include as ReturnType<typeof nothingIncluded> }))], "json");
    expect(JSON.parse(text).diagnosticReport).toBeNull();
  });

  it("is never in a wish", () => {
    const base = report();
    const text = serialize([approve({ ...base, incident: { ...base.incident, kind: "wish" }, include: only("diagnostics") })], "text");
    expect(text).not.toContain("the whole report");
  });

  it("a very large one is written whole, and in reasonable time", () => {
    const lines = Array.from({ length: 12_000 }, (_, i) => `  field${i}: value ${i} of /data/user/0/com.postcog.lodnarb/files/models/m${i}.gguf, state ready`);
    const started = Date.now();
    const text = write("text", ["diagnostics"], { at: made, afterRestart: false, text: lines.join("\n") });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(text).toContain("field0:");
    expect(text).toContain("field11999:");
    expect(text.match(/  field\d+: value/g)).toHaveLength(12_000);
  });
});

it("a wish has the user's words and the app's version, and the rest only when it is chosen", () => {
  const base = report();
  const wish = (...on: Category[]) => serialize([approve({
    ...base, incident: { ...base.incident, kind: "wish", code: null, message: null, stack: null }, attached: { ...base.attached, error: null }, include: only(...on),
  })], "markdown");
  const text = wish("device", "logs");
  expect(text).toContain("## What I want");
  expect(text).toContain("## Why or when I need it");
  expect(text).toContain("0.4.1.1223");
  for (const no of ["Qwen3 4B", "## Event log", "What happened instead", ...Object.values(PRIVATE)]) expect(text).not.toContain(no);
  expect(text).toContain("Included by the user: none");
  expect(wish("technical")).toContain("Qwen3 4B");
  expect(wish("technical")).not.toContain(PRIVATE.device);
  expect(wish("technical", "device")).toContain(PRIVATE.device);
});

it("writes versioned JSON, and several reports with their borders", () => {
  const two = [approve(report()), approve(report({ id: "99999999-0000-0000-0000-000000000000" }))];
  expect(JSON.parse(serialize([two[0]], "json"))).toMatchObject({ format: "postcog.bug-report", version: 1, id: two[0].id });
  expect(JSON.parse(serialize(two, "json")).reports).toHaveLength(2);
  for (const format of ["markdown", "text"] as const) {
    const text = serialize(two, format);
    for (const [i, r] of two.entries()) {
      expect(text).toContain(`Report ${i + 1} of 2 begins: ${r.id}`);
      expect(text).toContain(`Report ${i + 1} of 2 ends: ${r.id}`);
    }
  }
});

it("a log cannot end its own code block", () => {
  const base = report();
  const text = serialize([approve({ ...base, incident: { ...base.incident, log: ["```", "# not a heading"] } })], "markdown");
  expect(text).toContain("````text\n```\n# not a heading\n````");
});

it("splits a large text without losing or breaking anything", () => {
  const text = `${"short line\n".repeat(300)}${"é😀x".repeat(900)}\nend`;
  const parts = splitForClipboard(text, 1_000);
  expect(parts.join("")).toBe(text);
  for (const part of parts) {
    expect(utf8ByteLength(part)).toBeLessThanOrEqual(1_000);
    expect(part).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
  }
});

describe("the patterns", () => {
  it("keep ordinary words and numbers", () => {
    for (const text of [
      "promptTokens=812 generatedTokens=40", "stopReason: max_tokens", "The token count was high.",
      "2026-12-27 19:46:00.123 chat.turn_end ok 5120ms", "at run (address at index.android.bundle:1:2345)",
      "https://example.org/docs/page",
    ]) expect(removePaths(removeCredentials(text))).toBe(text);
  });
  it("remove credentials twice without harm, and paths in several forms", () => {
    const once = removeCredentials(SECRET_TEXT);
    expect(removeCredentials(once)).toBe(once);
    for (const path of [PATH, `file://${PATH}`, "content://media/external/file/12", "C:\\Users\\someone\\a b.txt", "/storage/emulated/0/Download/x", "diary.pdf"]) {
      const out = removePaths(`open ${path} failed`);
      expect(out).toMatch(/^open \[(path|file)\](\.pdf)? failed$/);
    }
  });
});
