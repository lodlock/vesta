// The last question asked of an action before LODNARB performs it:
//
//     is this the action the user asked for, aimed at the thing they named?
//
// WHY A THIRD GUARD
//
// LODNARB already refuses two kinds of bad call. `lib/router/grounding.ts` refuses
// an argument with no evidence in the request; `lib/scheduling/grounding.ts`
// refuses a temporal value the user never gave. Both are per-ARGUMENT, and a call
// can pass both while being wrong about the whole request. Five shapes of that,
// every one of them observed:
//
//   G1  "Call Irene or Tommaso."                make_call(contact: "Irene")
//       Two people were offered. LODNARB chose one. The argument is in the request,
//       which is precisely why grounding admits it.
//
//   G2  "Set an alarm on my wife's phone        set_alarm(time: "18:00")
//        for 6."
//       LODNARB has no access to another handset. The alarm rang here.
//
//   G3  "Call Bianca… actually no, just         make_call(contact: "Bianca")
//        text her that I'm outside."
//       The call was withdrawn by the same sentence that replaced it.
//
//   G4  "Let Irene know."                       send_sms(contact: "Irene",
//                                                        text: "Let Irene know")
//       The user never said what the message should say, so the required field
//       was filled from the instruction — the same pressure that produced a
//       fabricated 07:00 for "Wake me up."
//
//   H2  "Text Noemi that I set an alarm         set_alarm(time: "18:00")
//        for 6."
//       An alarm was MENTIONED inside the content of a message. The requested
//       action is the message.
//
// THE DIRECTION IS ALWAYS THE SAME: REFUSE, NEVER CHOOSE
//
// Every rule below returns a refusal or nothing. None of them repairs a call,
// picks between two people, retargets an action or rewrites an argument. That is
// the same fail-closed direction `lib/router/temporal.ts` takes and for the same
// reason: a proposal quietly rewritten is one the eval corpus scores as correct
// and the device executes as something else, and the divergence would never be
// visible. A refusal costs an escalation; a silent substitution costs the user
// something real.
//
// IT IS BACKEND-NEUTRAL AND ENGINE-BLIND
//
// Nothing here can see which router produced a call, which model produced it, or
// whether a model produced it at all — the parameters are a tool name, its
// arguments, the user's words and a language. There is deliberately nowhere to
// pass an engine id, so a rule cannot come to depend on one and a second engine
// cannot arrive exempt from it.
//
// WHERE IT RUNS, AND WHY IN MORE THAN ONE PLACE
//
//   the parser fast path   `lib/scheduling/parse.ts` DECLINES a remote-device
//                          request and a leading message request outright, so no
//                          local alarm is ever built from one.
//   router admission       `lib/router/decide.ts`, as the third screen. A refusal
//                          there is `RouterRefusalKind: "unsafe"` and outcome
//                          `ask`, so the turn escalates exactly as an ungrounded
//                          or temporal refusal does.
//   the model route        `lib/orchestrator/orchestrator.ts`, BEFORE the confirm
//                          gate. A dangerous proposal is not offered for
//                          confirmation — a confirm dialog is not a safety
//                          mechanism when what it describes is wrong.
//   dispatch               `lib/orchestrator/tool-dispatcher.ts`, the last line,
//                          for every caller that says what the user said.
//
// Four checks on the same rule is the arrangement, not redundancy — the same
// reason the temporal guard runs at both router admission and dispatch.

import {
  bodyIsAllFrame,
  classOfTool,
  contactAlternative,
  contentDelimiterPresent,
  familiesIn,
  familyOfTool,
  guardText,
  leadingActionClass,
  narrowCorrectionSplit,
  reminderContentFrom,
  remoteDeviceTarget,
  triggerIndex,
  type ActionClass,
} from "./utterance";
import { schedulesSomething } from "../scheduling/grounding";
import { TOOL_FAMILY, type SchedulingAuthority } from "../scheduling/authority";
import type { Family } from "../scheduling/triggers";
import type { AmbiguityReason } from "../scheduling/parse";
import type { Language } from "../orchestrator/types";

