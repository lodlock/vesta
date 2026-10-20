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
import type { FallbackConsentAnswer, FallbackConsentProposal } from "../llm/fallback-executor";

/** What a tap answers: a plain decline/approve, or a named choice. */
export type FallbackConsentResolution = boolean | FallbackConsentAnswer;

interface FallbackConsentState {
  /** The proposal on screen, or null. */
  pending: FallbackConsentProposal | null;
  /** Park a proposal and wait for the user. Resolves false if one is pending. */
  request: (proposal: FallbackConsentProposal) => Promise<FallbackConsentResolution>;
  /**
   * The dialog's two buttons.
   *
   * `runId` is the proposal the tap was aimed at, which the dialog reads off
   * the proposal it drew. Omitted by `cancel()`, which means "whatever is
   * pending" by definition.
   */
  resolve: (granted: FallbackConsentResolution, runId?: string) => void;
  /** Decline whatever is pending, unconditionally. Tests and teardown only. */
  cancel: () => void;
  /**
   * The chat Stop button: declines the pending confirmation ONLY when it
   * belongs to the conversation the Stop was pressed in. A Stop in another
   * thread cannot answer a question that thread was never shown — the rule
   * `stall-recovery-store.stop` applies, for the same reason (`docs/BUGS.md` #71).
   */
  stop: (scope: { conversationId: string | null }) => void;
}

/**
 * Whether the pending confirmation is drawn in `conversationId`.
 *
 * Only in the conversation whose turn asked: a granted choice becomes THAT
 * conversation's thread model, so drawing the question over another thread —
 * whose screen it would appear to be about — would record a durable choice
 * for a conversation the user was not looking at. Null on either side is "not
 * this conversation", never a wildcard, exactly as `stallRecoveryVisibleIn`.
 * Navigating away resolves nothing: the proposal stays pending and is drawn
 * again on return.
 */
export function fallbackConsentVisibleIn(
  proposal: FallbackConsentProposal | null,
  conversationId: string | null,
): boolean {
  if (!proposal || proposal.conversationId === null || conversationId === null) return false;
  return proposal.conversationId === conversationId;
}

export const useFallbackConsentStore = create<FallbackConsentState>((set, get) => {
  // Held outside the store's state: a function in zustand state would be
  // compared by identity on every render, and this one is not UI.
  //
  // It carries the run it belongs to for the same reason
  // `assist-store.persistInFlight` carries its session id: a resolver handed
  // to the WRONG run is how one turn's tap answers another turn's question.
  // The dialog is drawn from `pending.runId`, so a tap can only ever mean the
  // proposal on screen — but a late `resolve` arriving after the run was
  // cancelled, declined or superseded has no run to answer, and settling the
  // next one with it would be an approval nobody gave.
  let settle: { runId: string; done: (granted: FallbackConsentResolution) => void } | null = null;

  return {
    pending: null,

    request: (proposal) => {
      if (get().pending) return Promise.resolve(false);
      return new Promise<FallbackConsentResolution>((resolvePromise) => {
        settle = { runId: proposal.runId, done: resolvePromise };
        set({ pending: proposal });
      });
    },

    resolve: (granted, runId) => {
      const done = settle;
      // A tap for a run that is no longer the pending one is dropped, and the
      // pending proposal is left exactly as it is: it still has somebody
      // waiting on it, and clearing it here would hang that turn forever.
      if (runId !== undefined && done !== null && done.runId !== runId) return;
      settle = null;
      set({ pending: null });
      done?.done(granted);
    },

    cancel: () => {
      if (!get().pending) return;
      get().resolve(false);
    },

    stop: ({ conversationId }) => {
      const pending = get().pending;
      if (!fallbackConsentVisibleIn(pending, conversationId)) return;
      get().resolve(false, pending!.runId);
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
): Promise<FallbackConsentResolution> {
  if (!interactive) return Promise.resolve(false);
  return useFallbackConsentStore.getState().request(proposal);
}
