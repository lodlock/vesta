/**
 * The fallback STICKINESS policy: what the turns after a fallback do about it.
 *
 * ## The gap this fills
 *
 * A one-hop fallback leaves another model loaded and the user's selection
 * untouched. Every turn after it then ran on the fallback — correctly, as it
 * happens — but for a reason nothing in the app had ever decided. The whole of
 * the mechanism was one condition in `chat-store.ensureModelLoaded`:
 *
 *     if (active && !isLoaded()) { ...load the selected model... }
 *
 * `isLoaded()` asks whether ANYTHING is resident. So after a fallback the
 * selected model was never reconsidered, in any conversation, on any surface,
 * for the life of the process — and the sentence describing that behaviour was
 * "whatever happens to be loaded wins". That is a load-bearing policy
 * expressed as the absence of one: nothing could state it, nothing could
 * refuse it, nothing could report it, and the one thing it implied that is
 * genuinely wrong (below) could not be found by reading it.
 *
 * This module is that policy, written down. It is **pure** — no engine, no
 * registry, no store, no I/O — so the rules can be asserted without a device,
 * and so there is exactly one place they are defined.
 *
 * ## The policy, in four rules
 *
 * 1. **A fallback's session is sticky from the moment it exists.** The loaded
 *    fallback session keeps answering, and the selected primary is NOT retried
 *    automatically on the next turn, on a timer, after N turns, or on a
 *    conversation switch. The claim is made when the session is OPENED rather
 *    than when it answers: a fallback that loaded and then did not answer is
 *    still a resident fallback session, and an unclaimed one reads as
 *    `unexplained-session` — a defect badge on a session LODNARB built on
 *    purpose — while rule 3 silently fails to apply to it.
 *    {@link FallbackSessionClaim.generated} carries the difference, so no
 *    sentence claims an answer that does not exist.
 * 2. **The scope is the SESSION, which makes it the process.** A claim is
 *    keyed by the engine's session serial (`lib/llm/fallback-session.ts`), so
 *    it ends when that session ends and no sooner — and never survives a
 *    restart, because a serial does not.
 * 3. **One AUTOMATIC hop per SESSION, not per turn.** A session a fallback
 *    opened may not fall back BY ITSELF. See {@link stickyFallbackRefusal}.
 * 4. **Recovery is user-driven and explicit.** `/fallback-retry-primary`
 *    releases the fallback and loads the selected model, and a
 *    `next-fallback` choice at a zero-output prompt advances one further
 *    candidate. Nothing else retries the primary or descends a lane while the
 *    process lives; a restart starts from the selection because there is no
 *    session and no claim to inherit.
 *
 * ## Why automatic retry of the primary was rejected
 *
 * Retrying the selection on every turn (or after a cooldown) sounds fairer to
 * the user's choice and is worse on every axis this build can measure:
 *
 *   - **the failure is a property of the device and the model, not of the
 *     turn.** A QAIRT bundle that will not load, a context that will not fit,
 *     a lane whose runtime is not there — none of it becomes untrue because
 *     another message arrived. The expected value of an automatic retry is
 *     another failure;
 *   - **it is not free.** A retry means releasing a working multi-gigabyte
 *     session and building another one. On this device a cold QAIRT prefill
 *     has been measured in the tens of seconds. Paying that per turn, to fail,
 *     is the worst available use of the battery and the thermal budget;
 *   - **it re-asks.** `askBeforeFallback` defaults to on, so each automatic
 *     retry that fails raises the consent dialog again. A policy whose steady
 *     state is a modal every turn is not a policy;
 *   - **nothing observes recovery.** There is no thermal reader, no memory
 *     pressure signal and no backend budget in this build
 *     (`deviceResourceCheck` returns `unknown` and says so), so a
 *     "retry when conditions improve" rule would have no condition to read.
 *     Time elapsed is not evidence that anything changed.
 *
 * So the default is the one the evidence supports: stay, and make leaving a
 * thing the user can ask for in one gesture.
 *
 * ## Why the scope is NOT the conversation
 *
 * Conversation-scoped stickiness is the intuitive answer — conversation A fell
 * back, so B should start clean — and it is not implementable as stated, for a
 * reason that is physical rather than a limitation of this code: **there is one
 * native session.** Honouring "B uses the primary" means unloading the
 * fallback and loading the primary on the switch into B, and doing the reverse
 * on the switch back into A. Every switch costs a full teardown and a cold
 * load, the primary load is the one just observed to fail, and the user would
 * be asked to confirm a fallback again at the end of it.
 *
 * The honest arrangement is the one here: **the SESSION is sticky, the
 * CONVERSATION is provenance.** The claim records which conversation earned
 * the switch (`originConversationId`) and never compares it, so every reader
 * can see where it came from while no router can make a decision out of it.
 * Each turn that runs on the session says so in its own stored metadata
 * (`GenerationMetadata.fallbackSession`), in every conversation, which is what
 * stops the inheritance being silent. That is the one property conversation
 * scoping was wanted for, and it is a reporting property, not a routing one.
 */

