// What the user's own words say about WHICH action they asked for, and about WHO
// or WHAT it is aimed at.
//
// WHY THIS IS A SEPARATE LAYER FROM GROUNDING
//
// `lib/router/grounding.ts` asks whether an argument has evidence in the request
// and `lib/scheduling/grounding.ts` asks whether a temporal value could have come
// from it. Both are per-argument, and both pass a call that is entirely wrong
// about WHAT is being asked:
//
//   "Call Irene or Tommaso."        make_call(contact: "Irene")     — grounded
//   "Set an alarm on my wife's      set_alarm(time: "18:00")        — grounded
//    phone for 6."
//   "Call Bianca… actually no,      make_call(contact: "Bianca")    — grounded
//    just text her I'm outside."
//   "Let Irene know."               send_sms(contact: "Irene",      — grounded
//                                            text: "Let Irene know")
//   "Text Noemi that I set an       set_alarm(time: "18:00")        — grounded
//    alarm for 6."
//
// Every one of those arguments appears in the request. Grounding is the wrong
// question for them: the defect is not a fabricated value, it is that Vesta was
// asked to pick a person out of two, to act on hardware it has no access to, to
// run something the same sentence withdrew, to invent a message body out of the
// command, or to perform an action that was only ever MENTIONED inside another
// one's content.
//
// So this module answers a different set of questions, from the utterance alone:
//
//   which action class does the request lead with?   `leadingActionClass`
//   which action families does a clause name?        `familiesIn`
//   did a correction supersede the earlier clause?   `narrowCorrectionSplit`
//   is the target another person's device?           `remoteDeviceTarget`
//   is the target one of several people offered?     `contactAlternative`
//   did the user supply message/reminder content?    `contentDelimiterPresent`
//
// `lib/guards/admission.ts` turns the answers into refusals. Nothing here decides
// anything: every function is a reading of the words, and every one is pure.
//
// IT WORKS ON THE RAW UTTERANCE, NOT THE NORMALIZED ONE
//
// Deliberately, and it is the one place in the codebase that does. `normalizeUtterance`
// strips apostrophes and non-clock colons, which are exactly the two characters
// these questions turn on: "my wife's phone" becomes "my wife s phone" and
// "Text Irene: Let Marco know" loses the delimiter that proves the user wrote a
// body. The scheduling parser does not need them and this does, so the cleaning
// here is the minimum that leaves both intact.
//
// SCHEDULING VOCABULARY IS IMPORTED, NEVER RESTATED
//
// The four scheduling families' trigger words come from `SCHEDULING_TRIGGERS` in
// `lib/scheduling/triggers.ts` — the same table `parse.ts` detects families with.
// A second copy would drift, and the drift would be a family the parser
// recognizes and the guard does not, which is a guard that stops firing without
// failing a test.

import { SCHEDULING_TRIGGERS, type Family } from "../scheduling/triggers";
import type { Language } from "../orchestrator/types";

/**
 * An action the user can ask for, at the granularity the guards need.
 *
 * The four scheduling families are the parser's own (`Family`); `sms` and `call`
 * are added here because nothing else in the codebase recognizes a communication
 * request from words, and the guards have to.
 */
export type ActionFamily = Family | "sms" | "call";

/**
 * The coarse split: does the request arm something at a time, or reach a person?
 *
 * Two classes rather than seven families, and the coarseness is the point. A rule
 * that compared FAMILIES would refuse "Before my meeting at 3, remind me to print
 * the deck" — the earliest trigger there is `calendar` and the action is a
 * reminder, and they are both plainly the same kind of request. At class
 * granularity they agree, and the only mismatch left is the one worth refusing: a
 * scheduling action proposed for a message, or a message proposed for a
 * scheduling request.
 */
export type ActionClass = "schedule" | "communicate";

const SCHEDULE_FAMILIES: ActionFamily[] = ["timer", "alarm", "reminder", "calendar"];

/** Which class a family belongs to. */
export function classOfFamily(family: ActionFamily): ActionClass {
  return SCHEDULE_FAMILIES.includes(family) ? "schedule" : "communicate";
}

