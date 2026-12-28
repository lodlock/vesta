// How much of the context a chat still has: for the counter at the message box, and for the
// question whether a long text fits. The one place for it.
//
// Fast enough for every key press: nothing is asked of the engine. The newest answer of the chat
// carries the engine's own count of its prompt; only what came after it is estimated, at three
// characters per token, which is rather too much than too little.

import { ANSWER_SHARE } from "../llm/thinking-budget";

/** Of a stored message, what is counted. */
export interface RoomMessage {
  role: string;
  content: string;
  generation?: { promptTokens?: number } | null;
}

export interface ContextRoom {
  /** The loaded model's context. */
  context: number;
  /** The instructions and the chat so far. */
  used: number;
  /** The text in the message box. */
  draft: number;
  /** Kept for the answer. */
  answer: number;
  /** What can still be added to the draft. Negative: so much is too much. */
  left: number;
  /** True when `used` starts from the engine's own count. */
  counted: boolean;
}

const PER_MESSAGE = 8;
export const roughTokens = (text: string): number => Math.ceil(text.length / 3);

export function contextRoom(input: {
  context: number;
  /** The chat in order, without the draft. */
  messages: readonly RoomMessage[];
  draft: string;
  /** The length in characters of the instructions, for a chat without a counted answer. */
  promptChars: number;
}): ContextRoom {
  const { context, messages, promptChars } = input;
  let at = messages.length - 1;
  while (at >= 0 && messages[at].generation?.promptTokens === undefined) at--;
  const counted = at >= 0;
  let used = counted ? messages[at].generation!.promptTokens! : Math.ceil(promptChars / 3) + PER_MESSAGE;
  for (const m of messages.slice(Math.max(0, at))) used += roughTokens(m.content) + PER_MESSAGE;
  const draft = input.draft ? roughTokens(input.draft) + PER_MESSAGE : 0;
  const answer = Math.min(ANSWER_SHARE, Math.floor(context / 4));
  return { context, used, draft, answer, left: context - used - draft - answer, counted };
}
