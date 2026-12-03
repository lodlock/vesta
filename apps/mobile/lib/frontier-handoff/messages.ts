/**
 * What LODNARB says about an explicit provider handoff, in English and Italian.
 *
 * Every provider-specific sentence is driven by a catalog FACT (submission, prompt behavior,
 * account), never by a provider name. A handoff that launched is described as exactly that:
 * LODNARB handed the request over. It never claims the provider answered, accepted the prompt,
 * or that the user is signed in.
 */

import type { Language } from "../orchestrator/types";
import type { HandoffCapabilityId, PromptBehavior, Requirement, SubmissionBehavior } from "../frontier/types";

export type HandoffStatus =
  | "launched"
  | "confirmation_required"
  | "reconfirmation_required"
  | "pending_unlock"
  | "pending_foreground"
  | "empty_payload"
  | "ambiguous_provider"
  | "ambiguous_split"
  | "provider_invalid"
  | "provider_disabled"
  | "no_transport_for_capability"
  | "transport_disabled"
  | "ambiguous_transport"
  | "target_not_configured"
  | "transport_unsupported"
  | "handoff_unavailable"
  | "lock_state_unavailable"
  | "confirmation_unsupported_on_surface"
  | "app_unavailable"
  | "launch_failed"
  | "launch_rejected"
  | "changed_while_pending"
  | "origin_invalid"
  | "expired"
  | "cancelled"
  | "not_owner"
  | "not_pending"
  | "catalog_unavailable";

/** The facts a sentence may depend on. Unknown facts are `null` and claim nothing. */
export interface HandoffFacts {
  readonly submission: SubmissionBehavior | null;
  readonly prompt: PromptBehavior | null;
  readonly account: Requirement | null;
}

export interface MessageContext {
  readonly providerName: string | null;
  readonly capability: HandoffCapabilityId | null;
  readonly payload: string | null;
  readonly facts: HandoffFacts | null;
  readonly candidates: readonly string[];
}

/** Identifies the request in a reconfirmation without reprinting a long one in full. */
const quote = (s: string) => `“${s.length > 160 ? `${s.slice(0, 157)}…` : s}”`;

function notes(c: MessageContext, lang: Language): string[] {
  const n = c.providerName ?? "";
  const f = c.facts;
  if (!f) return [];
  const out: string[] = [];
  if (f.submission === "auto_submit") {
    out.push(lang === "it" ? `${n} lo invia subito: non avrai una bozza da modificare.`
      : `${n} submits it immediately — there is no draft to edit first.`);
  }
  if (f.prompt === "appended") {
    out.push(lang === "it" ? `${n} lo aggiunge al testo non inviato già presente nel suo campo di scrittura.`
      : `${n} adds it to any unsent text already in its composer.`);
  }
  if (f.account === "required") {
    out.push(lang === "it" ? `${n} richiede l'accesso al tuo account.` : `${n} requires you to be signed in.`);
  }
  return out;
}

function confirmation(c: MessageContext, lang: Language, again: boolean): string {
  const n = c.providerName ?? "";
  if (c.capability === "voice_handoff") {
    const head = again
      ? (lang === "it" ? `Vuoi ancora aprire la modalità vocale di ${n}?` : `Do you still want me to open ${n} Voice?`)
      : (lang === "it" ? `Aprire la modalità vocale di ${n}?` : `Open ${n} Voice?`);
    const body = lang === "it"
      ? `La conversazione passa a ${n}: LODNARB non può fornirgli un testo iniziale né riceverne la risposta.`
      : `${n} takes over the conversation. LODNARB can't give it an opening prompt or hear its reply.`;
    return [head, body].join(" ");
  }
  const head = again
    ? (lang === "it" ? `Vuoi ancora inviare questa richiesta a ${n}?` : `Do you still want me to send this request to ${n}?`)
    : (lang === "it" ? `Inviare questa richiesta a ${n}?` : `Send this request to ${n}?`);
  const leaves = lang === "it"
    ? `Lascia il dispositivo e passa all'app di ${n}; LODNARB non riceve la risposta.`
    : `It leaves your device for the ${n} app, and LODNARB won't receive the answer.`;
  return [`${head} ${leaves}`, ...notes(c, lang), c.payload ? quote(c.payload) : ""].filter(Boolean).join("\n\n");
}

function launched(c: MessageContext, lang: Language): string {
  const n = c.providerName ?? "";
  if (c.capability === "voice_handoff") {
    return lang === "it"
      ? `Ho aperto la modalità vocale di ${n}. Da qui la conversazione è gestita da ${n}; LODNARB non ne riceve la risposta.`
      : `Opened ${n} Voice. ${n} handles the conversation from here; LODNARB doesn't receive its replies.`;
  }
  const sub = c.facts?.submission;
  const where = sub === "user_submits"
    ? (lang === "it" ? ` Inviala da lì quando vuoi.` : ` Submit it there when you're ready.`)
    : sub === "auto_submit"
      ? (lang === "it" ? ` ${n} la invia subito.` : ` ${n} submits it immediately.`)
      : "";
  return lang === "it"
    ? `Ho passato la richiesta all'app di ${n}.${where} LODNARB non riceve la risposta.`
    : `Handed your request to the ${n} app.${where} LODNARB doesn't receive the answer.`;
}

