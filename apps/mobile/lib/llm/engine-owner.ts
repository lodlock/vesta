/**
 * Which logical turn owns the inference engine, and what that turn may do.
 *
 * ## The question this exists to answer
 *
 * There is one native engine and there are four surfaces that drive it: thread
 * chat, the spoken assist overlay, background memory extraction, and the
 * system operations (load, unload, reset, benchmark) that are nobody's turn.
 * Before this module there was no single answer to "whose work is running", so
 * the answer was assembled from whatever each caller happened to have:
 * `chat-store.isGenerating`, `assist-store.phase === "thinking"`,
 * `memory-manager.extractionRunning`, `model-store.inFlightActivation`, and a
 * process-global stop flag in the engine. Five claims about one resource, none
 * of which could see the others — which is `docs/BUGS.md` #42, #43 and #49:
 *
 *   - assist's Back button called the global `stopGeneration()` whenever its
 *     own phase was `thinking`, which cancelled whatever the engine was
 *     actually running, including the chat's turn (#43);
 *   - `turn-trace.beginTurn` closed any open turn, so an assist invocation
 *     closed the chat turn's trace and the chat's later passes were filed
 *     under the assist turn (#43);
 *   - the background extraction's 30 s timeout called the same global stop, so
 *     an extraction waiting behind a foreground generation cancelled the
 *     foreground answer when its timer expired;
 *   - a Stop pressed during a fallback model's load set a flag that the
 *     generation it was meant to prevent then cleared (#49).
 *
 * ## What a claim is, and what it is not
 *
 * An {@link EngineClaim} is proof that a logical turn acquired the engine. It
 * is NOT a lock: `llm-engine.withLock` already serializes the native calls and
 * is not replaced here. The lock answers "may these two native calls overlap";
 * this answers "whose turn is this, and is this caller allowed to continue,
 * cancel, reset or replace it" — which the lock cannot answer, because by the
 * time a cancel arrives the work it is aimed at may not hold the lock yet.
 *
 * So the two are deliberately different shapes. The lock QUEUES; ownership
 * REFUSES. A second surface's generation is not something to run later, it is
 * something to decline: the user pressed the assistant button while a chat
 * answer was streaming, and running their question after the chat's 30 seconds
 * finish is not what they asked for.
 *
 * ## Rules
 *
 * - **One owner at a time.** `acquireEngine` refuses while anyone holds it and
 *   names the holder. There is no queue, no priority and no pre-emption.
 * - **Turn ids are never reused.** They are issued from a counter that only
 *   increases for the lifetime of the JS context, so a continuation holding a
 *   stale claim can never match a later turn — the same reason
 *   `assist-store`'s session ids are never reset. This is what makes "two
 *   assist turns are two owners" true by construction rather than by a
 *   conversation id neither of them has.
 * - **A claim is the only authority.** Transitioning, cancelling and releasing
 *   all take one, and all are no-ops for a claim that is no longer live. A
 *   stale cancel is ignored, not applied to whoever is running now.
 * - **Process-local, never persisted.** It describes work in flight in THIS
 *   process. There is no live owner after a restart, whatever model the
 *   registry still has selected, so there is nothing to restore — and a
 *   persisted owner would be a busy state nothing could ever clear.
 * - **Pure leaf.** A counter, a slot and the functions that read them. It
 *   imports nothing from the engine, so the engine, the orchestrator, the
 *   stores and diagnostics can all read ownership without a cycle.
 */

/**
 * Who is driving the engine.
 *
 * Four values, because each one can do something the others cannot and each
 * one's work has a different thing to protect:
 *
 *   `chat`        a thread turn. Has a conversation id, so its KV may be
 *                 continued across turns.
 *   `assist`      one spoken invocation of the system assistant. Has NO
 *                 conversation id by design, and two of them are two owners.
 *   `background`  memory extraction. Owns no conversation, must never be
 *                 mistaken for assist (both lack a chat id, and that is the
 *                 only thing they have in common), and is the one surface
 *                 whose work may be declined outright because its queue is
 *                 durable and it will simply run later.
 *   `system`      load, unload, reset, benchmark. Not a turn and not a user's
 *                 question; present so that an owner record can say a
 *                 maintenance operation is in flight rather than leaving the
 *                 slot empty and letting a turn start on top of it.
 */
