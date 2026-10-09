/**
 * The promise-shaped gate the fallback consent dialog answers.
 *
 * It is its own store, not a field on `chat-store`, for one structural reason:
 * the question is asked from INSIDE a generation, which the orchestrator drives
 * — and the orchestrator cannot import `chat-store`, because `chat-store`
 * imports the orchestrator. A separate store is the acyclic way to let a
 * screen answer a question the request pipeline is waiting on.
 *
 * Shape: `request()` parks a proposal and returns a promise; the dialog calls
 * `resolve(true|false)` and the promise settles. Everything else about it is a
 * refusal:
 *
 *   - a second request while one is pending resolves FALSE immediately. Two
 *     simultaneous fallback decisions would mean two generations in flight,
 *     which the engine lock already prevents; if it ever happens, declining is
 *     the safe answer rather than queueing a dialog nobody is waiting for.
 *   - `cancel()` resolves FALSE, and the chat's Stop button calls it. A pending
 *     confirmation must stay cancellable, and a late tap on Try fallback
 *     cannot revive a run the executor has already latched as cancelled.
 *   - nothing here loads, releases or generates. It holds a proposal and a
 *     resolver.
 */

import { create } from "zustand";
import type { FallbackConsentProposal } from "../llm/fallback-executor";

interface FallbackConsentState {
  /** The proposal on screen, or null. */
  pending: FallbackConsentProposal | null;
  /** Park a proposal and wait for the user. Resolves false if one is pending. */
  request: (proposal: FallbackConsentProposal) => Promise<boolean>;
  /** The dialog's two buttons. */
  resolve: (granted: boolean) => void;
  /** Decline whatever is pending, for a Stop or a screen teardown. */
  cancel: () => void;
}

export const useFallbackConsentStore = create<FallbackConsentState>((set, get) => {
  // Held outside the store's state: a function in zustand state would be
  // compared by identity on every render, and this one is not UI.
  let settle: ((granted: boolean) => void) | null = null;

  return {
    pending: null,

    request: (proposal) => {
      if (get().pending) return Promise.resolve(false);
      return new Promise<boolean>((resolvePromise) => {
        settle = resolvePromise;
        set({ pending: proposal });
      });
    },

    resolve: (granted) => {
      const done = settle;
      settle = null;
      set({ pending: null });
      done?.(granted);
    },

    cancel: () => {
      if (!get().pending) return;
      get().resolve(false);
    },
  };
});

/**
 * Ask the user, or decline because there is nobody to ask.
 *
 * `interactive` is the caller's statement about its own surface, not a guess:
 * the chat screen renders the dialog, the spoken assist surface does not, and a
 * promise parked for a dialog that will never be drawn would hang the turn
 * forever. Declining is the only correct answer for a surface that cannot ask,
 * and the executor records it as a decline with that reason.
 */
export function requestFallbackConsent(
  proposal: FallbackConsentProposal,
  interactive: boolean,
): Promise<boolean> {
  if (!interactive) return Promise.resolve(false);
  return useFallbackConsentStore.getState().request(proposal);
}