/** The family a dispatcher tool belongs to, or null when it is not an action. */
export function familyOfTool(tool: string): ActionFamily | null {
  switch (tool) {
    case "set_alarm":
      return "alarm";
    case "set_timer":
      return "timer";
    case "set_reminder":
      return "reminder";
    case "create_event":
      return "calendar";
    case "send_sms":
      return "sms";
    case "make_call":
      return "call";
    default:
      return null;
  }
}

/** The class a dispatcher tool belongs to, or null when it is not an action. */
export function classOfTool(tool: string): ActionClass | null {
  const family = familyOfTool(tool);
  return family === null ? null : classOfFamily(family);
}

// ── text ────────────────────────────────────────────────────────────────────

/**
 * The minimum cleaning: case, curly apostrophes, whitespace.
 *
 * Punctuation SURVIVES — see the header. `:` proves the user wrote a body and an
 * apostrophe carries a possessive, and both are load-bearing here.
 */
export function guardText(raw: string): string {
  return (raw ?? "")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc\u00b4]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** Letters (accented included), digits and an apostrophe. Everything else splits. */
const WORD_CHARS = "0-9a-z\\u00c0-\\u024f'";

/** Word tokens of a guard text, apostrophes kept inside a word and trimmed off its ends. */
export function guardTokens(text: string): string[] {
  return text
    .split(new RegExp(`[^${WORD_CHARS}]+`))
    .map((token) => token.replace(/^'+|'+$/g, ""))
    .filter((token) => token.length > 0);
}

/**
 * The character index where `phrase` occurs as whole words, or -1.
 *
 * Word-bounded at both ends without `\b`, which does not see an accented letter
 * as a word character — the same reason `lib/scheduling/grounding.ts` writes its
 * Italian weekday pattern with an explicit negative lookahead.
 */