import type { FallbackSessionClaim } from "./fallback-session";
import type { LoadedSessionIdentity } from "./cleanup-receipt";

/** What makes a sticky claim stop applying. The complete list, in one place. */
export const STICKY_FALLBACK_INVALIDATORS: readonly string[] = [
  "An explicit model activation from Manage Models — it loads, which mints a new session serial.",
  "An explicit Unload — the serial is gone, and nothing loaded is not a fallback session.",
  "Any other load or reload, including a later fallback's own.",
  "`/fallback-retry-primary`, which releases the session and drops the claim outright.",
  "A restart: the process holds no session and no claim, whatever the registry still has selected.",
];

/**
 * Everything the next-turn routing decision reads. Supplied, never fetched.
 *
 * `claim` must ALREADY have been serial-checked against `live` by its owning
 * module (`activeFallbackSession` / `currentFallbackSession`). This function
 * deliberately does not re-derive staleness: there is one staleness rule and
 * it lives with the claim.
 */
export interface SessionRouteInput {
  /** The registry's selected row, or null when nothing is selected. */
  selected: { modelId: string; displayName: string } | null;
  /**
   * Whether ANY session is resident — `llm-engine.isLoaded()`, not a derivation
   * of {@link live}.
   *
   * Both, because the engine answers them from the same lane state but not with
   * the same completeness: `isLoaded()` is true for a context or a GenieX
   * session, while `loadedSession()` can be null for a resident one whose lane
   * records no identity (a backend without the optional reader, a lane that
   * holds a context with no session row). Deriving residency from the identity
   * would make that case read as "nothing is loaded", and the one basis that
   * LOADS would then load a second model over a live one. `resident` is
   * exactly the condition this decision replaced, so the ordinary paths behave
   * as they always did.
   */
  resident: boolean;
  /** The resident session's identity, where its lane can name one. */
  live: Pick<LoadedSessionIdentity, "modelId" | "serial" | "backend"> | null;
  /** A still-valid sticky claim, or null. */
  claim: FallbackSessionClaim | null;
}

/**
 * Why the next turn runs on the model it runs on.
 *
 * Seven bases, for the same reason `CurrentModelRelation` has seven relations:
 * each needs a different sentence, and a decision function that cannot name
 * the state it is in is how "whatever is loaded" became the rule. Three of
 * them (`nothing-loaded`, `selected-is-loaded`, `sticky-fallback`) are the
 * ordinary ones; `no-selection` and `unidentified-session` are states nothing
 * can compare; and `unexplained-session` and `superseded-selection` are
 * defects, which is why {@link SessionRoute.attention} exists.
 */
