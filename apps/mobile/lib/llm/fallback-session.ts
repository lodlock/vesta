/**
 * Who owns the live session after a fallback took it — and for how long.
 *
 * ## The gap this fills
 *
 * A one-hop fallback loads another model and answers from it. The turn that
 * CAUSED the switch says so: its stored metadata carries a
 * {@link FallbackTurnSummary} and the chat line reads "Fallback used · primary
 * … failed". Every turn after it, in the same conversation, on the same
 * still-loaded session, said nothing at all — it simply named the fallback
 * model and its lane, as if that were the model the user had selected.
 *
 * So the conversation went on running on a fallback and the only record of it
 * was one line, several messages up, which scrolls away. The selection in the
 * registry is untouched by design (a fallback is not a change to the user's
 * choice), which means the two most obvious readings of the screen — the model
 * name on the message and the model name in Settings — disagree with each
 * other and neither says why.
 *
 * ## What this module is
 *
 * One process-local slot holding the claim "the live session was opened by a
 * fallback, replacing this primary". It is:
 *
 *   - **keyed by the engine's session serial**, not by a model id or a
 *     conversation. The serial is minted per load, process-wide, by the one
 *     lane that holds the session (`lib/llm/cleanup-receipt.ts`), so ANY later
 *     load, reload, unload or explicit activation produces a different serial
 *     and the claim stops applying with no hook to remember to call. That is
 *     the whole of the "clear it when the primary is restored" rule, and it
 *     cannot be forgotten because the comparison is the read;
 *   - **never persisted.** It describes a session in this process, like
 *     `lastFallbackExecution` and the turn trace. A stored copy would outlive
 *     the session and start labelling honest turns as fallback turns;
 *   - **a record, not a decision.** Nothing here loads, releases, routes or
 *     ranks. It is read by the orchestrator (to stamp a turn's metadata), by
 *     diagnostics (to explain a selected/loaded mismatch), and by the
 *     stickiness policy (to say why the next turn is allowed to leave the
 *     selected model unloaded). It takes none of those decisions itself.
 *
 * The staleness rule is exported as a pure predicate so it is testable without
 * an engine: {@link fallbackSessionStillLive}.
 *
 * ## Its relationship to the stickiness POLICY
 *
 * This module answers "is the live session a fallback's, and whose".
 * `lib/llm/fallback-stickiness.ts` answers "what may the next turn do about
 * that" — which model it routes to, whether this session may fall back a
 * second time, and what would invalidate the claim. The split is deliberate:
 * the record is what happened and the policy is what follows from it, and a
 * policy that could also WRITE the record would be able to make its own
 * premise true. Three fields exist here only because the policy needs them,
 * and each says so in its own doc comment: {@link FallbackSessionClaim.runId},
 * {@link FallbackSessionClaim.primaryModelId} and
 * {@link FallbackSessionClaim.originConversationId}.
 */

import type { ModelBackendId } from "../models/types";
import type { FallbackLane } from "../models/fallback-profile";
import type { FallbackFailureClass } from "../models/fallback-execution-contract";
import type { GenieXComputeUnit } from "../native/npu";

