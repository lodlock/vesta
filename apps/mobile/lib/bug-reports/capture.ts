// Making a report: everything that is measured, at the moment it is measured.
//
// Every source is read on its own and may fail on its own: a broken engine, database or native
// module costs its own lines ("not available") and never the report. The app's other parts are
// loaded when needed, so that opening the reports needs none of them.
//
// The words of an error can quote what the user wrote, so they fall under the diagnostic privacy
// rule (lib/diagnostics/privacy-policy.ts). An automatic report keeps the error's code, type and
// places in the code, and only the length of its words. The words come in when the user asks for
// the report.

/* eslint-disable @typescript-eslint/no-require-imports */

import { limit as userLimit } from "../limits";
import { csvLines, type LiveSample } from "../live/figures";
import type { PromptEdits } from "../orchestrator/prompt-edits";
import { t, type StringId } from "../strings";
import type { Message } from "../orchestrator/types";
import { countRepeat, createReport, capturedCount, getReport, getSettings, reportForMessage, updateReport } from "./store";
import { eventMatchesRouteArea, routeNameOf } from "./shake";
import { categoriesOf, type Attached, type Category, type Fact, type FactSection, type Incident, type IncidentKind } from "./types";

const LOG_LINES = 40;
const OLDER_LOG_LINES = 160;
const AREA_LOG_LINES = 10;
const MAX_TEXT = 8_000;

type Value = string | number | boolean | null | undefined;

const limit = (s: string | null | undefined): string | null => {
  if (!s) return null;
  return s.length <= MAX_TEXT ? s : `${s.slice(0, MAX_TEXT)}\n${t("bug.cutAt", { limit: MAX_TEXT, total: s.length })}`;
};

const attempt = async <T>(read: () => T | Promise<T>): Promise<T | null> => {
  try {
    return await read();
  } catch {
    return null;
  }
};

/** Collects facts of one moment. An empty value is "not available", never a guess. */
class Facts {
  readonly list: Fact[] = [];
  constructor(private readonly when: Fact["when"]) {}

  add(section: FactSection, id: string, value: Value, category?: Category): void {
    this.addNamed(section, id, t(`bug.fact.${id}` as StringId), value, category);
  }

  addNamed(section: FactSection, id: string, label: string, value: Value, category?: Category): void {
    const base = { id: `${section}.${id}`, label, section, when: this.when, ...(category ? { category } : {}) };
    const empty = value === null || value === undefined || value === "" || (typeof value === "number" && !Number.isFinite(value));
    this.list.push(empty ? { ...base, missing: "unavailable" } : { ...base, value: value as string | number | boolean });
  }
}

/** The version that is running, for this start and for the record of the last one. */
export function runningVersion(): { version: string | null; commit: string | null } {
  const { getBuildProvenance } = require("../build/provenance") as typeof import("../build/provenance");
  const { displayVersion } = require("../build/version-name") as typeof import("../build/version-name");
  const build = getBuildProvenance();
  return { version: displayVersion(build.versionName, build.versionCode), commit: build.commitShort };
}

