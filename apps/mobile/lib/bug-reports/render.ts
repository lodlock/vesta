// The one way out. `approve` decides what a report may contain and cleans it; `serialize` writes
// approved reports as text. The preview shows that string, and the clipboard and the file get
// that same string. Nothing is added later.

import { t, type StringId } from "../strings";
import { utf8ByteLength } from "../diagnostics/clipboard-safe";
import { removeContacts, removeCredentials, removePaths } from "./sanitize";
import {
  categoriesOf,
  fieldName,
  fieldsOf,
  REPORT_FORMAT,
  REPORT_FORMAT_VERSION,
  nothingIncluded,
  type BugReport,
  type Category,
  type FactSection,
  type IncidentKind,
  type OutputFormat,
} from "./types";

type Missing = "unavailable" | "notCollected" | "excludedByUser";

interface ApprovedFact {
  id: string;
  label: string;
  section: FactSection;
  measured: "atFault" | "whenWritten";
  value: string | number | boolean | null;
  missing?: Missing;
}

export interface ApprovedReport {
  format: typeof REPORT_FORMAT;
  version: number;
  id: string;
  source: BugReport["source"];
  createdUtc: string;
  modifiedUtc: string;
  title: string;
  description: string;
  stepsToReproduce: string;
  expected: string;
  actual: string;
  incident: { utc: string; kind: string; code: string | null; message: string | null; stack: string | null; repeats: number };
  facts: ApprovedFact[];
  log: string[];
  /** null: excluded by the user. The same for the next five. */
  olderLog: string[] | null;
  conversation: { utc: string; role: string; text: string }[] | null;
  memories: string[] | null;
  ownPrompts: string[] | null;
  /** CSV lines, the first with the names. */
  liveFigures: string[] | null;
  /** Lines of the diagnostic report. It was made at `utc`, not at the fault. */
  diagnosticReport: { utc: string; afterRestart: boolean; lines: string[] } | null;
  included: Category[];
  excluded: Category[];
}

const utc = (at: number) => new Date(at).toISOString();

export function approve(report: BugReport): ApprovedReport {
  const { incident, text } = report;
  // A wish without its technical part: only the app's version stays, whatever else was switched on.
  const plain = incident.kind === "wish" && !report.include.technical;
  const include = plain ? nothingIncluded() : report.include;
  const paths = (s: string) => (include.files ? s : removePaths(s));
  // Credentials first: a removed one cannot be part of a path any more.
  const recorded = (s: string) => removeContacts(paths(removeCredentials(s)));
  const chosen = (s: string) => paths(removeCredentials(s));
  const facts = plain ? incident.facts.filter((f) => f.id === "app.version") : incident.facts;
  const optional = (s: string | null) => (s === null ? null : recorded(s));

  return {
    format: REPORT_FORMAT,
    version: REPORT_FORMAT_VERSION,
    id: report.id,
    source: report.source,
    createdUtc: utc(report.createdAt),
    modifiedUtc: utc(report.modifiedAt),
    // The user's own words stay as written, except for credentials.
    title: removeCredentials(text.title),
    description: removeCredentials(text.description),
    stepsToReproduce: removeCredentials(text.steps),
    expected: removeCredentials(text.expected),
    actual: removeCredentials(text.actual),
    incident: {
      utc: utc(incident.at),
      kind: incident.kind,
      code: optional(incident.code),
      message: optional(report.attached.error ?? incident.message),
      stack: optional(incident.stack),
      repeats: report.repeats,
    },
    facts: facts.map((f) => {
      const base = {
        id: f.id,
        label: f.label,
        section: f.section,
        measured: f.when === "incident" ? "atFault" as const : "whenWritten" as const,
      };
      if (f.category && !include[f.category]) return { ...base, value: null, missing: "excludedByUser" as const };
      if ("missing" in f) return { ...base, value: null, missing: f.missing };
      return { ...base, value: typeof f.value === "string" ? recorded(f.value) : f.value };
    }),
    log: plain ? [] : incident.log.map(recorded),
    olderLog: include.logs ? incident.olderLog.map(recorded) : null,
    conversation: include.chat && report.attached.chat
      ? report.attached.chat.map((m) => ({ utc: utc(m.at), role: m.role, text: chosen(m.text) }))
      : null,
    memories: include.memories && report.attached.memories ? report.attached.memories.map(chosen) : null,
    ownPrompts: include.prompts && report.attached.prompts ? report.attached.prompts.map(chosen) : null,
    liveFigures: include.figures && report.attached.figures ? report.attached.figures.map(chosen) : null,
    diagnosticReport: include.diagnostics && report.attached.diagnostics
      ? {
        utc: utc(report.attached.diagnostics.at),
        afterRestart: report.attached.diagnostics.afterRestart,
        lines: recorded(report.attached.diagnostics.text).split("\n"),
      }
      : null,
    included: categoriesOf(incident.kind).filter((c) => include[c]),
    excluded: categoriesOf(incident.kind).filter((c) => !include[c]),
  };
}

const categoryName = (c: Category) => t(`bug.category.${c}` as StringId);

