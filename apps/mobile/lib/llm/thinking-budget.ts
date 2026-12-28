// How much of an answer's room the model may spend on thinking, so that an answer always comes.
//
// A chat has a choice of its own, then the one for all chats, then the model's. Without any, the
// model's own default stands, but not without end: measured on a phone, a model thought for
// 2,084 tokens in nine minutes, reached the limit and answered nothing.

/** `on` has no limit at all: the thinking may use the whole context and leave no answer. */
export type ThinkingChoice = "on" | "off" | number;

export const DEFAULT_THINKING_LIMIT = 2048;
export const THINKING_LIMITS = [512, 1024, 2048, 4096, 8192] as const;
/** Below this, thinking about a task with many rules is mostly ended early. */
export const ROOMY_THINKING = 2048;
/** Longer than any context there is. The user may choose every limit below it. */
const MAX_LIMIT = 10_000_000;

/** Kept free for the answer, or half of the room where there is less than twice as much. */
export const ANSWER_SHARE = 2048;

export function isThinkingChoice(value: unknown): value is ThinkingChoice {
  return value === "on" || value === "off" ||
    (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_LIMIT);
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
export function planThinking(input: { answer: number; room: number; limit: number; reasons: boolean }): ThinkingPlan {
  const room = Math.max(2, Math.floor(input.room));
  const total = Math.min(room, input.reasons ? input.answer + input.limit : input.answer);
  const share = Math.min(ANSWER_SHARE, input.answer, Math.floor(total / 2));
  const thinking = Math.max(0, Math.min(input.limit, total - share));
  return { maxTokens: input.reasons ? Math.min(total, input.answer + thinking) : total, thinking };
}

/** A limit typed by the user, or null for anything that is none. */
export function parseThinkingLimit(text: string): number | null {
  const value = /^[\d.,\s]+$/.test(text) ? Number(text.replace(/\D/g, "")) : NaN;
  return isThinkingChoice(value) ? value : null;
}

/** Tokens beyond the limit for the sentence being written. After them the engine cuts. */
export const SENTENCE_ROOM = 64;

/**
 * Said in the model's voice before the thinking is closed. Without it, a model that was cut off
 * goes on thinking in its answer (docs/CONTEXT-AND-THINKING.md has the measurement).
 */
export const CLOSING_THOUGHT = "The limit for thinking is reached. I write the final answer now, without further checks.";

const SENTENCE_END = /[.!?:]["')*\]]*\s|\n/g;

/**
 * Where thoughts that reached their limit are cut: at the end of the first sentence or line written
 * after `from`. Null: none has ended yet.
 */
export function thoughtEnd(text: string, from: number): number | null {
  // One character back: the end may show only with the space that the next word begins with.
  for (const m of text.slice(Math.max(0, from - 1)).matchAll(SENTENCE_END)) {
    const end = Math.max(0, from - 1) + m.index + m[0].length;
    if (end > from) return end;
  }
  return null;
}

/**
 * The prompt for the answer after thoughts that were ended early, or null for a template that
 * writes thinking in another way. The engine then ends it alone.
 */
export function promptAfterThinking(rendered: string | null, thoughts: string): string | null {
  const open = rendered && (/<think>\s*$/.test(rendered) ? rendered
    : /<\|im_start\|>assistant\s*$/.test(rendered) ? `${rendered}<think>\n` : null);
  return open && `${open}${thoughts.trimEnd()}\n\n${CLOSING_THOUGHT}\n</think>\n\n`;
}

/** The limit for another try after thinking that was ended early. Null: there is no larger one. */
export function moreThinking(asked: number | null): number | null {
  return asked === null ? null : THINKING_LIMITS.find((n) => n >= ROOMY_THINKING && n > asked) ?? null;
}

/** The engines that can end the thinking and go on to the answer. */
export function endsThinking(lane: string | null): boolean {
  return lane === "bigmoe";
}
