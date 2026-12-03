/**
 * What happens when a generation has produced NOTHING for three minutes: the
 * user decides, and this module is the vocabulary that decision is made in.
 *
 * ## Why this is a decision and not a timeout
 *
 * The bound here is the same bound build 1085 needed and for the same reason:
 * a watchdog over a whole generation cannot tell a deterministic internal
 * strand from a slow decode, and a bound on the FIRST TOKEN can — a decode of
 * 4096 tokens at one token a second is never touched, a prefill that never
 * answers is. That argument is unchanged and is what makes the threshold
 * legitimate at all.
 *
 * What changed is what happens when it trips. Terminalizing automatically
 * decides something only the user can decide: whether a lane that has said
 * nothing for three minutes is stuck or merely slow on THIS device, with THIS
 * model, for THIS prompt. LODNARB has no way to know, and the cost of being
 * wrong runs both ways — abandoning a working prefill, or sitting on a dead
 * one. So at the threshold LODNARB reports what it can observe and asks:
 *
 *   `stop`             cancel the generation; leave the model resident
 *   `stop-and-unload`  cancel, then authoritatively tear the session down
 *   `next-fallback`    cancel, prove the runtime is free, try the next lane
 *   `wait`             change nothing at all and re-arm the same bound
 *
 * ## The rule the threshold keeps
 *
 * It is a bound on zero output, in both directions, and it holds for as long
 * as the prompt is OPEN rather than only at the moment it opens. The deadline
 * is cancelled by the first token, the executor refuses a raced deadline when
 * any token was observed, and — because a prompt can be on screen for minutes
 * while the generation underneath it comes back to life — an open prompt is
 * INVALIDATED the instant the attempt stops being silent and in flight. See
 * {@link StallRecoveryInvalidation}.
 * {@link StallRecoveryPrompt.tokensObserved} is therefore 0 by construction,
 * and is carried anyway so a reader sees it stated rather than assumed.
 *
 * ## Why identity is eight fields
 *
 * A prompt can be on screen for minutes. In that time the turn can end, the
 * session can be replaced, another interval can open and close, and the user
 * can navigate away and back. A tap carries {@link StallRecoveryResponse},
 * which names the prompt instance, the run, the turn, the surface, the
 * conversation, the session serial, the attempt and the interval number — and
 * {@link stallRecoveryResponseMatches} requires all of them. A stale tap then
 * resolves nothing rather than answering a later question, which is the same
 * rule `fallback-consent-store` applies with a run id, and the same reason
 * `engine-owner`'s turn ids are never reused.
 *
 * ## Pure leaf
 *
 * Types, two constants and a handful of total functions. Nothing here cancels,
 * loads, tears down, asks or records: the executor sequences, the store parks
 * the promise, the dialog draws it, and `fallback-attempt-log` keeps the
 * provenance. This module exists so that all four of them agree about what a
 * prompt IS.
 */

import type { EngineSurface } from "./engine-owner";
import type { FallbackLane } from "../models/fallback-profile";

/**
 * How long a generation may produce NOTHING before the user is asked.
 *
 * 180 s. The slowest full re-prefill ever measured on device is 64–79 s (a
 * date above the tool schemas, Qwen3 4B Q4_K_M — `docs/GAMEPLAN.md`), and a
 * cold start before the prefix cache was 37 s. This is a little over twice the
 * worst measured figure, against a lane that has emitted nothing. It is
 * deliberately not tight, and now that the threshold only ASKS, a false trip
 * costs an interruption rather than an abandoned answer — which is why the
 * number did not need to change when the behaviour did.
 *
 * Each `wait` re-arms exactly this interval again, from the moment the user
 * chose, for as many intervals as they like.
 */
export const STALL_RECOVERY_INTERVAL_MS = 180_000;

/**
 * How long a cancellation has to SETTLE before LODNARB stops claiming it did.
 *
 * "Settled" has one meaning here and it is not a JS bookkeeping flag: the
 * abandoned generation's own promise came back. That is the only evidence this
 * process has that the native call let go of the engine mutex, and it is what
 * every unsafe step is gated on — `stop-and-unload` will not tear a session
 * down and `next-fallback` will not load another model until the call that was
 * holding the runtime has returned.
 *
 * 30 s, and the trade-off is stated rather than tuned away. Too short refuses
 * a teardown that would have been safe a moment later; too long leaves the
 * user watching a spinner after they asked for something decisive. Refusing is
 * the direction to err in, because the alternative is `loadModel` queued
 * behind a native call nobody can account for.
 */
export const STALL_CANCEL_SETTLE_GRACE_MS = 30_000;

/**
 * The four answers, and nothing else.
 *
 * `wait` is deliberately one of them rather than a dismissal: it is a positive
 * instruction to keep the exact generation, session, owner and native call in
 * flight and re-arm the bound, and the run records it as a choice. Dismissing
 * the dialog resolves NOTHING — see the store.
 */
