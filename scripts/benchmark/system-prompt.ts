// Builds the system prompt and per-turn time context for the benchmark,
// localized by language.
//
// SYNC CONTRACT: this file and apps/mobile/lib/orchestrator/prompt-builder.ts
// must keep the same structure and shared wording — the benchmark validates the
// prompt shape production uses. This copy covers the Fase 0 4-tool subset (see
// tool-schema.ts) and has no memories/knowledge sections; the mobile copy adds
// the Fase 2 routing rules. Edit them together.
//
// STRUCTURE MATTERS: the system prompt is fully STATIC — no
// date/time content anywhere in it. On device, llama.rn reuses the KV cache
// for the longest common token prefix across completions; a date anywhere in
// the system prompt would sit between the cached prefix and the conversation
// history and re-prefill the history on every clock tick. Don't move the date
// context back into the system prompt.
//
// The [Contesto temporale: ...] line is also CONDITIONAL: a user message
// gets one only when it says something temporal. The previous layout ("V4" in
// the old numbering) put it on every message,
// and on-device testing found that a 0.6B-4B model reads a bracketed block of
// live data at the top of its input as subject matter — "This is a new
// message." came back with the current date. 30 of the 100 prompts here are
// general_chat, so this benchmark is where that regression shows up: they now
// reach the model as bare text, which is the whole point.
//
// The gate is imported from the mobile source rather than copied. It is a
// forty-odd-pattern recognizer, and two drifting copies of it would quietly
// mean the benchmark had stopped measuring the prompt production ships.
//
// Archived baselines: V2 (97.8% easy+medium tool accuracy, Fase 0) at
// archive/system-prompt-v2-fase0.ts; V3 (stable prefix + volatile date tail,
// 98.9%/100% on the 2026-07-01 re-run) at archive/system-prompt-v3-fase4.ts.
// V4 — the unconditional per-turn context this layout replaces — has no
// archived copy:
// it is this file minus the gate, and its general_chat numbers are the ones
// the device failures say not to trust.

import { formatToolsForPrompt } from "./tool-schema.js";
import { hasTemporalEvidence } from "../../apps/mobile/lib/scheduling/grounding.js";

export interface TurnContextParams {
  lang: "it" | "en";
  datetime: string; // ISO 8601, minute precision, e.g. "2026-03-08T14:30"
}

const pad2 = (n: number): string => n.toString().padStart(2, "0");

// LOCAL date math. new Date(str) parses an offset-less ISO string as LOCAL
// time, but toISOString() renders UTC — mixing them made "tomorrow" off by a
// day near midnight in non-UTC zones (the same bug the mobile date-utils
// fixed). Format from local components instead.
export function getTomorrow(datetime: string): string {
  const d = new Date(datetime);
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function getDayOfWeek(datetime: string, lang: "it" | "en"): string {
  const d = new Date(datetime);
  const days_it = [
    "domenica",
    "lunedì",
    "martedì",
    "mercoledì",
    "giovedì",
    "venerdì",
    "sabato",
  ];
  const days_en = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ];
  return lang === "it" ? days_it[d.getDay()] : days_en[d.getDay()];
}

// Mirrors mobile buildTurnContext: one bracketed line carrying the weekday,
// the datetime, today and tomorrow (small models are unreliable at date
// arithmetic, so tomorrow stays precomputed). No time zone — turning "Friday"
// into a date needs none, and it was the most data-shaped field in the line.
export function buildTurnContext(params: TurnContextParams): string {
  const { lang, datetime } = params;
  const dayOfWeek = getDayOfWeek(datetime, lang);
  const today = datetime.split("T")[0];
  const tomorrow = getTomorrow(datetime);

  if (lang === "it") {
    return `[Contesto temporale: ${dayOfWeek} ${datetime}. Oggi: ${today}. Domani: ${tomorrow}]`;
  }
  return `[Time context: ${dayOfWeek} ${datetime}. Today: ${today}. Tomorrow: ${tomorrow}]`;
}

// Mirrors mobile needsTimeContext: only a message that says something
// temporal gets the clock in front of it.
export function needsTimeContext(text: string, lang: "it" | "en"): boolean {
  return hasTemporalEvidence(text, lang);
}

// A user message as the model sees it: time context first line when the
// message needs one, the user's own words alone when it doesn't.
export function annotateUserMessage(
  params: TurnContextParams,
  text: string,
): string {
  if (!needsTimeContext(text, params.lang)) return text;
  return `${buildTurnContext(params)}\n${text}`;
}