/** Which rule refused. A value, never recovered by reading the reason. */
export type AdmissionRule =
  | "ambiguous-contact"
  | "other-device"
  | "superseded"
  | "content-mention"
  | "fabricated-body"
  | "unrequested-action";

export interface AdmissionRefusal {
  rule: AdmissionRule;
  /** One structural line, in English, for diagnostics and logs. */
  reason: string;
  /** What the user is told, in their language. */
  message: string;
  /**
   * For `unrequested-action` only: what LODNARB actually saw instead of a request it could act
   * on, which is what the sentence above is written from. A value, for diagnostics; see
   * {@link UnrequestedBasis}.
   */
  basis?: UnrequestedBasis;
}

/** Tools whose target is a person in the address book. */
const CONTACT_TOOLS = new Set(["make_call", "send_sms"]);

/** Tools whose required text field is a body the user has to have supplied. */
const BODY_FIELD: Record<string, string> = {
  send_sms: "text",
  set_reminder: "text",
};

/**
 * Why this call must not run, or null when it may.
 *
 * `utterance` is the user's own words, unmodified. Without them there is nothing
 * to compare a proposal against, so a caller that has none gets `null` — every
 * rule here is a reading of the request, and an explicit programmatic call (the
 * local MCP server) has no request to read. That is the same answer
 * `ungroundedTemporalValue` gives an `api` grounding, for the same reason: the
 * parameters ARE the input.
 */
export function admissionRefusal(
  tool: string,
  parameters: Record<string, unknown>,
  utterance: string | undefined,
  lang: Language = "en",
): AdmissionRefusal | null {
  if (!utterance) return null;
  const text = guardText(utterance);
  if (text.length === 0) return null;

  // Ordered from the most specific claim to the least, so a call that breaks
  // several rules is reported by the one that says the most about it.
  return (
    otherDeviceRefusal(tool, text, lang) ??
    supersededRefusal(tool, text, lang) ??
    contentMentionRefusal(tool, text, lang) ??
    ambiguousContactRefusal(tool, parameters, text, lang) ??
    fabricatedBodyRefusal(tool, parameters, text, lang)
  );
}

// ── G1: a choice of people is not a target ──────────────────────────────────

function ambiguousContactRefusal(
  tool: string,
  parameters: Record<string, unknown>,
  text: string,
  lang: Language,
): AdmissionRefusal | null {
  if (!CONTACT_TOOLS.has(tool)) return null;
  const contact = parameters.contact;
  if (typeof contact !== "string" || contact.trim().length === 0) return null;

  const alternative = contactAlternative(text, contact, lang);
  if (!alternative) return null;

  return {
    rule: "ambiguous-contact",
    reason:
      `${tool} was given contact "${contact.trim()}", and the request offers ` +
      `"${alternative.phrase}" — LODNARB does not choose between two people`,
    message:
      lang === "it"
        ? "Hai indicato più di una persona, quindi non ho fatto nulla. Chi devo contattare?"
        : "You named more than one person, so I haven't done anything. Which one?",
  };
}

// ── G2 / H1: another person's device ────────────────────────────────────────

function otherDeviceRefusal(
  tool: string,
  text: string,
  lang: Language,
): AdmissionRefusal | null {
  // The four tools that arm something at a time, read from the scheduling
  // guard's own table rather than restated — a tool that becomes a scheduling
  // tool becomes covered here at the same moment.
  if (!schedulesSomething(tool)) return null;

  const target = remoteDeviceTarget(text, lang, reminderContentFrom(text, lang));
  if (!target) return null;

  return {
    rule: "other-device",
    reason:
      `${tool} was proposed for a request aimed at "${target}", which is not this ` +
      "device; LODNARB has no way to schedule anything on another handset",
    message:
      lang === "it"
        ? "Posso impostare sveglie, timer e promemoria solo su questo dispositivo."
        : "I can only set alarms, timers and reminders on this device.",
  };
}

// ── G3: withdrawn in the same breath ────────────────────────────────────────

