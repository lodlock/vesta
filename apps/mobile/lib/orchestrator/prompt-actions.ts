// Which phone actions a chat's prompt explains to the model.
//
// The full instructions are about 1,600 tokens. Most chats never ask for an action, and a small
// model reads the instructions as subject matter (docs/BUGS.md #137). So a group of actions is
// added when a message of the chat first points to it, and it then stays for the rest of the chat.
// The result depends on nothing but the user's messages: a prompt that has been read once stays the
// same until a message brings a new group, and only that one turn reads the chat again.
//
// The test is generous on purpose. A group too many costs tokens; a group too few costs the user
// their request, although the prompt then says that nothing was done. It grants nothing: what the
// model proposes still passes the guards of the dispatcher.

import { familiesIn } from "../guards/utterance";
import { hasTemporalEvidence } from "../scheduling/grounding";
import type { Language } from "./types";

/** In the order in which they stand in the prompt. */
export const ACTION_GROUPS = ["schedule", "clock", "people", "places", "documents"] as const;
export type ActionGroup = (typeof ACTION_GROUPS)[number];

export const GROUP_TOOLS: Record<ActionGroup, readonly string[]> = {
  schedule: ["set_alarm", "create_event", "set_reminder", "set_timer", "get_calendar_events"],
  clock: ["get_time"],
  people: ["search_contacts", "make_call", "send_sms"],
  places: ["navigate_to"],
  documents: ["query_document"],
};

// Both languages always: an Italian sentence in an English chat is still a request.
const WORDS: Record<ActionGroup, RegExp> = {
  schedule:
    /\b(alarms?|timers?|countdown|remind\w*|calendar\w*|agenda|appointments?|events?|schedul\w*|meetings?|wake|plans? for|svegli\w*|ricorda\w*|promemoria|calendari\w*|appuntament\w*|event[oi]|impegn\w*|riunion\w*|fissa\w*|prenot\w*|conto alla rovescia)\b/i,
  clock:
    /\b(times?|clocks?|dates?|today|day is|what day|zones?|hours?|or[ae]|orari\w*|giorn[oi]|data|oggi|fus[oi])\b/i,
  people:
    /\b(calls?|calling|phones?|ring|dial\w*|texts?|texting|sms|messages?|contacts?|numbers?|address book|chiama\w*|telefon\w*|messaggi\w*|scriv\w* a|manda\w*|invia\w*|contatt\w*|rubrica|numer[oi])\b/i,
  places:
    /\b(navigat\w*|directions?|routes?|maps?|drive|take me|way to|get to|go to|how far|naviga\w*|indicazion\w*|strada|mapp[ae]|portami|guidami|arriv\w*|andare a|percors\w*)\b/i,
  documents:
    /\b(documents?|pdfs?|files?|contracts?|papers?|manuals?|invoices?|reports?|notes|document[oi]|contratt\w*|manual[ei]|fattur\w*|relazion\w*|appunti)\b/i,
};

export function actionGroupsIn(text: string, lang: Language): ActionGroup[] {
  return ACTION_GROUPS.filter((group) =>
    WORDS[group].test(text) ||
    // The prompt explains the time note, so the two must come together.
    (group === "schedule" && (hasTemporalEvidence(text, lang) || familiesIn(text, lang).length > 0)));
}

/** The groups for a whole chat: everything that any of its user messages points to. */
export function actionGroupsFor(userTexts: readonly string[], lang: Language): ActionGroup[] {
  const found = new Set(userTexts.flatMap((text) => actionGroupsIn(text, lang)));
  return ACTION_GROUPS.filter((group) => found.has(group));
}