export type SessionRouteBasis =
  /** Nothing is resident and a row is selected. The one basis that LOADS. */
  | "nothing-loaded"
  /** The live session is the selected row. The common steady state. */
  | "selected-is-loaded"
  /** A fallback's session is live and the claim names the selection it replaced. */
  | "sticky-fallback"
  /** Something is loaded and no row is selected, so there is nothing to compare. */
  | "no-selection"
  /**
   * A session is resident that cannot be compared with a row: it carries no
   * registry id (a bare-path load), or its lane names no session at all.
   */
  | "unidentified-session"
  /** A different model is loaded and nothing accounts for it. A defect. */
  | "unexplained-session"
  /** A sticky claim is live, but it replaced a model that is no longer the selection. */
  | "superseded-selection";

export interface SessionRoute {
  /** Which model this turn will run on. `none` means nothing can run. */
  readonly target: "selected" | "loaded" | "none";
  readonly basis: SessionRouteBasis;
  /**
   * Whether the caller must LOAD the selection to honour this decision.
   *
   * True for exactly one basis, `nothing-loaded`. That is not a shortcut: a
   * decision that answered "load the selection" over a live session would be
   * asking `ensureModelLoaded` — which is also called from a screen's focus
   * effect — to tear down a working session and spend a cold load, on its own
   * initiative, in a state that is already a defect. Those two states are
   * REPORTED (`attention`) and recovered by the user's own
   * `/fallback-retry-primary`, which is the one gesture in the app that is
   * allowed to replace a live session on purpose.
   */
  readonly load: boolean;
  /** True for the two bases that are defects rather than states. */
  readonly attention: boolean;
  /** One sentence. Already readable; diagnostics prints it unchanged. */
  readonly sentence: string;
}

/**
 * Which model the next generation runs on, and WHY — explicitly.
 *
 * Total over the input: every combination of (selection, live session, claim)
 * has exactly one basis, so no state falls through to "whatever is loaded".
 * The ordering of the checks is the policy's own precedence: a session that
 * cannot be compared to a row is named as such before any claim is consulted,
 * because a claim about a session nobody can identify explains nothing.
 */
export function nextTurnRoute(input: SessionRouteInput): SessionRoute {
  const { selected, resident, live, claim } = input;

  if (!resident) {
    return selected
      ? {
          target: "selected",
          basis: "nothing-loaded",
          load: true,
          attention: false,
          sentence: `Nothing is loaded, so the next turn loads the selected model (${selected.displayName}).`,
        }
      : {
          target: "none",
          basis: "no-selection",
          load: false,
          attention: false,
          sentence: "Nothing is loaded and no model is selected, so no turn can generate.",
        };
  }

  if (!live) {
    return {
      target: "loaded",
      basis: "unidentified-session",
      load: false,
      attention: false,
      sentence:
        "A session is resident but its lane names no session identity, so it cannot be " +
        "compared with a selection. The next turn runs on it.",
    };
  }

  if (live.modelId === null) {
    return {
      target: "loaded",
      basis: "unidentified-session",
      load: false,
      attention: false,
      sentence:
        `The live ${live.backend} session (serial ${live.serial}) carries no registry row, ` +
        "so it cannot be compared with a selection. The next turn runs on it.",
    };
  }

  if (!selected) {
    return {
      target: "loaded",
      basis: "no-selection",
      load: false,
      attention: false,
      sentence:
        `No model is selected, so the next turn runs on the live session (serial ${live.serial}).`,
    };
  }

  if (live.modelId === selected.modelId) {
    return {
      target: "loaded",
      basis: "selected-is-loaded",
      load: false,
      attention: false,
      sentence: `The selected model (${selected.displayName}) is the live session. Nothing to decide.`,
    };
  }

  // A different model is loaded. Only a sticky claim may excuse that — and
  // only a claim about THIS selection: a claim that replaced some other model
  // says nothing about why the user's current choice is not resident.
  if (claim && claim.primaryModelId === selected.modelId) {
    return {
      target: "loaded",
      basis: "sticky-fallback",
      load: false,
      attention: false,
      sentence:
        `${claim.primaryModelName} failed (${claim.failureClass}) and a fallback session ` +
        `(serial ${claim.sessionSerial}) ` +
        // A claim made at the load cannot say the session answered, and saying
        // it anyway would be the one thing this project does not do. Both
        // readings route identically: the session is used either way.
        (claim.generated
          ? "answered"
          : "was opened for it but has not produced an answer yet") +
        ". Policy: stay on it. The selection is " +
        "unchanged and is not retried automatically — use /fallback-retry-primary.",
    };
  }
  if (claim) {
    return {
      target: "loaded",
      basis: "superseded-selection",
      load: false,
      attention: true,
      sentence:
        `A fallback session (serial ${claim.sessionSerial}) replaced ${claim.primaryModelName}, ` +
        `but the selected model is now ${selected.displayName}, which this claim does not ` +
        "cover. The selection is not loaded and nothing explains it: activate it, or run " +
        "/fallback-retry-primary.",
    };
  }
  return {
    target: "loaded",
    basis: "unexplained-session",
    load: false,
    attention: true,
    sentence:
      `A ${live.backend} session for another model (serial ${live.serial}) is loaded while ` +
      `${selected.displayName} is selected, and no fallback claim accounts for it. This is a ` +
      "defect, not a policy.",
  };
}