export async function collectFacts(when: Fact["when"]): Promise<Fact[]> {
  const facts = new Facts(when);
  const [phone, device, hardware, running, build, session, run, config] = await Promise.all([
    attempt(() => (require("../native/bug-reports") as typeof import("../native/bug-reports")).phoneState()),
    attempt(() => (require("../native/system-actions") as typeof import("../native/system-actions")).getDeviceInfo()),
    attempt(() => (require("../native/system-actions") as typeof import("../native/system-actions")).getComputeHardware()),
    attempt(runningVersion),
    attempt(() => (require("../build/provenance") as typeof import("../build/provenance")).getBuildProvenance()),
    attempt(() => (require("../llm/llm-engine") as typeof import("../llm/llm-engine")).loadedSession() ?? "none"),
    attempt(() => (require("../llm/run-record") as typeof import("../llm/run-record")).getLastRun() ?? "none"),
    attempt(readConfig),
  ]);

  facts.add("app", "version", running?.version);
  facts.add("app", "commit", running?.commit);
  facts.add("app", "uncommitted", build?.dirty);
  facts.add("app", "buildParts", build && `GenieX ${build.features.npu}, router ${build.features.router}`);
  const { enginesText, readEngines } = require("../diagnostics/engines") as typeof import("../diagnostics/engines");
  facts.add("app", "engines", await attempt(async () => enginesText(await readEngines()).replace(/\n/g, "; ")));
  facts.add("app", "signing", build?.signing.mode);

  const none = t("bug.fact.none");
  const loaded = session === "none" ? null : session;
  const model = loaded?.modelId
    ? await attempt(() => (require("../models/model-registry") as typeof import("../models/model-registry")).getModelById(loaded.modelId!))
    : null;
  facts.add("engine", "loadedModel", session === "none" ? none : model?.displayName);
  if (loaded) {
    facts.add("engine", "loadedEngine", loaded.backend);
    facts.add("engine", "loadedCompute", loaded.computeUnit);
    facts.add("engine", "contextSize", await attempt(() =>
      (require("../llm/llm-engine") as typeof import("../llm/llm-engine")).getContextSize()));
    if (loaded.backend === "bigmoe") {
      facts.add("engine", "engineOptions", await attempt(() =>
        (require("../llm/backends/bigmoe-instance") as typeof import("../llm/backends/bigmoe-instance")).bigMoeBackend.tuningLine()));
    }
  }
  // The last answer that was finished: after a failure that is the one before it.
  const last = run === "none" ? null : run;
  facts.add("engine", "lastModel", run === "none" ? none : last?.modelName);
  if (last) {
    facts.add("engine", "lastAt", new Date(last.at).toISOString());
    facts.add("engine", "lastEngine", last.backendLabel);
    facts.add("engine", "lastCompute", last.computeLabel);
    facts.add("engine", "lastArtifact", last.artifactLabel);
    facts.add("engine", "runtimeVersion", last.runtimeVersion);
    facts.add("engine", "loadMs", last.coldLoadMs);
    facts.add("engine", "firstTokenMs", last.ttftMs);
    facts.add("engine", "promptTokens", last.promptTokens);
    facts.add("engine", "answerTokens", last.generatedTokens);
    facts.add("engine", "readPerSecond", last.prefillTokensPerSecond);
    facts.add("engine", "tokensPerSecond", last.decodeTokensPerSecond);
    facts.add("engine", "stopReason", last.stopReason);
    facts.add("engine", "sampling", last.requestedSampling && await attempt(() =>
      (require("../diagnostics/sampling-report") as typeof import("../diagnostics/sampling-report"))
        .samplingLines(last.backend, last.requestedSampling).map((l) => `${l.label} ${l.value}`).join(", ")));
  }

  const musicDiag = await attempt(() =>
    (require("../music/store") as typeof import("../music/store")).getMusicDiagnosticFacts());
  if (musicDiag) {
    facts.add("engine", "musicBuiltIn", musicDiag.builtIn);
    facts.add("engine", "musicEnabled", musicDiag.enabled);
    facts.add("engine", "musicEngineVersion", musicDiag.engineVersion);
    facts.add("engine", "musicLastStage", musicDiag.lastStage);
    facts.add("engine", "musicLastErrorCode", musicDiag.lastErrorCode);
    facts.add("engine", "musicDeviceUsed", musicDiag.deviceUsed);
    facts.add("engine", "musicChatRestored", musicDiag.chatRestored);
  }

  facts.add("settings", "language", config?.language);
  facts.add("settings", "threads", config?.perf.threads);
  facts.add("settings", "keepInMemory", config?.perf.useMlock);
  facts.add("settings", "smallCache", config?.perf.kvQuant);
  facts.add("settings", "ownPrompts", config?.ownPrompts);
  facts.add("settings", "confirmActions", config && config.confirm !== "false");

  facts.add("phone", "android", phone && `${phone.androidVersion} (API ${phone.sdk})`);
  facts.add("phone", "chip", device?.soc);
  facts.add("phone", "abi", phone?.abi);
  facts.add("phone", "gpu", hardware?.gpu);
  facts.add("phone", "gpuDriver", hardware?.driver);
  facts.add("phone", "i8mm", hardware?.i8mm);
  facts.add("phone", "maker", device?.manufacturer, "device");
  facts.add("phone", "model", device?.model, "device");
  facts.add("phone", "memoryTotalMb", device && Math.round(device.totalMemMb));
  facts.add("phone", "memoryFreeMb", device && Math.round(device.availMemMb));
  facts.add("phone", "storageTotalMb", phone?.totalStorageMb && Math.round(phone.totalStorageMb));
  facts.add("phone", "storageFreeMb", phone && phone.freeStorageMb !== null ? Math.round(phone.freeStorageMb) : null);
  facts.add("phone", "heat", phone?.heat);
  facts.add("phone", "battery", phone?.batteryPercent);
  facts.add("phone", "charging", phone?.charging);
  facts.add("phone", "powerSave", phone?.powerSave);
  return facts.list;
}

