// The moment a conversation stops being the model's current one.
//
// Two things happen here.
//
// The DRAIN is the reason this function exists. Queued memory extractions have
// to run in a session whose state is about to be discarded, because the pass
// appends to whatever the runtime currently holds. Anywhere else, its prompt
// and its "[]" reply end up inside a live conversation's KV — which is what
// made an ordinary short message fail as "input prompt too long".
//
// Ordering is therefore fixed: drain first, reset second. Reversed, the drain
// would dirty a session nobody is about to clean.
//
// The RESET used to be described here as not load-bearing, on the grounds that
// a stateful backend resets itself when a generation arrives for a different
// conversation. That reasoning held for QAIRT and was FALSE for the GenieX
// llama.cpp lane, which read no `conversationId` and defined no
// `resetSession` — so neither half fired, the extraction pass stayed in the
// shared native KV, and the model went on answering ordinary messages with the
// extraction prompt's JSON array. Both halves are now real: the lanes share one
// scope (`lib/llm/backends/geniex-session-scope.ts`) and the reset reports what
// it actually did. A backend that cannot reset is logged as a defect rather
// than resolving as if it had.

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
      const outcome = await resetConversationSession();
      // A stateful lane that cannot reset leaves the drain's prompt in the KV,
      // which is the whole failure this boundary exists to prevent. It is a
      // backend defect, so it is named loudly rather than swallowed as a
      // successful no-op — the previous `Promise<void>` could not tell anyone.
      if (!outcome.reset && outcome.reason === "unsupported-by-backend") {
        console.error(
          `[SessionBoundary] ${outcome.backend} retains conversation state but ` +
            "declares no resetSession(); the extraction pass has been left in its KV.",
        );
      }
    } catch (err) {
      console.warn("[SessionBoundary] Session reset failed:", err);
    }
    running = false;
  }
}
