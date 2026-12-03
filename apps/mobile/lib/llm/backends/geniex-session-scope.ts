/**
 * Whose tokens are in the ONE native GenieX session, and whether it may be
 * continued.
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
 * That is why EVERY fact about the shared session lives here and nowhere else:
 * the owner, the lane, the dirty state and its reason, whether the session's
 * history was trimmed, and which rule the last decision applied. A lane holding
 * its own copy of any of them is a lane that can contradict the other one about
 * one wrapper, which is the whole class of defect this module exists to end
 * (`docs/BUGS.md` #44, #45, #46).
 *
 * ## The five reasons a reset is required
 *
 * 1. **Dirty.** The session may hold tokens no message array accounts for — a
 *    cancelled generation, a failure part-way through a prefill, a reset that
 *    did not confirm, a teardown that did not let go. LODNARB persists no
 *    assistant message for an interrupted turn, so the next array's last
 *    assistant is EARLIER than the KV's and the incremental render would
 *    re-send messages the cache already holds, silently duplicated at the wrong
 *    positions with no error anywhere. {@link GENIEX_DIRTY_REASONS} is the
 *    canonical list of those events, shared so the two lanes cannot word the
 *    same event differently.
 *
 * 2. **The caller requires a full render.** A pass whose message array is NOT a
 *    continuation of what the session produced — the malformed-JSON correction
 *    retry, which replaces the runaway output with a capped copy of it — has to
 *    say so, because nothing downstream can tell. On llama.rn the whole array
 *    is re-sent every call and the cap simply works; on these two lanes the
 *    capped copy is never rendered at all and the model is still attending to
 *    the full bad output resident in the KV (`docs/BUGS.md` #47).
 *
 * 3. **A different LANE.** The rule neither backend had, and the one a fallback
 *    needs: a one-hop fallback hands the live session from the QAIRT lane to
 *    the GenieX llama.cpp lane (or back) inside one conversation, with the same
 *    `conversationId` throughout. The wrapper still holds the other lane's
 *    tokens, rendered by the other lane's template, so continuing incrementally
 *    from them is exactly the state where the model answers from a history that
 *    is not the one it is being shown.
 *
 * 4. **The pass owns no conversation.** `null` is a caller declaring the pass
 *    belongs to no conversation — what background memory extraction sends, and
 *    what the assist surface sends, since it passes no id at all. That pass is
 *    a standalone prompt; appended to a live chat's KV and never cleared, an
 *    extraction's "reply with ONLY a valid JSON array" leaves the model
 *    conditioned to answer every later ordinary message in extraction JSON.
 *    `undefined` — a caller that never said — is kept distinct in the WORDING
 *    but is treated the same way, because a caller who did not say cannot be
 *    known to be continuing anything either. Only a conversation id may reuse
 *    the session, and two unowned passes in a row are not one conversation:
 *    that is what let two consecutive assist turns append a second whole system
 *    prompt onto the first turn's KV, since an array holding no assistant
 *    message renders in full even on a non-first turn.
 *
 * 5. **A different conversation.** The ordinary case, and the cheap one to get
 *    wrong: the template would render only this turn's tail onto someone
 *    else's cache.
 *
 * Reuse — the absence of all five — is the point of the incremental path and
 * must stay the common answer. A scope that reset every turn would trade a
 * contaminated cache for a full re-prefill on every message.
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

/**
 * Every event that makes the shared session unsafe to continue, worded once.
 *
 * Shared between the lanes deliberately. The reason string is the one line
 * Diagnostics prints to explain a reset, and two lanes describing the same
 * event in two sentences is how a reader comes to believe they are two
 * different events on two different resources. They are one event on one
 * wrapper.
 */
export const GENIEX_DIRTY_REASONS = {
  /** Stop was pressed; whether the runtime had already prefilled is unknowable here. */
  cancelRequested: "a generation was stopped mid-turn",
  /** The runtime itself reported the turn came back cancelled. */
  cancelled: "the previous generation was cancelled mid-decode",
  /** A generation threw; it may have landed part-way through a prefill. */
  generationFailed: "the previous generation failed part-way through",
  /** A reset did not confirm, so what the wrapper retains is unknown. */
  resetFailed: "a session reset did not confirm that it cleared the retained state",
  /**
   * A teardown did not let go. The native teardown cancels any in-flight
   * generation BEFORE it destroys the wrapper, so a wrapper that survives a
   * failed release is holding a cancelled generation's tokens.
   */
  teardownUnconfirmed: "a teardown did not confirm release of this session",
  /** The caller said its array is not a continuation of what the session holds. */
  notAContinuation:
    "the next prompt replaces output the session still holds, so it is not a continuation",
} as const;

