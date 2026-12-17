/**
 * Open chat from the lock-screen surface: a turn that ALREADY RAN becomes a conversation.
 *
 *   lock-screen turn (already answered / executed / held)
 *     → Open chat → the user's own unlock (the surface; MainActivity stays unlock-only)
 *     → write the ORIGINAL utterance and the ALREADY-PRODUCED result as a new conversation
 *       (same writer as the assistant overlay's Open chat), with its provenance
 *     → a provider request still pending moves to that conversation — the SAME request, by
 *       the same ownership transfer the overlay uses, so it still dispatches at most once
 *     → the app opens that conversation when it comes up
 *
 * Nothing here generates or executes. The model is not asked to reconstruct its answer, and a
 * timer that was set is not set again: the conversation receives what the lock screen already
 * produced, with the timestamps of when it was produced.
 *
 * The conversation to open is handed to the app in memory (this module): the headless lock
 * task and MainActivity share one JS runtime. Nothing outside the process can set it.
 */

import { persistAssistSessionMessages } from "../store/assist-session";
import type { GenerationMetadata } from "../llm/generation-metadata";
import type { MessageProducer } from "../orchestrator/message-producer";
import type { LockScreenTurnOrigin } from "./provenance";

/** A finished lock-screen turn, as Open chat writes it. */
export interface LockedTurnRecord {
  readonly prompt: string;
  /** The full visible result — never the redacted status line. */
  readonly response: string;
  /** The model run behind the result, exactly as the orchestrator reported it. */
  readonly generation?: GenerationMetadata;
  /** What handled the turn, as the orchestrator froze it (./message-producer). */
  readonly producer?: MessageProducer;
  readonly origin: Omit<LockScreenTurnOrigin, "continuedAt">;
}

export interface WrittenContinuation {
  readonly conversationId: string;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
}

/** Writes the turn as a new two-message conversation. Null when it could not be written. */
export async function writeLockedTurn(record: LockedTurnRecord, now: number): Promise<WrittenContinuation | null> {
  return persistAssistSessionMessages(
    { sessionId: record.origin.invocationId, prompt: record.prompt, response: record.response,
      kind: record.origin.producer.kind === "model" ? "model" : "deterministic", complete: true, persistedChatId: null },
    {
      promptAt: record.origin.invokedAt,
      responseAt: record.origin.completedAt,
      ...(record.generation ? { generation: record.generation } : {}),
      // The receipt of an action stays in the turn origin only: a lock-screen turn writes no
      // replayable tool payload into history (see the continuation tests).
      ...(record.producer ? { producer: record.producer } : {}),
      turnOrigin: { ...record.origin, continuedAt: now },
    },
  );
}

let toOpen: string | null = null;

/** The conversation the app should show when it next comes up (set by Open chat). */
export function requestConversationOpen(conversationId: string): void {
  toOpen = conversationId;
}

/** Taken once: the app shows it, and a later ordinary launch shows whatever it would anyway. */
export function takeConversationOpenRequest(): string | null {
  const id = toOpen;
  toOpen = null;
  return id;
}

/** The chat store calls the app makes to show a conversation. */
export interface ConversationSelector {
  loadConversation(conversationId: string, overrideModel: null): Promise<unknown>;
  ensureModelLoaded(): Promise<unknown>;
}

/** The app's navigator, injected so this module never imports one. "/" is the chat screen. */
export interface ChatSurfaceNavigation {
  /** Something is in front of the chat: a pushed screen, or another tab. */
  canDismiss(): boolean;
  dismissTo(href: "/"): void;
}

/**
 * Shows the conversation Open chat asked for, if any. Selecting it is not enough: the app may
 * have been left on Settings (or any screen pushed above the chat) before the lock-screen
 * invocation, and the conversation would then be selected underneath it. So the screens above
 * the chat are popped (and the chat's tab selected). Nothing is written, run or dispatched here.
 */
export function openRequestedConversation(
  chat: ConversationSelector,
  nav: ChatSurfaceNavigation | null,
): string | null {
  const id = takeConversationOpenRequest();
  if (!id) return null;
  chat.loadConversation(id, null).catch(() => {});
  chat.ensureModelLoaded().catch(() => {});
  try {
    // Null when the navigator is not mounted: the caller asks for the chat as it starts.
    if (nav?.canDismiss()) nav.dismissTo("/");
  } catch {
    // Navigator not ready; the conversation is still selected.
  }
  return id;
}