async function readConfig() {
  const { getConfig } = require("../storage/database") as typeof import("../storage/database");
  const { getPerfSettings } = require("../llm/perf-config") as typeof import("../llm/perf-config");
  return {
    language: await getConfig("language"),
    confirm: await getConfig("confirm_destructive_actions"),
    // Whether, never what.
    ownPrompts: !!(await getConfig("prompt_edits")),
    perf: await getPerfSettings(),
  };
}

const BY_THE_MINUTE = ["memoryFreeMb", "heat", "storageFreeMb"] as const;
/** How the phone was at the end of the last answers. In memory only. */
let phoneThen: { at: number; facts: Fact[] }[] = [];

/** Called when an answer has just been written. Never throws. */
export async function notePhone(): Promise<void> {
  const at = Date.now();
  const facts = new Facts("incident");
  const [phone, device] = await Promise.all([
    attempt(() => (require("../native/bug-reports") as typeof import("../native/bug-reports")).phoneState()),
    attempt(() => (require("../native/system-actions") as typeof import("../native/system-actions")).getDeviceInfo()),
  ]);
  facts.add("phone", "memoryFreeMb", device && Math.round(device.availMemMb));
  facts.add("phone", "heat", phone?.heat);
  facts.add("phone", "storageFreeMb", phone && phone.freeStorageMb !== null ? Math.round(phone.freeStorageMb) : null);
  phoneThen = [...phoneThen, { at, facts: facts.list }].slice(-30);
}

/** The user's own record of the live figures, at most 10 s from `at`. A broken one costs nothing. */
function recordedAt(at: number): LiveSample | null {
  try {
    const { figuresBetween } = require("../live/record") as typeof import("../live/record");
    return figuresBetween(at - 10_000, at + 1_000).at(-1) ?? null;
  } catch {
    return null;
  }
}

/** The recorded figures from ten minutes before the fault to one after it. */
export function readLiveFigures(incident: Incident): string[] | null {
  const { figuresBetween } = require("../live/record") as typeof import("../live/record");
  const samples = figuresBetween(incident.at - 600_000, incident.at + 60_000);
  return samples.length > 0 ? csvLines(samples) : null;
}

/** Facts that change by the minute: as they were at that time, if they were measured then. */
export function phoneAt(at: number): Fact[] {
  const recorded = recordedAt(at);
  const heat = new Facts("incident");
  if (recorded) {
    heat.add("phone", "batteryC", recorded.batteryC);
    heat.add("phone", "cpuC", recorded.cpuC);
  }
  const known = phoneThen.find((p) => Math.abs(p.at - at) < 2_000);
  if (known) return [...known.facts, ...heat.list];
  if (recorded) {
    const facts = new Facts("incident");
    facts.add("phone", "memoryFreeMb", recorded.freeMemoryMb && Math.round(recorded.freeMemoryMb));
    facts.add("phone", "heat", recorded.heat);
    facts.add("phone", "storageFreeMb", recorded.freeStorageMb && Math.round(recorded.freeStorageMb));
    return [...facts.list, ...heat.list];
  }
  return BY_THE_MINUTE.map((id) => ({
    id: `phone.${id}`, label: t(`bug.fact.${id}`), section: "phone", when: "incident", missing: "notCollected",
  }));
}

/** The event log up to `until`. What was said or written is never part of it. */
export async function collectLog(until: number, route?: string | null): Promise<{ log: string[]; olderLog: string[] }> {
  const events = await attempt(async () => {
    const log = require("../diagnostics/event-log") as typeof import("../diagnostics/event-log");
    await log.flushEventLog();
    return (await log.readEvents(1_000))
      .filter((e) => e.at <= until)
      .map((e) => ({ event: e, line: log.formatEvent({ ...e, content: null }) }));
  });
  if (!events) return { log: [t("bug.logUnavailable")], olderLog: [] };
  const recent = events.slice(-LOG_LINES);
  const older = events.slice(-(LOG_LINES + OLDER_LOG_LINES), -LOG_LINES);
  const recentLines = recent.map((e) => e.line);
  if (!route) return { log: recentLines, olderLog: older.map((e) => e.line) };
  // Include up to AREA_LOG_LINES of older events from the screen's own area if they fell out of `recent`.
  const earlierArea = events
    .slice(0, Math.max(0, events.length - LOG_LINES))
    .filter((e) => eventMatchesRouteArea(e.event, route))
    .slice(-AREA_LOG_LINES)
    .map((e) => e.line);
  return {
    log: earlierArea.length > 0 ? [...earlierArea, ...recentLines] : recentLines,
    olderLog: older.map((e) => e.line),
  };
}