export type EngineSurface = "chat" | "assist" | "background" | "system";

/**
 * What the owner is doing right now.
 *
 * `awaiting-consent` is the state that justifies the type: while a fallback
 * confirmation is on screen NOTHING is generating, the engine holds a released
 * primary session, and yet the turn is unmistakably still live. Reporting that
 * as idle is how a consent granted thirty seconds later would execute against
 * a session built by something else in the meantime.
 */
export type EngineOwnerState =
  | "generating"
  /**
   * A model is being built for this turn, and nothing is decoding.
   *
   * The fallback path's longest wait, and the one that used to be reported as
   * `generating`: the executor set that state the moment consent returned, so
   * a diagnostics reader watching a turn that was loading several gigabytes
   * saw a turn that claimed to be producing tokens. Distinguishing them is
   * what makes "stranded before the generation began" a readable state rather
   * than an inference from the absence of output.
   */
  | "loading"
  | "awaiting-consent"
  /**
   * A generation crossed the zero-output threshold and the user is deciding.
   *
   * The state `awaiting-consent` cannot stand in for, because the two are
   * opposite in the one respect that matters: during a consent wait NOTHING is
   * running — the primary's session has been released and the target has not
   * been loaded — whereas here the native call is very probably STILL IN
   * FLIGHT and still holding the engine's mutex. Reporting that as
   * `generating` hides the fact that nobody is watching it any more; reporting
   * it as `awaiting-consent` would tell a reader the engine is free when it is
   * the exact opposite. See `lib/llm/stall-recovery.ts`.
   */
  | "awaiting-stall-decision"
  | "resetting"
  | "cleaning-up";

/** The owner, as diagnostics and a refusal message read it. */
export interface EngineOwner {
  readonly surface: EngineSurface;
  /** Unique to this logical turn in this process, and never reused. */
  readonly turnId: string;
  /** The chat conversation this turn belongs to, where it has one. */
  readonly conversationId: string | null;
  readonly state: EngineOwnerState;
  /** Optional short owner label (e.g. `"music"`) so UI messages can name the right activity. */
  readonly reason?: string | null;
  readonly acquiredAt: number;
  /** When `state` last changed. Equal to {@link acquiredAt} until it does. */
  readonly lastTransitionAt: number;
}

/**
 * Proof that the holder acquired the engine for one logical turn.
 *
 * Carried by value rather than looked up, because the holder's whole purpose
 * is to be able to say "this is MY work" after an await during which anything
 * may have happened — including the turn being ended by a Back button, a
 * conversation switch or a superseding invocation.
 */
export interface EngineClaim {
  readonly surface: EngineSurface;
  readonly turnId: string;
  readonly conversationId: string | null;
}

/** What an acquisition answered. A refusal always names the holder. */
export type EngineAcquisition =
  | { readonly acquired: true; readonly claim: EngineClaim }
  | {
      readonly acquired: false;
      readonly heldBy: EngineOwner;
      /** One sentence, for a banner or a log. Already user-readable. */
      readonly reason: string;
    };

/**
 * Who a cancel request claims to be.
 *
 * Two shapes, because the two kinds of caller genuinely know different things.
 * A holder (`claim`) knows its own turn exactly, which is what makes a stale
 * cancel ignorable. The Stop BUTTON knows only which surface it is drawn on
 * and which conversation is on screen — it is a user gesture, not a
 * continuation — so it says that, and the match is made here.
 */
