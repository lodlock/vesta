// How much more a message may hold, in tokens. The one calculation for it (brief 021): the context
// of the model, less the app's own prompt, the older messages and a share kept for the answer.

import { ANSWER_SHARE } from "../llm/thinking-budget";

/** A message shorter than this is never measured: no text of that length is a problem by itself. */
export const LONG_MESSAGE_CHARS = 1_500;

/** The same rough figure as everywhere in the app (lib/llm/context-budget.ts). It errs high. */
export const estimateTextTokens = (text: string): number => Math.ceil(text.length / 3);

/** Kept for the answer, thinking included. */
export function answerShare(capacity: number): number {
  return Math.min(ANSWER_SHARE, Math.floor(capacity / 4));
}

/** Below this an answer is not worth starting. */
const SMALLEST_ANSWER = 256;

export interface Room {
  /** Tokens still free with the older messages. Below 0: too long by that much. */
  left: number;
  /** The same without them. */
  leftAlone: number;
  /** Tokens of the message itself. */
  message: number;
  /** The message was counted by the model's own tokenizer and not estimated. */
  exact: boolean;
  /** Sending it all the same can work: the figure is an estimate, or only the answer gets shorter. */
  mayTry: boolean;
}

export function roomLeft(input: {
  capacity: number;
  /** The app's own prompt. */
  app: number;
  history: number;
  message: number;
  exact: boolean;
}): Room {
  const { capacity, app, history, message, exact } = input;
  const share = answerShare(capacity);
  const leftAlone = capacity - share - app - message;
  return { left: leftAlone - history, leftAlone, message, exact, mayTry: !exact || leftAlone + share >= SMALLEST_ANSWER };
}
