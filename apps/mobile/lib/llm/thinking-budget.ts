// How much of an answer's room the model may spend on thinking, so that an answer always comes.
//
// A chat has a choice of its own, then the one for all chats, then the model's. Without any, the
// model's own default stands, but not without end: measured on a phone, a model thought for
// 2,084 tokens in nine minutes, reached the limit and answered nothing.

/** `on` has no limit of its own; the share of the answer is kept all the same. */
export type ThinkingChoice = "on" | "off" | number;

export const DEFAULT_THINKING_LIMIT = 2048;
export const THINKING_LIMITS = [512, 1024, 2048, 4096, 8192] as const;
const MIN_LIMIT = 64;
const MAX_LIMIT = 131_072;

/** Kept free for the answer, or half of the room where there is less than twice as much. */
export const ANSWER_SHARE = 2048;

export function isThinkingChoice(value: unknown): value is ThinkingChoice {
  return value === "on" || value === "off" ||
    (typeof value === "number" && Number.isInteger(value) && value >= MIN_LIMIT && value <= MAX_LIMIT);
}

/** What the engine is told about thinking being on, and the limit. */
export function thinkingRequest(choice: ThinkingChoice | undefined): { enable?: boolean; limit: number | null } {
  if (choice === "off") return { enable: false, limit: null };
  if (choice === "on") return { enable: true, limit: null };
  if (choice === undefined) return { limit: DEFAULT_THINKING_LIMIT };
  return { enable: true, limit: choice };
}

export interface ThinkingPlan {
  /** Thinking and answer together. */
  maxTokens: number;
  /** Where the engine ends the thinking. */
  thinking: number;
}

/**
 * `answer` is the longest answer wanted, `room` what the context has left after the prompt.
 * `reasons`: this model has been seen thinking since it was loaded. Only then is the thinking
 * added on top: a model that does not think would use the addition for a longer answer than the
 * user allowed.
 */
export function planThinking(input: { answer: number; room: number; limit: number | null; reasons: boolean }): ThinkingPlan {
  const room = Math.max(2, Math.floor(input.room));
  const total = Math.min(room, input.reasons ? input.answer + (input.limit ?? room) : input.answer);
  const share = Math.min(ANSWER_SHARE, input.answer, Math.floor(total / 2));
  const thinking = Math.max(0, Math.min(input.limit ?? total, total - share));
  return { maxTokens: input.reasons ? Math.min(total, input.answer + thinking) : total, thinking };
}

/** The engines that can end the thinking and go on to the answer. */
export function endsThinking(lane: string | null): boolean {
  return lane === "bigmoe";
}