export function phraseIndex(text: string, phrase: string): number {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(^|[^${WORD_CHARS}])(${escaped})(?![${WORD_CHARS}])`).exec(text);
  if (!match) return -1;
  return match.index + match[0].length - match[2].length;
}

/** Whether `phrase` occurs as whole words. */
export function hasPhrase(text: string, phrase: string): boolean {
  return phraseIndex(text, phrase) !== -1;
}

// ── action triggers ─────────────────────────────────────────────────────────

/**
 * How a request to reach a person is phrased.
 *
 * Regular expressions rather than phrase lists, because two of the commonest
 * English forms are only triggers in a particular shape and would be badly wrong
 * as bare words:
 *
 *   `tell`   "tell Anna I'm late" is a message; "tell me a joke" is not, and a
 *            bare `tell` would read every request for information as an SMS.
 *   `let`    only ever a trigger as "let <someone> know".
 *
 * `phone` is deliberately NOT a call trigger. It is also the device noun this
 * module looks for in `remoteDeviceTarget`, and "set an alarm on my wife's phone"
 * would otherwise read as a request to call somebody.
 */
const COMMUNICATION_PATTERNS: Record<Language, { family: ActionFamily; re: RegExp }[]> = {
  en: [
    { family: "sms", re: /(^|[^0-9a-z'])(texts?|texting|messages?|msg|sms|whatsapp)(?![0-9a-z])/ },
    { family: "sms", re: /(^|[^0-9a-z'])(tell)(?!\s+me(?![0-9a-z]))(?![0-9a-z])/ },
    { family: "sms", re: /(^|[^0-9a-z'])(let)\s+[a-z']+\s+know(?![0-9a-z])/ },
    { family: "sms", re: /(^|[^0-9a-z'])(write)\s+to(?![0-9a-z])/ },
    { family: "call", re: /(^|[^0-9a-z'])(calls?|calling|ring|rings|dial|dials)(?![0-9a-z])/ },
  ],
  it: [
    {
      family: "sms",
      re: /(^|[^0-9a-z\u00c0-\u024f'])(messaggi[oa]|messaggia|sms|scriv[ie]|scrivere|scrivil[ea]|scrivigli|mand[ae]|mandare|mandal[ea]|mandagli|avvis[ae]|avvisare|dille|digli|dirle|dirgli)(?![0-9a-z\u00c0-\u024f])/,
    },
    {
      family: "call",
      re: /(^|[^0-9a-z\u00c0-\u024f'])(chiam[ae]|chiamare|chiamal[ao]|chiamali|telefon[ae]|telefonare|telefonale|telefonagli)(?![0-9a-z\u00c0-\u024f])/,
    },
  ],
};

/**
 * The index of the earliest trigger for `family` in `text`, or -1.
 *
 * Both languages are always searched, exactly as `hasTemporalEvidence` and
 * `abandonmentMarker` do: the recognizer's language is not always the app's, and
 * a guard blind to an Italian request inside an English session is a guard that
 * silently stops applying.
 */
export function triggerIndex(text: string, lang: Language, family: ActionFamily): number {
  const other: Language = lang === "en" ? "it" : "en";
  let best = -1;
  const note = (index: number): void => {
    if (index !== -1 && (best === -1 || index < best)) best = index;
  };

  for (const language of [lang, other]) {
    if (SCHEDULE_FAMILIES.includes(family)) {
      for (const phrase of SCHEDULING_TRIGGERS[language][family as Family]) {
        note(phraseIndex(text, phrase));
      }
      continue;
    }
    for (const pattern of COMMUNICATION_PATTERNS[language]) {
      if (pattern.family !== family) continue;
      const match = pattern.re.exec(text);
      if (match) note(match.index + match[1].length);
    }
  }
  return best;
}

/** Every action family `text` names, in the order their earliest trigger appears. */
export function familiesIn(text: string, lang: Language): ActionFamily[] {
  const families: ActionFamily[] = [...SCHEDULE_FAMILIES, "sms", "call"];
  return families
    .map((family) => ({ family, index: triggerIndex(text, lang, family) }))
    .filter((hit) => hit.index !== -1)
    .sort((a, b) => a.index - b.index)
    .map((hit) => hit.family);
}

/** The earliest index at which any family of `actionClass` is triggered, or -1. */
export function classIndex(text: string, lang: Language, actionClass: ActionClass): number {
  let best = -1;
  for (const family of [...SCHEDULE_FAMILIES, "sms", "call"] as ActionFamily[]) {
    if (classOfFamily(family) !== actionClass) continue;
    const index = triggerIndex(text, lang, family);
    if (index !== -1 && (best === -1 || index < best)) best = index;
  }
  return best;
}

/**
 * The class the request LEADS with, or null when it names at most one.
 *
 * Null when only one class is present, because there is then nothing to be wrong
 * about: "set an alarm for six" leads with scheduling and mentions nothing else,
 * and a rule that fired on it would be a rule about every request.
 */
export function leadingActionClass(text: string, lang: Language): ActionClass | null {
  const schedule = classIndex(text, lang, "schedule");
  const communicate = classIndex(text, lang, "communicate");
  if (schedule === -1 || communicate === -1) return null;
  return schedule < communicate ? "schedule" : "communicate";
}

// ── corrections that supersede an ACTION ────────────────────────────────────

/**
 * Markers that withdraw the action stated before them.
 *
 * NARROW ON PURPOSE, and narrower than `lib/scheduling/normalize.ts`'s
 * `CORRECTIONS`. That list splits an utterance so the LAST stated VALUE wins
 * ("eight… no, eight thirty"), which is why it can afford `actually`, `sorry`,
 * `make it` and a bare `no`. Withdrawing an ACTION is a stronger claim, and those
 * markers make it far too often: "Set an alarm for 6, actually I have a meeting
 * then" is an explanation, not a request for a calendar event.
 *
 * So only the compounds that can mean nothing else are here. `anzi` is the one
 * single word, because in Italian it is a correction marker and nothing else —
 * the English `actually` is routinely just emphasis, and is excluded for exactly
 * that reason.
 */
const ACTION_CORRECTIONS: Record<Language, string[]> = {
  en: ["actually no", "no actually", "actually not", "no wait", "wait no", "scratch that", "on second thought"],
  it: ["anzi no", "no anzi", "aspetta no", "no aspetta", "anzi"],
};

export interface CorrectionSplit {
  /** The marker that was found, as it appears. */
  marker: string;
  /** Everything before it. */
  before: string;
  /** Everything after it. Never empty — a trailing marker is not a correction. */
  after: string;
}

/**
 * The LAST action-correcting marker in `text`, with the clauses either side.
 *
 * Null when there is none, or when nothing follows the marker: a transcript that
 * ends "…no wait" has withdrawn something without saying what instead, which is
 * `lib/scheduling/cancellation.ts`'s question, not this one.
 */
export function narrowCorrectionSplit(text: string, lang: Language): CorrectionSplit | null {
  const other: Language = lang === "en" ? "it" : "en";
  let found: { marker: string; index: number } | null = null;

  for (const language of [lang, other]) {
    for (const marker of ACTION_CORRECTIONS[language]) {
      // The LAST occurrence: a second correction supersedes the first.
      let from = 0;
      for (;;) {
        const index = phraseIndex(text.slice(from), marker);
        if (index === -1) break;
        const absolute = from + index;
        if (!found || absolute > found.index) found = { marker, index: absolute };
        from = absolute + marker.length;
      }
    }
  }

  if (!found) return null;
  const after = text.slice(found.index + found.marker.length).replace(/^[\s,.;:!?-]+/, "").trim();
  if (after.length === 0) return null;
  return {
    marker: found.marker,
    before: text.slice(0, found.index).trim(),
    after,
  };
}

// ── whose device ────────────────────────────────────────────────────────────

const DEVICE_NOUNS: Record<Language, string[]> = {
  en: [
    "phone", "phones", "cellphone", "cell", "mobile", "tablet", "ipad", "ipod",
    "watch", "laptop", "computer", "pc", "device", "handset", "iphone",
  ],
  it: [
    "telefono", "telefoni", "cellulare", "cellulari", "smartphone", "tablet",
    "ipad", "iphone", "orologio", "computer", "pc", "portatile", "dispositivo",
  ],
};

/**
 * Prepositions that put an action ON a device rather than merely mentioning one.
 *
 * This is what separates "set an alarm ON my wife's phone" from "remind me to
 * pick UP my wife's phone". Without it the guard refuses an ordinary reminder
 * whose subject happens to involve somebody else's hardware, which is a request
 * Vesta can and should handle.
 */
const DEVICE_LOCATIVES: Record<Language, string[]> = {
  en: ["on", "onto", "in", "at", "to", "from", "for", "using", "via", "with", "through", "over"],
  it: [
    "su", "sul", "sullo", "sulla", "sui", "sugli", "sulle", "nel", "nello",
    "nella", "dal", "dallo", "dalla", "col", "con", "tramite", "via", "a", "al",
    "allo", "alla", "per",
  ],
};

/**
 * Determiners and possessives that may sit between the preposition and the noun.
 *
 * `your` is on the FIRST-PERSON side. Addressed to an assistant, "your phone" is
 * this phone — the one Vesta is running on — so reading it as somebody else's
 * device would refuse a request aimed squarely at the local device.
 */
const DEVICE_SELF_POSSESSORS: Record<Language, string[]> = {
  en: ["my", "mine", "our", "ours", "the", "this", "that", "these", "those", "a", "an", "your", "yours", "own"],
  it: [
    "mio", "mia", "miei", "mie", "nostro", "nostra", "nostri", "nostre", "il",
    "lo", "la", "i", "gli", "le", "un", "uno", "una", "questo", "questa",
    "questi", "queste", "quel", "quello", "quella", "tuo", "tua", "tuoi", "tue",
    "vostro", "vostra",
  ],
};

const DEVICE_OTHER_POSSESSORS: Record<Language, string[]> = {
  en: ["his", "her", "hers", "their", "theirs", "its"],
  it: ["suo", "sua", "suoi", "sue", "loro"],
};

/** How far left of a device noun a possessor phrase may start. */
const POSSESSOR_WINDOW = 3;

/**
 * The phrase naming ANOTHER person's device as the place an action should happen,
 * or null.
 *
 * Three conditions, all required, and each one is there to keep the guard off a
 * request Vesta can actually do:
 *
 *   a device noun        "phone", "telefono", "tablet" — a possessive alone
 *                        ("wake my wife at six") is a request about a PERSON, and
 *                        Vesta has no more trouble with it than with any other.
 *   a third-person owner "her phone", "Marco's phone", "my wife's phone",
 *                        "il telefono di Marco". "my phone", "this phone" and
 *                        "your phone" are all this device.
 *   a locative           the device is where the action goes, not something the
 *                        sentence merely talks about.
 *
 * The caller supplies `contentFrom` — the character index at which the request's
 * own content begins, when it has one (a reminder's "…to <subject>"). A device
 * named inside that content is the SUBJECT of a reminder, not its target, and
 * "remind me to look for my wife's phone" must stay a reminder.
 */
export function remoteDeviceTarget(
  text: string,
  lang: Language,
  contentFrom: number | null = null,
): string | null {
  const other: Language = lang === "en" ? "it" : "en";
  for (const language of [lang, other]) {
    const hit = remoteDeviceTargetIn(text, language, contentFrom);
    if (hit) return hit;
  }
  return null;
}

function remoteDeviceTargetIn(
  text: string,
  lang: Language,
  contentFrom: number | null,
): string | null {
  const nouns = new Set(DEVICE_NOUNS[lang]);
  const locatives = new Set(DEVICE_LOCATIVES[lang]);
  const self = new Set(DEVICE_SELF_POSSESSORS[lang]);
  const others = new Set(DEVICE_OTHER_POSSESSORS[lang]);

  // Offsets are needed, so the tokens are walked with their positions rather
  // than through `guardTokens`.
  const tokens: { word: string; at: number }[] = [];
  const re = new RegExp(`[${WORD_CHARS}]+`, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    tokens.push({ word: match[0].replace(/^'+|'+$/g, ""), at: match.index });
  }

  for (let i = 0; i < tokens.length; i++) {
    if (!nouns.has(tokens[i].word)) continue;
    // A device named inside the request's own content is content.
    if (contentFrom !== null && tokens[i].at >= contentFrom) continue;

    // Italian puts the owner AFTER the noun: "il telefono di Marco",
    // "il telefono di mia moglie". Any owner introduced by "di" is a third
    // party — Vesta's own device is "il mio telefono", never "il telefono di".
    const postposed =
      tokens[i + 1]?.word === "di" && tokens[i + 2] !== undefined
        ? `${tokens[i].word} di ${tokens[i + 2].word}`
        : null;

    // Walk left over the possessor phrase. The token that stops the walk has to
    // be the locative, which is what makes this a TARGET.
    let start = i;
    let owned = false;
    for (let j = i - 1; j >= 0 && i - j <= POSSESSOR_WINDOW; j--) {
      const word = tokens[j].word;
      const possessive = /'s?$/.test(word) && word.replace(/'s?$/, "").length > 1;
      if (others.has(word) || possessive) {
        owned = true;
        start = j;
        continue;
      }
      if (self.has(word)) {
        start = j;
        continue;
      }
      break;
    }

    if (!owned && postposed === null) continue;

    const stop = start - 1;
    const anchor = stop >= 0 ? tokens[stop].word : null;
    // Italian's postposed form is anchored by the preposition in front of the
    // noun itself ("sul telefono di Marco"), which the left walk already passed
    // over as a determiner.
    const anchored =
      (anchor !== null && locatives.has(anchor)) ||
      (postposed !== null && locatives.has(tokens[i - 1]?.word ?? ""));
    if (!anchored) continue;

    const end = postposed !== null ? tokens[i + 2].at + tokens[i + 2].word.length : tokens[i].at + tokens[i].word.length;
    return text.slice(tokens[start].at, end);
  }
  return null;
}

// ── one person, or a choice of people ───────────────────────────────────────

const ALTERNATION_WORDS = ["or", "oppure", "o"];

/**
 * Words that follow "or" without offering another person.
 *
 * The blocklist is what keeps this guard narrow. "Call Irene, or should I text
 * her?" alternates between two ACTIONS and names one person; refusing it would
 * be refusing a request the user made perfectly clearly.
 */
const NOT_A_NAME = new Set([
  // English function words, modals and the verbs an alternative action opens with.
  "a", "an", "the", "and", "but", "if", "whether", "should", "shall", "would",
  "could", "can", "may", "might", "must", "will", "do", "does", "did", "is",
  "are", "was", "were", "be", "been", "am", "i", "you", "he", "she", "it", "we",
  "they", "me", "him", "them", "us", "my", "your", "his", "her", "their", "our",
  "this", "that", "these", "those", "to", "at", "on", "in", "for", "from",
  "with", "just", "maybe", "perhaps", "rather", "instead", "else", "not", "no",
  "nothing", "anything", "something", "someone", "anyone", "everyone", "nobody",
  "both", "either", "neither", "whoever", "call", "calls", "text", "texts",
  "message", "messages", "msg", "sms", "send", "write", "tell", "let", "know",
  "ring", "dial", "email", "whatsapp", "remind", "reminder", "set", "alarm",
  "timer", "wake", "schedule", "meeting", "appointment", "calendar", "book",
  "later", "now", "today", "tonight", "tomorrow", "yesterday", "morning",
  "afternoon", "evening", "night", "leave", "skip", "wait",
  // Italian.
  "il", "lo", "la", "i", "gli", "le", "un", "uno", "una", "e", "ed", "ma",
  "se", "devo", "posso", "vuoi", "meglio", "oppure", "anzi", "invece", "niente",
  "qualcuno", "nessuno", "chiama", "chiamare", "scrivi", "scrivere", "manda",
  "mandare", "messaggio", "ricordami", "sveglia", "timer", "appuntamento",
  "domani", "oggi", "stasera", "adesso", "dopo", "aspetta",
]);

export interface ContactAlternative {
  /** The other person the same clause offered. */
  other: string;
  /** The alternation as it appears, for the refusal's reason line. */
  phrase: string;
}

/**
 * The other person offered alongside `contact`, or null.
 *
 * Structural and adjacent: the alternation has to involve the PROPOSED contact
 * directly, with nothing between it and the conjunction. That is what makes the
 * refusal specific — Vesta is not refusing because the sentence contains the word
 * "or", it is refusing because the value it was handed is one of two people the
 * user offered and choosing between them is not Vesta's to do.
 *
 * Returns null when `contact` SPANS the whole alternation ("Irene or Tommaso").
 * That is not a call that picked one of two people, and it may be the real name
 * of a real address-book entry — the only thing that can settle it is exact
 * contact resolution, which is `lib/native/contacts.ts`'s job and not a guess
 * this module is in a position to make.
 */
export function contactAlternative(
  text: string,
  contact: string,
  lang: Language,
): ContactAlternative | null {
  const name = guardText(contact);
  if (name.length === 0) return null;

  for (const conjunction of ALTERNATION_WORDS) {
    // The value already contains the conjunction: it is the whole alternation,
    // not a choice between its halves. See the doc comment.
    if (hasPhrase(name, conjunction)) return null;
  }

  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const conjunction of ALTERNATION_WORDS) {
    // A comma may sit before the conjunction — dictation puts one there about
    // half the time — but nothing else may: the alternation has to be adjacent
    // to the value, or "call Irene about the party or the dinner" would read as
    // a choice of people.
    for (const [pattern, group] of [
      [`(^|[^${WORD_CHARS}])${escaped}[\\s,;]+${conjunction}[\\s,;]+([${WORD_CHARS}]+)`, 2],
      [`(^|[^${WORD_CHARS}])([${WORD_CHARS}]+)[\\s,;]+${conjunction}[\\s,;]+${escaped}(?![${WORD_CHARS}])`, 2],
    ] as [string, number][]) {
      const match = new RegExp(pattern).exec(text);
      if (!match) continue;
      const candidate = match[group].replace(/^'+|'+$/g, "");
      if (candidate.length < 2) continue;
      if (NOT_A_NAME.has(candidate)) continue;
      if (/\d/.test(candidate)) continue;
      // `lang` is accepted for symmetry with the rest of the module and because a
      // language-specific name test is the obvious next refinement; both
      // vocabularies are searched today, exactly as `triggerIndex` does.
      void lang;
      return { other: candidate, phrase: match[0].trim() };
    }
  }
  return null;
}

// ── did the user supply content? ────────────────────────────────────────────

/**
 * Markers after which what follows is the user's own content, per tool.
 *
 * Presence alone is what matters — not what comes after it. A request carrying
 * one of these HAS a body in it, whether or not the model copied that body
 * correctly, and a fabrication guard has nothing to say about it: the grounding
 * screen already checks that the body's words are in the request. What the
 * fabrication guard is for is the request that supplies no body at all, where a
 * required `text` field can only have been made out of the command.
 */
const CONTENT_DELIMITERS: Record<string, Record<Language, string[]>> = {
  send_sms: {
    en: ["that", "saying", "says", "to say", "telling", "asking"],
    it: ["che", "dicendo", "dire", "chiedendo"],
  },
  set_reminder: {
    en: ["to", "about", "that", "for the", "of the"],
    it: ["di", "che", "a", "del", "della", "per il", "per la"],
  },
};

/**
 * Whether the request carries a content delimiter for `tool`.
 *
 * A colon counts for either tool and is checked directly: "Text Irene: let Marco
 * know" is the clearest possible statement that a body follows, and it is the one
 * `normalizeUtterance` throws away.
 */
export function contentDelimiterPresent(text: string, tool: string, lang: Language): boolean {
  const table = CONTENT_DELIMITERS[tool];
  if (!table) return false;
  // A colon that is not inside a clock reading.
  if (text.replace(/\d:\d/g, "").includes(":")) return true;
  if (/["\u201c\u201d\u00ab\u00bb]/.test(text)) return true;
  const other: Language = lang === "en" ? "it" : "en";
  for (const language of [lang, other]) {
    for (const marker of table[language]) {
      if (hasPhrase(text, marker)) return true;
    }
  }
  return false;
}

/**
 * Where a reminder's own subject begins, or null.
 *
 * "Remind me TO book the vet at 11am" — everything after the marker is what the
 * user wants to be reminded ABOUT, and a trigger word or a device in there is
 * content rather than a second request. Used by `remoteDeviceTarget` and by the
 * parser's family detection, which is why it lives here rather than in either.
 */
export function reminderContentFrom(text: string, lang: Language): number | null {
  const reminder = triggerIndex(text, lang, "reminder");
  if (reminder === -1) return null;
  const markers = ["to", "that", "about", "di", "che"];
  let best: number | null = null;
  for (const marker of markers) {
    const index = phraseIndex(text.slice(reminder), marker);
    if (index === -1) continue;
    const from = reminder + index + marker.length;
    if (best === null || from < best) best = from;
  }
  return best;
}

// ── tokens the command itself supplies ──────────────────────────────────────

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "could", "do",
  "for", "from", "get", "he", "her", "him", "his", "how", "i", "if", "in", "is",
  "it", "its", "just", "me", "my", "of", "on", "or", "please", "she", "so",
  "that", "the", "their", "them", "then", "there", "they", "this", "to", "up",
  "us", "was", "we", "will", "with", "would", "you", "your", "ll", "re", "ve",
  "s", "m", "t", "d",
  "ad", "ai", "al", "alla", "alle", "allo", "anche", "che", "chi", "ci", "col",
  "come", "con", "da", "dal", "dalla", "degli", "dei", "del", "della", "delle",
  "dello", "di", "e", "ed", "gli", "ha", "hai", "ho", "il", "io", "la", "le",
  "lo", "loro", "lui", "ma", "mi", "mia", "mie", "miei", "mio", "ne", "nel",
  "nella", "non", "o", "per", "si", "su", "sul", "sulla", "ti", "tu", "tua",
  "tuo", "un", "una", "uno",
]);

/** Content words of `text`: tokens that are neither stopwords nor single letters. */
export function significantTokens(text: string): string[] {
  return guardTokens(text).filter(
    (token) => !STOPWORDS.has(token) && (token.length > 1 || /^\d$/.test(token)),
  );
}

/**
 * Tokens that carry a time, a date or a duration on their own.
 *
 * A token-level companion to `hasTemporalEvidence`, which answers the same
 * question about a whole utterance. It is needed as a separate list because the
 * fabrication guard has to ask it of one word at a time: "Remind me at 4pm."
 * answered with `text: "4pm"` fabricated a body out of the clock reading, and the
 * only thing that distinguishes that from a real subject is that every word of it
 * is part of the command's own temporal expression.
 */
const TEMPORAL_TOKENS = new Set([
  "am", "pm", "oclock", "clock", "today", "tonight", "tomorrow", "yesterday",
  "noon", "midday", "midnight", "morning", "afternoon", "evening", "night",
  "weekend", "now", "later", "soon", "second", "seconds", "sec", "secs",
  "minute", "minutes", "min", "mins", "hour", "hours", "hr", "hrs", "day",
  "days", "week", "weeks", "month", "months", "year", "years", "next", "last",
  "every", "each", "half", "quarter", "past", "monday", "tuesday", "wednesday",
  "thursday", "friday", "saturday", "sunday", "january", "february", "march",
  "april", "may", "june", "july", "august", "september", "october", "november",
  "december",
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
  "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty", "sixty", "ninety",
  "oggi", "stasera", "stanotte", "domani", "dopodomani", "ieri", "adesso",
  "subito", "mezzogiorno", "mezzanotte", "mattina", "mattino", "pomeriggio",
  "sera", "notte", "secondi", "secondo", "minuti", "minuto", "ora", "ore",
  "giorno", "giorni", "settimana", "settimane", "mese", "mesi", "anno", "anni",
  "prossimo", "prossima", "scorso", "scorsa", "mezz", "mezza", "mezzo",
  "lunedi", "luned\u00ec", "martedi", "marted\u00ec", "mercoledi",
  "mercoled\u00ec", "giovedi", "gioved\u00ec", "venerdi", "venerd\u00ec",
  "sabato", "domenica", "gennaio", "febbraio", "marzo", "aprile", "maggio",
  "giugno", "luglio", "agosto", "settembre", "ottobre", "dicembre",
  "due", "tre", "quattro", "cinque", "sei", "sette", "otto", "nove", "dieci",
  "undici", "dodici", "quindici", "venti", "trenta", "quaranta", "sessanta",
]);

/** Whether this single token is part of a temporal expression. */
export function isTemporalToken(token: string): boolean {
  if (/^\d+$/.test(token)) return true;
  if (/^\d{1,2}[:.]\d{2}$/.test(token)) return true;
  if (/^\d{1,2}(?:am|pm)$/.test(token)) return true;
  if (/^\d{1,4}-\d{2}-\d{2}$/.test(token)) return true;
  if (/^\d{1,2}(?:st|nd|rd|th)$/.test(token)) return true;
  return TEMPORAL_TOKENS.has(token);
}

/**
 * The words a request's own command scaffolding is made of, per tool.
 *
 * Kept minimal and per-tool, because the fabrication guard refuses when a body
 * consists of NOTHING BUT these — so every word added here is a word that can no
 * longer appear alone in a legitimate body. `meeting`, `dentist` and `vet` are
 * deliberately absent: they are the things people are reminded about.
 */
const FRAME_WORDS: Record<string, string[]> = {
  send_sms: [
    "text", "texts", "texting", "message", "messages", "msg", "sms", "send",
    "sends", "sending", "write", "writes", "tell", "tells", "let", "know",
    "knows", "notify", "whatsapp", "ping", "say", "says",
    "messaggio", "messaggia", "manda", "mandare", "mandale", "mandagli",
    "scrivi", "scrivere", "scrivile", "scrivigli", "avvisa", "avvisare",
    "dille", "digli", "dirle", "dirgli", "sappia", "sapere",
  ],
  set_reminder: [
    "remind", "reminds", "reminder", "reminders", "reminding",
    "ricordami", "ricorda", "ricordarmi", "ricordamelo", "promemoria",
  ],
};

/**
 * Whether every content word of `body` is part of the command's own frame.
 *
 * The frame is the tool's own command words, the target's name, and the
 * request's temporal expression. A body made only of those introduced nothing:
 * the user never said what the message or the reminder should say, and the value
 * was assembled out of the instruction.
 */
export function bodyIsAllFrame(
  body: string,
  tool: string,
  target: string | null,
): boolean {
  const frame = new Set(FRAME_WORDS[tool] ?? []);
  for (const token of target ? guardTokens(guardText(target)) : []) frame.add(token);

  const words = significantTokens(guardText(body));
  if (words.length === 0) return true;
  return words.every((word) => frame.has(word) || isTemporalToken(word));
}