export type CancelAuthority =
  | { readonly claim: EngineClaim }
  | {
      readonly surface: EngineSurface;
      /**
       * The conversation the Stop was pressed in, when the surface has one.
       *
       * Checked only when both sides have one, and then it must MATCH: a chat
       * Stop belongs to the thread it was pressed in, and a turn running in
       * another thread is not what that gesture meant. A Stop with no
       * conversation (or against an owner that has none) is not narrowed by
       * this at all and reaches its surface's work wherever it is.
       *
       * It follows that the Stop affordance must only be drawn where it can
       * act — which is `chat-store.generatingConversationId`, the claim #68
       * introduced, and is why `ChatInput` takes a `canStop` separate from
       * `isGenerating`. Drawing it from the process-wide flag offered a button
       * this rule then refused, in every thread (`docs/BUGS.md` #71).
       */
      readonly conversationId?: string | null;
    };

/** A surface label for a sentence. Lower case; the callers supply the rest. */
export function describeSurface(surface: EngineSurface): string {
  switch (surface) {
    case "chat":
      return "a chat turn";
    case "assist":
      return "an assistant turn";
    case "background":
      return "a background extraction";
    case "system":
      return "a model operation";
  }
}

/**
 * The one pre-emption, and the reason it is not a priority scheme.
 *
 * A user's question must never be refused because LODNARB was busy extracting
 * memories from an earlier one. That is already the policy — the orchestrator
 * calls `cancelExtraction()` at the top of every model route for exactly this
 * reason (ORCH-1) — and without it here the new ownership check would turn a
 * documented pre-emption into a refusal the user reads as the app being stuck.
 *
 * It goes only this way. Background work never takes the engine from a turn,
 * because its queue is durable and running later costs nothing, and no two
 * foreground surfaces may ever pre-empt each other: the engine the assist
 * overlay would be taking is a chat answer somebody is watching stream.
 */
function preemptible(held: EngineSurface, wanted: EngineSurface): boolean {
  return held === "background" && (wanted === "chat" || wanted === "assist");
}

let owner: EngineOwner | null = null;
// Only ever increases, for the lifetime of the JS context. Reuse is the bug
// this guards against: a continuation holding turn id N would match a new
// turn N and cancel, speak for or release work that is not its own.
let counter = 0;

/**
 * Take the engine for one logical turn, or be told who has it.
 *
 * Idempotence is deliberately NOT offered: a caller that already holds a claim
 * has it in hand, and letting a second acquire succeed for the same surface
 * would make a nested turn indistinguishable from a re-entrant one.
 */
export function acquireEngine(request: {
  surface: EngineSurface;
  conversationId?: string | null;
  state?: EngineOwnerState;
  reason?: string | null;
  now?: number;
}): EngineAcquisition {
  if (owner && preemptible(owner.surface, request.surface)) {
    // Revoked, not released: the background claim is now stale, so every
    // continuation of that pass answers false to `claimIsLive` and its own
    // `releaseEngine` becomes a no-op rather than clearing the slot this
    // acquisition is about to take.
    owner = null;
  }
  if (owner) {
    return {
      acquired: false,
      heldBy: owner,
      reason:
        `The model is busy with ${describeSurface(owner.surface)}` +
        `${
          owner.state === "awaiting-consent"
            ? " that is waiting for a confirmation"
            : owner.state === "awaiting-stall-decision"
              ? " whose generation has stalled and is waiting for your decision"
              : ""
        }.`,
    };
  }
  const now = request.now ?? Date.now();
  counter += 1;
  const conversationId = request.conversationId ?? null;
  owner = {
    surface: request.surface,
    turnId: `${request.surface}-${counter}-${now.toString(36)}`,
    conversationId,
    state: request.state ?? "generating",
    reason: request.reason ?? null,
    acquiredAt: now,
    lastTransitionAt: now,
  };
  return {
    acquired: true,
    claim: { surface: owner.surface, turnId: owner.turnId, conversationId },
  };
}

/** Whether this claim is still the live owner. False for a stale one. */
export function claimIsLive(claim: EngineClaim): boolean {
  return owner !== null && owner.turnId === claim.turnId;
}

/** The live owner, or null when the engine is idle. Read-only. */
/** A question or a spoken request is being answered, so what fails belongs to that answer. */
export function turnIsRunning(): boolean {
  const surface = currentEngineOwner()?.surface;
  return surface === "chat" || surface === "assist";
}

export function currentEngineOwner(): EngineOwner | null {
  return owner;
}

