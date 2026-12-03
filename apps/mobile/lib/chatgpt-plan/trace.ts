/**
 * Process-local record of ChatGPT-plan auth events, for Diagnostics.
 *
 * Classifications only: an event name, a LODNARB profile id and an outcome code. Never a token,
 * an authorization code, a PKCE verifier, state, nonce, an ID token or an authorization URL —
 * and every string is passed through the shared `redactSecrets` boundary anyway, because this
 * record is displayed and exported. Bounded; a restart clears it.
 */

import { redactSecrets } from "../diagnostics/secret-redaction";

export type ChatGptPlanTraceEvent =
  | "sign_in_started"
  | "sign_in_result"
  | "registration_saved"
  | "refresh"
  | "secret_unreadable"
  | "sign_out"
  | "models"
  | "active_profile"
  /** One remote ChatGPT-plan chat turn's outcome (classification only). */
  | "remote_turn";

export interface ChatGptPlanTraceEntry {
  readonly at: number;
  readonly event: ChatGptPlanTraceEvent;
  readonly profileId: string | null;
  readonly outcome: string;
}

const MAX_ENTRIES = 40;
let entries: ChatGptPlanTraceEntry[] = [];

export function recordChatGptPlanTrace(e: { event: ChatGptPlanTraceEvent; profileId: string | null; outcome: string; at?: number }): void {
  entries = [...entries, { at: e.at ?? Date.now(), event: e.event, profileId: e.profileId, outcome: redactSecrets(e.outcome) }]
    .slice(-MAX_ENTRIES);
}

export function chatGptPlanTraces(): readonly ChatGptPlanTraceEntry[] {
  return entries;
}

export function __resetChatGptPlanTraceForTests(): void {
  entries = [];
}
