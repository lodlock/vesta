/**
 * The promise-shaped gate the stall-recovery prompt answers.
 *
 * Its own store, not a field on `chat-store`, for the structural reason
 * `fallback-consent-store` is its own store: the question is asked from INSIDE
 * a generation, which the orchestrator drives, and the orchestrator cannot
 * import `chat-store` because `chat-store` imports the orchestrator. A
 * separate store is the acyclic way to let a screen answer a question the
 * request pipeline is waiting on.
 *
 * Shape: `request()` parks a prompt and returns a promise; the dialog calls
 * `respond(choice)` and the promise settles with a {@link
 * StallRecoveryResponse} carrying the prompt's own identity. Everything else
 * about it is a refusal:
 *
 *   - **one winner per prompt instance.** The resolver is dropped the instant
 *     it is used, so a second tap — a double-tap, a stale render, a Stop
 *     landing at the same moment — resolves nothing.
 *   - **a second request while one is pending resolves `stop`.** Two
 *     simultaneous stalled generations cannot exist: the engine has one owner
 *     and one in-flight generation. If it ever happens, stopping the newcomer
 *     is the safe answer rather than queueing a dialog nobody is waiting for.
 *   - **dismissing resolves NOTHING.** Android's back gesture and leaving the
 *     screen both leave the prompt parked, which is the opposite of what the
 *     consent dialog does — and deliberately so. A consent decline costs a
 *     fallback the user can ask for again; a stall decision is about a native
 *     call that is still in flight, and silently reading "back" as any of the
 *     four answers would either abandon a working prefill or tear down a
 *     runtime nobody asked to release. The prompt is still there when they
 *     come back. See {@link useStallRecoveryStore.pending}.
 *   - **`stop()` is the one external resolution**, for the chat's Stop button:
 *     a Stop pressed while the prompt is open means option A, in so many
 *     words, so it is honoured as that and recorded as that.
 *   - nothing here cancels, loads, releases or generates. It holds a prompt
 *     and a resolver.
 */

import { create } from "zustand";
import {
  stallRecoveryResponse,
  type StallRecoveryChoice,
  type StallRecoveryPrompt,
  type StallRecoveryResponse,
} from "../llm/stall-recovery";

interface StallRecoveryState {
  /**
   * The prompt on screen, or null.
   *
   * It survives navigation: the screen renders it when
   * `stallRecoveryVisibleIn` says this conversation owns it, and unmounting
   * that screen does not clear it. A turn's recovery decision belongs to the
   * turn, not to whichever route happens to be mounted.
   */
  pending: StallRecoveryPrompt | null;
  /** Park a prompt and wait. Resolves `stop` immediately if one is pending. */
  request: (prompt: StallRecoveryPrompt) => Promise<StallRecoveryResponse>;
  /**
   * The dialog's four buttons.
   *
   * `promptId` is the instance the tap was aimed at, read off the prompt the
   * dialog drew. A tap for an instance that is no longer pending is dropped
   * AND leaves the pending prompt alone: it still has somebody waiting on it,
   * and clearing it here would park that turn forever.
   */
  respond: (choice: StallRecoveryChoice, promptId: string) => void;
  /** The chat Stop button, which means option A. Resolves whatever is pending. */
  stop: () => void;
}

export const useStallRecoveryStore = create<StallRecoveryState>((set, get) => {
  // Held outside the store's state for the same reason the consent store's is:
  // a function in zustand state would be compared by identity on every render,
  // and this one is not UI.
  //
  // It carries the prompt it belongs to, so a resolver that outlives its
  // prompt — a run that terminalized on its own, a prompt replaced by a later
  // interval — can never settle the next one. The executor checks the same
  // identity again on the value it receives (`stallRecoveryResponseMatches`),
  // so the rule holds even if this store is replaced.
  let settle: { prompt: StallRecoveryPrompt; done: (r: StallRecoveryResponse) => void } | null =
    null;

  return {
    pending: null,

    request: (prompt) => {
      if (get().pending) {
        return Promise.resolve(stallRecoveryResponse(prompt, "stop"));
      }
      return new Promise<StallRecoveryResponse>((resolvePromise) => {
        settle = { prompt, done: resolvePromise };
        set({ pending: prompt });
      });
    },

    respond: (choice, promptId) => {
      const open = settle;
      if (!open || open.prompt.promptId !== promptId) return;
      settle = null;
      set({ pending: null });
      open.done(stallRecoveryResponse(open.prompt, choice));
    },

    stop: () => {
      const open = settle;
      if (!open) return;
      get().respond("stop", open.prompt.promptId);
    },
  };
});

/**
 * Ask the user, or stop because there is nobody to ask.
 *
 * `interactive` is the caller's statement about its own surface, not a guess:
 * the chat screen renders the dialog, the spoken assist surface does not, and
 * a promise parked for a dialog that will never be drawn would park the turn
 * forever. `stop` is the only honest answer for a surface that cannot ask —
 * and it is exactly the behaviour the threshold had before it became a
 * question, so a non-interactive surface is unchanged by this feature.
 */
export function requestStallRecovery(
  prompt: StallRecoveryPrompt,
  interactive: boolean,
): Promise<StallRecoveryResponse> {
  if (!interactive) return Promise.resolve(stallRecoveryResponse(prompt, "stop"));
  return useStallRecoveryStore.getState().request(prompt);
}