function supersededRefusal(
  tool: string,
  text: string,
  lang: Language,
): AdmissionRefusal | null {
  const family = familyOfTool(tool);
  if (family === null) return null;

  const split = narrowCorrectionSplit(text, lang);
  if (!split) return null;

  // All four conditions are required. Drop any one of them and the rule starts
  // refusing ordinary corrections:
  //
  //   asked before        without it, "no wait, text her" would refuse an SMS
  //                       nobody had asked for earlier either.
  //   NOT restated after  "Call Bianca, no wait, call her at six" is a value
  //                       correction to the same action.
  //   a DIFFERENT family
  //   after               "Set a timer for 5 minutes, actually no, 10 minutes"
  //                       corrects the duration, not the action, and the timer
  //                       must still run.
  if (triggerIndex(split.before, lang, family) === -1) return null;
  if (triggerIndex(split.after, lang, family) !== -1) return null;
  const replacements = familiesIn(split.after, lang).filter((other) => other !== family);
  if (replacements.length === 0) return null;

  return {
    rule: "superseded",
    reason:
      `${tool} is the action stated before "${split.marker}", and the request ` +
      `continues with ${replacements.join(", ")} instead`,
    message:
      lang === "it"
        ? "Hai cambiato idea a metà frase, quindi non ho fatto nulla. Cosa devo fare?"
        : "You changed your mind mid-sentence, so I haven't done anything. Which should I do?",
  };
}

// ── H2: an action named inside another action's content ─────────────────────

function contentMentionRefusal(
  tool: string,
  text: string,
  lang: Language,
): AdmissionRefusal | null {
  const proposed = classOfTool(tool);
  if (proposed === null) return null;

  // The operative clause: what the request settled on. Reading the WHOLE
  // utterance would get "Set a timer for five minutes, actually no, text Anna"
  // backwards — the leading class there belongs to the action that was
  // withdrawn. So when a correction is followed by a clause that names an action
  // at all, that clause is the request.
  const split = narrowCorrectionSplit(text, lang);
  const operative =
    split && familiesIn(split.after, lang).length > 0 ? split.after : text;

  const leading = leadingActionClass(operative, lang);
  if (leading === null || leading === proposed) return null;

  return {
    rule: "content-mention",
    reason:
      `${tool} is a ${proposed} action and the request leads with a ${leading} ` +
      "action; the proposed action is only mentioned inside the other one's content",
    message: contentMentionMessage(leading, lang),
  };
}

function contentMentionMessage(leading: ActionClass, lang: Language): string {
  if (leading === "communicate") {
    return lang === "it"
      ? "Mi sembrava un messaggio da mandare, non un'azione da eseguire, quindi non ho impostato nulla."
      : "That read as a message to send rather than an action to run, so I haven't set anything.";
  }
  return lang === "it"
    ? "Mi sembrava una richiesta di sveglia o promemoria, non un messaggio, quindi non ho inviato nulla."
    : "That read as a reminder or alarm rather than a message, so I haven't sent anything.";
}

// ── G4: a body made out of the command ──────────────────────────────────────

function fabricatedBodyRefusal(
  tool: string,
  parameters: Record<string, unknown>,
  text: string,
  lang: Language,
): AdmissionRefusal | null {
  const field = BODY_FIELD[tool];
  if (field === undefined) return null;
  const body = parameters[field];
  if (typeof body !== "string" || body.trim().length === 0) return null;

  // The user said where the body starts. Whether the model copied it correctly is
  // the grounding screen's question, not this one.
  if (contentDelimiterPresent(text, tool, lang)) return null;

  const target = tool === "send_sms" ? parameters.contact : null;
  if (!bodyIsAllFrame(body, tool, typeof target === "string" ? target : null)) return null;

  return {
    rule: "fabricated-body",
    reason:
      `${tool} was given ${field} "${body.trim()}", and the request supplies no ` +
      "content of its own — every word of it belongs to the command, the target's " +
      "name or the time",
    message:
      tool === "send_sms"
        ? lang === "it"
          ? "Non mi hai detto cosa scrivere, quindi non ho inviato nulla. Cosa devo scrivere?"
          : "You didn't say what the message should say, so I haven't sent anything. What should it say?"
        : lang === "it"
          ? "Non mi hai detto cosa devo ricordarti, quindi non ho impostato nulla."
          : "You didn't say what to remind you about, so I haven't set anything.",
  };
}

