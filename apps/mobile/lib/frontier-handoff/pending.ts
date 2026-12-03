/**
 * Pending explicit-provider handoffs: LODNARB's own record of a request that has not been
 * dispatched yet. Pure state; the executor drives it.
 *
 * Why it exists: a ChatGPT Voice VIEW intent fired while the device was locked did nothing
 * visible, and ChatGPT Voice then launched about ten minutes later, right after unlock,
 * without LODNARB sending anything again. Android had queued it. LODNARB must not rely on that.
 * So a lock-sensitive request is never dispatched while locked. LODNARB holds it here, and
 * once the device is usable again it decides: dispatch it once, ask again, or let it expire.
 *
 * Process-memory only, deliberately:
 *   - a pending handoff lives at most the freshness window (minutes);
 *   - the request text is already in the conversation's own message row, so persisting it
 *     again would only duplicate user text;
 *   - process death therefore CANCELS every pending handoff, which is the safe direction —
 *     a restart never launches anything.
 * The payload is dropped the moment a record reaches a terminal state.
 */

import type { HandoffCapabilityId } from "../frontier/types";

// ---------------------------------------------------------------------------
// Freshness
// ---------------------------------------------------------------------------

/**
 * How long a held request stays actionable, measured from when the user made it.
 * Constants rather than settings for now (PLANNED: user-configurable, and stricter windows
 * for more consequential transports). Every caller takes the policy as a parameter.
 */
export interface FreshnessPolicy {
  /** Below this age a held request may complete on unlock without asking again. */
  readonly autoCompleteWithinMs: number;
  /** Below this age (and at/after the one above) it needs a renewed confirmation. Beyond: expired. */
  readonly reconfirmWithinMs: number;
}

export const DEFAULT_FRESHNESS_POLICY: FreshnessPolicy = Object.freeze({
  autoCompleteWithinMs: 5 * 60_000,
  reconfirmWithinMs: 10 * 60_000,
});

export type Freshness = "fresh" | "reconfirm" | "expired";

/**
 * A clock that runs backwards cannot establish age, so it asks again rather than sending
 * automatically (and an unknown age is never treated as fresh).
 */
