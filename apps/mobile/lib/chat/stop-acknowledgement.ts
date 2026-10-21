// What the chat says between a Stop being ACCEPTED and the turn actually ending.
//
// A Stop is latched the moment it is pressed (`llm-engine.stopGeneration`
// stamps the engine's stop flag with the turn it was aimed at), but the turn
// cannot always end at once. A model LOAD in particular cannot be interrupted:
// neither llama.rn's `initLlama` nor the GenieX `npuLoad` bridge takes an
// abort, and every teardown takes the same engine lock the load holds, so an
// unload issued now would only queue behind it. The turn ends when the load
// returns — the orchestrator and the fallback executor both re-check the stop
// before any generation — and nothing is generated.
//
// Build 1094 showed what happens when nothing says so: Stop was pressed about
// seven times because the first press looked ignored. So the first accepted
// press is acknowledged at once, the button stops inviting another, and the
// wording never claims the load itself stopped. Pure; the store owns the state.

import type { Language } from "../orchestrator/types";

/** A Stop the engine ACCEPTED for one chat turn (stamped with that turn). */
export interface StopRequest {
  conversationId: string;
  turnId: string;
  /** The turn's owner was `loading` when (or after) the Stop was accepted. */
  whileLoading: boolean;
}

/**
 * The line shown under the composer while an accepted Stop is outstanding, or
 * null when there is none for the conversation on screen.
 *
 * Scoped by construction: a request from another conversation's turn — or one
 * left over after its turn ended — is not shown, because the caller passes
 * `responding` (this conversation's turn is in flight) and the conversation.
 */
export function stopAcknowledgement(
  request: StopRequest | null,
  conversationId: string,
  responding: boolean,
  language: Language,
): string | null {
  if (!request || !responding || request.conversationId !== conversationId) return null;
  if (request.whileLoading) {
    return language === "it"
      ? "Interruzione… Il modello deve finire di caricarsi prima che il turno si fermi. Non verrà generato nulla."
      : "Stopping… The model has to finish loading before the turn can stop. Nothing will be generated.";
  }
  return language === "it" ? "Interruzione…" : "Stopping…";
}
