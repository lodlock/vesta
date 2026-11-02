// Store-only tests have no AssistOverlay mounted. The overlay is what reports that a completed
// result card has been drawn (`resultPresented`), and the result countdown starts only from
// that report — so a store test that expects a result to auto-dismiss plays the overlay's part.

import { useAssistStore, type AssistPhase } from "../assist-store";

/** The configured default post-speech window (`lib/assist/result-dismiss`), in ms. */
export const DEFAULT_RESULT_WINDOW_MS = 10_000;

const isResult = (phase: AssistPhase) => phase === "done" || phase === "answer";

/**
 * Reports every completed result card (an action's or a model's answer) as presented the
 * moment the store reaches it, as the overlay's effect does after its commit. Returns the
 * unsubscribe.
 */
export function presentResultCards(): () => void {
  return useAssistStore.subscribe((s, prev) => {
    if (
      isResult(s.phase) &&
      (prev.phase !== s.phase || prev.sessionId !== s.sessionId)
    ) {
      s.resultPresented(s.sessionId);
    }
  });
}
