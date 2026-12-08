// Ordinary thread chat in the diagnostic event log (G24, BUGS #125).
//
// The same persisted store, retention and privacy rule as the assistant surface
// (lib/assist/assist-events.ts); one function per event so the vocabulary is closed here.
//
// Everything is read from what the turn actually recorded — the orchestrator's producer record
// (lib/orchestrator/message-producer.ts) and the generation metadata the executor filed — never
// re-derived, so the log cannot disagree with the message it describes. No inference, no
// network, nothing awaited: `emit` is synchronous and a no-op with logging off.
//
// CORRELATION
//
//   conversationId  the thread
//   turnId          this chat turn, `c<n>` within the process (the log stamps the process)
//   actionId        one proposed/dispatched action, `ca<n>`; a confirmation and its dispatch
//                   share it
//   routing         the thread's routing profile: `global` (the global primary),
//                   `thread_override` (a local model chosen for this thread) or `chatgpt_plan`.
//                   Per-chat assistant profiles are PLANNED; when they exist their id joins here.
//
// PRIVACY
//
//   The user's words travel only as `content` (kept under the expiring opt-in). Fields carry
//   lengths, the content-free transcript shape, rule/basis codes and error CODES; a free-text
//   error is content too.

import { emit, transcriptShape, type EventOutcome } from "../diagnostics/event-log";
import type { GenerationMetadata } from "../llm/generation-metadata";
import type { MessageProducer } from "../orchestrator/message-producer";
import type { OrchestratorResponse, ToolCallResult } from "../orchestrator/types";

export type ChatRouting = "global" | "thread_override" | "chatgpt_plan" | "unknown";

export interface ChatIds {
  conversationId: string;
  turnId: string;
}

let turnSeq = 0;
let actionSeq = 0;

export function newChatTurnId(): string {
  turnSeq += 1;
  return `c${turnSeq}`;
}

export function newChatActionId(): string {
  actionSeq += 1;
  return `ca${actionSeq}`;
}

function base(ids: ChatIds) {
  return { conversationId: ids.conversationId, invocationId: ids.turnId };
}

export function chatTurnStart(
  ids: ChatIds,
  f: { text: string; lang: string; routing: ChatRouting; retry?: boolean },
): void {
  emit({
    category: "chat",
    event: "turn_start",
    ...base(ids),
    fields: {
      length: f.text.length,
      shape: transcriptShape(f.text),
      lang: f.lang,
      routing: f.routing,
      retry: f.retry ?? false,
    },
    content: f.text,
  });
}

/**
 * What handled the turn, from its producer record: the deterministic layer, the router's
 * decision, the model that generated, and the action it proposed or ran. Returns the action id
 * when the turn carried an action, so a later confirmation and dispatch share it.
 */
