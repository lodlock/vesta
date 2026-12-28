// Whether a model goes on thinking in its answer, and whether a message asks for a lot of thinking.

/** Talk to oneself at the start of a sentence or line. Speech in a story stands in quotes and does not count. */
const SELF_TALK = new RegExp(
  "(?:^|[.!?:)]\\s+|\\n[\\s*>-]*)(?:but |so |okay,? |ok,? |no,? |hmm,? )*(?:" + [
    "wait\\b", "hmm\\b", "let me (?:check|count|try|see|re|fix|think)", "let['’]s (?:check|count|try|see|use|re|fix|go with|say|make)",
    "actually,", "alternatively,", "that(?:['’]s| is) \\d+ (?:words|syllables)", "i (?:need|have) to (?:check|count|make sure|avoid)",
    "we (?:need|have) to", "the user (?:wants|asks|asked|said)",
    "aspetta\\b", "vediamo\\b", "controlliamo\\b", "l['’]utente (?:vuole|chiede)", "devo (?:controllare|verificare|contare)",
  ].join("|") + ")", "gi");

const ENOUGH = 4;

/** Once or twice is a way of speaking; this often it is thinking. */
export function thinksAloud(answer: string): boolean {
  let n = 0;
  for (const _ of answer.matchAll(SELF_TALK)) if (++n >= ENOUGH) return true;
  return false;
}

/** From this length a message usually has many conditions; about 300 tokens. */
const LONG_TASK = 1200;
const MANY_RULES = 6;

export function needsMuchThinking(message: string): boolean {
  return message.length >= LONG_TASK || (message.match(/^\s*(?:[-*•]|\d+[.)])\s+\S/gm)?.length ?? 0) >= MANY_RULES;
}
