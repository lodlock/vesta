// The bug report, as kept on the phone. What leaves the phone is a different type: see
// render.ts, the only place that turns one into the other.

/** Name and version of the outgoing JSON. Other apps and engines may write the same format. */
export const REPORT_FORMAT = "postcog.bug-report";
export const REPORT_FORMAT_VERSION = 1;

/** Information that is private, each chosen per report. All off for every new one. */
export const CATEGORIES = ["chat", "memories", "prompts", "files", "device", "logs", "figures", "diagnostics", "technical"] as const;
export type Category = (typeof CATEGORIES)[number];
export type Included = Record<Category, boolean>;
export const nothingIncluded = (): Included =>
  ({ chat: false, memories: false, prompts: false, files: false, device: false, logs: false, figures: false, diagnostics: false, technical: false });

export type IncidentKind =
  | "manual"
  /** Not a fault: something LODNARB should do. */
  | "wish"
  | "chat"
  | "answer"
  /** An answer without an error that is not what was asked for. */
  | "unwanted"
  | "failedAnswer"
  | "error"
  | "jsCrash"
  | "appExit";

/** A bug report always has its technical part. A wish has only the app's version unless it is chosen. */
export const categoriesOf = (kind: IncidentKind): readonly Category[] =>
  kind === "wish" ? CATEGORIES.filter((c) => c === "technical" || c === "device" || c === "logs") : CATEGORIES.filter((c) => c !== "technical");
/** The fields of a report; a wish uses the same ones under other names (see `fieldName`). */
export const fieldsOf = (kind: IncidentKind): readonly (keyof UserText)[] =>
  kind === "wish" ? ["title", "description", "steps", "expected"] : ["title", "description", "steps", "expected", "actual"];
export const fieldName = (kind: IncidentKind, field: keyof UserText) =>
  (kind === "wish" && field !== "title" && field !== "actual" ? `wish.field.${field}` as const : `bug.field.${field}` as const);

/** "captured" was made by LODNARB and not touched yet. None of them means "sent". */
export type ReportStatus = "captured" | "draft" | "ready";

export type FactSection = "app" | "engine" | "answer" | "settings" | "phone";

/**
 * One measured value. A missing one says why: `unavailable` was asked for and not given,
 * `notCollected` was never asked for.
 */
export type Fact = {
  id: string;
  label: string;
  section: FactSection;
  /** Measured at the fault, or only later, when the report was written. */
  when: "incident" | "report";
  /** Left out unless this category is chosen. */
  category?: Category;
} & ({ value: string | number | boolean } | { missing: "unavailable" | "notCollected" });

/** Fixed when it is recorded. Nothing in the app changes it afterwards. */
export interface Incident {
  kind: IncidentKind;
  at: number;
  code: string | null;
  message: string | null;
  stack: string | null;
  facts: Fact[];
  /** Newest lines of the event log up to the fault, without anything said or written. */
  log: string[];
  /** Older lines before those, only sent with the category "logs". */
  olderLog: string[];
  conversationId: string | null;
  messageId: string | null;
}

export interface UserText {
  title: string;
  description: string;
  steps: string;
  expected: string;
  actual: string;
}

export interface ChatLine {
  at: number;
  role: string;
  text: string;
}

/** Copied into the report when its category is switched on, and removed when switched off. */
export interface Attached {
  chat: ChatLine[] | null;
  memories: string[] | null;
  /** Missing in reports from before it existed. */
  prompts?: string[] | null;
  /** Live figures around the fault as CSV. Missing in reports from before it existed. */
  figures?: string[] | null;
  /** The full diagnostic report, made when it was switched on. Missing in reports from before it existed. */
  diagnostics?: { at: number; afterRestart: boolean; text: string } | null;
  /** The wording of the error, which an automatic report does not keep (see capture.ts). */
  error: string | null;
}

export interface BugReport {
  id: string;
  /** The part of the system that wrote it. `module` is for reports of future modules. */
  source: { app: string; component: string; module: string | null };
  status: ReportStatus;
  createdAt: number;
  modifiedAt: number;
  text: UserText;
  include: Included;
  attached: Attached;
  incident: Incident;
  /** How often the same fault came again shortly after. */
  repeats: number;
  copiedAt: number | null;
  exportedAt: number | null;
}

export type OutputFormat = "markdown" | "text" | "json";
export const OUTPUT_FORMATS: readonly OutputFormat[] = ["markdown", "text", "json"];