/** The claim: this session is a fallback's, and this is what it replaced. */
export interface FallbackSessionClaim {
  /** The engine session serial the fallback attempt opened. The identity. */
  sessionSerial: number;
  openedAt: number;
  /**
   * The fallback run that opened it, as its own record calls it.
   *
   * The link between this claim and `lastFallbackExecution()` — the failure
   * evidence, the cleanup receipt, the fresh checks and the consent are all in
   * that record and none of them belongs here. Without it, a diagnostics
   * reader looking at a sticky session and at the last fallback execution had
   * no way to say whether they were the same event: the record is one mutable
   * slot, so a LATER run (a refused one, on another surface) overwrites it
   * while this claim goes on describing the session the earlier run opened.
   */
  runId: string;
  /** What failed. The primary never generated, so it has no run record. */
  primaryModelName: string;
  /**
   * The registry row the primary attempt's session was built from.
   *
   * The routing question needs an id and not a name: "may the next turn leave
   * the user's selected model unloaded?" is answerable only by comparing this
   * with the selected row. A name cannot do it — two installed rows can share
   * a display name — and without it the claim would excuse withholding ANY
   * selection, including one the user chose after the failure. See
   * `lib/llm/fallback-stickiness.ts`.
   *
   * Null where the failed session carried no row (a bare-path load). A null
   * matches no selection, which is the safe direction: the claim then explains
   * the loaded session without ever excusing an unloaded selection.
   */
  primaryModelId: string | null;
  primaryLane: FallbackLane;
  failureClass: FallbackFailureClass;
  reason: string;
  /** What is loaded now. Null where the loader had no registry row. */
  fallbackModelId: string | null;
  /** The name the run record gave it, when a generation reported one. */
  fallbackModelName: string | null;
  /**
   * Whether this session has actually produced an answer yet.
   *
   * The claim is now made when the fallback's session is OPENED, not when it
   * answers — because a session that loaded and then did not answer is still a
   * resident fallback session, and leaving it unclaimed is what made it
   * `unexplained-session`: a defect badge on a session LODNARB had deliberately
   * built, with the stickiness policy's one-hop bound silently not applying to
   * it. Claiming it at the load closes both.
   *
   * What a load cannot say is that the fallback WORKS, so that is a separate
   * field rather than folded into the claim's existence. `false` means the
   * session exists and nothing has generated on it (a Stop during the load, a
   * generation that failed or never returned); the executor sets it `true`
   * after a generation that produced text. Nothing routes on it — the session
   * is used either way, which is the policy — and every sentence this claim
   * appears in reads it, so a reader is never told that a fallback "answered"
   * when it did not.
   */
  generated: boolean;
  fallbackBackend: ModelBackendId;
  fallbackComputeUnit: GenieXComputeUnit;
  /**
   * That this session was STOPPED at the zero-output threshold, and is still
   * loaded because the user chose "Stop run" rather than "Stop + unload".
   *
   * Written by {@link markFallbackSessionStalled} at that moment, and the one
   * thing on this claim that a LATER turn acts on rather than merely reports.
   * Without it, option A left a resident session that had produced nothing for
   * three minutes or more, the stickiness policy correctly refused it a second
   * fallback — so the next message ran on that exact lane as an ordinary
   * primary attempt, which has no zero-output bound at all. The next turn
   * could therefore hang silently and indefinitely with no prompt and no
   * recovery surface, which is `docs/BUGS.md` #70.
   *
   * What it buys is a bound, not a diagnosis and not an automatic cancellation:
   * every later generation on this resident session gets the same 180 s
   * first-output deadline the stalled attempt had, and crossing it opens a
   * fresh A/B/C/D recovery prompt instead of waiting forever or auto-cancelling
   * without asking. It says nothing about whether the lane is broken — LODNARB
   * still cannot tell — and it is deliberately NOT a reason to unload, because
   * A's contract is "Stop run" and the model staying resident is the whole of
   * what distinguishes it from B.
   *
   * Null on every ordinary fallback claim, and keyed by the serial like the
   * rest of this record, so it expires with the session it is about.
   */
  stoppedAtStall: {
    at: number;
    /** The whole silence the user stopped, in ms. */
    waitedMs: number;
    /** How many zero-output intervals that silence spanned. */
    intervals: number;
    /** The engine's generation cursor at the last threshold crossing. */
    progress: string;
  } | null;
  /**
   * The conversation whose turn earned the switch. PROVENANCE, never a key.
   *
   * Recorded because "which chat did this come from" is the first question a
   * reader of a sticky session has, and nothing else can answer it: the
   * execution record holds it too, but that slot is overwritten by the next
   * run on any surface. It is deliberately NOT part of
   * {@link fallbackSessionStillLive} and nothing compares it: there is ONE
   * native session, so scoping reuse of it by conversation would mean
   * unloading and reloading multi-gigabyte weights on every conversation
   * switch — and reloading, on each switch, a primary that has just been
   * observed to fail. Null for a surface with no conversation.
   */
  originConversationId: string | null;
  /**
   * Why the failed primary was the turn's requested model, and who chose the
   * target this session was opened on. PROVENANCE that one routing rule reads.
   *
   * `requestedBy` is `thread-override` when the failed primary was a
   * conversation's own model choice rather than the global selection;
   * `targetChosenBy` is `user-thread-choice` when the user named this target
   * at the confirmation instead of accepting the profile's proposal.
   *
   * Either one means this session is the product of ONE conversation's
   * routing, not of the global primary + profile policy — so a conversation
   * with no override does not inherit it as a sticky fallback, and loads the
   * global primary instead (`lib/llm/conversation-routing.ts`). Absent on a
   * claim written before this field existed, and on every run that had no
   * thread routing: both read as `selected` + `profile`, which is exactly the
   * behaviour the stickiness policy has always had.
   */
  routing?: {
    requestedBy: "selected" | "thread-override";
    targetChosenBy: "profile" | "user-thread-choice";
  };
}

