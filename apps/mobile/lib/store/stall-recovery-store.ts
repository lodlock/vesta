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
 *     landing at the same moment, an invalidation racing an answer — resolves
 *     nothing.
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
 *     come back. See {@link StallRecoveryState.pending}.
 *   - **`invalidate()` withdraws a question that has stopped applying.** The
 *     executor calls it when the generation underneath the prompt emits its
 *     first token, finishes or fails: the prompt is removed, its promise
 *     resolves with `null`, and a tap that was already on its way resolves
 *     nothing. This is the store's half of the atomic reconciliation; the
 *     executor's half is a second check on what it receives.
 *   - **`stop()` is the one external resolution**, for the chat's Stop button,
 *     and it is SCOPED: a Stop gesture may only answer the prompt drawn in the
 *     conversation it was pressed in. A Stop in another thread resolving a
 *     question the user never saw is `docs/BUGS.md` #71.
 *   - nothing here cancels, loads, releases or generates. It holds a prompt
 *     and a resolver.
 */

import { create } from "zustand";
import {
  stallRecoveryResponse,
  stallRecoveryVisibleIn,
  type StallRecoveryChoice,
  type StallRecoveryInvalidation,
  type StallRecoveryPrompt,
  type StallRecoveryResponse,
} from "../llm/stall-recovery";

/** What a parked prompt resolves with: an answer, or nothing at all. */
export type StallRecoveryOutcome = StallRecoveryResponse | null;

/**
 * Where a Stop gesture was made. Not a guess and not read from the store:
 * the screen says which thread it is drawing, exactly as it does for the
 * native half of the same gesture.
 */
export interface StallStopScope {
  conversationId: string | null;
}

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
  /**
   * Why the last prompt was withdrawn, when one was. Diagnostics only.
   *
   * Kept after `pending` goes back to null so a reader who looks a moment
   * later can tell "the user answered" from "the generation recovered and the
   * question was taken away".
   */
  lastInvalidation: { promptId: string; reason: StallRecoveryInvalidation; at: number } | null;
  /** Park a prompt and wait. Resolves `stop` immediately if one is pending. */
  request: (prompt: StallRecoveryPrompt) => Promise<StallRecoveryOutcome>;
  /**
   * The dialog's four buttons.
   *
   * `promptId` is the instance the tap was aimed at, read off the prompt the
   * dialog drew. A tap for an instance that is no longer pending is dropped
   * AND leaves the pending prompt alone: it still has somebody waiting on it,
   * and clearing it here would park that turn forever.
   */
  respond: (choice: StallRecoveryChoice, promptId: string) => void;
  /** Withdraw a prompt whose question no longer applies. Resolves `null`. */
  invalidate: (promptId: string, reason: StallRecoveryInvalidation) => void;
  /** The chat Stop button, which means option A — in its OWN conversation. */
  stop: (scope: StallStopScope) => void;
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
  let settle: { prompt: StallRecoveryPrompt; done: (r: StallRecoveryOutcome) => void } | null =
    null;

  /** Take the open resolver for this instance, or null. One winner, ever. */
  const claim = (promptId: string) => {
    const open = settle;
    if (!open || open.prompt.promptId !== promptId) return null;
    settle = null;
    set({ pending: null });
    return open;
  };

  return {
    pending: null,
    lastInvalidation: null,

    request: (prompt) => {
      if (get().pending) {
        return Promise.resolve(stallRecoveryResponse(prompt, "stop"));
      }
      return new Promise<StallRecoveryOutcome>((resolvePromise) => {
        settle = { prompt, done: resolvePromise };
        set({ pending: prompt });
      });
    },

    respond: (choice, promptId) => {
      const open = claim(promptId);
      if (!open) return;
      open.done(stallRecoveryResponse(open.prompt, choice));
    },

    invalidate: (promptId, reason) => {
      const open = claim(promptId);
      // Recorded whether or not a resolver was still there: the executor calls
      // this unconditionally when the generation recovers, and "there was
      // nothing left to withdraw" is the ordinary case (the user had already
      // answered, or no prompt was open at all).
      set({ lastInvalidation: { promptId, reason, at: Date.now() } });
      if (!open) return;
      // `null` and not a choice. Resolving with `stop` here would make a
      // recovered generation indistinguishable from a user who stopped it.
      open.done(null);
    },

    stop: ({ conversationId }) => {
      const open = settle;
      if (!open) return;
      // The same pure rule the dialog draws by. A Stop pressed in another
      // thread cannot answer this question — the user never saw it — and the
      // native half of the same gesture is refused by the engine's own
      // authority check for the same reason. The Stop button is only offered
      // in the thread that owns the turn (see `chat-store.stopGenerating`), so
      // this is the second guard rather than the first.
      if (!stallRecoveryVisibleIn(open.prompt, conversationId)) return;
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
): Promise<StallRecoveryOutcome> {
  if (!interactive) return Promise.resolve(stallRecoveryResponse(prompt, "stop"));
  return useStallRecoveryStore.getState().request(prompt);
}

/** Withdraw an open prompt whose generation is no longer silently in flight. */
export function closeStallRecovery(
  promptId: string,
  reason: StallRecoveryInvalidation,
): void {
  useStallRecoveryStore.getState().invalidate(promptId, reason);
}