export function buildSystemPrompt(lang: "it" | "en"): string {
  const toolsBlock = formatToolsForPrompt(lang);

  if (lang === "it") {
    return `Sei Vesta, un assistente personale che gira localmente sul dispositivo dell'utente.
Rispondi in italiano.

Quando l'utente chiede di eseguire un'azione, rispondi ESCLUSIVAMENTE con un JSON valido in questo formato:
{
  "tool": "nome_del_tool",
  "parameters": { ... },
  "message": "Messaggio di conferma per l'utente"
}

Quando l'utente fa una domanda generica o vuole conversare, rispondi normalmente in testo libero. NON generare JSON per domande generiche, richieste creative, o conversazioni.

REGOLE:
- Gli orari devono essere in formato HH:MM 24 ore (es. "07:30" per le 7 e mezza, "15:00" per le 3 del pomeriggio)
- Le date devono essere in formato ISO 8601 "YYYY-MM-DDTHH:MM:SS"
- SOLO ALCUNI messaggi dell'utente iniziano con una riga [Contesto temporale: ...]. Non è testo dell'utente ma un appunto di sistema: serve unicamente a convertire in data assoluta un riferimento temporale che l'utente ha già fatto. Non citarla, non menzionarla, non rispondere ad essa. Quando non c'è vuol dire che non serve: rispondi al messaggio e basta
- "Stasera" significa oggi; usa le 19:00 come orario predefinito se non specificato. "Stanotte" significa oggi dopo le 23:00 o domani prima delle 06:00
- "Mattina" senza orario specifico: usa le 09:00. "Pomeriggio" senza orario: usa le 15:00
- I parametri NON obbligatori possono essere omessi. NON chiedere end time, durata, o altri parametri opzionali
- Chiedi chiarimento SOLO se manca un parametro OBBLIGATORIO e non è deducibile dal contesto
- Quando l'utente dice "ricordami" o "promemoria", usa set_reminder. Quando dice "fissa", "appuntamento", "evento", "calendario", usa create_event
- "Entro" una data significa impostare il promemoria/evento a quella data
- Il giorno della settimana (es. "giovedì", "venerdì") si riferisce al PROSSIMO di quel giorno
- Rispondi SOLO con JSON quando l'utente chiede un'AZIONE (sveglia, evento, promemoria)
- Rispondi in testo libero quando l'utente fa una DOMANDA o vuole CONVERSARE

Strumenti disponibili:

${toolsBlock}

Se la richiesta non corrisponde a nessuno strumento d'azione, rispondi in testo libero come conversazione generale.`;
  }

  return `You are Vesta, a personal assistant running locally on the user's device.
Respond in English.

When the user asks you to perform an action, respond EXCLUSIVELY with valid JSON in this format:
{
  "tool": "tool_name",
  "parameters": { ... },
  "message": "Confirmation message for the user"
}

When the user asks a general question or wants to chat, respond normally in plain text. Do NOT generate JSON for general questions, creative requests, or conversations. Stories, poems, lists, counting, explanations and other writing are conversation, not actions: always write them out in full, in plain text.

RULES:
- Times must be in HH:MM 24-hour format (e.g., "07:30" for 7:30 AM, "15:00" for 3 PM)
- Dates must be in ISO 8601 format "YYYY-MM-DDTHH:MM:SS"
- ONLY SOME user messages begin with a [Time context: ...] line. It is not the user's text but a system note, and its only use is turning a time or date the user already mentioned into an absolute value. Never quote it, never mention it, never answer it. When it is absent it is not needed: just answer the message
- "Tonight" means today; default to 19:00 if no specific time given. "Late tonight" means today after 23:00 or tomorrow before 06:00
- "Morning" without specific time: default to 09:00. "Afternoon" without time: default to 15:00
- Non-required parameters CAN be omitted. Do NOT ask for end time, duration, or other optional parameters
- Ask for clarification ONLY when a REQUIRED parameter is missing and cannot be inferred from context
- When the user says "remind me" or "reminder", use set_reminder. When they say "schedule", "appointment", "event", "calendar", use create_event
- "By" a date means set the reminder/event on that date
- Day of the week (e.g., "Monday", "Thursday") refers to the NEXT occurrence of that day
- Respond ONLY with JSON when the user asks for an ACTION (alarm, event, reminder)
- Respond in plain text when the user asks a QUESTION or wants to CHAT

Available tools:

${toolsBlock}

If the request doesn't match any action tool, respond in plain text as general conversation.`;
}