/** Whether a claim's session belongs to one conversation's routing. */
export function claimFromThreadRouting(held: FallbackSessionClaim | null): boolean {
  return (
    !!held?.routing &&
    (held.routing.requestedBy === "thread-override" ||
      held.routing.targetChosenBy === "user-thread-choice")
  );
}

/**
 * The short form a later turn's metadata carries.
 *
 * Deliberately only the primary's identity: everything about the model that
 * ANSWERED is already in the metadata beside it, and this field exists to name
 * the one that did not. Small and serial-free, because it is persisted with the
 * message and has to stay meaningful in a later process where a serial means
 * nothing — the same rule as `FallbackTurnSummary`.
 */
export interface FallbackSessionSummary {
  primaryModelName: string;
  primaryLane: FallbackLane;
}

let claim: FallbackSessionClaim | null = null;

/**
 * Whether a claim still describes the session that is loaded.
 *
 * Pure, and the only rule: same serial, or it does not apply. A null live
 * serial (nothing loaded) never matches — an unloaded session is not a fallback
 * session, it is no session.
 */
export function fallbackSessionStillLive(
  held: FallbackSessionClaim | null,
  liveSerial: number | null,
): boolean {
  if (!held || liveSerial === null) return false;
  return held.sessionSerial === liveSerial;
}

/** Record that the live session was opened by a fallback attempt. */
export function markFallbackSession(opened: FallbackSessionClaim): void {
  claim = opened;
}

/**
 * Record that THIS session was stopped at the zero-output threshold.
 *
 * Keyed by serial and refused otherwise: a mark written against a session that
 * is no longer the claimed one would bound a turn on a session that never
 * stalled. It mutates the existing claim rather than replacing it, because
 * everything else the claim says — what it replaced, whether it ever answered,
 * which run opened it — is unchanged by the user having stopped it.
 *
 * Returns whether the mark was applied, so the caller can record that it was
 * not rather than assuming it was.
 */
export function markFallbackSessionStalled(
  sessionSerial: number,
  stalled: NonNullable<FallbackSessionClaim["stoppedAtStall"]>,
): boolean {
  if (!claim || claim.sessionSerial !== sessionSerial) return false;
  claim.stoppedAtStall = stalled;
  return true;
}