/** A fence longer than any run of backticks inside, so that a log cannot end its own block. */
function fenced(lines: readonly string[]): string {
  const body = lines.join("\n");
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${body}\n${fence}`;
}

function oneReport(r: ApprovedReport, markdown: boolean): string {
  const out: string[] = [];
  const head = (text: string) => out.push(markdown ? `## ${text}` : `${text}\n${"-".repeat(text.length)}`);
  const list = (rows: string[]) => out.push(rows.map((row) => `- ${row}`).join("\n"));
  const block = (lines: readonly string[]) =>
    out.push(lines.length === 0 ? t("bug.out.none") : markdown ? fenced(lines) : lines.join("\n"));

  out.push(markdown ? `# ${r.title || t("bug.untitled")}` : (r.title || t("bug.untitled")).toUpperCase());
  list([
    `${t("bug.out.id")}: ${r.id}`,
    `${t("bug.out.format")}: ${r.format} ${r.version}`,
    `${t("bug.out.source")}: ${[r.source.app, r.source.component, r.source.module].filter(Boolean).join(" / ")}`,
    `${t("bug.out.time")}: ${r.incident.utc}`,
    `${t("bug.out.written")}: ${r.createdUtc}`,
    `${t("bug.out.changed")}: ${r.modifiedUtc}`,
    `${t("bug.out.kind")}: ${t(`bug.kind.${r.incident.kind}` as StringId)}`,
    ...(r.incident.code ? [`${t("bug.out.code")}: ${r.incident.code}`] : []),
    ...(r.incident.repeats > 0 ? [`${t("bug.out.repeats")}: ${r.incident.repeats}`] : []),
  ]);
  const kind = r.incident.kind as IncidentKind;
  const written = { title: r.title, description: r.description, steps: r.stepsToReproduce, expected: r.expected, actual: r.actual };
  for (const id of fieldsOf(kind).slice(1)) {
    const text = written[id];
    head(t(fieldName(kind, id)));
    out.push(text.trim() || t("bug.out.empty"));
  }
  if (r.incident.message) {
    head(t("bug.out.message"));
    block(r.incident.message.split("\n"));
  }
  if (r.incident.stack) {
    head(t("bug.out.stack"));
    block(r.incident.stack.split("\n"));
  }
  for (const measured of ["atFault", "whenWritten"] as const) {
    const facts = r.facts.filter((f) => f.measured === measured);
    if (facts.length === 0) continue;
    head(t(`bug.out.${measured}` as StringId));
    list(facts.map((f) => {
      const value = f.missing ? t(`bug.missing.${f.missing}` as StringId) : String(f.value);
      return `${t(`bug.section.${f.section}` as StringId)}, ${f.label}: ${value.replace(/\s*\n\s*/g, " ")}`;
    }));
  }
  if (kind !== "wish" || r.included.includes("technical")) {
    head(t("bug.out.log"));
    block(r.log);
  }
  if (r.olderLog) {
    head(t("bug.category.logs"));
    block(r.olderLog);
  }
  if (r.conversation) {
    head(t("bug.category.chat"));
    block(r.conversation.flatMap((m) => [`[${m.utc}] ${m.role}:`, m.text, ""]));
  }
  if (r.memories) {
    head(t("bug.category.memories"));
    block(r.memories);
  }
  if (r.ownPrompts) {
    head(t("bug.category.prompts"));
    block(r.ownPrompts);
  }
  if (r.liveFigures) {
    head(t("bug.category.figures"));
    block(r.liveFigures);
  }
  if (r.diagnosticReport) {
    head(t("bug.category.diagnostics"));
    out.push(t(r.diagnosticReport.afterRestart ? "bug.out.diagnosticsAfterRestart" : "bug.out.diagnosticsAt", { time: r.diagnosticReport.utc }));
    block(r.diagnosticReport.lines);
  }
  head(t("bug.out.privacy"));
  list([
    `${t("bug.out.included")}: ${r.included.map(categoryName).join(", ") || t("bug.out.none")}`,
    `${t("bug.out.excluded")}: ${r.excluded.map(categoryName).join(", ") || t("bug.out.none")}`,
    t("bug.out.limits"),
  ]);
  return out.join("\n\n");
}

/** The outgoing text of one or more reports. */
export function serialize(reports: readonly ApprovedReport[], format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(reports.length === 1 ? reports[0] : { format: `${REPORT_FORMAT}.batch`, version: REPORT_FORMAT_VERSION, reports }, null, 2) + "\n";
  }
  const markdown = format === "markdown";
  if (reports.length === 1) return oneReport(reports[0], markdown) + "\n";
  return reports.map((r, i) => {
    const vars = { n: i + 1, total: reports.length, id: r.id };
    const mark = (id: StringId) => (markdown ? `---\n\n**${t(id, vars)}**` : `===== ${t(id, vars)} =====`);
    return [mark("bug.out.begin"), oneReport(r, markdown), mark("bug.out.end")].join("\n\n");
  }).join("\n\n") + "\n";
}

/** The numbered pieces of a text too large for the clipboard. Joined, they are the whole text. */
export function splitForClipboard(text: string, maxBytes: number): string[] {
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  const flush = () => {
    if (part) parts.push(part);
    part = "";
    bytes = 0;
  };
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const size = utf8ByteLength(line);
    if (bytes + size > maxBytes) flush();
    if (size <= maxBytes) {
      part += line;
      bytes += size;
      continue;
    }
    // One line larger than a piece: between characters, never inside one.
    for (const char of line) {
      const n = utf8ByteLength(char);
      if (bytes + n > maxBytes) flush();
      part += char;
      bytes += n;
    }
  }
  flush();
  return parts;
}

export function fileNameFor(ids: readonly string[], format: OutputFormat, wishes = false): string {
  const name = ids.length === 1 ? ids[0].slice(0, 8) : `${ids.length}-reports-${ids[0].slice(0, 8)}`;
  return `lodnarb-${wishes ? "wish" : "bug"}-${name}.${{ markdown: "md", text: "txt", json: "json" }[format]}`;
}
