/**
 * A ChatGPT-plan chat turn that did not complete, as a structured record, plus the words and
 * the recovery action to show for it. Pure.
 *
 * Carried as `Message.planFailure`, a sibling of `content` (like `Message.failure`): nothing
 * that builds a prompt reads it, and it is held in memory only. The prose is LODNARB's own,
 * rendered in the user's language at display time; codes and request ids stay in the details
 * and Diagnostics, never in the sentence.
 *
 * Every failure is reported as a failure of THIS lane. No kind leads to another billing mode,
 * a local model, or a different profile or model.
 */

import type { Language } from "../orchestrator/types";

export type PlanFailureKind =
  /** The plan's allowance is used up (or was, and has not been retried). No reset time. */
  | "usage_limit"
  /** Plan usage availability could not be checked right now (503 class). */
  | "usage_unavailable"
  /** The account/workspace cannot use plan sharing, or the grant/client is not configured for it. */
  | "not_eligible"
  /** The request asked for something this route does not serve. */
  | "unsupported"
  /** Direct-route admission refused the request (policy, region): a 403 with no plan code. */
  | "forbidden"
  /** Credentials were not accepted after one refresh, or the grant is dead: reconnect. */
  | "needs_reconnect"
  /** The profile is signed out, or never had plan usage granted. */
  | "plan_not_authorized"
  /** The conversation's saved profile no longer exists. */
  | "profile_missing"
  /** The conversation's saved model slug is not in the account's current model list. */
  | "model_unavailable"
  | "network"
  | "server"
  | "rate_limited"
  /** The stream ended before a terminal event, with no text. */
  | "interrupted"
  /** `response.failed` / stream `error` with no text, and no more specific code. */
  | "failed"
  /** `response.incomplete` with no text. */
  | "incomplete"
  /** Stop pressed before any text arrived. */
  | "stopped"
  | "unexpected";

export type PlanFailureAction = "manage_usage" | "try_again" | "reconnect" | "choose_model" | "retry" | null;

/**
 * Every control the notice offers. A usage limit gets Manage usage AND an explicit Try again:
 * LODNARB never infers a reset, so leaving the pause is the user's deliberate retry.
 */
export function planFailureActions(kind: PlanFailureKind): Exclude<PlanFailureAction, null>[] {
  if (kind === "usage_limit") return ["manage_usage", "try_again"];
  const a = planFailureAction(kind);
  return a ? [a] : [];
}

export interface PlanTurnFailure {
  readonly version: 1;
  readonly kind: PlanFailureKind;
  readonly profileId: string;
  readonly modelSlug: string;
  /** The user message this answers for. Retry re-runs exactly that message. */
  readonly userMessageId: string;
  readonly code: string | null;
  readonly httpStatus: number | null;
  readonly requestId: string | null;
  /** Whether any text streamed before the failure (a partial answer was kept). */
  readonly partial: boolean;
}

export function planFailureAction(kind: PlanFailureKind): PlanFailureAction {
  switch (kind) {
    case "usage_limit":
      return "manage_usage";
    case "needs_reconnect":
    case "plan_not_authorized":
    case "profile_missing":
      return "reconnect";
    case "model_unavailable":
      return "choose_model";
    case "usage_unavailable":
    case "network":
    case "server":
    case "rate_limited":
    case "interrupted":
    case "failed":
    case "incomplete":
      return "retry";
    case "not_eligible":
    case "unsupported":
    case "forbidden":
    case "stopped":
    case "unexpected":
      return null;
  }
}

