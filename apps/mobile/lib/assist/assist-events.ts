// The assistant surface's events in the diagnostic event log (G24-M1).
//
// One function per event, so the store's call sites stay one line and the field vocabulary
// is closed here. Operational metadata only: the transcript itself is passed as `content`,
// which the log stores only under the user's separate content opt-in.

import { emit, transcriptShape, type EventOutcome } from "../diagnostics/event-log";
import type { SchedulingReadingSummary } from "../orchestrator/orchestrator";

export interface AssistIds {
  invocationId: number;
  chainId: number;
}

let actionSeq = 0;

/** A new action id: unique within this process (the log stamps the process). */
export function newActionId(): string {
  actionSeq += 1;
  return `a${actionSeq}`;
}

export function assistInvocation(
  ids: AssistIds,
  f: { followUp: boolean; foreground: boolean | null; nativeOwner: boolean; lang: string },
): void {
  emit({
    category: "assistant",
    event: "invocation",
    ...ids,
    fields: {
      followUp: f.followUp,
      foreground: f.foreground,
      nativeOwner: f.nativeOwner ? "present" : "absent",
      lang: f.lang,
    },
  });
}

export function assistTranscript(ids: AssistIds, transcript: string, lang: string): void {
  emit({
    category: "assistant",
    event: "transcript",
    ...ids,
    fields: { lang, length: transcript.length, shape: transcriptShape(transcript) },
    content: transcript,
  });
}

/** What the deterministic layers did with the utterance. `null` = none handled it. */
export function assistDeterministic(
  ids: AssistIds,
  r: { layer: string; response: string; scheduling?: SchedulingReadingSummary } | null,
  durationMs: number,
): void {
  if (!r) {
    emit({ category: "assistant", event: "deterministic", outcome: "skipped", durationMs, ...ids, fields: { handled: false } });
    return;
  }
  emit({
    category: "assistant",
    event: "deterministic",
    outcome: "ok",
    durationMs,
    ...ids,
    fields: { handled: true, layer: r.layer, response: r.response },
  });
  if (r.scheduling) {
    const s = r.scheduling;
    emit({
      category: "scheduling",
      event: "parse",
      outcome: s.status === "resolved" ? "ok" : s.status === "ambiguous" ? "refused" : "skipped",
      ...ids,
      fields: {
        basis: s.basis,
        status: s.status,
        reason: s.reason ?? null,
        family: s.family ?? null,
        pendingOffered: s.pendingOffered,
      },
    });
  }
}

export type ClarifyTransition = "open" | "reasked" | "answered" | "abandoned" | "transferred";

export function assistClarify(
  ids: AssistIds,
  transition: ClarifyTransition,
  f: { reason?: string | null; family?: string | null; structured?: boolean } = {},
): void {
  emit({
    category: "assistant",
    event: "clarify",
    ...ids,
    fields: { transition, reason: f.reason ?? null, family: f.family ?? null, structured: f.structured ?? null },
  });
}

export type ConfirmTransition = "proposed" | "approved" | "declined" | "expired" | "invalidated";

export function assistConfirm(
  ids: AssistIds,
  transition: ConfirmTransition,
  f: { kind: "tool" | "handoff"; tool?: string | null; source?: string | null },
): void {
  emit({
    category: "assistant",
    event: "confirm",
    ...ids,
    fields: { transition, kind: f.kind, tool: f.tool ?? null, source: f.source ?? null },
  });
}

export function actionDispatch(
  ids: AssistIds,
  actionId: string,
  f: {
    tool: string;
    attempted: boolean;
    success: boolean | null;
    /** The classified failure (`ToolErrorCode`), operational. */
    errorCode?: string | null;
    /** The free-text error. It can quote a label or a name, so it is content (#126). */
    error?: string | null;
    source: string;
  },
  durationMs?: number,
): void {
  const outcome: EventOutcome = !f.attempted ? "skipped" : f.success ? "ok" : "failed";
  emit({
    category: "action",
    event: "dispatch",
    outcome,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...ids,
    actionId,
    fields: {
      tool: f.tool,
      attempted: f.attempted,
      success: f.success,
      errorCode: f.errorCode ?? (f.success === false ? "unclassified" : null),
      errorLength: f.error ? f.error.length : null,
      source: f.source,
    },
    // Stored only under the content opt-in, like a transcript.
    content: f.error ?? null,
  });
}

export function assistModel(
  ids: AssistIds,
  phase: "start" | "answer" | "error" | "proposal" | "action" | "dropped",
  f: { loadedAtStart?: boolean; length?: number } = {},
  durationMs?: number,
): void {
  emit({
    category: "assistant",
    event: "model",
    outcome: phase === "error" ? "failed" : phase === "dropped" ? "cancelled" : "ok",
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...ids,
    fields: { phase, loadedAtStart: f.loadedAtStart ?? null, length: f.length ?? null },
  });
}

export type OpenChatRow =
  | "completed"
  | "handoff"
  | "clarify"
  | "failed"
  | "confirm"
  | "unfinished"
  | "empty";

export type OpenChatResult =
  | "opened_conversation"
  | "opened_empty"
  | "refused_stale"
  | "refused_leaving"
  | "joined"
  | "not_owner"
  | "persist_failed"
  | "select_failed"
  | "superseded"
  | "nothing_to_open";

export function assistOpenChat(
  ids: AssistIds,
  f: { trigger: "tap" | "voice"; phase: string; row: OpenChatRow | null; result: OpenChatResult; conversationId?: string | null },
  durationMs?: number,
): void {
  emit({
    category: "navigation",
    event: "open_chat",
    outcome: f.result.startsWith("opened") ? "ok" : f.result === "joined" ? "skipped" : "refused",
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...ids,
    conversationId: f.conversationId ?? null,
    fields: { trigger: f.trigger, phase: f.phase, row: f.row, result: f.result },
  });
}

export type EndReason =
  | "done"
  | "back"
  | "timeout"
  | "confirm_expired"
  | "home"
  | "superseded"
  | "backgrounded"
  | "returned_to_app"
  | "launch_app"
  | "launch_refused"
  | "open_chat"
  | "handoff_launched"
  | "cancelled";

export function assistEnd(ids: AssistIds, reason: EndReason, phase: string): void {
  emit({ category: "assistant", event: "end", ...ids, fields: { reason, phase } });
}

/** A native owner-token call and what it answered. */
export function assistNative(ids: AssistIds, call: "finish" | "transfer", result: string): void {
  emit({
    category: "assistant",
    event: "native",
    outcome: result === "finished" || result === "transferred" ? "ok" : "refused",
    ...ids,
    fields: { call, result },
  });
}
