// What the last chat prompt was made of, in tokens. Sizes only, never a word of the text.

export interface PromptPart {
  id: string;
  tokens: number;
}

export interface PromptParts {
  parts: PromptPart[];
  /** What the engine counted. Undefined: it said nothing, and the parts are estimates alone. */
  total?: number;
}

let last: PromptParts | null = null;

/**
 * Engines count only the whole prompt. So each part is estimated from its length, and the estimates
 * are scaled to the engine's number: the sum is right, a single part is about right.
 */
export function splitPrompt(texts: readonly { id: string; text: string }[], total?: number): PromptParts {
  const parts: PromptPart[] = [];
  for (const { id, text } of texts) {
    const tokens = Math.ceil(text.length / 3);
    const same = parts.find((p) => p.id === id);
    if (same) same.tokens += tokens;
    else parts.push({ id, tokens });
  }
  if (total === undefined) return { parts };
  const scale = total / Math.max(1, parts.reduce((n, p) => n + p.tokens, 0));
  return { parts: parts.map((p) => ({ id: p.id, tokens: Math.round(p.tokens * scale) })), total };
}

export function notePromptParts(texts: readonly { id: string; text: string }[], total?: number): PromptParts {
  last = splitPrompt(texts, total);
  return last;
}

export function lastPromptParts(): PromptParts | null {
  return last;
}
