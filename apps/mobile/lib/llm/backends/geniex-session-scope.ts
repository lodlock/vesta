/**
 * Whose tokens are in the ONE native GenieX session.
 *
 * ## Why this is a module and not two sets of instance fields
 *
 * There is exactly one `LlmWrapper` in the process, and **both** GenieX lanes
 * drive it: `QnnBackend` and `GenieXLlamaCppBackend` each call the same
 * `npuGenerate` / `npuResetSession` bridge. Its chat template is incremental —
 * on any turn after the first it renders only the messages following the last
 * assistant one and trusts the session to already hold the rest, which is what
 * `npuResetSession`'s own doc comment means by "GenieX renders the full message
 * array again once `is_first_turn_` is back".
 *
 * So "what does the session currently hold?" is a property of one shared
 * resource, and it cannot be tracked per backend instance without the two
 * instances being able to disagree about it. They did: `QnnBackend` tracked a
 * conversation owner and reset on a mismatch, and `GenieXLlamaCppBackend`
 * tracked nothing at all — it read no `conversationId`, defined no
 * `resetSession`, and therefore appended every generation it was ever given
 * onto whatever the wrapper already held.
 *
 * ## The three reasons a reset is required
 *
 * 1. **Dirty.** The session may hold tokens no message array accounts for — a
 *    cancelled generation, or a failure part-way through a prefill. Vesta
 *    persists no assistant message for an interrupted turn, so the next array's
 *    last assistant is EARLIER than the KV's and the incremental render would
 *    re-send messages the cache already holds, silently duplicated at the wrong
 *    positions with no error anywhere.
 *
 * 2. **A different conversation.** Including `null`, which is a caller
 *    declaring the pass belongs to no conversation — what background memory
 *    extraction sends. That pass is a standalone prompt whose instruction is
 *    "reply with ONLY a valid JSON array"; appended to a live chat's KV and
 *    never cleared, it leaves the model conditioned to answer every later
 *    ordinary message in extraction JSON. `undefined` is a caller that never
 *    said, and is kept distinct from `null` on purpose.
 *
 * 3. **A different LANE.** This is the rule neither backend had, and it is the
 *    one a fallback needs: a one-hop fallback hands the live session from the
 *    QAIRT lane to the GenieX llama.cpp lane (or back) inside one conversation,
 *    with the same `conversationId` throughout. The wrapper still holds the
 *    other lane's tokens, rendered by the other lane's template, so continuing
 *    incrementally from them is exactly the state where the model answers from
 *    a history that is not the one it is being shown.
 *
 * ## What this module does not do
 *
 * It performs no reset and calls no native code — it answers whether one is
 * required and records what happened, so the decision is testable without a
 * bridge and so the backends keep ownership of their own teardown. A caller
 * that acts on `reset: true` must call {@link clearGenieXScope} after the
 * native reset actually succeeds, not before.
 */

import type { ModelBackendId } from "../../models/types";

/** The two lanes that drive the shared native GenieX session. */
export type GenieXLane = Extract<
  ModelBackendId,
  "qualcomm_npu" | "geniex_llama_cpp"
>;

/** What the session is holding, as far as this process knows. */
export interface GenieXScopeSnapshot {
  /**
   * The lane whose tokens are in the wrapper, or null when it holds nothing
   * this process put there.
   */
  lane: GenieXLane | null;
  /**
   * The conversation those tokens belong to: a string, or `null` for a pass
   * that declared it belongs to none. `undefined` means the session holds
   * nothing — distinct from `null`, which is a real owner.
   */
  conversationId: string | null | undefined;
  /** True when the session may hold tokens no message array accounts for. */
  dirty: boolean;
  /** Why it is dirty, for diagnostics. Null when it is not. */
  dirtyReason: string | null;
  /** Turns this lane has appended since the last reset or load. */
  turnsHeld: number;
}

/** The answer {@link genieXScopeDecision} gives, with the reason in words. */
export interface GenieXScopeDecision {
  reset: boolean;
  /** Always set, for both answers, because diagnostics prints both. */
  reason: string;
  /** Which of the three rules fired, or `reuse`. */
  rule: "dirty" | "conversation-changed" | "lane-changed" | "reuse" | "empty";
}

let lane: GenieXLane | null = null;
let conversationId: string | null | undefined = undefined;
let dirty = false;
let dirtyReason: string | null = null;
let turnsHeld = 0;

export function genieXScopeSnapshot(): GenieXScopeSnapshot {
  return { lane, conversationId, dirty, dirtyReason, turnsHeld };
}

/**
 * Must the session be reset before `requestedLane` generates for
 * `requestedConversationId`?
 *
 * Pure with respect to the module's state: asking does not change it. The
 * caller records the outcome with {@link noteGenieXScopeTurn} once the
 * generation is actually under way.
 */
export function genieXScopeDecision(
  requestedLane: GenieXLane,
  requestedConversationId: string | null | undefined,
): GenieXScopeDecision {
  if (dirty) {
    return {
      reset: true,
      rule: "dirty",
      reason:
        `The session may hold tokens no message array accounts for` +
        `${dirtyReason ? ` (${dirtyReason})` : ""}.`,
    };
  }
  // Nothing this process put there: the wrapper is on its first turn and will
  // render the whole array, which is the state a reset would produce anyway.
  if (conversationId === undefined && lane === null) {
    return { reset: false, rule: "empty", reason: "The session holds nothing yet." };
  }
  if (lane !== null && lane !== requestedLane) {
    return {
      reset: true,
      rule: "lane-changed",
      reason:
        `The session holds ${lane} tokens and ${requestedLane} is generating; ` +
        `one native wrapper, two templates.`,
    };
  }
  if (requestedConversationId !== conversationId) {
    return {
      reset: true,
      rule: "conversation-changed",
      reason:
        `The session holds ${describe(conversationId)} and this generation is for ` +
        `${describe(requestedConversationId)}.`,
    };
  }
  return {
    reset: false,
    rule: "reuse",
    reason: `Continuing ${describe(conversationId)} on ${requestedLane} (turn ${turnsHeld + 1}).`,
  };
}

function describe(id: string | null | undefined): string {
  if (id === undefined) return "no conversation state";
  if (id === null) return "a pass belonging to no conversation";
  return `conversation ${id}`;
}

/**
 * Record that `requestedLane` is now appending to the session for
 * `requestedConversationId`.
 *
 * Called after any required reset has succeeded and immediately before the
 * generation, so that a generation which then throws leaves an owner behind
 * rather than an empty scope the next turn would read as "first turn".
 */
export function noteGenieXScopeTurn(
  requestedLane: GenieXLane,
  requestedConversationId: string | null | undefined,
): void {
  const continuing = lane === requestedLane && conversationId === requestedConversationId;
  lane = requestedLane;
  conversationId = requestedConversationId;
  dirty = false;
  dirtyReason = null;
  turnsHeld = continuing ? turnsHeld + 1 : 1;
}

/**
 * The session may hold tokens nothing accounts for. The next generation resets.
 *
 * Deliberately one-way: only an actual native reset, load or unload clears it,
 * because "we are not sure what is in there" is not something a later guess can
 * talk itself out of.
 */
export function markGenieXScopeDirty(reason: string): void {
  dirty = true;
  dirtyReason = reason;
}

/**
 * The session now holds nothing: a successful native reset, a fresh load, or a
 * teardown.
 */
export function clearGenieXScope(): void {
  lane = null;
  conversationId = undefined;
  dirty = false;
  dirtyReason = null;
  turnsHeld = 0;
}

/** Tests only. */
export function __resetGenieXScopeForTests(): void {
  clearGenieXScope();
}