export type GenieXDirtyReason =
  (typeof GENIEX_DIRTY_REASONS)[keyof typeof GENIEX_DIRTY_REASONS];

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
  /**
   * True when the KV this session was built from is SHORTER than the history
   * LODNARB has been sending — a prompt-too-long retry dropped the oldest turns
   * and the session has not been reset since.
   *
   * On the scope rather than per turn, which is `docs/BUGS.md` #46: the QAIRT
   * lane reset its own `lastTurnTrimmed` to false at the top of every
   * generation, so `History trimmed: no` was reported for every turn after a
   * trim while the session was still trimmed. The direction is safe — the trim
   * drops the OLDEST messages and always keeps the final one, so the KV stays
   * a valid prefix of the array and the incremental render stays correct — but
   * it is a fidelity fact the user is entitled to see.
   */
  historyTrimmed: boolean;
  /** How many messages the trim dropped, cumulatively, since the last reset. */
  historyTrimmedMessages: number;
}

/** The answer {@link genieXScopeDecision} gives, with the reason in words. */
export interface GenieXScopeDecision {
  reset: boolean;
  /** Always set, for both answers, because diagnostics prints both. */
  reason: string;
  /** Which of the five rules fired, or `reuse` / `empty`. */
  rule:
    | "dirty"
    | "full-render-required"
    | "lane-changed"
    | "unowned"
    | "conversation-changed"
    | "reuse"
    | "empty";
}

/** What a caller can tell the scope about the pass it is about to run. */
export interface GenieXScopeRequest {
  /**
   * This pass's message array is not a continuation of what the session
   * produced, so it must be rendered whole. Declared by the caller because
   * nothing else can know it.
   */
  requireFullRender?: boolean;
}

let lane: GenieXLane | null = null;
let conversationId: string | null | undefined = undefined;
let dirty = false;
let dirtyReason: string | null = null;
let turnsHeld = 0;
let historyTrimmed = false;
let historyTrimmedMessages = 0;
let lastDecision: GenieXScopeDecision | null = null;

export function genieXScopeSnapshot(): GenieXScopeSnapshot {
  return {
    lane,
    conversationId,
    dirty,
    dirtyReason,
    turnsHeld,
    historyTrimmed,
    historyTrimmedMessages,
  };
}

/**
 * Must the session be reset before `requestedLane` generates for
 * `requestedConversationId`?
 *
 * Pure with respect to the module's state: asking does not change it, so the
 * trace may ask the same question the backend is about to ask and get the same
 * answer. The caller records the outcome with
 * {@link recordGenieXScopeDecision} and {@link noteGenieXScopeTurn} once the
 * generation is actually under way.
 */