export function chatTurnHandled(
  ids: ChatIds,
  response: OrchestratorResponse,
): string | null {
  const producer = (response as { producer?: MessageProducer }).producer;
  const generation = (response as { generation?: GenerationMetadata }).generation;

  if (producer) {
    emit({
      category: "chat",
      event: "deterministic",
      outcome: producer.kind === "deterministic" ? "ok" : "skipped",
      ...base(ids),
      fields: { handled: producer.kind === "deterministic", layer: producer.layer ?? null },
    });
    const r = producer.router;
    if (r.invoked) {
      emit({
        category: "chat",
        event: "router",
        outcome: r.threw ? "failed" : r.refusal ? "refused" : "ok",
        durationMs: r.durationMs,
        ...base(ids),
        fields: {
          backend: r.backend ?? null,
          engine: r.engine ?? null,
          code: r.code ?? null,
          outcome: r.outcome,
          proposedTool: r.proposedTool ?? null,
          admitted: r.admitted ?? null,
          refusal: r.refusal ?? null,
          escalation: r.escalation ?? null,
        },
      });
    }
  }

  // The model that actually generated (never the selection): absent on a turn no model ran.
  if (generation) {
    emit({
      category: "chat",
      event: "model",
      outcome: "ok",
      ...(typeof generation.totalMs === "number" ? { durationMs: generation.totalMs } : {}),
      ...base(ids),
      fields: {
        backend: generation.backend,
        modelId: generation.modelId ?? null,
        remote: generation.remote ? true : false,
        stopReason: generation.stopReason ?? null,
        promptTokens: generation.promptTokens ?? null,
        generatedTokens: generation.generatedTokens ?? null,
      },
    });
  }

  // A proposal card always gets an action, even if a producer record were missing, so its
  // confirmation and dispatch stay correlated to this turn.
  const action =
    producer?.action ??
    (response.type === "pending_tool_call"
      ? { tool: response.tool, status: "awaiting_confirmation" as const }
      : response.type === "tool_call"
        ? { tool: response.tool, status: response.result.success ? ("executed" as const) : ("failed" as const) }
        : undefined);
  if (!action) return null;
  const actionId = newChatActionId();
  const outcome: EventOutcome =
    action.status === "refused" || action.status === "held_by_lock"
      ? "refused"
      : action.status === "failed"
        ? "failed"
        : "ok";
  emit({
    category: "action",
    event: "proposal",
    outcome,
    ...base(ids),
    actionId,
    fields: {
      surface: "chat",
      tool: action.tool,
      status: action.status,
      // Proposed by the deterministic parser, the router lane or the chat model.
      proposer: producer?.kind ?? null,
      refusalRule: ("refusal" in action ? action.refusal?.rule : undefined) ?? null,
      refusalBasis: ("refusal" in action ? action.refusal?.basis : undefined) ?? null,
    },
  });
  if (action.status === "awaiting_confirmation") {
    chatConfirm(ids, actionId, "proposed", action.tool);
  } else if (action.status === "executed" || action.status === "failed") {
    // Dispatched inside the turn (no confirmation required).
    const result = (response as { result?: ToolCallResult }).result;
    chatDispatch(ids, actionId, action.tool, result ?? null, "in_turn");
  }
  return actionId;
}

export type ChatConfirmTransition = "proposed" | "approved" | "declined" | "invalidated";

export function chatConfirm(
  ids: ChatIds,
  actionId: string,
  transition: ChatConfirmTransition,
  tool: string,
  f: { reason?: "user" | "new_message" | "navigation" | "conversation_left"; transferred?: boolean } = {},
): void {
  emit({
    category: "chat",
    event: "confirm",
    outcome: transition === "declined" || transition === "invalidated" ? "cancelled" : "ok",
    ...base(ids),
    actionId,
    fields: { transition, tool, reason: f.reason ?? null, transferred: f.transferred ?? false },
  });
}

export function chatDispatch(
  ids: ChatIds,
  actionId: string,
  tool: string,
  result: ToolCallResult | null,
  phase: "in_turn" | "confirmed",
  durationMs?: number,
): void {
  const attempted = result ? !result.lockEscalation : false;
  const outcome: EventOutcome = !result ? "unknown" : !attempted ? "refused" : result.success ? "ok" : "failed";
  emit({
    category: "action",
    event: "dispatch",
    outcome,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...base(ids),
    actionId,
    fields: {
      surface: "chat",
      tool,
      phase,
      attempted,
      success: result ? result.success : null,
      errorCode: result?.errorCode ?? (result && !result.success ? "unclassified" : null),
      errorLength: result?.error ? result.error.length : null,
    },
    content: result?.error ?? null,
  });
}

export function chatTurnEnd(
  ids: ChatIds,
  f: {
    responseType: OrchestratorResponse["type"] | "threw";
    visible?: string | null;
    failureClass?: string | null;
    /** The turn returned after the user left its conversation. */
    stale?: boolean;
  },
  durationMs: number,
): void {
  const outcome: EventOutcome =
    f.responseType === "error" || f.responseType === "threw" ? "failed" : "ok";
  emit({
    category: "chat",
    event: "turn_end",
    outcome,
    durationMs,
    ...base(ids),
    fields: {
      responseType: f.responseType,
      visible: f.visible ?? null,
      failureClass: f.failureClass ?? null,
      stale: f.stale ?? false,
    },
  });
}

/** Tests only. */
export function __resetChatEventIdsForTests(): void {
  turnSeq = 0;
  actionSeq = 0;
}
