// A spoken answer that reached its length limit (brief 015): it ends at a sentence, and the rest
// is written in the chat, after a countdown the user can cancel or switch off.

import { getConfig, setConfig } from "../storage/database";
import { isLengthStop } from "../llm/output-limit";
import type { GenerationMetadata } from "../llm/generation-metadata";
import type { Language } from "../orchestrator/types";

export const MOVE_TO_CHAT_KEY = "assist_long_answer_move_seconds";
/** 0 is off: the answer stays on the card until the user opens the chat. */
export const MOVE_TO_CHAT_CHOICES = [0, 5, 10, 15, 30] as const;
export const DEFAULT_MOVE_TO_CHAT_SECONDS = 10;

export function parseMoveToChatSeconds(raw: string | null | undefined): number {
  const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return (MOVE_TO_CHAT_CHOICES as readonly number[]).includes(n) ? n : DEFAULT_MOVE_TO_CHAT_SECONDS;
}

export async function loadMoveToChatSeconds(): Promise<number> {
  try {
    return parseMoveToChatSeconds(await getConfig(MOVE_TO_CHAT_KEY));
  } catch {
    return DEFAULT_MOVE_TO_CHAT_SECONDS;
  }
}

export async function saveMoveToChatSeconds(seconds: number): Promise<void> {
  if (!(MOVE_TO_CHAT_CHOICES as readonly number[]).includes(seconds)) throw new Error(`Unsupported countdown: ${seconds}s`);
  await setConfig(MOVE_TO_CHAT_KEY, String(seconds));
}

export function wasCutOff(generation: GenerationMetadata | undefined): boolean {
  return !!generation && !generation.remote && isLengthStop(generation.stopReason);
}

/**
 * A cut-off text up to its last full sentence. Kept whole when that would drop more than half of
 * it (a list, a poem): losing that much is worse than an open end.
 */
export function endAtSentence(text: string): string {
  let end = 0;
  for (const m of text.matchAll(/[.!?…]+["'”’»)\]*_]*(?=\s|$)/g)) end = m.index + m[0].length;
  return end * 2 >= text.length ? text.slice(0, end) : `${text.trimEnd()}…`;
}

/** The same after an answer that was partly thinking. */
export const FINAL_VERSION_PROMPT: Record<Language, string> = {
  en: "Write only the final version now, complete, without notes, checks or explanations.",
  it: "Scrivi ora solo la versione finale, completa, senza note, controlli o spiegazioni.",
};

/** What is sent to the model to go on. It is an ordinary, visible message of the user. */
export const CONTINUE_PROMPT: Record<Language, string> = {
  en: "Continue exactly where you stopped.",
  it: "Continua esattamente da dove ti sei fermato.",
};
