// The moment a conversation stops being the model's current one.
//
// Two things happen here, and only one of them is load-bearing for
// correctness.
//
// The RESET is not: the QAIRT backend already resets whenever a generation
// arrives for a conversation other than the one its KV holds, so a boundary
// that never fires is still correct. Doing it here just moves the cost off the
// user's first message in the new conversation.
//
// The DRAIN is the point. Queued memory extractions have to run in a session
// whose state is about to be discarded, because the pass appends to whatever
// the runtime currently holds. Anywhere else, its prompt and its "[]" reply
// end up inside a live conversation's KV — which is what made an ordinary
// short message fail as "input prompt too long".
//
// Ordering is therefore fixed: drain first, reset second. Reversed, the drain
// would dirty a session nobody is about to clean.

import { drainPendingExtractions } from "./memory-manager";
import { resetConversationSession } from "../llm/llm-engine";

let running = false;

/**
 * Run the queued extractions, then drop the runtime's conversation state.
 *
 * Safe to call when nothing is loaded and safe to call concurrently — the
 * second caller returns immediately rather than queueing a second pass behind
 * the first, because both want the same end state and neither needs to wait.
 *
 * Never throws: every caller is a navigation action, and a background nicety
 * must not break one.
 */
export async function runSessionBoundary(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await drainPendingExtractions();
  } catch (err) {
    console.warn("[SessionBoundary] Extraction drain failed:", err);
  } finally {
    try {
      await resetConversationSession();
    } catch (err) {
      console.warn("[SessionBoundary] Session reset failed:", err);
    }
    running = false;
  }
}