export function handoffMessage(status: HandoffStatus, c: MessageContext, lang: Language): string {
  const n = c.providerName ?? (lang === "it" ? "il provider" : "the provider");
  const it = lang === "it";
  const list = c.candidates.join(", ");
  switch (status) {
    case "launched": return launched(c, lang);
    case "confirmation_required": return confirmation(c, lang, false);
    case "reconfirmation_required": return confirmation(c, lang, true);
    case "pending_unlock":
      return it ? `Sblocca il telefono: la richiesta per ${n} è in attesa e non è stata ancora inviata.`
        : `Unlock your phone to continue — the request for ${n} is held and hasn't been sent yet.`;
    case "pending_foreground":
      return it ? `La richiesta per ${n} è in attesa e non è stata inviata: riapri LODNARB per continuare.`
        : `The request for ${n} is held and hasn't been sent — open LODNARB to continue.`;
    case "empty_payload":
      return it ? `Cosa vuoi chiedere a ${n}? Per esempio: “Chiedi a ${n}: …”.`
        : `What should I ask ${n}? For example: “Ask ${n}: …”.`;
    case "ambiguous_provider":
      return it ? `Quel nome corrisponde a più provider (${list}). Non ho inviato nulla.`
        : `That name matches more than one provider (${list}). Nothing was sent.`;
    case "ambiguous_split":
      return it ? `Non è chiaro dove inizia la richiesta. Usa i due punti: “Chiedi a ${n}: …”.`
        : `I can't tell where your request starts. Use a colon: “Ask ${n}: …”.`;
    case "provider_invalid":
      return it ? `Il provider ${n} non può essere usato: la sua configurazione non è valida. Non ho inviato nulla.`
        : `${n} can't be used — its configuration isn't valid. Nothing was sent.`;
    case "provider_disabled":
      return it ? `${n} è disattivato nelle impostazioni dei provider. Non ho inviato nulla.`
        : `${n} is turned off in Frontier provider settings. Nothing was sent.`;
    case "no_transport_for_capability":
      return c.capability === "voice_handoff"
        ? (it ? `${n} non ha una modalità vocale nel catalogo.` : `${n} has no voice handoff in the provider catalog.`)
        : (it ? `${n} non ha un passaggio di testo nel catalogo.` : `${n} has no text handoff in the provider catalog.`);
    case "transport_disabled":
      return it ? `Il passaggio a ${n} è disattivato o segnato come non disponibile. Non ho inviato nulla.`
        : `Handoff to ${n} is turned off or marked unavailable. Nothing was sent.`;
    case "ambiguous_transport":
      return it ? `${n} ha più modi attivi per questa richiesta (${list}) e nessuna preferenza. Disattivane uno nelle impostazioni.`
        : `${n} has several enabled ways to do this (${list}) and no preference. Turn one off in Frontier provider settings.`;
    case "target_not_configured":
      return it ? `LODNARB non ha un'app Android verificata per ${n}, quindi non invio nulla a caso.`
        : `LODNARB has no verified Android app identity for ${n}, so it won't send this to whichever app answers.`;
    case "transport_unsupported":
      return it ? `La configurazione di ${n} non descrive un passaggio che LODNARB possa eseguire.`
        : `${n}'s configuration doesn't describe a handoff LODNARB can perform.`;
    case "handoff_unavailable":
      return it ? `Questa versione di LODNARB non può ancora aprire app di provider esterni. Non ho inviato nulla a ${n}.`
        : `This build of LODNARB can't open external provider apps yet. Nothing was sent to ${n}.`;
    case "lock_state_unavailable":
      return it ? `Non riesco a verificare se il telefono è sbloccato, quindi non ho inviato nulla a ${n}.`
        : `I can't tell whether your phone is unlocked, so nothing was sent to ${n}.`;
    case "confirmation_unsupported_on_surface":
      return it ? `${n} richiede una conferma: invia la richiesta dalla chat di LODNARB.`
        : `${n} needs your confirmation first — send this from the LODNARB chat.`;
    case "app_unavailable":
      return it ? `L'app di ${n} non è installata o non accetta questa richiesta. Non è stato inviato nulla.`
        : `The ${n} app isn't installed or doesn't accept this request. Nothing was sent.`;
    case "launch_failed":
      return it ? `Non sono riuscito ad aprire ${n}. Non è stato inviato nulla.`
        : `Couldn't open ${n}. Nothing was sent.`;
    case "launch_rejected":
      return it ? `Android non ha permesso di aprire ${n}. Non è stato inviato nulla.`
        : `Android didn't allow opening ${n}. Nothing was sent.`;
    case "changed_while_pending":
      return it ? `La configurazione di ${n} è cambiata mentre la richiesta era in attesa. Non l'ho inviata: ripetila se vuoi.`
        : `${n}'s configuration changed while the request was waiting. It wasn't sent — ask again if you still want it.`;
    case "origin_invalid":
      return it ? `Il messaggio di origine non esiste più, quindi la richiesta per ${n} non è stata inviata.`
        : `The original message no longer exists, so the request for ${n} wasn't sent.`;
    case "expired":
      return it ? `La richiesta per ${n} è scaduta e non è stata inviata.`
        : `The request for ${n} expired and wasn't sent.`;
    case "cancelled":
      return it ? `Annullato. Non ho inviato nulla a ${n}.` : `Cancelled. Nothing was sent to ${n}.`;
    case "not_owner":
      return it ? `Questa richiesta appartiene a un'altra conversazione.` : `That request belongs to another conversation.`;
    case "not_pending":
      return it ? `Questa richiesta non è più in attesa.` : `That request is no longer waiting.`;
    case "catalog_unavailable":
      return it ? `Non riesco a leggere il catalogo dei provider. Non ho inviato nulla.`
        : `I couldn't read the provider catalog. Nothing was sent.`;
  }
}