/**
 * Move the owner to another state. Returns false for a stale claim.
 *
 * A stale transition is dropped rather than throwing: these are called from
 * `finally` blocks and from continuations resuming after a teardown, and
 * instrumentation of a turn that has already ended must not be able to fail
 * the one that replaced it.
 */
export function transitionEngineOwner(
  claim: EngineClaim,
  state: EngineOwnerState,
  now?: number,
): boolean {
  if (!owner || owner.turnId !== claim.turnId) return false;
  if (owner.state === state) return true;
  owner = { ...owner, state, lastTransitionAt: now ?? Date.now() };
  return true;
}

/**
 * Give the engine back. Returns false for a stale claim.
 *
 * Exactly once per acquisition, from a `finally`, on every terminal path —
 * success, failure before output, failure after output, cancellation, an
 * unconfirmed cleanup and a throw. A release that cannot find its own turn has
 * already been superseded, and clearing the slot anyway would hand the engine
 * away from whoever legitimately holds it now.
 */
const releaseListeners = new Set<() => void>();

/**
 * Subscribe to engine releases (for example, the music queue coordinator waiting
 * for a chat answer or model load to finish). Never throws to the releaser.
 */
export function onEngineReleased(listener: () => void): () => void {
  releaseListeners.add(listener);
  return () => {
    releaseListeners.delete(listener);
  };
}

export function releaseEngine(claim: EngineClaim): boolean {
  if (!owner || owner.turnId !== claim.turnId) return false;
  owner = null;
  for (const listener of releaseListeners) {
    try {
      listener();
    } catch {
      // Listeners must never break releasing the engine claim.
    }
  }
  return true;
}

/**
 * The owner this authority is allowed to cancel, or null.
 *
 * Null means the request is ignored, and there are three ways to get it: the
 * engine is idle (a Stop arriving after the answer landed), the owner is
 * another surface (assist's Back must not stop the chat's turn — #43), or the
 * claim is from a turn that has already ended (a stale continuation).
 */
export function cancellableOwner(authority: CancelAuthority): EngineOwner | null {
  if (!owner) return null;
  return authorityMatches(owner, authority) ? owner : null;
}

/**
 * The rule itself, over a GIVEN owner rather than the live one.
 *
 * Exported because diagnostics has to answer "which Stop would reach this
 * owner" about a snapshot it already holds, and a second predicate written
 * there is how a screen comes to promise a Stop that does nothing. Pure.
 */
export function authorityMatches(
  held: EngineOwner,
  authority: CancelAuthority,
): boolean {
  if ("claim" in authority) return held.turnId === authority.claim.turnId;
  if (held.surface !== authority.surface) return false;
  return !(
    authority.conversationId != null &&
    held.conversationId != null &&
    held.conversationId !== authority.conversationId
  );
}

/**
 * The owner as diagnostics rows. Read-only, and explicitly process-local.
 *
 * Returned as the `BackendDiagnostics.details`-shaped string map the rest of
 * the diagnostics surface uses, so there is one definition of these rows and
 * the screen and the text report cannot describe ownership differently.
 */
export function engineOwnerDiagnostics(now?: number): Record<string, string> {
  if (!owner) {
    return {
      engineOwner: "none (process-local; no turn holds the engine)",
    };
  }
  const at = now ?? Date.now();
  const heldMs = Math.max(0, at - owner.acquiredAt);
  return {
    engineOwner: `${owner.surface} (process-local)`,
    engineOwnerTurn: owner.turnId,
    engineOwnerConversation: owner.conversationId ?? "none (this surface owns no conversation)",
    engineOwnerState: owner.state,
    engineOwnerHeldFor: `${(heldMs / 1000).toFixed(1)}s`,
    engineOwnerLastTransition:
      owner.lastTransitionAt === owner.acquiredAt
        ? "none since it was acquired"
        : `${((at - owner.lastTransitionAt) / 1000).toFixed(1)}s ago`,
  };
}

/** Tests only. Drops the owner AND rewinds nothing: ids stay unique. */
export function __resetEngineOwnerForTests(): void {
  owner = null;
}