export interface Fault {
  kind: IncidentKind;
  code?: string | null;
  message?: string | null;
  stack?: string | null;
  conversationId?: string | null;
  messageId?: string | null;
  /** Route name only (closed allowlist), captured at the moment of the shake. Never params/titles/content. */
  route?: string | null;
  /** The text on the error banner, so that its button finds this report. Not stored. */
  shown?: string;
}

async function incidentNow(fault: Fault): Promise<Incident> {
  const at = Date.now();
  const safeRoute = fault.route !== undefined ? routeNameOf(fault.route) : undefined;
  const [facts, log] = await Promise.all([collectFacts("incident"), collectLog(at, safeRoute)]);
  const screenFact: Fact[] = safeRoute !== undefined
    ? [{ id: "app.screen", label: t("bug.fact.screen"), section: "app", when: "incident", value: safeRoute }]
    : [];
  return {
    kind: fault.kind,
    at,
    code: limit(fault.code),
    message: limit(fault.message),
    stack: limit(fault.stack),
    facts: [...screenFact, ...facts],
    ...log,
    conversationId: fault.conversationId ?? null,
    messageId: fault.messageId ?? null,
  };
}

const titleOf = (kind: IncidentKind, code?: string | null) =>
  kind === "manual" || kind === "wish" || kind === "chat" ? "" : `${t(`bug.kind.${kind}` as StringId)}${code ? ` (${code})` : ""}`;

/** The diagnostic report as it is now, and whether LODNARB was started again since the fault. */
export async function readDiagnostics(incident: Incident): Promise<NonNullable<Attached["diagnostics"]>> {
  const { collectForBugReport } = require("../diagnostics/collect") as typeof import("../diagnostics/collect");
  const { at, startedAt, text } = await collectForBugReport();
  return { at, afterRestart: incident.at < startedAt, text };
}

/** Adds the diagnostic report if the user wants that for every report. A failure leaves its switch off. */
async function withDiagnostics(id: string): Promise<string> {
  const report = getReport(id);
  if (!report || report.attached.diagnostics || !getSettings().diagnostics || !categoriesOf(report.incident.kind).includes("diagnostics")) return id;
  const diagnostics = await attempt(() => readDiagnostics(report.incident));
  if (diagnostics) updateReport(id, { include: { ...report.include, diagnostics: true }, attached: { ...report.attached, diagnostics } });
  return id;
}

/** The user asked for a report. */
export async function reportNow(fault: Fault): Promise<string> {
  return withDiagnostics(createReport(await incidentNow(fault), "draft", titleOf(fault.kind, fault.code)).id);
}

let capturing = false;
/** The automatic report behind the error on screen. The banner does not outlive the process. */
let onScreen: { conversationId: string; text: string; id: string } | null = null;

