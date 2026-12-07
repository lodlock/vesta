// The spoken "open chat" command (owner decision D-A3).
//
// A NAVIGATION command, recognized only as a whole utterance: "open chat", "open it in the
// chat", "continue in chat", "apri la chat". It is checked before any deterministic layer so
// it can never be read as a clarification answer or glued onto a pending request, and it is
// never content: "open chat GPT and ask…" or "how do I open a chat" are not it. It authorizes
// nothing — it takes exactly the path the Open chat button takes.

import type { Language } from "../orchestrator/types";

const EN = new RegExp(
  "^(?:(?:please|ok|okay|hey)\\s+)?" +
    "(?:open|show|go\\s+to|take\\s+me\\s+to|continue\\s+in|move\\s+(?:this|it)\\s+to)\\s+" +
    "(?:(?:this|it)\\s+in\\s+)?(?:the\\s+|a\\s+)?(?:chat|conversation)" +
    "(?:\\s+(?:please|now))?$",
);
const EN_IN = /^(?:(?:please|ok|okay)\s+)?open\s+(?:this|it)\s+in\s+(?:the\s+|a\s+)?chat(?:\s+please)?$/;
const IT = new RegExp(
  "^(?:(?:per\\s+favore|ok)\\s+)?" +
    "(?:apri|mostra|vai\\s+(?:alla|nella)|continua\\s+(?:in|nella)|porta(?:mi)?\\s+(?:alla|nella))\\s*" +
    "(?:la\\s+|una\\s+)?(?:chat|conversazione)" +
    "(?:\\s+per\\s+favore)?$",
);

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.,!?;:"“”'’]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** True when the whole utterance is the explicit "open chat" command, in either language. */
export function isOpenChatCommand(text: string, _lang: Language): boolean {
  const t = normalize(text);
  if (!t || t.split(" ").length > 7) return false;
  // Both languages are accepted: the recognizer's language is not always the app's.
  return EN.test(t) || EN_IN.test(t) || IT.test(t);
}