export function genieXScopeDecision(
  requestedLane: GenieXLane,
  requestedConversationId: string | null | undefined,
  request?: GenieXScopeRequest,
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
  // Checked before the rules below because every one of them asks for exactly
  // that state, and paying for it twice buys nothing.
  if (conversationId === undefined && lane === null) {
    return { reset: false, rule: "empty", reason: "The session holds nothing yet." };
  }
  if (request?.requireFullRender) {
    return {
      reset: true,
      rule: "full-render-required",
      reason:
        "This pass's message array is not a continuation of what the session " +
        "holds, so the whole array has to be rendered again.",
    };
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
  // A pass with no conversation may never continue one — including another pass
  // with no conversation, which is not the same pass.
  if (
    typeof requestedConversationId !== "string" ||
    requestedConversationId.length === 0
  ) {
    return {
      reset: true,
      rule: "unowned",
      reason:
        `This generation is ${describe(requestedConversationId)} and the session ` +
        `holds ${describe(conversationId)}; only a conversation may be continued.`,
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
    reason:
      `Continuing ${describe(conversationId)} on ${requestedLane} (turn ${turnsHeld + 1})` +
      `${
        historyTrimmed
          ? `, from a history trimmed by ${historyTrimmedMessages} message(s)`
          : ""
      }.`,
  };
}

function describe(id: string | null | undefined): string {
  if (id === undefined) return "no conversation state";
  if (id === null) return "a pass belonging to no conversation";
  if (id.length === 0) return "a pass with an empty conversation id";
  return `conversation ${id}`;
}

/**
 * Whether the session could be continued incrementally RIGHT NOW by the owner
 * it already holds, and why not when it could not.
 *
 * The diagnostics question, asked without needing a pending generation: it is
 * {@link genieXScopeDecision} put to the scope's own lane and owner, so there
 * is no second definition of "may this be reused" to drift from the first.
 */
export function genieXIncrementalReuse(): { allowed: boolean; reason: string } {
  if (lane === null && conversationId === undefined) {
    return {
      allowed: false,
      reason: "The session holds nothing, so the next prompt renders in full anyway.",
    };
  }
  if (lane === null) {
    return {
      allowed: false,
      reason: "The session has an owner but no lane on record; it cannot be continued.",
    };
  }
  const decision = genieXScopeDecision(lane, conversationId);
  return { allowed: !decision.reset, reason: decision.reason };
}

/**
 * Record that `requestedLane` is now appending to the session for
 * `requestedConversationId`.
 *
 * Called after any required reset has succeeded and immediately before the
 * generation, so that a generation which then throws leaves an owner behind
 * rather than an empty scope the next turn would read as "first turn".
 *
 * Does NOT clear `dirty`, and that is deliberate. A required reset clears the
 * whole scope through {@link clearGenieXScope}, so in every correct flow the
 * session is already known-clean here and there is nothing to clear; leaving
 * the flag alone means a dirty mark that lands between the decision and this
 * call — a Stop pressed during the awaited native reset, say — survives
 * instead of being talked out of existence by the turn that follows it. One
 * authority clears the dirty flag, and it is the one that watched the native
 * reset return.
 */
export function noteGenieXScopeTurn(
  requestedLane: GenieXLane,
  requestedConversationId: string | null | undefined,
): void {
  const continuing =
    lane === requestedLane && conversationId === requestedConversationId;
  lane = requestedLane;
  conversationId = requestedConversationId;
  turnsHeld = continuing ? turnsHeld + 1 : 1;
}

/**
 * The session may hold tokens nothing accounts for. The next generation resets.
 *
 * Deliberately one-way: only an actual native reset, load or confirmed teardown
 * clears it, because "we are not sure what is in there" is not something a
 * later guess can talk itself out of. Callers pass a member of
 * {@link GENIEX_DIRTY_REASONS}; the parameter stays a string so a lane can
 * still be precise about something the list does not cover, but a new recurring
 * event belongs in the list.
 */
export function markGenieXScopeDirty(reason: GenieXDirtyReason | string): void {
  dirty = true;
  dirtyReason = reason;
}

/**
 * The session's KV was built from a history SHORTER than the array LODNARB sent.
 *
 * Recorded on the scope, not on the turn: the trim outlives the generation that
 * performed it and is still true of the session on every later turn until a
 * reset. Cumulative, because a long conversation can be trimmed more than once
 * between resets.
 */
export function markGenieXScopeHistoryTrimmed(dropped: number): void {
  historyTrimmed = true;
  historyTrimmedMessages += Math.max(0, dropped);
}

/**
 * Keep the decision the shared session last acted on.
 *
 * Here rather than on either backend instance for the same reason the rest of
 * this state is: two instances, one wrapper, and a per-instance "last rule" can
 * name a decision the other lane took.
 */
export function recordGenieXScopeDecision(decision: GenieXScopeDecision): void {
  lastDecision = decision;
}

/** The decision the shared session last acted on, or null before the first. */
export function genieXScopeLastDecision(): GenieXScopeDecision | null {
  return lastDecision;
}

/**
 * The session now holds nothing: a successful native reset, a fresh load, or a
 * confirmed teardown.
 *
 * The last decision is deliberately NOT cleared: it describes what was last
 * done to this wrapper, which is exactly what a reader needs after a reset.
 */
export function clearGenieXScope(): void {
  lane = null;
  conversationId = undefined;
  dirty = false;
  dirtyReason = null;
  turnsHeld = 0;
  historyTrimmed = false;
  historyTrimmedMessages = 0;
}

/**
 * The shared session as diagnostics rows — one block, read by both lanes.
 *
 * Both lanes print the same keys from the same reader, so the two probe screens
 * cannot describe one wrapper differently. Values are flat because
 * `BackendDiagnostics.details` is.
 */
export function genieXScopeDiagnostics(): Record<string, string | number | boolean> {
  const scope = genieXScopeSnapshot();
  const decision = genieXScopeLastDecision();
  const reuse = genieXIncrementalReuse();
  return {
    sessionScopeLane: scope.lane ?? "none",
    sessionConversation:
      scope.conversationId === undefined
        ? "empty"
        : (scope.conversationId ?? "a pass belonging to no conversation"),
    sessionTurnsHeld: scope.turnsHeld,
    sessionDirty: scope.dirty,
    sessionDirtyReason: scope.dirtyReason ?? "",
    sessionHistoryTrimmed: scope.historyTrimmed,
    sessionHistoryTrimmedMessages: scope.historyTrimmedMessages,
    sessionScopeRule: decision?.rule ?? "no generation yet",
    sessionScopeReset: decision?.reset ?? false,
    sessionScopeReason: decision?.reason ?? "",
    sessionIncrementalReuse: reuse.allowed,
    sessionIncrementalReuseReason: reuse.reason,
    sessionHolds: describeScope(scope),
  };
}

/** The shared scope as one line. */
export function describeScope(scope: GenieXScopeSnapshot): string {
  if (scope.lane === null && scope.conversationId === undefined) return "nothing";
  return (
    `${scope.lane ?? "unknown lane"} · ${describe(scope.conversationId)} · ` +
    `${scope.turnsHeld} turn(s)` +
    `${
      scope.historyTrimmed
        ? ` · history trimmed (-${scope.historyTrimmedMessages})`
        : ""
    }` +
    `${scope.dirty ? ` · DIRTY (${scope.dirtyReason ?? "reason not recorded"})` : ""}`
  );
}

/** Tests only. */
export function __resetGenieXScopeForTests(): void {
  clearGenieXScope();
  lastDecision = null;
}