/**
 * Drop the claim for ONE exact session, because that session has just been
 * released authoritatively.
 *
 * The serial-keyed sibling of {@link clearFallbackSession}, and the EXPLICIT
 * half of a transition the serial rule already makes true implicitly: once the
 * session is gone, {@link activeFallbackSession} stops returning its claim
 * anyway. It exists because one caller needs to have MADE that transition
 * rather than to have found it. When the user chooses "Try next fallback" at a
 * zero-output prompt on a session that was itself opened by a fallback, this
 * claim is the one thing that would otherwise refuse the hop
 * (`stickyFallbackRefusal`) — so "the released session no longer blocks
 * anything" has to be a step taken on confirmed evidence, in one place, and
 * not a coincidence of the order two readers happen to run in.
 *
 * It says nothing about what may run next: the hop is still gated on the
 * cancellation having settled, on the receipt having authorized the release,
 * and on the contract's own fresh admission for whatever candidate follows.
 *
 * Refused — and answered false — for any other serial, which is the rule
 * {@link markFallbackSessionStalled} applies for the same reason: a clear
 * written against a session that is no longer the claimed one would drop an
 * explanation that is still true of whatever IS loaded.
 */
export function releaseFallbackSessionClaim(sessionSerial: number): boolean {
  if (!claim || claim.sessionSerial !== sessionSerial) return false;
  claim = null;
  return true;
}

/**
 * The claim, if it still applies to the loaded session; otherwise null.
 *
 * Takes the live serial rather than reading it, so the comparison stays
 * testable. A claim that no longer matches is DROPPED here: the session it
 * described is gone, and keeping it would mean the next load of the same
 * fallback model inherited an explanation it had not earned.
 */
export function activeFallbackSession(
  liveSerial: number | null,
): FallbackSessionClaim | null {
  if (!fallbackSessionStillLive(claim, liveSerial)) {
    claim = null;
    return null;
  }
  return claim;
}

/**
 * The claim for whatever the ENGINE currently holds, or null.
 *
 * The convenience both callers want, with the engine read wrapped: this is
 * reporting, and a reporting read must never be able to cost a turn its answer
 * or a diagnostics screen its render. A throw here means an engine that is not
 * what this build expects, which is worth an absent line and never an error.
 */
export function currentFallbackSession(): FallbackSessionClaim | null {
  try {
    // Required lazily, so this module stays importable without the native
    // stack behind `llm-engine` — which is what keeps the serial rule above
    // testable on its own, and keeps a record of something that happened out
    // of the static graph of everything that reads it.
    const { loadedSession } = require("./llm-engine") as typeof import("./llm-engine");
    return activeFallbackSession(loadedSession()?.serial ?? null);
  } catch {
    return null;
  }
}

/**
 * The short form for a turn's metadata, or undefined.
 *
 * Undefined rather than null so a caller can spread it into the metadata
 * `extra` object without writing a key for the ordinary case, which is almost
 * every turn.
 */
export function currentFallbackSessionSummary(): FallbackSessionSummary | undefined {
  const held = currentFallbackSession();
  if (!held) return undefined;
  return { primaryModelName: held.primaryModelName, primaryLane: held.primaryLane };
}

/**
 * Drop the claim outright.
 *
 * For a caller that KNOWS the fallback no longer owns anything without waiting
 * for a serial comparison to say so. Still not required for correctness — the
 * serial rule covers every load and unload — and still deliberately not wired
 * into the engine, so there is one rule rather than one rule plus a hook that
 * can disagree with it.
 *
 * Its one caller is `/fallback-retry-primary`
 * (`lib/llm/fallback-retry-primary.ts`), and the reason it calls this rather
 * than relying on the serial rule is the failure case: a retry that releases
 * the fallback session and then CANNOT load the primary leaves nothing loaded,
 * and `activeFallbackSession(null)` already answers null for that — but the
 * retry has to be able to say, in the same breath, that the claim is gone
 * because the user ended it, not because a serial stopped matching. Calling it
 * makes the two orders (release then load, or release then fail) end in one
 * state.
 */
export function clearFallbackSession(): void {
  claim = null;
}

/** Tests only. */
export function __resetFallbackSessionForTests(): void {
  claim = null;
}