/** "at name (file or address:line:column)", or without a name. */
const FRAME = /^\s*at (?:(?:(?:async|new|get|set) )*[\w$.<>#?/]+(?: \[as [\w$.]+\])? \((?:address at )?[^\s()]+:\d+:\d+\)|(?:address at )?[^\s()]+:\d+:\d+)\s*$/;

/** Only the lines that name places in the code. The error's own words come before them and may have several lines. */
export function framesOf(stack: string | null | undefined, message?: string | null): string | null {
  if (!stack) return null;
  const start = message ? stack.indexOf(message) : -1;
  // The words follow the error's name on the first line.
  const places = start >= 0 && !stack.slice(0, start).includes("\n") ? stack.slice(start + message!.length) : stack;
  return places.split("\n").filter((line) => FRAME.test(line)).join("\n") || null;
}

export const withheld = (message: string | null | undefined): string | null =>
  message ? t("bug.wordsNotKept", { length: message.length }) : null;

/** Completes an untouched automatic report, because the user now asks for it. */
async function withWords(id: string, words: string | null): Promise<string> {
  const report = getReport(id);
  if (report?.status !== "captured") return id;
  if (words) updateReport(id, { attached: { ...report.attached, error: limit(words) } });
  return withDiagnostics(id);
}

/** Adds an automatic report, or counts a repeat. Null: switched off or no room. */
export function addCaptured(incident: Incident): string | null {
  const repeated = countRepeat(incident);
  if (repeated) return repeated;
  if (capturedCount() >= userLimit("bugReports")) return null;
  return createReport(incident, "captured", titleOf(incident.kind, incident.code)).id;
}

/** Automatic reports need this setting and the event log's own switch. */
export async function mayCapture(): Promise<boolean> {
  const { loadEventLogSettings } = require("../diagnostics/event-log") as typeof import("../diagnostics/event-log");
  return getSettings().autoCapture && (await loadEventLogSettings()).enabled;
}

/**
 * Records a fault on this phone. Never throws and never runs twice at once: a fault in here must
 * not become a report about itself.
 */
export async function captureFault(fault: Fault): Promise<string | null> {
  if (capturing) return null;
  capturing = true;
  try {
    if (!(await mayCapture())) return null;
    const id = addCaptured(await incidentNow({ ...fault, message: withheld(fault.message), stack: framesOf(fault.stack, fault.message) }));
    const text = fault.shown ?? fault.message;
    if (id && text && fault.conversationId) onScreen = { conversationId: fault.conversationId, text, id };
    return id;
  } catch {
    return null;
  } finally {
    capturing = false;
  }
}

/** Reports one message of a chat: the report made when it failed, or a new one from its record. */
export async function reportMessage(message: Message): Promise<string> {
  const failure = message.failure;
  const words = (failure && [failure.reason, failure.detail].filter(Boolean).join("\n")) || null;
  const existing = reportForMessage(message.id);
  if (existing) return withWords(existing, words);
  const { lengthStop } = require("../llm/length-stop") as typeof import("../llm/length-stop");
  const { generationMetadataRows } = require("../llm/generation-metadata") as typeof import("../llm/generation-metadata");
  const answer = new Facts("incident");
  if (message.generation) {
    generationMetadataRows(message.generation).forEach((row, i) => answer.addNamed("answer", `row${i}`, row.label, row.value));
  }
  const [now, log] = await Promise.all([collectFacts("report"), collectLog(message.createdAt)]);
  const kind: IncidentKind = failure || message.planFailure ? "failedAnswer"
    : (message.generation && lengthStop(message.generation, "en", true)) || message.generation?.remote ? "answer" : "unwanted";
  const code = kind === "unwanted" ? null : failure?.failureClass ?? failure?.terminal ?? message.planFailure?.kind ?? message.generation?.stopReason ?? null;
  return withDiagnostics(createReport({
    kind,
    at: message.createdAt,
    code: limit(code),
    message: limit(words),
    stack: null,
    facts: [...answer.list, ...phoneAt(message.createdAt), ...now],
    ...log,
    conversationId: message.conversationId,
    messageId: message.id,
  }, "draft", titleOf(kind, code)).id);
}

/** Copies the last messages up to the fault out of the chat. The report keeps this copy. */
export async function readChat(incident: Incident, count: number): Promise<NonNullable<Attached["chat"]>> {
  if (!incident.conversationId) return [];
  const { getMessages } = require("../storage/database") as typeof import("../storage/database");
  const messages = await getMessages(incident.conversationId, 100_000);
  // A little later than the fault, because the answer is stored just after it.
  return messages.filter((m) => m.createdAt <= incident.at + 5_000).slice(-count)
    .map((m) => ({ at: m.createdAt, role: m.role, text: m.content }));
}

export async function readMemories(): Promise<string[]> {
  const { getAllMemories } = require("../storage/database") as typeof import("../storage/database");
  return (await getAllMemories()).map((m) => m.content);
}

/** The user's own wording, for all chats and for the chat of the report. */
export async function readPrompts(incident: Incident): Promise<string[]> {
  const { loadPrompts, usePromptStore } = require("../store/prompt-store") as typeof import("../store/prompt-store");
  await loadPrompts(incident.conversationId);
  const { all, byConversation } = usePromptStore.getState();
  const lines = (edits: PromptEdits | null | undefined, where: string) =>
    Object.entries(edits ?? {}).flatMap(([kind, edit]) => [
      ...Object.entries(edit.texts).map(([id, { text }]) => `[${where}, ${kind}, ${id}] ${text}`),
      ...edit.own.map((s) => `[${where}, ${kind}, ${s.id}] ${s.text}`),
      ...edit.off.map((id) => `[${where}, ${kind}, ${id}] off`),
    ]);
  return [...lines(all, "all chats"), ...lines(incident.conversationId ? byConversation[incident.conversationId] : null, "this chat")];
}

/** The error on screen: the report made when it appeared, or a new one. */
export async function reportError(message: string, conversationId: string): Promise<string> {
  return onScreen?.conversationId === conversationId && onScreen.text === message && getReport(onScreen.id)
    ? withWords(onScreen.id, message)
    : reportNow({ kind: "error", message, conversationId });
}
