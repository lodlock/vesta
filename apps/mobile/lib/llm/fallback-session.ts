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
 *     ranks. It is read by the orchestrator (to stamp a turn's metadata) and by
 *     diagnostics (to explain a selected/loaded mismatch), and by nothing else.
 *
 * The staleness rule is exported as a pure predicate so it is testable without
 * an engine: {@link fallbackSessionStillLive}.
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
  /** What failed. The primary never generated, so it has no run record. */
  primaryModelName: string;
  primaryLane: FallbackLane;
  failureClass: FallbackFailureClass;
  reason: string;
  /** What is loaded now. Null where the loader had no registry row. */
  fallbackModelId: string | null;
  /** The name the run record gave it, when a generation reported one. */
  fallbackModelName: string | null;
  fallbackBackend: ModelBackendId;
  fallbackComputeUnit: GenieXComputeUnit;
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
 * Exists for a caller that KNOWS the fallback no longer owns anything without
 * waiting for a serial comparison to say so. Not required for correctness —
 * the serial rule covers every load and unload — and deliberately not wired
 * into the engine, so there is one rule rather than one rule plus a hook that
 * can disagree with it.
 */
export function clearFallbackSession(): void {
  claim = null;
}

/** Tests only. */
export function __resetFallbackSessionForTests(): void {
  claim = null;
}