export type StallRecoveryChoice = "stop" | "stop-and-unload" | "next-fallback" | "wait";

/** In the order the dialog draws them. */
export const STALL_RECOVERY_CHOICES: readonly StallRecoveryChoice[] = [
  "stop",
  "stop-and-unload",
  "next-fallback",
  "wait",
];

/**
 * Which prompt instance a tap is about. Every field required.
 *
 * All but one of them is the work the prompt belongs to; the exception
 * ({@link promptId}) is the prompt itself, because the rest can repeat — a
 * second interval on the same attempt has the same run, turn, conversation and
 * session, and only the interval number and the prompt id tell them apart.
 */
export interface StallRecoveryIdentity {
  /** Unique to this opening of the prompt. Never reused, not even on re-arm. */
  promptId: string;
  runId: string;
  turnId: string;
  surface: EngineSurface;
  conversationId: string | null;
  /** The stalled session's serial, or null when the lane names no session. */
  sessionSerial: number | null;
  /** 2 = the automatic fallback attempt; 3+ = a user-authorized recovery hop. */
  attemptNumber: number;
  /** 1-based and monotonic for the whole RUN, across attempts. */
  intervalNumber: number;
}

/** What the next eligible candidate IS, when the profile still names one. */
export interface StallRecoveryCandidate {
  modelName: string;
  laneLabel: string;
}

/** Everything the dialog says, assembled where the facts are. */
export interface StallRecoveryPrompt extends StallRecoveryIdentity {
  /** The model that has said nothing, and the lane it is on. */
  modelName: string;
  laneLabel: string;
  /** The model the user originally selected, for context. */
  primaryModelName: string;
  primaryLaneLabel: string;
  /** When this attempt's generation was dispatched. */
  generationStartedAt: number;
  /** When the interval that just expired began — the generation, or a `wait`. */
  intervalStartedAt: number;
  /** When the threshold was crossed and this prompt opened. */
  openedAt: number;
  /** The expired interval alone, and the whole wait since the generation began. */
  waitedThisIntervalMs: number;
  totalWaitedMs: number;
  /** 0 by construction. Carried so a reader sees it rather than assumes it. */
  tokensObserved: number;
  /** The engine's own generation cursor, in words, at the threshold. */
  progress: string;
  /** How many times `wait` has already been chosen for THIS attempt. */
  waitCount: number;
  /** How many user-authorized hops this run has already performed. */
  explicitRecoveryHops: number;
  /**
   * What `next-fallback` would try — advisory, and the dialog disables the
   * choice when it is null.
   *
   * Advisory because it is resolved from the planner input this run froze
   * before its confirmation, and the authoritative selection happens AFTER the
   * stalled session has been proved released. The two agree in the ordinary
   * case; when they do not, the fresh one wins and the run records both.
   */
  nextCandidate: StallRecoveryCandidate | null;
  /** Why there is no candidate, when there is none. */
  nextCandidateRefusal: string | null;
}

/** A tap, carrying the identity of the prompt it was aimed at. */
export interface StallRecoveryResponse extends StallRecoveryIdentity {
  choice: StallRecoveryChoice;
}

/**
 * Why an OPEN prompt stopped being a question worth answering.
 *
 * The prompt asks about one state: an attempt that is still in flight and has
 * produced nothing. That state can end while the dialog is on screen, and when
 * it does the question is void — not merely stale-looking. Three ways out, and
 * each is a thing that HAPPENED rather than a timeout:
 *
 *   `first-output`      the lane emitted its first token. It was slow, not
 *                       stuck; the generation continues, unbounded, exactly as
 *                       it would have if the threshold had never been crossed.
 *   `settled-resolved`  the generation finished. The result is the turn's
 *                       answer and is delivered.
 *   `settled-rejected`  it failed. The REAL failure classification is what the
 *                       run records, not a stall.
 *
 * All three invalidate atomically: the prompt is withdrawn from the store, its
 * parked promise resolves with nothing, and the executor refuses any choice
 * that arrives for that instance afterwards — so a tap that was already in
 * flight when the generation recovered cannot cancel it, tear its session down
 * or load another lane over it.
 */
export type StallRecoveryInvalidation =
  | "first-output"
  | "settled-resolved"
  | "settled-rejected";

/** One sentence, shared by the record and the diagnostics row. */
export function describeStallInvalidation(reason: StallRecoveryInvalidation): string {
  switch (reason) {
    case "first-output":
      return (
        "The lane produced its first token while the prompt was open, so the prompt was " +
        "withdrawn and the generation was left to run: it was slow, not stuck."
      );
    case "settled-resolved":
      return (
        "The generation finished while the prompt was open, so the prompt was withdrawn " +
        "and its result was kept."
      );
    case "settled-rejected":
      return (
        "The generation failed while the prompt was open, so the prompt was withdrawn and " +
        "the real failure was recorded instead of a stall."
      );
  }
}

