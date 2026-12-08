// What an assistant turn was, and whether it is worth keeping.
//
// The policy this encodes, in one place so it cannot drift between the three
// callers that need it:
//
//   deterministic   "set a 30 second timer" → the timer IS the outcome. There
//                   is nothing to come back to, so nothing is written unless
//                   the user asks for it by opening the chat.
//   model-backed    an answer the user might want later, might want to follow
//                   up on, and paid a model load for. Written IMMEDIATELY on
//                   completion — before TTS finishes and before the
//                   auto-finish window can take the screen away — so a
//                   timeout, a backgrounding or a killed process cannot lose
//                   an answer that already exists.
//   clarification   whichever of the two it ended up being.
//
// An executed ACTION is never written without being asked, whoever chose it. A
// timer the model (or the router behind it) dispatched is the same outcome as
// one the parser set: the timer is the point, not a conversation about it. What
// decides is whether the turn ran an action — its recorded receipt — never the
// outer "a model was involved" kind.
//
// Persistence is idempotent by construction: once a session has a chat id it
// keeps it, and every caller goes through the same guard, so an auto-persist
// racing an Open Chat tap produces one conversation rather than two.

import type { StoredActionWording } from "../orchestrator/action-wording";
import { v4 as uuid } from "uuid";
import {
  createConversation,
  saveMessage,
  touchConversation,
  updateConversationTitle,
} from "../storage/database";
import type { Message, ToolCallResult } from "../orchestrator/types";
import type { GenerationMetadata } from "../llm/generation-metadata";
import type { MessageProducer } from "../orchestrator/message-producer";
import { TURN_ORIGIN_VERSION, type LockScreenProducer, type TurnOrigin } from "../lockscreen/provenance";

export type AssistInteractionKind = "deterministic" | "clarification" | "model";

/**
 * What a deterministic turn ALREADY DID, captured when it did it.
 *
 * Open chat writes this down; it never re-derives or re-runs any of it. A timer the parser set
 * is recorded with the receipt the dispatcher returned at that moment, and the conversation
 * shows the times the user spoke and the action completed — not the time Open chat was tapped.
 */
export interface AssistTurnEvidence {
  /** When this interaction started (the first utterance of a clarification). Epoch ms. */
  invokedAt: number;
  /** When the final result was produced. Epoch ms. */
  completedAt: number;
  /**
   * What handled the turn, as the orchestrator froze it: processDeterministic's record for a
   * deterministic turn, processMessage's for a model-backed one (router invocation included).
   * For a proposal confirmed afterwards it stays the proposal's record (`awaiting_confirmation`);
   * the stored tool result says what became of it, as thread chat does.
   */
  producer?: MessageProducer;
  /** The model run behind a model-backed turn, exactly as processMessage reported it. */
  generation?: GenerationMetadata;
  /** The action that ran, as dispatched, and the receipt it returned. */
  action?: { tool: string; parameters: Record<string, unknown>; result: ToolCallResult; wording?: StoredActionWording };
}

export interface AssistSession {
  /**
   * The invocation this record belongs to, or 0 for the empty one.
   *
   * A session record is not just data, it is a CLAIM about which turn produced
   * it — and acting on a claim from an earlier invocation is how Open Chat on
   * the second question opened the first question's conversation. Every reader
   * checks this against the live session before trusting `persistedChatId`.
   */
  sessionId: number;
  /** What the user asked, as the parser finally saw it. */
  prompt: string | null;
  /** The final VISIBLE response — a confirmation, or the model's answer. */
  response: string | null;
  kind: AssistInteractionKind | null;
  /** True once the turn has produced its final response. */
  complete: boolean;
  /** The conversation this turn was written to, if it has been. */
  persistedChatId: string | null;
  /** When this interaction started: the first utterance, kept across a clarification. */
  invokedAt?: number;
  /** A completed turn's own record: what produced it and any action it ran. Absent while unfinished. */
  evidence?: AssistTurnEvidence;
}

export const emptySession: AssistSession = {
  sessionId: 0,
  prompt: null,
  response: null,
  kind: null,
  complete: false,
  persistedChatId: null,
};

/** A conversation title from the request, matching what the chat screen does. */
export function titleFor(prompt: string): string {
  return prompt.length > 50 ? `${prompt.substring(0, 47)}...` : prompt;
}

/** Whether this completed turn ran an action (its receipt is recorded), whoever chose it. */
export function ranAction(session: AssistSession): boolean {
  return session.evidence?.action !== undefined;
}

/**
 * Whether a completed session should be written without being asked.
 *
 * Only a model-backed ANSWER. A deterministic turn has already done its job by
 * the time it finishes speaking, and so has any turn that ran an action — a
 * timer the model dispatched included; writing a conversation for every "set a
 * timer" would bury the chats that mean something under ones that don't. Such
 * a turn is written only by Open chat, with its receipt.
 */
export function shouldPersistAutomatically(session: AssistSession): boolean {
  return session.complete && session.kind === "model" && !ranAction(session);
}

/**
 * Writes the turn as a two-message conversation and returns its id.
 *
 * The visible text is the content — no reasoning, no parser or backend internals. A completed
 * deterministic turn also carries its own evidence (see {@link AssistTurnEvidence}) exactly as
 * thread chat stores a deterministic receipt: the dispatched call and its result, the producer
 * record and an `assist_overlay` turn origin, all siblings of `content`.
 *
 * Returns null when there is nothing worth writing.
 */