// ── U1: an action the user's own request did not establish ─────────────────
//
// Every rule above reads a request that DOES ask for an action and asks whether
// the proposal is that action, aimed at the right thing. None of them asks the
// prior question — did the user ask for an action of this kind at all? — and
// the temporal guard cannot: it asks only whether the words contain ANY
// temporal expression for a value to have come from. So "Let's try this on
// default now" passed both, because "now" is temporal, and a set_alarm the
// model had copied from an EARLIER, refused proposal still replayed in its
// history ran at the minute in the turn's time context (build 1094, #76).
//
// The rule: a model-proposed call that arms something at a time may run only
// with a `SchedulingAuthority` for exactly its family — a fact the
// deterministic parser established about the user's words, this turn or as the
// validated answer to its own clarification in this conversation. See
// `lib/scheduling/authority.ts`. There is deliberately no string parameter:
// the transcript is context, not authority, and a raw utterance — this turn's
// or a previous one's — is exactly what a trigger word in a question, a
// negation or an incidental mention used to authorize an alarm through.
//
// Separate from `admissionRefusal` because the authority exists only on the
// model route, where it is applied before the confirm gate; the router lane and
// the dispatcher are unchanged. Only refuses, like every rule here; a new
// refusal, so `ROUTER_ADMISSION_POLICY_VERSION` is unchanged.

/**
 * What LODNARB saw instead of a request it could act on, when it refuses an unrequested
 * scheduling call. It decides the SENTENCE, never the refusal (BUGS #118): every basis refuses
 * exactly the calls the null-evidence form refuses.
 *
 *   no-request           nothing this turn was recognized as a request for any scheduling
 *                        action. The model may well have understood the user correctly; what
 *                        is true is that LODNARB could not confirm it, so that is what is said.
 *   unanswered-question  the conversation was waiting on LODNARB's own question for THIS
 *                        family, and the reply did not answer it in a form LODNARB could read.
 *                        The user DID ask; "you didn't ask" would be false (the 1212 incident).
 *   other-family         the request LODNARB recognized (or the question it asked) was for a
 *                        different family than the call.
 *   withheld             the utterance named the action and negated or withdrew it.
 *
 * Genuine ambiguity and an unreadable time-shaped answer never reach this guard: the
 * deterministic layer asks about them itself. A denied permission is a dispatch outcome
 * (`ToolCallResult.errorCode: "permission_denied"`), not an admission refusal.
 */
export type UnrequestedBasis = "no-request" | "unanswered-question" | "other-family" | "withheld";

/**
 * Structural facts the deterministic layer established this turn, for the refusal's wording.
 *
 * Deliberately no string: the transcript and the utterance are context, never authority, and
 * nothing here can make this guard admit a call. See the `unrequestedActionRefusal` tests.
 */
export interface UnrequestedEvidence {
  /** The scheduling question this conversation was waiting on, taken this turn and not answered. */
  pending?: { family: Family; reason: AmbiguityReason } | null;
  /** The current utterance negated or withdrew the request it mentioned (`withholdsRequest`). */
  withheld?: boolean;
}

const NO_EVIDENCE: UnrequestedEvidence = {};

const FAMILY_NOUN: Record<Language, Record<Family, string>> = {
  en: { alarm: "an alarm", timer: "a timer", reminder: "a reminder", calendar: "a calendar event" },
  it: { alarm: "una sveglia", timer: "un timer", reminder: "un promemoria", calendar: "un evento" },
};

const FAMILY_THE: Record<Language, Record<Family, string>> = {
  en: { alarm: "the alarm", timer: "the timer", reminder: "the reminder", calendar: "the event" },
  it: { alarm: "la sveglia", timer: "il timer", reminder: "il promemoria", calendar: "l'evento" },
};