/**
 * How long this prompt has been on screen, and the whole silence so far.
 *
 * The prompt's own numbers are frozen at the threshold, which is what the
 * record needs and the wrong thing to show somebody who has been looking at
 * the dialog for ten minutes: "No output for 180s" stops being true one second
 * after it is drawn. Pure, so the dialog does no arithmetic of its own, and
 * additive rather than a second source — `totalWaitedMs` is still the
 * authoritative figure for the interval, and this is it plus the wait since.
 */
export function stallRecoveryElapsed(
  prompt: Pick<StallRecoveryPrompt, "openedAt" | "totalWaitedMs">,
  now: number,
): { promptOpenMs: number; totalSilentMs: number } {
  const open = Math.max(0, now - prompt.openedAt);
  return { promptOpenMs: open, totalSilentMs: prompt.totalWaitedMs + open };
}

/** Build the response for a tap on this exact prompt. */
export function stallRecoveryResponse(
  prompt: StallRecoveryIdentity,
  choice: StallRecoveryChoice,
): StallRecoveryResponse {
  return {
    promptId: prompt.promptId,
    runId: prompt.runId,
    turnId: prompt.turnId,
    surface: prompt.surface,
    conversationId: prompt.conversationId,
    sessionSerial: prompt.sessionSerial,
    attemptNumber: prompt.attemptNumber,
    intervalNumber: prompt.intervalNumber,
    choice,
  };
}

/**
 * Whether this response may resolve this prompt. Every field, with `===`.
 *
 * The executor asks it after the await, so a resolver that was handed a value
 * by something else — a store that was reset, a second prompt that opened and
 * closed, a run that has since terminalized — cannot answer the question the
 * executor is actually waiting on. A mismatch is recorded as `unanswered` and
 * treated as `stop`, which is the safe reading of "nobody answered this".
 */
export function stallRecoveryResponseMatches(
  prompt: StallRecoveryIdentity,
  response: StallRecoveryResponse | null,
): boolean {
  if (!response) return false;
  return (
    response.promptId === prompt.promptId &&
    response.runId === prompt.runId &&
    response.turnId === prompt.turnId &&
    response.surface === prompt.surface &&
    response.conversationId === prompt.conversationId &&
    response.sessionSerial === prompt.sessionSerial &&
    response.attemptNumber === prompt.attemptNumber &&
    response.intervalNumber === prompt.intervalNumber
  );
}

/**
 * Whether this conversation is the one that should draw the prompt.
 *
 * A pure rule rather than a condition inside the screen, so the dialog, the
 * store's own tests and the diagnostics row cannot come to disagree about
 * where a prompt belongs. Only the chat surface draws one: the spoken assist
 * overlay never reaches a fallback at all (an unobservable output state is
 * `unknown`, which the contract refuses) and has nowhere to put four buttons.
 *
 * A chat turn always has a conversation id — the executor refuses a fallback
 * for a turn without one — so a null id on either side is "not this
 * conversation" rather than a wildcard.
 */
export function stallRecoveryVisibleIn(
  prompt: StallRecoveryPrompt | null,
  conversationId: string | null,
): boolean {
  if (!prompt || prompt.surface !== "chat") return false;
  if (prompt.conversationId === null || conversationId === null) return false;
  return prompt.conversationId === conversationId;
}

/** The button's words. Short, and none of them promises anything. */
export function stallRecoveryChoiceLabel(choice: StallRecoveryChoice): string {
  switch (choice) {
    case "stop":
      return "Stop run";
    case "stop-and-unload":
      return "Stop + unload model";
    case "next-fallback":
      return "Try next fallback";
    case "wait":
      return "Wait another 3 min";
  }
}

/** One sentence under each button, and the same sentence in the provenance. */
export function describeStallRecoveryChoice(choice: StallRecoveryChoice): string {
  switch (choice) {
    case "stop":
      return (
        "Cancel this generation and end the turn. The model stays loaded, so the " +
        "next message does not pay for another load."
      );
    case "stop-and-unload":
      return (
        "Cancel this generation, then release the session for real. LODNARB says it " +
        "unloaded only if the runtime confirms it let go."
      );
    case "next-fallback":
      return (
        "Cancel this generation, prove the runtime is free, and try the next lane " +
        "in your fallback profile. One extra hop, authorized by you."
      );
    case "wait":
      return (
        "Change nothing. The same generation keeps running on the same session, and " +
        "LODNARB asks again in another three minutes if still nothing has arrived."
      );
  }
}

/** The lane the next hop would run, for a record entry. Narrow on purpose. */
export interface StallRecoveryNextTarget {
  modelId: string;
  modelName: string;
  lane: FallbackLane;
  /** Why this one: the selection rule's own sentence. */
  reason: string;
}
