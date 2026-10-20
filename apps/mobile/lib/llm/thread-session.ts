/**
 * "The live session was loaded for ONE conversation's model choice."
 *
 * Process-local, serial-keyed, never persisted — the same shape and the same
 * staleness rule as `./fallback-session`, for the same reasons: a serial means
 * nothing in another process, and any later load, reload or unload mints a new
 * one, so the claim expires with no hook to remember to call.
 *
 * It exists so the turn router can tell a session a THREAD OVERRIDE loaded
 * apart from one nothing explains. Without it, a conversation with no override
 * opened after an overridden one would find another model resident with no
 * fallback claim on it — `unexplained-session`, which routing deliberately
 * never replaces on its own initiative — and would run on the other thread's
 * model. With it, that session is explained AND known not to be this
 * conversation's, so the default thread loads the global primary.
 *
 * A record, not a decision, and not routing intent: the durable intent is the
 * conversation's own `routing_override` column. This only says what the
 * engine currently holds and why.
 */

import type { ExecutionTarget } from "../models/fallback-execution-contract";

export interface ThreadSessionClaim {
  /** The engine session serial the thread target load opened. The identity. */
  sessionSerial: number;
  /** The conversation whose override asked for it. Provenance. */
  conversationId: string;
  target: ExecutionTarget;
  loadedAt: number;
}

let claim: ThreadSessionClaim | null = null;

export function markThreadSession(opened: ThreadSessionClaim): void {
  claim = opened;
}

/** The claim if it still describes `liveSerial`; a stale one is dropped. */
export function activeThreadSession(liveSerial: number | null): ThreadSessionClaim | null {
  if (!claim || liveSerial === null || claim.sessionSerial !== liveSerial) {
    claim = null;
    return null;
  }
  return claim;
}

/** The claim for whatever the engine holds now. A reporting read: never throws. */
export function currentThreadSession(): ThreadSessionClaim | null {
  try {
    // Lazy for the same reason as `currentFallbackSession`: keeps this module
    // importable without the native stack behind the engine.
    const { loadedSession } = require("./llm-engine") as typeof import("./llm-engine");
    return activeThreadSession(loadedSession()?.serial ?? null);
  } catch {
    return null;
  }
}

/** Tests only. */
export function __resetThreadSessionForTests(): void {
  claim = null;
}
