// Before a GPU mode counts as working, it has to agree with the CPU: both name the next word at the
// same places of one fixed text. The result is kept for this phone, its system version, this app
// version and this file, and is asked for again when one of them changes.

import type { LlamaCompute } from "./llama-compute";

/** Read at once at the start, so that the check covers reading in a block as well. */
const OPENING_WORDS = 60;
export const CHECK_PLACES = 40;
/** So many must agree. Two correct processors differ now and then where two words are equally likely. */
export const CHECK_NEEDED = 34;

const TEXT =
  "The lighthouse stood at the end of a long pier made of grey stone. Every evening the keeper climbed " +
  "the narrow stairs, cleaned the glass and lit the lamp. When the weather was clear, the light could be " +
  "seen from the villages on the other side of the bay. In winter the storms came from the north, and the " +
  "waves were so high that they reached the windows of the lower rooms. The keeper wrote the time, the wind " +
  "and the height of the water into a book. Once a week a small boat brought bread, letters and oil for the " +
  "lamp. The keeper paid for the bread, read the letters and carried the oil up to the top of the tower.";

export const CHECK_PROMPTS: readonly string[] = (() => {
  const words = TEXT.split(" ");
  return Array.from({ length: CHECK_PLACES }, (_, i) => words.slice(0, OPENING_WORDS + i).join(" "));
})();

export interface Checkable {
  completion(params: { prompt: string; n_predict: number; temperature: number; top_k: number; penalty_repeat: number }): Promise<{ text: string }>;
  clearCache(): Promise<unknown>;
}

/** The next word at every place. The memory of the conversation is empty again afterwards. */
export async function nextWords(context: Checkable): Promise<string[]> {
  const out: string[] = [];
  for (const prompt of CHECK_PROMPTS) {
    out.push((await context.completion({ prompt, n_predict: 1, temperature: 0, top_k: 1, penalty_repeat: 1 })).text);
  }
  await context.clearCache();
  return out;
}

export function agreement(a: readonly string[], b: readonly string[]): number {
  return a.filter((word, i) => word === b[i]).length;
}

export interface CheckResult {
  verdict: "passed" | "failed" | "ended";
  agreed: number;
  places: number;
  /** The user chose the mode although the comparison failed. */
  accepted?: boolean;
  /** What it is valid for, see {@link CheckScope}. */
  scope: string;
  at: number;
}

export interface CheckScope {
  phone: string | null;
  /** Android's own build. A new graphics driver comes with it. */
  system: string | null;
  app: string;
  file: string;
}

export const scopeKey = (s: CheckScope): string => JSON.stringify([s.phone, s.system, s.app, s.file]);

export type Checks = Partial<Record<LlamaCompute, CheckResult>>;

export function parseChecks(raw: string | null): Checks {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Checks) : {};
  } catch {
    return {};
  }
}
