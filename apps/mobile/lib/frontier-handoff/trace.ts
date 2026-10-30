/**
 * Process-local record of what the explicit-provider handoff path decided, for Diagnostics.
 *
 * Facts only: ids, codes, origins and LENGTHS. The user's request text is never recorded, and
 * nothing here reaches a prompt. A native/runtime error string is passed through the shared
 * `redactSecrets` boundary before it is stored, since this record is displayed and exported.
 * Bounded; a restart clears it.
 */

import { redactSecrets } from "../diagnostics/secret-redaction";

export type HandoffTraceEvent =
  | "command_parsed"
  | "command_refused"
  | "transport_selected"
  | "selection_refused"
  | "plan_refused"
  | "handoff_unavailable"
  | "confirmation_requested"
  | "confirmation_accepted"
  | "confirmation_waived"
  | "reconfirmation_requested"
  | "cancelled"
  | "owner_transferred"
  | "confirmation_policy_changed"
  | "lock_blocked"
  | "foreground_blocked"
  | "foreground_eligibility"
  | "device_event"
  | "device_reevaluation"
  | "lock_state_unavailable"
  | "freshness"
  | "revalidation_refused"
  | "dispatch_attempted"
  | "launch_result"
  | "expired";

export type TraceValue = string | number | boolean | null;

export interface HandoffTraceEntry {
  readonly at: number;
  readonly event: HandoffTraceEvent;
  readonly pendingId: string | null;
  readonly providerId: string | null;
  readonly transportId: string | null;
  readonly detail: Readonly<Record<string, TraceValue>>;
}

const MAX_ENTRIES = 60;
let entries: HandoffTraceEntry[] = [];

export function recordHandoffTrace(e: Omit<HandoffTraceEntry, "detail"> & { detail?: Record<string, TraceValue> }): void {
  const detail = Object.fromEntries(Object.entries(e.detail ?? {}).map(([k, v]) =>
    [k, typeof v === "string" ? redactSecrets(v) : v]));
  entries = [...entries, { ...e, detail }].slice(-MAX_ENTRIES);
}

export function handoffTraces(): readonly HandoffTraceEntry[] {
  return entries;
}

export function __resetHandoffTracesForTests(): void {
  entries = [];
}

/** The Diagnostics report block. */
export function handoffTraceReport(list: readonly HandoffTraceEntry[] = entries): string {
  if (!list.length) return "No explicit provider handoff in this process.";
  const lines = list.map((e) => {
    const who = [e.providerId, e.transportId].filter(Boolean).join("/") || "-";
    const detail = Object.entries(e.detail).map(([k, v]) => `${k}=${v === null ? "not recorded" : String(v)}`).join(" ");
    return `${new Date(e.at).toISOString()} ${e.event} ${who}${e.pendingId ? ` pending=${e.pendingId}` : ""}${detail ? ` ${detail}` : ""}`;
  });
  return [
    "Explicit provider handoffs (consumer-app; no provider response channel — a launch is not an answer):",
    ...lines,
  ].join("\n");
}