/**
 * Why this session may not fall back again, or null if it may.
 *
 * **Rule 3, and the one rule in this module with teeth.** The executor's
 * one-hop bound is per RUN: it reads the loaded session as the "primary", so
 * on the turn after a fallback the primary IS the fallback, and a failure
 * there would descend to the next profile lane — `qairt → htp` on one turn and
 * `htp → gpu` on the next. Each run is honestly one hop and the session has
 * silently walked two, which is the multi-hop chain this project has
 * deliberately not built, arrived at by a different route and with no record
 * saying so.
 *
 * So a session a fallback opened gets no AUTOMATIC fallback of its own. The
 * failure is terminal, the provenance says which run made the session sticky,
 * and the recovery is the user's: retry the primary, pick another model, or
 * authorize one further candidate at a zero-output prompt.
 *
 * That last one is not an exception to this refusal and does not weaken it.
 * This function is asked there too, and refuses there too — what changes is
 * the state it is asked about: the stalled session is released with a receipt
 * that authorizes continuing and the claim keyed by its serial is dropped on
 * that confirmation (`releaseFallbackSessionClaim`), so by the time this runs
 * there is no claim, because there is no session. Nothing here reads a choice,
 * an authorization or a run; the rule is still only about what is claimed.
 * `docs/BUGS.md` #73.
 *
 * Checked against the session that is about to be fallen back FROM, not
 * against the engine's current state, and the serial comparison is repeated
 * here rather than assumed: the caller's claim and the caller's session reach
 * this function from two different reads, and a refusal this strong must not
 * rest on them having been taken at the same instant.
 */
export function stickyFallbackRefusal(
  claim: FallbackSessionClaim | null,
  session: Pick<LoadedSessionIdentity, "serial">,
): { reason: string } | null {
  if (!claim || claim.sessionSerial !== session.serial) return null;
  return {
    reason:
      `This session (serial ${session.serial}) was itself opened by a fallback run ` +
      `(${claim.runId}) after ${claim.primaryModelName} failed` +
      // A session whose fallback generation itself failed is the case this
      // refusal most needs to cover and the one it used to miss entirely: the
      // claim was only written after a SUCCESSFUL generation, so a failed
      // fallback left a resident session with a hop nobody had spent, and the
      // next turn descended a second lane from it.
      (claim.generated ? "" : " and has not produced an answer on it") +
      `, so its one hop is already ` +
      "spent. One hop per session: a second one would descend another profile lane with " +
      "nothing recording that two were taken. The failure is terminal — retry the primary " +
      "with /fallback-retry-primary, or select another model.",
  };
}