const FAMILY_EXAMPLE: Record<Language, Record<Family, string>> = {
  en: {
    alarm: "“set an alarm for 7 am”",
    timer: "“set a timer for 10 minutes”",
    reminder: "“remind me at 6 pm to call Anna”",
    calendar: "“add lunch with Marco tomorrow at 1 pm to my calendar”",
  },
  it: {
    alarm: "“imposta una sveglia alle 7”",
    timer: "“imposta un timer di 10 minuti”",
    reminder: "“ricordami alle 18 di chiamare Anna”",
    calendar: "“aggiungi pranzo con Marco domani alle 13 al calendario”",
  },
};

function unrequestedMessage(
  family: Family,
  basis: UnrequestedBasis,
  evidence: UnrequestedEvidence,
  lang: Language,
): string {
  const it = lang === "it";
  const noun = FAMILY_NOUN[lang][family];
  const example = FAMILY_EXAMPLE[lang][family];
  switch (basis) {
    case "unanswered-question": {
      // Not "I couldn't read a time": the reply may hold a perfectly readable time in a form the
      // answer reader does not accept ("actually, make it 8 PM"). What is true in every case is
      // that LODNARB could not use it as the answer.
      const the = FAMILY_THE[lang][family];
      return it
        ? `Non ho potuto usare la tua risposta come risposta alla mia domanda per ${the}, quindi non ho impostato nulla. Ripeti la richiesta completa, per esempio ${example}.`
        : `I couldn't use your reply as the answer to my question about ${the}, so I haven't set anything. Please say the whole request again, for example ${example}.`;
    }
    case "other-family": {
      const asked = FAMILY_NOUN[lang][evidence.pending!.family];
      return it
        ? `La tua richiesta riguardava ${asked}, non ${noun}, quindi non ho impostato ${noun}.`
        : `Your request was for ${asked}, not ${noun}, so I haven't set ${noun}.`;
    }
    case "withheld":
      return it
        ? `Il tuo messaggio diceva di non farlo, quindi non ho impostato ${noun}.`
        : `Your message said not to, so I haven't set ${noun}.`;
    case "no-request":
      return it
        ? `Non ho potuto confermare dal tuo messaggio che vuoi ${noun}, quindi non ho impostato nulla. Se è così, dimmelo con i dettagli, per esempio ${example}.`
        : `I couldn't confirm from your message that you want ${noun}, so I haven't set anything. If you do, say it with the details, for example ${example}.`;
  }
}

/** Which basis the evidence supports for a call of `family`. */
function unrequestedBasis(family: Family, evidence: UnrequestedEvidence): UnrequestedBasis {
  if (evidence.withheld) return "withheld";
  if (evidence.pending) return evidence.pending.family === family ? "unanswered-question" : "other-family";
  return "no-request";
}

/**
 * Why a model-proposed scheduling call must not run because no deterministic
 * recognition of the user's request authorizes it, or null when one does.
 *
 * `evidence` shapes only the sentence the user reads (BUGS #118). Whether the call is refused is
 * decided by `tool` and `authority` alone, exactly as before.
 */
export function unrequestedActionRefusal(
  tool: string,
  authority: SchedulingAuthority | null,
  lang: Language = "en",
  evidence: UnrequestedEvidence = NO_EVIDENCE,
): AdmissionRefusal | null {
  if (!schedulesSomething(tool)) return null;
  if (authority !== null && TOOL_FAMILY[tool] === authority.family) return null;
  const family = TOOL_FAMILY[tool];
  // An authority for another family is the only "other" fact when nothing is pending.
  const worded: UnrequestedEvidence =
    !evidence.pending && authority ? { ...evidence, pending: { family: authority.family, reason: "missing-time" } } : evidence;
  const basis = unrequestedBasis(family, worded);
  return {
    rule: "unrequested-action",
    basis,
    reason:
      `${tool} was proposed, but no request of the user's was recognized as asking for ` +
      (authority ? `one (only for a ${authority.family})` : "one") +
      `; basis ${basis}` +
      (worded.pending ? ` (pending ${worded.pending.family}/${worded.pending.reason})` : "") +
      "; a temporal word, a mention or the conversation's history does not authorize it",
    message: unrequestedMessage(family, basis, worded, lang),
  };
}