export async function persistAssistSession(
  session: AssistSession,
  now: number = Date.now(),
): Promise<string | null> {
  if (session.persistedChatId) return session.persistedChatId;
  return (await persistAssistSessionMessages(session, evidenceDetails(session, now)))?.conversationId ?? null;
}

/** The written form of a session's evidence. Empty for a turn without any. */
function evidenceDetails(session: AssistSession, now: number): WrittenTurnDetails {
  const e = session.evidence;
  if (!e) return {};
  const producer = originProducer(session, e);
  return {
    promptAt: e.invokedAt,
    responseAt: e.completedAt,
    ...(e.producer ? { producer: e.producer } : {}),
    ...(e.generation ? { generation: e.generation } : {}),
    ...(e.action ? { action: e.action } : {}),
    ...(producer
      ? {
          turnOrigin: {
            v: TURN_ORIGIN_VERSION,
            origin: "assist_overlay" as const,
            invocationId: session.sessionId,
            invokedAt: e.invokedAt,
            completedAt: e.completedAt,
            continuedAt: now,
            alreadyProduced: true as const,
            producer,
          },
        }
      : {}),
  };
}

/**
 * What the turn origin says produced the turn: the action that ran, the model run, or the
 * deterministic layer. Null when none of those can be said truthfully (a model-backed turn the
 * router answered in LODNARB's own words, with no generation): no origin is written then, rather
 * than one that names the wrong producer. The `producer` record still says what handled it.
 */
function originProducer(session: AssistSession, e: AssistTurnEvidence): LockScreenProducer | null {
  if (e.action) {
    return {
      kind: "tool",
      tool: e.action.tool,
      success: e.action.result.success,
      executedAt: e.completedAt,
      parameters: { ...e.action.parameters },
    };
  }
  const modelRan =
    e.generation !== undefined || e.producer?.kind === "local_model" || e.producer?.kind === "remote_model";
  if (modelRan) {
    return {
      kind: "model",
      ...(e.generation?.modelName ? { modelName: e.generation.modelName } : {}),
      ...(e.generation ? { backendLabel: e.generation.backendLabel } : {}),
    };
  }
  if (session.kind !== "model" || e.producer?.kind === "deterministic") return { kind: "deterministic" };
  return null;
}

/**
 * What else a turn that ALREADY RAN carries into the conversation written for it: when it really
 * happened, the model run behind the answer, and where it came from (a lock-screen turn). All
 * siblings of `content`; none can reach a prompt.
 */
export interface WrittenTurnDetails {
  /** When the user spoke (epoch ms). Default: now. */
  promptAt?: number;
  /** When the answer was produced. Default: just after `promptAt`. */
  responseAt?: number;
  generation?: GenerationMetadata;
  turnOrigin?: TurnOrigin;
  /** What handled the turn (./message-producer). */
  producer?: MessageProducer;
  /** An action that already ran: stored as the message's toolCall/toolResult, as thread chat does. */
  action?: { tool: string; parameters: Record<string, unknown>; result: ToolCallResult; wording?: StoredActionWording };
  /**
   * A proposal that has NOT run (Open chat from a confirm card, D-A2): stored as a toolCall with
   * no result, which is how thread chat stores a proposal awaiting its confirmation.
   */
  proposal?: { tool: string; parameters: Record<string, unknown>; wording?: StoredActionWording };
}

/**
 * {@link persistAssistSession}, also returning the two message ids — for a turn that is handed
 * to the chat with something still attached to its messages (an open handoff confirmation).
 * Always writes a NEW conversation; callers that may already have one use the function above.
 */
export async function persistAssistSessionMessages(
  session: AssistSession,
  details: WrittenTurnDetails = {},
): Promise<{ conversationId: string; userMessageId: string; assistantMessageId: string } | null> {
  if (!session.prompt || !session.response) return null;

  const conversationId = uuid();
  const promptAt = details.promptAt ?? Date.now();
  // Strictly after the prompt, so the two always read back in order.
  const responseAt = Math.max(details.responseAt ?? promptAt + 1, promptAt + 1);

  const userMessage: Message = {
    id: uuid(),
    conversationId,
    role: "user",
    content: session.prompt,
    createdAt: promptAt,
  };
  const assistantMessage: Message = {
    id: uuid(),
    conversationId,
    role: "assistant",
    // The response as shown and spoken. A tool call and its result only when an
    // action really ran — its receipt, in the shape thread chat stores, so the
    // conversation shows (and replays) it like any other executed action.
    content: session.response,
    ...(details.action
      ? {
          toolCall: JSON.stringify({
            tool: details.action.tool,
            parameters: details.action.parameters,
            // The same lifecycle wording thread chat stores beside a call (BUGS #123).
            ...(details.action.wording ? { wording: details.action.wording } : {}),
          }),
          toolResult: JSON.stringify(details.action.result),
        }
      : details.proposal
        ? {
            toolCall: JSON.stringify({
              tool: details.proposal.tool,
              parameters: details.proposal.parameters,
              ...(details.proposal.wording ? { wording: details.proposal.wording } : {}),
            }),
          }
        : {}),
    ...(details.generation ? { generation: details.generation } : {}),
    ...(details.producer ? { producer: details.producer } : {}),
    ...(details.turnOrigin ? { turnOrigin: details.turnOrigin } : {}),
    createdAt: responseAt,
  };

  await createConversation(conversationId);
  await updateConversationTitle(conversationId, titleFor(session.prompt));
  await saveMessage(userMessage);
  await saveMessage(assistantMessage);
  await touchConversation(conversationId);

  return { conversationId, userMessageId: userMessage.id, assistantMessageId: assistantMessage.id };
}
