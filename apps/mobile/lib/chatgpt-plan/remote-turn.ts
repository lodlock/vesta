/**
 * Ownership of the one in-flight remote ChatGPT-plan turn, and a process-local record of recent
 * remote turns for Diagnostics.
 *
 * ## Not the engine claim
 *
 * A remote turn never takes `lib/llm/engine-owner.ts`'s claim: nothing local is loaded, locked
 * or generated for it, and holding the engine would make a background extraction or another
 * surface wait on a network request. It has its own owner with the same discipline:
 *
 *   - one turn id per logical turn, never reused;
 *   - Stop is attributed to the exact owner — a Stop pressed in another conversation does not
 *     reach it;
 *   - the request is aborted at most once, through the turn's own AbortController;
 *   - ending the turn is a no-op for a stale claim.
 *
 * Chat already serializes sends (`chat-store.isGenerating`), so at most one remote turn exists.
 */

import { redactSecrets } from "../diagnostics/secret-redaction";

export interface RemoteTurnClaim {
  readonly turnId: string;
  readonly conversationId: string;
  readonly userMessageId: string;
  readonly profileId: string;
  readonly signal: AbortSignal;
}

interface RemoteTurnOwner extends RemoteTurnClaim {
  readonly controller: AbortController;
  readonly startedAt: number;
  stopRequested: boolean;
}

let owner: RemoteTurnOwner | null = null;
let counter = 0;

export function beginRemoteTurn(args: {
  conversationId: string;
  userMessageId: string;
  profileId: string;
  now?: number;
}): RemoteTurnClaim | null {
  if (owner) return null;
  const now = args.now ?? Date.now();
  counter += 1;
  const controller = new AbortController();
  owner = {
    turnId: `remote-chat-${counter}-${now.toString(36)}`,
    conversationId: args.conversationId,
    userMessageId: args.userMessageId,
    profileId: args.profileId,
    signal: controller.signal,
    controller,
    startedAt: now,
    stopRequested: false,
  };
  return owner;
}

/**
 * Stop the remote turn running in `conversationId`, if there is one. Returns the turn it
 * reached, or null. Aborts once; a second press returns the same turn and aborts nothing more.
 */
export function stopRemoteTurn(authority: { conversationId: string }): { turnId: string } | null {
  if (!owner || owner.conversationId !== authority.conversationId) return null;
  if (!owner.stopRequested) {
    owner.stopRequested = true;
    owner.controller.abort();
  }
  return { turnId: owner.turnId };
}

export function remoteTurnStopRequested(claim: RemoteTurnClaim): boolean {
  return owner !== null && owner.turnId === claim.turnId && owner.stopRequested;
}

export function endRemoteTurn(claim: RemoteTurnClaim): boolean {
  if (!owner || owner.turnId !== claim.turnId) return false;
  owner = null;
  return true;
}

export function currentRemoteTurn(): { turnId: string; conversationId: string; profileId: string; startedAt: number; stopRequested: boolean } | null {
  return owner
    ? { turnId: owner.turnId, conversationId: owner.conversationId, profileId: owner.profileId, startedAt: owner.startedAt, stopRequested: owner.stopRequested }
    : null;
}

// ---------------------------------------------------------------------------
// Recent remote turns (Diagnostics). Nonsecret classifications only.
// ---------------------------------------------------------------------------

export interface RemoteTurnRecord {
  readonly turnId: string;
  readonly conversationId: string;
  readonly userMessageId: string;
  readonly profileId: string;
  readonly requestedModel: string;
  readonly responseModel: string | null;
  readonly requestId: string | null;
  readonly responseId: string | null;
  /** `response.completed`, `stopped`, `transport_interrupted`, a failure kind, … */
  readonly outcome: string;
  readonly httpStatus: number | null;
  readonly errorCode: string | null;
  readonly attempts: number;
  readonly ttftMs: number | null;
  readonly totalMs: number | null;
  readonly usage: string | null;
  readonly stopped: boolean;
  readonly at: number;
}

const MAX_RECORDS = 12;
let records: RemoteTurnRecord[] = [];

export function recordRemoteTurn(r: RemoteTurnRecord): void {
  const clean = (v: string | null) => (v === null ? null : redactSecrets(v));
  records = [
    ...records,
    { ...r, outcome: redactSecrets(r.outcome), errorCode: clean(r.errorCode), requestId: clean(r.requestId), responseId: clean(r.responseId) },
  ].slice(-MAX_RECORDS);
}

export function recentRemoteTurns(): readonly RemoteTurnRecord[] {
  return records;
}

export function __resetRemoteTurnsForTests(): void {
  owner = null;
  records = [];
}