export function freshnessOf(createdAt: number, now: number, policy: FreshnessPolicy): Freshness {
  const age = now - createdAt;
  if (!Number.isFinite(age) || age < 0) return "reconfirm";
  if (age < policy.autoCompleteWithinMs) return "fresh";
  if (age < policy.reconfirmWithinMs) return "reconfirm";
  return "expired";
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export type HandoffSurface = "chat" | "assist";

/** Who made the request. Confirm/cancel must come from the same owner. */
export interface HandoffOrigin {
  readonly surface: HandoffSurface;
  readonly conversationId: string | null;
  /** The persisted user message the request came from, when there is one. */
  readonly messageId: string | null;
}

export type PendingState =
  /** Waiting for the user's first confirmation. */
  | "awaiting_confirmation"
  /**
   * Ready to dispatch, held because the device is not usable: keyguard showing, or LODNARB not
   * in the foreground. Re-evaluated on an unlock hint or the next foreground; expires by age.
   */
  | "awaiting_device"
  /** Held past the auto-complete window: the user must say they still want it. */
  | "awaiting_reconfirmation"
  /** Claimed by one executor path (revalidating, checking lock). Nothing else may act. */
  | "validating"
  /** The launch call is in flight. Too late to cancel. */
  | "launching"
  // Terminal:
  | "launched"
  | "failed"
  | "cancelled"
  | "expired"
  | "refused";

export const AWAITING_USER: readonly PendingState[] = ["awaiting_confirmation", "awaiting_reconfirmation"];
export const HELD: readonly PendingState[] = ["awaiting_confirmation", "awaiting_device", "awaiting_reconfirmation"];
const TERMINAL: readonly PendingState[] = ["launched", "failed", "cancelled", "expired", "refused"];

export const isTerminal = (s: PendingState): boolean => TERMINAL.includes(s);

export type ConfirmationState = "required" | "waived" | "accepted";

export interface PendingHandoff {
  readonly id: string;
  readonly origin: HandoffOrigin;
  readonly providerId: string;
  /** Display name at request time, for messages only; every decision re-reads the catalog. */
  readonly providerName: string;
  readonly transportId: string;
  readonly capability: HandoffCapabilityId;
  /** The request text, in memory only, and only until the record is terminal. */
  readonly payload: string | null;
  readonly payloadChars: number;
  /** The planned intent's target identity at request time (see `intentTargetKey`). */
  readonly targetKey: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly state: PendingState;
  readonly confirmation: ConfirmationState;
  /** A cancel that arrived while the record was claimed; honoured before launch. */
  readonly cancelRequested: boolean;
  /** The message that shows the user this record's open question, when the UI attached one. */
  readonly promptMessageId: string | null;
}

/** How many finished records are kept (payload-free) for diagnostics. */
const MAX_TERMINAL = 20;

export class PendingHandoffRegistry {
  private readonly records = new Map<string, PendingHandoff>();

  create(r: Omit<PendingHandoff, "updatedAt" | "cancelRequested" | "promptMessageId">): PendingHandoff {
    if (this.records.has(r.id)) throw new Error(`pending handoff ${r.id} already exists`);
    const rec: PendingHandoff = { ...r, updatedAt: r.createdAt, cancelRequested: false, promptMessageId: null };
    this.records.set(r.id, rec);
    return rec;
  }

  get(id: string): PendingHandoff | null {
    return this.records.get(id) ?? null;
  }

  /**
   * Moves `id` to `to` only if it is currently in one of `from`. Synchronous, so two paths
   * racing for the same record cannot both win: this is the duplicate-dispatch guard.
   */
  transition(id: string, from: readonly PendingState[], to: PendingState, now: number,
    patch: Partial<Pick<PendingHandoff, "confirmation">> = {}): PendingHandoff | null {
    const cur = this.records.get(id);
    if (!cur || !from.includes(cur.state)) return null;
    const next: PendingHandoff = {
      ...cur,
      ...patch,
      state: to,
      updatedAt: now,
      ...(isTerminal(to) ? { payload: null } : {}),
    };
    this.records.set(id, next);
    if (isTerminal(to)) this.prune();
    return next;
  }

  requestCancel(id: string, now: number): PendingHandoff | null {
    const cur = this.records.get(id);
    if (!cur || isTerminal(cur.state)) return null;
    const next = { ...cur, cancelRequested: true, updatedAt: now };
    this.records.set(id, next);
    return next;
  }

  /**
   * Moves a record that is still held — waiting for the user's yes, or confirmed and waiting for
   * the device — to a new owner (an assistant or lock-screen turn handed to a conversation by
   * Open chat). Same id, same state, same payload, same `createdAt`: it is the SAME request, so
   * it can still dispatch at most once and its freshness is unchanged. Refused unless the current
   * owner matches `from`.
   */
  reassign(id: string, from: Pick<HandoffOrigin, "surface" | "conversationId">, to: HandoffOrigin,
    promptMessageId: string, now: number): PendingHandoff | null {
    const cur = this.records.get(id);
    if (!cur || !HELD.includes(cur.state)) return null;
    if (cur.origin.surface !== from.surface || cur.origin.conversationId !== from.conversationId) return null;
    const next: PendingHandoff = { ...cur, origin: to, promptMessageId, updatedAt: now };
    this.records.set(id, next);
    return next;
  }

  attachPrompt(id: string, messageId: string): void {
    const cur = this.records.get(id);
    if (cur && !isTerminal(cur.state)) this.records.set(id, { ...cur, promptMessageId: messageId });
  }

  list(states?: readonly PendingState[]): PendingHandoff[] {
    const all = [...this.records.values()];
    return (states ? all.filter((r) => states.includes(r.state)) : all).sort((a, b) => a.createdAt - b.createdAt);
  }

  private prune(): void {
    const done = this.list().filter((r) => isTerminal(r.state));
    for (const r of done.slice(0, Math.max(0, done.length - MAX_TERMINAL))) this.records.delete(r.id);
  }
}
