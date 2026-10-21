// The scheduling question a thread chat conversation is waiting on.
//
// The parser's clarification ("What time should I set it for?") is a fact
// about one conversation: an answer typed in another thread must never
// complete it (docs/BUGS.md #76). The assistant surface already keeps its own
// in `assist-store.clarifying`; thread chat used to throw this away, so the
// only way "Set an alarm" → "7am" could work there was for the model to read
// the transcript — which is where a model's own refused set_alarm also lives.
//
// PROCESS-LOCAL, keyed by conversation id, never persisted. The question is
// worth holding exactly as long as it is the thing on screen: a restart ends
// it, as it ends the assist surface's, and the resumed utterance's relative
// words ("tomorrow") would otherwise resolve against a different day than the
// one they were said on. Nothing here is a migration.
//
// ONE TURN. Every chat turn in the conversation TAKES the pending question
// before anything else reads the utterance: an answer completes it (or the
// parser asks again, and a new one is held), and anything else — a question,
// "never mind", a change of subject — leaves nothing behind. A question that
// was not answered by the very next message is not answered by a later one.

import type { SchedulingClarification } from "../scheduling/parse";

/** A clarification, and the conversation and user turn it came from. */
export interface PendingClarification extends SchedulingClarification {
  conversationId: string;
  /** The user message whose request the parser recognized. */
  userMessageId: string | null;
}

// Bounded: an abandoned thread's question is dropped long before it matters.
const MAX_HELD = 64;
const held = new Map<string, PendingClarification>();

/** Remembers the question `conversationId` is now waiting on. */
export function holdClarification(
  conversationId: string,
  clarification: SchedulingClarification,
  userMessageId: string | null,
): void {
  if (!conversationId) return;
  held.delete(conversationId);
  held.set(conversationId, { ...clarification, conversationId, userMessageId });
  while (held.size > MAX_HELD) held.delete(held.keys().next().value as string);
}

/** Removes and returns the question `conversationId` is waiting on, if any. */
export function takeClarification(conversationId: string): PendingClarification | null {
  if (!conversationId) return null;
  const pending = held.get(conversationId) ?? null;
  held.delete(conversationId);
  return pending;
}

/** The question `conversationId` is waiting on, without consuming it. */
export function peekClarification(conversationId: string): PendingClarification | null {
  return held.get(conversationId) ?? null;
}

/** Drops whatever `conversationId` was waiting on (the conversation is gone). */
export function forgetClarification(conversationId: string): void {
  held.delete(conversationId);
}

/** Tests only. */
export function resetPendingClarifications(): void {
  held.clear();
}
