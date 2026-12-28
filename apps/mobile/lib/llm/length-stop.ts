// Why an answer was cut off, in words, and what helps.

import { ENGINE_ENDED } from "./run-record";
import { isLengthStop } from "./output-limit";
import type { GenerationMetadata } from "./generation-metadata";
import { moreThinking } from "./thinking-budget";

export type LengthCause = "thinking" | "context" | "answer-limit" | "unknown" | "engine-ended" | "app-ended";
export type LengthAction = "continue" | "without-thinking" | "larger-context" | "final-version" | "more-thinking" | "again";

export interface LengthStop {
  cause: LengthCause;
  notice: string;
  actions: LengthAction[];
}

/** What helps when the model went on thinking in its answer. */
export function afterThinkingAloud(meta: GenerationMetadata): LengthAction[] {
  const thought = meta.outputLimit?.thought;
  const early = thought && (thought.end === "limit" || thought.end === "engine");
  return early && moreThinking(thought.asked) !== null ? ["final-version", "more-thinking"] : ["final-version"];
}

/** For an answer that the end of the app cut off (`Message.unfinished`). */
export function unfinishedStop(reason: string, language: "en" | "it", hasAnswer: boolean): LengthStop {
  const say = (en: string, it: string) => (language === "it" ? it : en);
  const why = reason === "low_memory"
    ? say("Android closed LODNARB because memory was low", "Android ha chiuso LODNARB perché la memoria era scarsa")
    : reason === "stopped_for_memory"
      ? say("LODNARB stopped because memory was low", "LODNARB si è fermato perché la memoria era scarsa")
    : say("LODNARB was closed while it was being written", "LODNARB è stato chiuso mentre veniva scritta");
  return {
    cause: "app-ended",
    notice: `${hasAnswer ? say("Not finished", "Non finita") : say("No answer yet", "Ancora nessuna risposta")} · ${why}`,
    actions: [hasAnswer ? "continue" : "again"],
  };
}

/** `hasAnswer`: there is text besides the thinking. Null when the answer ended by itself. */
export function lengthStop(meta: GenerationMetadata, language: "en" | "it", hasAnswer: boolean): LengthStop | null {
  if (meta.remote) return null;
  const say = (en: string, it: string) => (language === "it" ? it : en);
  const cut = say("Cut off", "Troncata");
  if (meta.stopReason?.startsWith(ENGINE_ENDED)) {
    // The runtime's process vanished: not a length, but an unfinished answer all the same.
    return { cause: "engine-ended", notice: `${cut} · ${meta.stopReason.slice(ENGINE_ENDED.length)}`, actions: ["continue"] };
  }
  if (!isLengthStop(meta.stopReason)) return null;
  const limit = meta.outputLimit;
  const reached = !!limit && meta.generatedTokens !== undefined && meta.generatedTokens >= limit.effective;
  const full = reached && limit.clampedBy !== undefined;
  if (!hasAnswer) {
    return {
      cause: "thinking",
      notice: say("No answer · thinking used all the room", "Nessuna risposta · il ragionamento ha usato tutto lo spazio"),
      actions: full ? ["without-thinking", "larger-context"] : ["without-thinking"],
    };
  }
  if (full) {
    const size = limit.contextCapacity ?? limit.effective;
    return {
      cause: "context",
      notice: `${cut} · ${say(`the context of ${size} tokens is full`, `il contesto di ${size} token è pieno`)}`,
      actions: ["continue", "larger-context"],
    };
  }
  if (reached) {
    return {
      cause: "answer-limit",
      notice: `${cut} · ${say(`reached the ${limit.effective}-token output limit`, `raggiunto il limite di ${limit.effective} token di output`)}`,
      actions: ["continue"],
    };
  }
  return {
    cause: "unknown",
    notice: `${cut} · ${say("reached a generation length limit", "raggiunto un limite di lunghezza della generazione")}`,
    actions: ["continue"],
  };
}