const WORDS: Record<PlanFailureKind, Record<Language, string>> = {
  usage_limit: {
    en: "ChatGPT plan usage limit reached. Plan requests are paused for this conversation; nothing was sent to another model or billing method.",
    it: "Limite di utilizzo del piano ChatGPT raggiunto. Le richieste al piano sono in pausa per questa conversazione; nulla è stato inviato a un altro modello o metodo di pagamento.",
  },
  usage_unavailable: {
    en: "ChatGPT plan is temporarily unavailable.",
    it: "Il piano ChatGPT non è temporaneamente disponibile.",
  },
  not_eligible: {
    en: "This ChatGPT account can't use its plan in LODNARB (account, workspace or authorization policy).",
    it: "Questo account ChatGPT non può usare il suo piano in LODNARB (criteri di account, workspace o autorizzazione).",
  },
  unsupported: {
    en: "ChatGPT plan refused this request as unsupported.",
    it: "Il piano ChatGPT ha rifiutato questa richiesta perché non supportata.",
  },
  forbidden: {
    en: "ChatGPT plan refused this request (access policy).",
    it: "Il piano ChatGPT ha rifiutato questa richiesta (criteri di accesso).",
  },
  needs_reconnect: {
    en: "ChatGPT account needs reconnecting.",
    it: "L'account ChatGPT deve essere ricollegato.",
  },
  plan_not_authorized: {
    en: "This conversation's ChatGPT account is signed out or not authorized for plan usage.",
    it: "L'account ChatGPT di questa conversazione è disconnesso o non autorizzato all'uso del piano.",
  },
  profile_missing: {
    en: "The ChatGPT account this conversation was set to no longer exists in LODNARB. Nothing was substituted.",
    it: "L'account ChatGPT scelto per questa conversazione non esiste più in LODNARB. Non è stato sostituito.",
  },
  model_unavailable: {
    en: "Selected ChatGPT model is no longer available for this account. Nothing was substituted.",
    it: "Il modello ChatGPT scelto non è più disponibile per questo account. Non è stato sostituito.",
  },
  network: {
    en: "ChatGPT plan could not be reached (network).",
    it: "Impossibile raggiungere il piano ChatGPT (rete).",
  },
  server: {
    en: "ChatGPT plan is temporarily unavailable (server error).",
    it: "Il piano ChatGPT non è temporaneamente disponibile (errore del server).",
  },
  rate_limited: {
    en: "ChatGPT plan is rate-limiting requests right now.",
    it: "Il piano ChatGPT sta limitando le richieste in questo momento.",
  },
  interrupted: {
    en: "The ChatGPT plan response was interrupted before it completed.",
    it: "La risposta del piano ChatGPT si è interrotta prima del completamento.",
  },
  failed: {
    en: "The ChatGPT plan response failed.",
    it: "La risposta del piano ChatGPT non è riuscita.",
  },
  incomplete: {
    en: "The ChatGPT plan response ended incomplete.",
    it: "La risposta del piano ChatGPT è terminata incompleta.",
  },
  stopped: {
    en: "Stopped before any answer arrived.",
    it: "Interrotta prima che arrivasse una risposta.",
  },
  unexpected: {
    en: "ChatGPT plan returned an unexpected response.",
    it: "Il piano ChatGPT ha restituito una risposta inattesa.",
  },
};

export function describePlanFailure(f: PlanTurnFailure, language: Language): string {
  return WORDS[f.kind][language];
}

export const PLAN_ACTION_LABELS: Record<Exclude<PlanFailureAction, null>, Record<Language, string>> = {
  manage_usage: { en: "Manage usage", it: "Gestisci utilizzo" },
  try_again: { en: "Try again", it: "Riprova" },
  reconnect: { en: "Reconnect", it: "Ricollega" },
  choose_model: { en: "Choose model", it: "Scegli modello" },
  retry: { en: "Retry", it: "Riprova" },
};

/** The detail line: codes and ids for whoever is debugging, never in the main sentence. */
export function planFailureDetail(f: PlanTurnFailure): string {
  return [
    `kind ${f.kind}`,
    f.code ? `code ${f.code}` : null,
    f.httpStatus !== null ? `HTTP ${f.httpStatus}` : null,
    f.requestId ? `request ${f.requestId}` : null,
    `model ${f.modelSlug}`,
  ]
    .filter((s): s is string => s !== null)
    .join(" · ");
}
