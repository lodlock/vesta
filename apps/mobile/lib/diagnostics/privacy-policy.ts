// The one diagnostic privacy rule (G24, BUGS #126).
//
// Every diagnostic capture path asks THIS module whether it may keep interaction content, at
// the moment it captures, instead of keeping everything and hiding it at export time.
//
// CONTENT means anything a person or a model wrote: user messages and transcripts, prompts,
// raw model output, rendered replies, tool arguments and results, and any free-text reason or
// error that can quote them (a guard reason names the contact it refused; a tool error can
// quote a label). OPERATIONAL data is everything else: codes, rule names, classes, counts,
// lengths, shapes, fingerprints, timings, ids and enums.
//
// THE RULE
//
//   - Content is captured only while the event log's separate, expiring content opt-in is live
//     (Diagnostics → Event log → "Include what I say (24 h)"). Unknown settings (not yet read in
//     this process) admit none: the rule fails closed.
//   - Captured content carries the opt-in's expiry. A reader blanks it once that passes, and an
//     opt-out purges it from every registered diagnostic store at once
//     (`registerDiagnosticStore` in ./event-log).
//   - With "Record diagnostic events" off, no diagnostic store records anything new. The app
//     behaves identically; nothing reads a diagnostic store to decide anything.
//   - Captured content still passes `redactSecrets`, and credential-named fields are dropped
//     whatever the setting: credentials are never diagnostic content.
//   - Conversation history is NOT a diagnostic store. Nothing here reads, alters, redacts or
//     deletes the chat the user sees.
//   - Nothing is transmitted. Diagnostics leave the device only in an export the user shares.
//
// Runtime records the app itself reads to make decisions (run-record, fallback attempt log,
// generation progress, engine ownership) are execution state, not diagnostic logging. They
// hold model/runtime identifiers, metrics and runtime error text, never user or model text,
// and are outside this switch (audited in docs/reports/2026-12-07-g24-diagnostic-privacy.md).

import {
  contentOptInLive,
  currentEventLogSettings,
  type EventLogSettings,
} from "./event-log";
import { redactSecrets } from "./secret-redaction";

export { registerDiagnosticStore, type DiagnosticStore } from "./event-log";

/** Is diagnostic recording on? Unknown settings are the default: on. */
export function diagnosticRecordingEnabled(s: EventLogSettings | null = currentEventLogSettings()): boolean {
  return s ? s.enabled : true;
}

/**
 * Until when content captured NOW may be kept: the opt-in's expiry, or `0` when content may not
 * be captured at all (opt-in off or expired, logging off, or settings not yet known).
 */
export function diagnosticContentUntil(
  now = Date.now(),
  s: EventLogSettings | null = currentEventLogSettings(),
): number {
  if (!s || !s.enabled) return 0;
  return contentOptInLive(s, now) ? s.contentUntil : 0;
}

export function diagnosticContentAllowed(now = Date.now(), s: EventLogSettings | null = currentEventLogSettings()): boolean {
  return diagnosticContentUntil(now, s) > 0;
}

/** Is content stamped with `until` still readable at `now`? */
export function contentStillValid(until: number, now = Date.now()): boolean {
  return until > now;
}

/** The form a withheld value takes in a report: its length, never its words. */
export function withheldText(length: number): string {
  return `[withheld: ${length} chars; content recording off]`;
}

/**
 * Content as a diagnostic store may keep it: the (secret-redacted, capped) text when `until` is
 * live, or `null` when it may not be kept. Callers store the length separately.
 */
export function admitContent(text: string, until: number, max: number, now = Date.now()): string | null {
  if (!contentStillValid(until, now)) return null;
  const r = redactSecrets(text);
  return r.length <= max ? r : `${r.slice(0, max)}…`;
}
