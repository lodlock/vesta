// Deterministic parser for spoken scheduling commands.
//
// Scope is deliberately narrow: timers, alarms, reminders and calendar events,
// expressed as a small structured type. It is NOT a general NLU layer — an
// utterance it doesn't confidently recognize returns `none` and the LLM handles
// it exactly as before. What it buys is that the high-frequency, high-risk
// commands (the ones that arm a device alarm) resolve the same way every time,
// with no model in the loop and no sampling variance.
//
// Safety rule, applied everywhere below: prefer asking over guessing. A
// recognized scheduling command whose value is missing, conflicting or
// genuinely two-way ambiguous returns `ambiguous` with a reason, which the
// caller turns into a question. Silently choosing 19:00 when the user may have
// meant 07:00 is the failure mode this exists to prevent.
//
// Pure and unit-tested: `now` is always injected, never read from the clock.

import { localDateStr, addDays, pad2 } from "../orchestrator/date-utils";
import type { Language } from "../orchestrator/types";
import { normalizeUtterance } from "./normalize";
import { SCHEDULING_TRIGGERS, type Family } from "./triggers";
import {
  guardText,
  leadingActionClass,
  reminderContentFrom,
  remoteDeviceTarget,
} from "../guards/utterance";

export type ScheduleIntent =
  | { kind: "timer"; durationSeconds: number; label?: string }
  // A timer plus an earlier heads-up timer — "45 minutes, warn me 5 before".
  // Two timers, one utterance; kept as one intent so the pair is resolved (and
  // validated against each other) in one place.
  | {
      kind: "timerWithWarning";
      durationSeconds: number;
      warningSeconds: number;
      label?: string;
    }
  // HH:MM (+ optional YYYY-MM-DD) rather than a Date: this is what Android's
  // AlarmClock intent takes, and the date is advisory (see intent-to-tool).
  | { kind: "alarm"; time: string; date?: string; label?: string }
  | { kind: "reminder"; dateTime: Date; text: string }
  | { kind: "calendarEvent"; start: Date; end?: Date; title: string };

export type AmbiguityReason =
  | "missing-duration"
  | "missing-warning-time"
  | "missing-time"
  | "missing-subject"
  | "ambiguous-meridiem"
  | "compound-request"
  | "out-of-range"
  | "time-in-past"
  // A time-shaped value was said where the time belongs, but it cannot be read as one
  // ("for 1901" with no am/pm, "1375 pm", a stray number after the time). Asked about in its
  // own words, so a reading failure never looks like "no time was given" (BUGS #111).
  | "unreadable-time";

// Extra facts a clarification question needs. Only the meridiem question has
// any: it has to name the hour it is asking about ("4 AM or 4 PM?").
export interface AmbiguityDetail {
  hour12?: number;
  /** `unreadable-time`: the time-shaped words as heard ("701 p.m."). For the question only. */
  heard?: string;
  /**
   * `unreadable-time`: the normalized request with the unreadable words removed, which is what
   * an answer completes. Never stuffed back into the request: the answer replaces them.
   */
  withoutHeard?: string;
}

export type ScheduleParse =
  | { status: "resolved"; intent: ScheduleIntent; normalized: string }
  | {
      status: "ambiguous";
      reason: AmbiguityReason;
      normalized: string;
      detail?: AmbiguityDetail;
      /**
       * The ONE family the request asked for. Absent only for a compound
       * request, which names more than one and so has no slot to fill.
       */
      family?: Family;
    }
  | {
      status: "none";
      /**
       * Present only when the utterance IS a scheduling request this parser
       * recognized and deliberately left to the model to finish — today a
       * calendar event with no clock or no title it can read. Absent for every
       * other `none`, including the requests it DECLINES (a question, another
       * person's device, a message that mentions scheduling). This is the only
       * way the parser says "the user asked for this" without answering it,
       * and `./authority` is its only reader.
       */
      deferred?: Family;
    };

/**
 * The four shapes of scheduling command this parser recognizes.
 *
 * Declared in `./triggers` alongside the trigger words themselves and re-exported
 * here, because this is where every existing importer reaches for it.
 */
export type { Family } from "./triggers";

// ── Vocabulary ──────────────────────────────────────────────────────────────

const NUMBER_WORDS: Record<Language, Record<string, number>> = {
  en: {
    a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
    eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
    fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
    nineteen: 19, twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50,
    sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  },
  it: {
    un: 1, uno: 1, una: 1, due: 2, tre: 3, quattro: 4, cinque: 5, sei: 6,
    sette: 7, otto: 8, nove: 9, dieci: 10, undici: 11, dodici: 12,
    tredici: 13, quattordici: 14, quindici: 15, sedici: 16, diciassette: 17,
    diciotto: 18, diciannove: 19, venti: 20, trenta: 30, quaranta: 40,
    cinquanta: 50, sessanta: 60,
  },
};

const UNITS: Record<Language, Record<string, number>> = {
  en: {
    second: 1, seconds: 1, sec: 1, secs: 1,
    minute: 60, minutes: 60, min: 60, mins: 60,
    hour: 3600, hours: 3600, hr: 3600, hrs: 3600,
  },
  it: {
    secondo: 1, secondi: 1, sec: 1,
    minuto: 60, minuti: 60, min: 60,
    ora: 3600, ore: 3600,
  },
};

// "give me forty-five minutes" is a timer even without the word "timer" — but
// only when a duration follows, so "give me a hand" is not. Kept deliberately
// tiny: every phrase here can also open an unrelated sentence, and a false
// positive turns a normal request into a spurious compound-request question.
const IMPLICIT_TIMER: Record<Language, string[]> = {
  en: ["give me"],
  it: ["dammi"],
};

// Openers that make the utterance a question about scheduling rather than a
// command to schedule ("when is my meeting", "what reminders do I have").
const QUESTION_OPENERS: Record<Language, string[]> = {
  en: ["what", "when", "where", "who", "why", "how", "do", "does", "did", "is", "are", "was", "can", "could", "should", "would", "will", "have", "has"],
  it: ["cosa", "che", "quando", "dove", "chi", "perché", "come", "quanto", "quali", "quale", "ho", "hai"],
};

const TODAY_WORDS: Record<Language, string[]> = { en: ["today"], it: ["oggi"] };
const TOMORROW_WORDS: Record<Language, string[]> = {
  en: ["tomorrow"],
  it: ["domani"],
};
const WEEKDAYS: Record<Language, string[]> = {
  en: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
  it: ["domenica", "lunedì", "lunedi", "martedì", "martedi", "mercoledì", "mercoledi", "giovedì", "giovedi", "venerdì", "venerdi", "sabato"],
};

// Parts of day that settle a bare 12-hour clock reading.
const AM_HINTS: Record<Language, string[]> = {
  en: ["morning", "am", "a m"],
  it: ["mattina", "mattino"],
};
const PM_HINTS: Record<Language, string[]> = {
  en: ["afternoon", "evening", "tonight", "night", "pm", "p m"],
  it: ["pomeriggio", "sera", "stasera", "stanotte", "notte"],
};

// Tokens that can never be part of a label / title / reminder subject.
const STOPWORDS: Record<Language, string[]> = {
  en: ["set", "a", "an", "the", "for", "at", "on", "in", "me", "my", "to", "of", "please", "and", "with", "up", "start", "give", "make", "put", "new", "add", "create", "about", "that", "this", "it", "s", "o", "clock", "timer", "alarm", "reminder", "remind", "wake", "schedule", "appointment", "meeting", "calendar", "book", "countdown", "something", "anything", "thing"],
  it: ["imposta", "metti", "un", "uno", "una", "il", "la", "lo", "le", "i", "gli", "per", "alle", "alla", "all", "a", "di", "da", "mi", "me", "e", "ed", "con", "fai", "fammi", "dammi", "crea", "aggiungi", "nuovo", "nuova", "che", "su", "timer", "sveglia", "svegliami", "promemoria", "ricordami", "appuntamento", "evento", "agenda", "calendario", "fissa", "ricorda", "qualcosa",
    // Infinitives: the verb of "puoi impostare…" / "voglio impostare…" is not a label (BUGS #120).
    "impostare", "impostarmi", "mettere", "mettermi", "creare", "aggiungere", "fissare", "avviare",
    "programmare", "inserire", "segnare", "svegliarmi", "ricordarmi", "darmi"],
};

// Phrases that introduce an earlier heads-up alongside a timer. These say
// "warning" and little else, so a pair built on one of them is safe even when
// the utterance never says "timer" ("forty-five minutes, with a five-minute
// warning").
//
// NO MARKER MAY START WITH A UNIT WORD. "second timer" used to be here, for
// "set a second timer" meaning another one — and it matched the middle of
// "set a 30 SECOND TIMER", turning the most ordinary timer request there is
// into a warning-pair with one quantity, which then asked the user how long
// the timer should be. Italian's "secondo timer" had the same defect. The
// ordinal reading is already covered by "another one"/"another timer", and a
// bare "set a second timer" asks for a length anyway, so nothing is lost.
// __tests__/parse.test.ts locks this by resolving a timer in every unit.
const WARNING_MARKERS: Record<Language, string[]> = {
  en: ["warn me", "warning", "heads up", "another one", "another timer"],
  it: ["avvisami", "avviso", "un altro timer", "un altro"],
};

// "remind me" introduces a warning too ("45 minutes, but remind me 5 before"),
// but it is also how every ordinary reminder starts. It only counts as a
// warning phrase when there is already a timer in the utterance to warn about
// — otherwise "remind me the meeting is in forty-five minutes" could be read
// as a timer pair.
const WARNING_MARKERS_GENERIC: Record<Language, string[]> = {
  en: ["remind me"],
  it: ["ricordami"],
};

// "five minutes BEFORE" is measured back from the end; "a warning AT forty" is
// measured from the start. Same sentence shape, opposite arithmetic.
const BEFORE_WORDS: Record<Language, string[]> = {
  en: ["before", "beforehand", "prior"],
  it: ["prima"],
};
const AT_WORDS: Record<Language, string[]> = {
  en: ["at"],
  it: ["a", "alle"],
};

// Tokens that are only ever articles, never a spoken quantity.
const ARTICLES: Record<Language, string[]> = {
  en: ["a", "an"],
  it: ["un", "una", "uno"],
};

// Words that introduce an explicit name for a timer or alarm: "a 30 second
// timer CALLED brandon time". They are not stopwords — stripping "called" or
// "named" everywhere would mangle a reminder like "call the man named Brandon"
// — so they are only consumed here, where they are doing this one job.
const LABEL_INTRODUCERS: Record<Language, string[]> = {
  en: ["called", "named", "labeled", "labelled", "titled"],
  it: ["chiamato", "chiamata", "chiamati", "chiamate", "denominato", "nome"],
};

// The noun a timer request ends on. Used to tell "a second timer" (another one)
// from "a 30 second timer" (a duration) — see scanDurationRaw.
const TIMER_NOUNS: Record<Language, string[]> = {
  en: ["timer", "timers"],
  it: ["timer"],
};

// A timer longer than this is almost certainly a misparse (a 25-hour countdown
// is an alarm or an event, not a timer).
const MAX_TIMER_SECONDS = 24 * 3600;

// ── Small helpers ───────────────────────────────────────────────────────────

export interface Span {
  start: number;
  end: number; // exclusive
}

function segmentsOf(segments: string[]): string[][] {
  return segments.map((seg) => seg.split(" ").filter(Boolean));
}

function hasPhrase(text: string, phrase: string): boolean {
  return new RegExp(`(^| )${phrase.replace(/ /g, " ")}( |$)`).test(text);
}

/**
 * Every position at which `phrase` occurs as whole words in a normalized text.
 *
 * `hasPhrase` answers whether; this answers where, which is what family
 * detection needs in order to tell a trigger word the user USED from one they
 * only mentioned inside a reminder's subject. The trailing boundary is a
 * lookahead so two adjacent occurrences are both found.
 */
function phraseIndices(text: string, phrase: string): number[] {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^| )(${escaped})(?= |$)`, "g");
  const out: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    out.push(match.index + match[1].length);
    re.lastIndex = match.index + match[0].length;
  }
  return out;
}

/** The first position at which `phrase` occurs as whole words, or -1. */
function phraseAt(text: string, phrase: string): number {
  return phraseIndices(text, phrase)[0] ?? -1;
}

// A number starting at `i`: digits, a number word, or a tens+units pair
// ("forty five"). Returns null when the token isn't numeric.
//
// A decimal ("1.5") is a whole token here only because `basicClean` kept the
// point, and it only keeps one directly in front of a duration unit. So a
// non-integer can reach a duration and cannot reach a clock reading: "3.30pm"
// arrives already split into "3 30 pm", which is what it means.
function readNumber(
  tokens: string[],
  i: number,
  lang: Language,
): { value: number; next: number } | null {
  const words = NUMBER_WORDS[lang];
  const tok = tokens[i];
  if (tok === undefined) return null;

  if (/^\d{1,4}(?:\.\d{1,2})?$/.test(tok)) return { value: Number(tok), next: i + 1 };

  const first = words[tok];
  if (first === undefined) {
    // Italian writes compounds as ONE word — "quarantacinque", "ventotto",
    // "trentuno" — so a recognizer hands them over as a single token that no
    // dictionary lookup will find.
    const compound = lang === "it" ? readItalianCompound(tok) : null;
    return compound === null ? null : { value: compound, next: i + 1 };
  }

  // Tens followed by a unit: "forty five" → 45. Only for 20..90 + 1..9.
  if (first >= 20 && first % 10 === 0) {
    const second = words[tokens[i + 1] ?? ""];
    if (second !== undefined && second >= 1 && second <= 9) {
      return { value: first + second, next: i + 2 };
    }
  }
  return { value: first, next: i + 1 };
}

// "quarantacinque" → 45. The tens word loses its final vowel before a unit
// ("quaranta" + "cinque" → "quarant" + "a" + "cinque"), and drops the linking
// vowel entirely before one that starts with one ("vent" + "otto" → ventotto).
export function readItalianCompound(token: string): number | null {
  const words = NUMBER_WORDS.it;
  for (const [tensWord, tens] of Object.entries(words)) {
    if (tens < 20 || tens % 10 !== 0) continue;
    const stem = tensWord.slice(0, -1); // vent, trent, quarant, cinquant...
    if (!token.startsWith(stem) || token === tensWord) continue;
    let rest = token.slice(stem.length);
    // Put back, or drop, the linking vowel.
    if (words[rest] === undefined && /^[aeiou]/.test(rest)) {
      rest = rest.slice(1);
    }
    const unit = words[rest];
    if (unit !== undefined && unit >= 1 && unit <= 9) return tens + unit;
  }
  return null;
}

// ── Duration ────────────────────────────────────────────────────────────────

interface DurationHit {
  seconds: number;
  spans: Span[];
}

// One duration as spoken, with where it sits in the token list. Distinct from
// scanDuration's total: to tell "45 minutes" from "5 minutes" in "45 minutes,
// warn me 5 minutes before", the two must stay separate quantities.
export interface DurationQuantity {
  seconds: number;
  start: number;
  end: number; // exclusive
  // The number as spoken, and the unit it was spoken with. `unitSeconds` is
  // null when no unit was said at all ("warn me at forty"), which is what lets
  // a bare warning borrow the timer's unit instead of assuming minutes.
  value: number;
  unitSeconds: number | null;
}

// Joins quantities that are one spoken duration split across two unit phrases:
// "one hour and thirty minutes" is 5400, not 3600 and 1800. Adjacent means
// touching, or separated only by "and"/"e".
function mergeAdjacent(
  hits: DurationQuantity[],
  tokens: string[],
  lang: Language,
): DurationQuantity[] {
  const joiner = lang === "it" ? "e" : "and";
  const out: DurationQuantity[] = [];
  for (const hit of hits) {
    const prev = out[out.length - 1];
    const gap = prev ? tokens.slice(prev.end, hit.start) : null;
    const touching =
      gap !== null &&
      (gap.length === 0 || (gap.length === 1 && gap[0] === joiner));
    if (prev && touching) {
      prev.seconds += hit.seconds;
      prev.end = hit.end;
      // "one hour and thirty minutes" inherits as MINUTES: the last unit spoken
      // is the finer one, and the one a follow-up number would be measured in.
      prev.value = hit.value;
      prev.unitSeconds = hit.unitSeconds;
    } else {
      out.push({ ...hit });
    }
  }
  return out;
}

// Every duration in the token list, in order, as separate quantities.
export function scanDurationQuantities(
  tokens: string[],
  lang: Language,
): DurationQuantity[] {
  const raw = scanDurationRaw(tokens, lang);
  return mergeAdjacent(raw, tokens, lang);
}

// Sums every `<number> <unit>` pair in the token list, so "an hour and thirty
// minutes" is 5400. Also handles the fixed idioms ("half an hour").
//
// A quantity that exactly RESTATES the one before it is counted once. "Six
// minutes, yes, six minutes" is one six-minute timer; summing it produced
// twelve, which is the wrong answer in the dangerous direction and arrives with
// no question asked. Adjacent identical repeats are already collapsed by the
// normalizer — this is the same fact about speech, surviving a word in between
// that the normalizer has no reason to drop.
//
// It is deliberately EXACT: the same number spoken with the same unit. "An hour
// and thirty minutes" differs in both and still sums, and "five minutes and ten
// minutes" differs in the number and still sums, because two different
// quantities are not a restatement of anything.
export function scanDuration(
  tokens: string[],
  lang: Language,
): DurationHit | null {
  const quantities = scanDurationRaw(tokens, lang);
  if (quantities.length === 0) return null;
  let seconds = 0;
  let previous: DurationQuantity | null = null;
  for (const q of quantities) {
    const restated =
      previous !== null && previous.value === q.value && previous.unitSeconds === q.unitSeconds;
    if (!restated) seconds += q.seconds;
    previous = q;
  }
  return {
    // Every quantity's span, including a restated one: the spans are what
    // `labelPhrase` removes to find the words the user meant as a name, and
    // leaving a repeat in would name the timer after its own duration.
    seconds,
    spans: quantities.map((q) => ({ start: q.start, end: q.end })),
  };
}

/**
 * "half a <unit>" and "a quarter of a <unit>", for any unit.
 *
 * One function over a divisor rather than two hard-coded idioms, because the two
 * were written for "hour" alone and the unit was the only thing that differed.
 * "Half a minute" fell through both and was read by the generic branch below as
 * "a minute" — sixty seconds for a thirty-second request, with the word "half"
 * silently discarded.
 *
 * The result is expressed in the next FINER unit where there is one ("half an
 * hour" is 30 minutes, not 0.5 hours), which is what the original idioms did and
 * is load-bearing: `unitSeconds` is the unit a bare warning borrows, so "half an
 * hour, warn me at ten" must mean ten minutes rather than ten hours.
 *
 * The article is optional in English ("half hour" is what people say) and absent
 * in Italian, where the fraction is a word of its own ("mezz'ora", "mezzo
 * minuto"). Anything more elaborate — "three quarters of an hour", "a third of"
 * — is deliberately unsupported: it is rare enough that reading it wrong is
 * worse than not reading it, and an unrecognized duration asks rather than
 * guesses.
 */
function readFraction(
  tokens: string[],
  i: number,
  lang: Language,
  divisor: 2 | 4,
): DurationQuantity | null {
  const units = UNITS[lang];
  let unitAt: number;

  if (lang === "en") {
    const word = divisor === 2 ? "half" : "quarter";
    if (tokens[i] !== word) return null;
    let j = i + 1;
    // "a quarter OF an hour" — the preposition is part of the English idiom and
    // has no counterpart in the halving form ("half of an hour" also occurs, so
    // it is accepted in both).
    if (tokens[j] === "of") j += 1;
    if (ARTICLES.en.includes(tokens[j] ?? "")) j += 1;
    unitAt = j;
  } else {
    const matches =
      divisor === 2
        ? /^mezz[ao]?$/.test(tokens[i] ?? "")
        : tokens[i] === "quarto" && (tokens[i + 1] === "d" || tokens[i + 1] === "di");
    if (!matches) return null;
    unitAt = divisor === 2 ? i + 1 : i + 2;
  }

  const unit = units[tokens[unitAt] ?? ""];
  if (unit === undefined) return null;

  const seconds = unit / divisor;
  const finer = unit === 3600 ? 60 : 1;
  return { seconds, start: i, end: unitAt + 1, value: seconds / finer, unitSeconds: finer };
}

/**
 * A half or a quarter spoken AFTER the unit: "an hour and a half", "two minutes
 * and a quarter", "un'ora e mezza", "due minuti e mezzo".
 *
 * This used to be an inline special case gated on `unit === 3600`, so every
 * shorter unit lost its fraction in silence — "a minute and a half" was sixty
 * seconds and "due minuti e mezzo" was a hundred and twenty. The unit is a
 * parameter now because nothing in the idiom was ever about hours.
 */
function readTrailingFraction(
  tokens: string[],
  at: number,
  lang: Language,
  unit: number,
): { seconds: number; end: number } | null {
  let fractionAt: number;
  let divisor: 2 | 4;
  let end: number;

  if (lang === "en") {
    if (tokens[at] !== "and" || tokens[at + 1] !== "a") return null;
    if (tokens[at + 2] === "half") divisor = 2;
    else if (tokens[at + 2] === "quarter") divisor = 4;
    else return null;
    fractionAt = at + 2;
    end = at + 3;
  } else if (tokens[at] !== "e") {
    return null;
  } else if (/^mezz[ao]$/.test(tokens[at + 1] ?? "")) {
    divisor = 2;
    fractionAt = at + 1;
    end = at + 2;
  } else if (tokens[at + 1] === "un" && tokens[at + 2] === "quarto") {
    divisor = 4;
    fractionAt = at + 2;
    end = at + 3;
  } else {
    return null;
  }

  // "three minutes and a half HOUR" is two quantities, not a fraction of the
  // first — the fraction names a unit of its own. `readFraction` succeeding on
  // the tail is exactly that case, and `scanDuration` is what sums the pair;
  // reading it here instead turned 33 minutes into three and a half.
  if (readFraction(tokens, fractionAt, lang, divisor) !== null) return null;
  return { seconds: unit / divisor, end };
}

/**
 * A half or a quarter spoken BETWEEN the number and its unit: "two and a half
 * minutes", "two and a quarter hours".
 *
 * English only — "due e mezzo minuti" is not Italian, and accepting it would
 * only widen what can be misread. Returns where the unit must be; the caller
 * reads it and abandons the whole shape if there is no unit there, because the
 * failure this replaces was reading PART of the phrase: the leading number fell
 * out (no unit followed it) and "half minutes" was read on its own, so "two and
 * a half minutes" armed a thirty-second timer.
 */
function readInfixFraction(
  tokens: string[],
  at: number,
  lang: Language,
): { divisor: 2 | 4; unitAt: number } | null {
  if (lang !== "en") return null;
  if (tokens[at] !== "and" || tokens[at + 1] !== "a") return null;
  const divisor = tokens[at + 2] === "half" ? 2 : tokens[at + 2] === "quarter" ? 4 : null;
  if (divisor === null) return null;
  return { divisor, unitAt: at + 3 };
}

// The scanner both of the above are built on: unmerged, in token order.
function scanDurationRaw(
  tokens: string[],
  lang: Language,
): DurationQuantity[] {
  const units = UNITS[lang];
  const hits: DurationQuantity[] = [];

  for (let i = 0; i < tokens.length; i++) {
    // "half an hour" / "half a minute" / "mezz ora" / "mezzo minuto"
    const halved = readFraction(tokens, i, lang, 2);
    if (halved) {
      hits.push(halved);
      i = halved.end - 1;
      continue;
    }
    // "a quarter of an hour" / "a quarter of a minute" / "un quarto d ora"
    const quartered = readFraction(tokens, i, lang, 4);
    if (quartered) {
      hits.push(quartered);
      i = quartered.end - 1;
      continue;
    }

    const num = readNumber(tokens, i, lang);
    if (!num) continue;
    // "two and a half minutes" — the unit is three tokens further on than a
    // plain "<number> <unit>" puts it.
    const infix = readInfixFraction(tokens, num.next, lang);
    const unitAt = infix ? infix.unitAt : num.next;
    const unit = units[tokens[unitAt] ?? ""];
    if (unit === undefined) continue;
    // "a second timer" is ANOTHER timer, not a one-second one. An article
    // reading as the number one, directly before a unit, directly before the
    // word "timer", is the ordinal sense — a real duration says a number ("a
    // 30 second timer"). Without this the phrase silently armed a 1-second
    // timer, which is worse than asking.
    if (
      ARTICLES[lang].includes(tokens[i]) &&
      TIMER_NOUNS[lang].includes(tokens[unitAt + 1] ?? "")
    ) {
      continue;
    }
    let end = unitAt + 1;
    let seconds = num.value * unit + (infix ? unit / infix.divisor : 0);
    // "an hour and a half" — only where the fraction has not already been read
    // on the other side of the unit, so "two and a half hours and a half" is
    // not a shape this invents a meaning for.
    if (!infix) {
      const trailing = readTrailingFraction(tokens, end, lang, unit);
      if (trailing) {
        seconds += trailing.seconds;
        end = trailing.end;
      }
    }
    // A fractioned quantity is expressed in the next FINER unit, exactly as
    // `readFraction` does and for the same reason: `unitSeconds` is what a bare
    // follow-up number borrows, so "an hour and a half, warn me at ten" means
    // ten minutes. Without a fraction the quantity is reported as spoken.
    const fractioned = infix !== null || end > unitAt + 1;
    const finer = fractioned ? (unit === 3600 ? 60 : 1) : unit;
    hits.push({ seconds, start: i, end, value: seconds / finer, unitSeconds: finer });
    i = end - 1;
  }

  return hits;
}

// ── Clock time ──────────────────────────────────────────────────────────────

export interface ClockHit {
  hour: number; // as spoken: 0-23
  minute: number;
  // Whether the hour is already unambiguous (24h reading, or an explicit
  // am/pm). When false the caller must settle 7 vs 19.
  explicit: boolean;
  spans: Span[];
}

function readMeridiem(tokens: string[], i: number, lang: Language): "am" | "pm" | null {
  if (lang !== "en") return null;
  const t = tokens[i];
  if (t === "am") return "am";
  if (t === "pm") return "pm";
  // Punctuation stripping turns "a.m." into "a m".
  if (t === "a" && tokens[i + 1] === "m") return "am";
  if (t === "p" && tokens[i + 1] === "m") return "pm";
  return null;
}

// Finds the LAST clock time in the token list (a stammered "eight eight thirty"
// has already been collapsed by the normalizer, so a second hit here is a real
// second time, and the later one is the operative one).
export function scanClock(tokens: string[], lang: Language): ClockHit | null {
  let best: ClockHit | null = null;

  for (let i = 0; i < tokens.length; i++) {
    // HH:MM as a single token.
    const hhmm = /^(\d{1,2}):(\d{2})$/.exec(tokens[i]);
    if (hhmm) {
      const h = Number(hhmm[1]);
      const m = Number(hhmm[2]);
      if (h > 23 || m > 59) continue;
      let end = i + 1;
      let explicit = h === 0 || h > 12;
      let hour = h;
      const mer = readMeridiem(tokens, end, lang);
      // "19:01 pm" contradicts itself; asked about (unreadable-time), never resolved to 31:01.
      if (mer && (h === 0 || h > 12)) continue;
      if (mer) {
        hour = to24(h, mer);
        explicit = true;
        end += tokens[end] === "am" || tokens[end] === "pm" ? 1 : 2;
      }
      best = { hour, minute: m, explicit, spans: [{ start: i, end }] };
      continue;
    }

    // "half past seven" / "quarter past seven" / "quarter to eight"
    if (lang === "en" && (tokens[i] === "half" || tokens[i] === "quarter")) {
      const rel = tokens[i + 1];
      if (rel === "past" || rel === "to") {
        const num = readNumber(tokens, i + 2, lang);
        if (num && num.value >= 1 && num.value <= 12) {
          const offset = tokens[i] === "half" ? 30 : 15;
          let hour = num.value;
          let minute = offset;
          if (rel === "to") {
            hour = hour - 1 === 0 ? 12 : hour - 1;
            minute = 60 - offset;
          }
          let end = num.next;
          let explicit = false;
          const mer = readMeridiem(tokens, end, lang);
          if (mer) {
            hour = to24(hour, mer);
            explicit = true;
            end += tokens[end] === "am" || tokens[end] === "pm" ? 1 : 2;
          }
          best = { hour, minute, explicit, spans: [{ start: i, end }] };
          i = end - 1;
          continue;
        }
      }
    }

    // "ten to seven" / "twenty past six" / "ten minutes to seven".
    //
    // The same idiom as the half/quarter branch above with a plain minute count
    // in front, and it has to be read here or not at all: without it, "ten to
    // seven" fell through to the generic reading below, which took "ten" for the
    // hour and answered 10:00 or 22:00 for a request that means 06:50. Wrong by
    // hours, in the shape of a perfectly confident answer.
    //
    // Unlike the half/quarter form this one REQUIRES an anchoring preposition,
    // because a bare number either side of "to" also spells a range — "from ten
    // to seven" is two times, not one, and it is excluded by exactly the anchor
    // rule the generic reading already uses. The hour may not be followed by a
    // unit either, which is what keeps "five to ten minutes" out.
    if (lang === "en") {
      const mins = readNumber(tokens, i, lang);
      if (mins && Number.isInteger(mins.value) && mins.value >= 1 && mins.value <= 59) {
        // "ten MINUTES to seven" — the unit is optional and says nothing new.
        let j = mins.next;
        if (/^(minutes?|mins?)$/.test(tokens[j] ?? "")) j += 1;
        const rel = tokens[j];
        const anchorWord = tokens[i - 1] ?? "";
        const anchored = i === 0 || /^(at|by|around|for)$/.test(anchorWord);
        const hourNum = rel === "past" || rel === "to" ? readNumber(tokens, j + 1, lang) : null;
        if (
          anchored &&
          hourNum &&
          Number.isInteger(hourNum.value) &&
          hourNum.value >= 1 &&
          hourNum.value <= 12 &&
          UNITS[lang][tokens[hourNum.next] ?? ""] === undefined
        ) {
          let hour = hourNum.value;
          let minute = mins.value;
          if (rel === "to") {
            hour = hour - 1 === 0 ? 12 : hour - 1;
            minute = 60 - mins.value;
          }
          let end = hourNum.next;
          let explicit = false;
          const mer = readMeridiem(tokens, end, lang);
          if (mer) {
            hour = to24(hour, mer);
            explicit = true;
            end += tokens[end] === "am" || tokens[end] === "pm" ? 1 : 2;
          }
          best = { hour, minute, explicit, spans: [{ start: i, end }] };
          i = end - 1;
          continue;
        }
      }
    }

    // Italian "alle sette e mezza" / "e un quarto" / "e trenta"
    if (lang === "it") {
      const num = readNumber(tokens, i, lang);
      const isDuration = num !== null && UNITS[lang][tokens[num.next] ?? ""] !== undefined;
      if (num && !isDuration && num.value >= 0 && num.value <= 23) {
        let hour = num.value;
        let minute = 0;
        let end = num.next;
        let matched = i > 0 && /^(alle|all|le|ore)$/.test(tokens[i - 1] ?? "");
        if (tokens[end] === "e") {
          if (/^mezz[ao]$/.test(tokens[end + 1] ?? "")) {
            minute = 30;
            end += 2;
            matched = true;
          } else if (tokens[end + 1] === "un" && tokens[end + 2] === "quarto") {
            minute = 15;
            end += 3;
            matched = true;
          } else {
            const mins = readNumber(tokens, end + 1, lang);
            if (mins && mins.value < 60) {
              minute = mins.value;
              end = mins.next;
              matched = true;
            }
          }
        }
        if (matched) {
          best = { hour, minute, explicit: hour > 12 || hour === 0, spans: [{ start: i, end }] };
          i = end - 1;
          continue;
        }
      }
    }

    // "<hour> [<minute>] [o'clock] [am|pm]" — needs an anchoring preposition so
    // a bare number in "remind me in 5" isn't read as a clock. A segment that
    // OPENS with the number also counts: a self-correction restates the time
    // bare ("…no, eight thirty tomorrow").
    const num = readNumber(tokens, i, lang);
    if (!num) continue;
    // "ten minutes" is a duration, never 10:00.
    if (UNITS[lang][tokens[num.next] ?? ""] !== undefined) continue;
    const prev = tokens[i - 1] ?? "";
    // "an alarm" is not one o'clock (BUGS #119): an article opening a segment is an article.
    // After a real anchor it may still be an hour ("all'una" is one o'clock).
    if (i === 0 && ARTICLES[lang].includes(tokens[i])) continue;
    const anchored =
      i === 0 ||
      (lang === "en" && /^(at|by|around|for)$/.test(prev)) ||
      (lang === "it" && /^(alle|all|le|ore|verso)$/.test(prev));
    if (!anchored) continue;

    // A compact dictated clock: "701 p.m.", "1230 a.m.", "at 1901" (BUGS #111). Recognizers
    // write "seven oh one PM" this way. Read only where it cannot be something else:
    //   - with an am/pm after it, as a 12-hour time (the hour must be 1-12);
    //   - without one, only after "at" (alle/ore) or opening a segment — "for 2026" or
    //     "by 1500" is as likely a year or a count, so it is left for the unreadable-time
    //     question rather than guessed. Four digits are a 24-hour reading; three ("at 701")
    //     still go through the meridiem rules.
    if (/^\d{3,4}$/.test(tokens[i])) {
      const v = Number(tokens[i]);
      const h = Math.floor(v / 100);
      const m = v % 100;
      if (h > 23 || m > 59) continue;
      const mer = readMeridiem(tokens, num.next, lang);
      if (mer) {
        if (h < 1 || h > 12) continue;
        const end = num.next + (tokens[num.next] === "am" || tokens[num.next] === "pm" ? 1 : 2);
        best = { hour: to24(h, mer), minute: m, explicit: true, spans: [{ start: i, end }] };
        i = end - 1;
        continue;
      }
      const strong =
        i === 0 ||
        (lang === "en" && prev === "at") ||
        (lang === "it" && /^(alle|all|ore)$/.test(prev));
      if (!strong) continue;
      const explicit = tokens[i].length === 4 || h === 0 || h > 12;
      best = { hour: h, minute: m, explicit, spans: [{ start: i, end: num.next }] };
      i = num.next - 1;
      continue;
    }
    if (num.value > 23) continue;

    let hour = num.value;
    let minute = 0;
    let end = num.next;
    let explicit = hour > 12 || hour === 0;

    // "seven oh one", "nineteen o five", "7 oh 1": minutes 01-09 spoken with "oh" (BUGS #112).
    // Without this the minutes defaulted to 0 and "oh one" became the alarm's label — a 19:00
    // alarm for a 19:01 request. "o clock" is a different form, handled below.
    let ohMinutes = false;
    if (lang === "en" && (tokens[end] === "oh" || tokens[end] === "o") && tokens[end + 1] !== "clock") {
      const digit = readNumber(tokens, end + 1, lang);
      if (digit && digit.next === end + 2 && Number.isInteger(digit.value) && digit.value >= 0 && digit.value <= 9) {
        minute = digit.value;
        end = digit.next;
        ohMinutes = true;
      }
    }

    // "seven fifteen" — a following bare number under 60 is the minutes, but
    // only when it isn't itself the start of a unit phrase ("five minutes").
    const mins = ohMinutes ? null : readNumber(tokens, end, lang);
    if (
      mins &&
      mins.value < 60 &&
      UNITS[lang][tokens[mins.next] ?? ""] === undefined &&
      hour <= 12
    ) {
      minute = mins.value;
      end = mins.next;
    }
    if (tokens[end] === "o" && tokens[end + 1] === "clock") end += 2;

    const mer = readMeridiem(tokens, end, lang);
    // "19 pm" is not a 12-hour time: left unread, so it is asked about rather than turned into
    // an impossible hour.
    if (mer && (hour < 1 || hour > 12)) continue;
    if (mer) {
      hour = to24(hour, mer);
      explicit = true;
      end += tokens[end] === "am" || tokens[end] === "pm" ? 1 : 2;
    }

    best = { hour, minute, explicit, spans: [{ start: i, end }] };
    i = end - 1;
  }

  return best;
}

/**
 * A time-shaped value where a time belongs that {@link scanClock} could not read, or null.
 *
 * Only asked when no clock was found. It is what separates "you didn't say a time" from "you
 * said something I couldn't read as one", so the user is told which. Never a reading: nothing
 * here becomes a value.
 *
 *   - an anchored 3-4 digit number ("for 1901", "by 2026");
 *   - a number with am/pm that is not a valid 12-hour time ("1375 pm", "19 pm");
 *   - an anchored hour followed by "oh"/"o" and something that is not a digit.
 */
export function findUnreadableClock(tokens: string[], lang: Language): Span | null {
  let found: Span | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = tokens[i - 1] ?? "";
    const anchored = i === 0 || CLOCK_ANCHORS[lang].includes(prev);
    const hhmm = /^(\d{1,2}):(\d{2})$/.exec(t);
    if (hhmm) {
      const mer = readMeridiem(tokens, i + 1, lang);
      const h = Number(hhmm[1]);
      if (Number(hhmm[2]) > 59 || h > 23 || (mer && (h === 0 || h > 12))) {
        found = { start: i, end: i + 1 + (mer ? (tokens[i + 1] === "am" || tokens[i + 1] === "pm" ? 1 : 2) : 0) };
      }
      continue;
    }
    if (/^\d+$/.test(t)) {
      if (UNITS[lang][tokens[i + 1] ?? ""] !== undefined) continue;
      const mer = readMeridiem(tokens, i + 1, lang);
      const merLen = mer ? (tokens[i + 1] === "am" || tokens[i + 1] === "pm" ? 1 : 2) : 0;
      if (mer && (Number(t) > 12 || Number(t) === 0) && !(t.length >= 3 && t.length <= 4 && validCompact12(t))) {
        found = { start: i, end: i + 1 + merLen };
      } else if (anchored && t.length >= 3 && t.length <= 4) {
        found = { start: i, end: i + 1 + merLen };
      }
      continue;
    }
    if (lang === "en" && anchored && (tokens[i + 1] === "oh" || tokens[i + 1] === "o") && tokens[i + 2] !== "clock") {
      const hour = readNumber(tokens, i, lang);
      if (hour && hour.next === i + 1 && hour.value <= 23) found = { start: i, end: Math.min(tokens.length, i + 3) };
    }
  }
  return found;
}

/**
 * Words straight after a read clock that are themselves time-shaped — "7:01 pm 7", "at 7 pm
 * 2" — which would otherwise become an alarm's label. Not a value and not a label: the
 * request is asked about instead (unreadable-time). Null when the clock stands alone.
 */
export function clockResidue(tokens: string[], clockEnd: number, lang: Language): Span | null {
  const t = tokens[clockEnd];
  if (t === undefined) return null;
  if (lang === "en" && (t === "oh" || t === "o") && tokens[clockEnd + 1] !== "clock" && readNumber(tokens, clockEnd + 1, lang)) {
    return { start: clockEnd, end: clockEnd + 2 };
  }
  const n = readNumber(tokens, clockEnd, lang);
  if (!n || UNITS[lang][tokens[n.next] ?? ""] !== undefined) return null;
  let end = n.next;
  if (tokens[end] === "o" && tokens[end + 1] === "clock") end += 2;
  const mer = readMeridiem(tokens, end, lang);
  if (mer) end += tokens[end] === "am" || tokens[end] === "pm" ? 1 : 2;
  // Only when nothing but the residue follows, or it carried a time marker of its own.
  if (end === tokens.length || end > n.next) return { start: clockEnd, end };
  return null;
}

/** A 3-4 digit compact reading that is a valid 12-hour time ("701", "1230"). */
function validCompact12(t: string): boolean {
  const v = Number(t);
  const h = Math.floor(v / 100);
  return h >= 1 && h <= 12 && v % 100 <= 59;
}

/** The heard words as the question repeats them: "701 p m" → "701 p.m.". */
function heardText(tokens: string[], span: Span): string {
  return tokens
    .slice(span.start, span.end)
    .join(" ")
    .replace(/\ba m\b/g, "a.m.")
    .replace(/\bp m\b/g, "p.m.");
}

function to24(hour12: number, meridiem: "am" | "pm"): number {
  if (meridiem === "am") return hour12 === 12 ? 0 : hour12;
  return hour12 === 12 ? 12 : hour12 + 12;
}

// ── Day hints ───────────────────────────────────────────────────────────────

export type DayHit =
  | { kind: "today"; spans: Span[] }
  | { kind: "tomorrow"; spans: Span[] }
  | { kind: "weekday"; weekday: number; spans: Span[] };

export function scanDay(tokens: string[], lang: Language): DayHit | null {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (TODAY_WORDS[lang].includes(t) || (lang === "en" && t === "tonight") || (lang === "it" && (t === "stasera" || t === "stanotte"))) {
      return { kind: "today", spans: [{ start: i, end: i + 1 }] };
    }
    if (TOMORROW_WORDS[lang].includes(t)) {
      return { kind: "tomorrow", spans: [{ start: i, end: i + 1 }] };
    }
    const wd = WEEKDAYS[lang].indexOf(t);
    if (wd >= 0) {
      // The IT list has two spellings per accented day; map back to 0-6.
      const weekday = lang === "it" ? itWeekdayIndex(t) : wd;
      return { kind: "weekday", weekday, spans: [{ start: i, end: i + 1 }] };
    }
  }
  return null;
}

// Phrasings that mean "get me up", which settles a bare hour as morning.
// Italian "sveglia" is the alarm-clock noun AND the wake-up verb — "metti la
// sveglia alle sette" is 07:00 to any Italian speaker — so the noun counts
// there while English needs an explicit "wake me".
export function prefersMorning(text: string, lang: Language): boolean {
  if (lang === "it") {
    return ["sveglia", "svegliami", "sveglie"].some((w) => hasPhrase(text, w));
  }
  return hasPhrase(text, "wake me") || hasPhrase(text, "wake up");
}

// "Tomorrow" and weekdays are named future days. "Today" is not: it is the day
// the next-occurrence rule already works within, so it needs no extra question.
export function isNamedFutureDay(hit: DayHit | null): boolean {
  return hit?.kind === "tomorrow" || hit?.kind === "weekday";
}

function itWeekdayIndex(word: string): number {
  const map: Record<string, number> = {
    domenica: 0, lunedì: 1, lunedi: 1, martedì: 2, martedi: 2,
    mercoledì: 3, mercoledi: 3, giovedì: 4, giovedi: 4,
    venerdì: 5, venerdi: 5, sabato: 6,
  };
  return map[word] ?? 0;
}

// ── Timer + warning ─────────────────────────────────────────────────────────

// "45 minutes, but warn me 5 minutes before" is two timers, not two requests.
// Resolving it here is what keeps it out of the compound-request question.
export type WarningPair =
  | { kind: "none" } // no warning phrase — not this shape at all
  | { kind: "unresolved" } // a warning phrase, but the relationship isn't clear
  | { kind: "pair"; durationSeconds: number; warningSeconds: number };

// Span of the first warning marker in the token list, or null.
function findWarningMarker(
  tokens: string[],
  lang: Language,
  allowGeneric: boolean,
): { start: number; end: number } | null {
  const text = tokens.join(" ");
  const markers = allowGeneric
    ? [...WARNING_MARKERS[lang], ...WARNING_MARKERS_GENERIC[lang]]
    : WARNING_MARKERS[lang];
  for (const marker of markers) {
    if (!hasPhrase(text, marker)) continue;
    const size = marker.split(" ").length;
    for (let i = 0; i + size <= tokens.length; i++) {
      if (tokens.slice(i, i + size).join(" ") === marker) {
        return { start: i, end: i + size };
      }
    }
  }
  return null;
}

// How many tokens may sit between the marker and the quantity it introduces
// ("warn me [about] five minutes before").
const WARNING_LOOKAHEAD = 3;

// Which of the two quantities is the warning.
//
// A quantity FOLLOWING the marker wins: "warn me five minutes before", "a
// warning at forty" — the marker announces it. Only when nothing follows does
// the one before it count, which is the "with a five-minute warning" shape.
//
// Raw token distance cannot decide this: in "timer for forty-five, warning at
// forty" the timer's own quantity ends exactly at the marker (distance 0) while
// the warning sits one token past it, so nearest-wins picks the timer and the
// arithmetic comes out negative.
function pickWarningQuantity(
  quantities: DurationQuantity[],
  marker: { start: number; end: number },
): DurationQuantity | null {
  const after = quantities.find(
    (q) => q.start >= marker.end && q.start - marker.end <= WARNING_LOOKAHEAD,
  );
  if (after) return after;
  const before = [...quantities].reverse().find((q) => q.end <= marker.start);
  return before ?? null;
}

// A bare number in a timer+warning sentence — "warning at forty", "warn me at
// one". The unit is decided later by findWarningPair (it borrows the timer's);
// `seconds` here is provisional. Deliberately scoped to this resolver:
// elsewhere a bare number could be a clock time, and guessing between the two
// is how "set a timer for seven" would silently become 7 minutes.
function bareQuantities(tokens: string[], lang: Language): DurationQuantity[] {
  const out: DurationQuantity[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (ARTICLES[lang].includes(token)) continue;
    const num = readNumber(tokens, i, lang);
    if (!num) continue;
    // A number that carries its own unit is already a real quantity.
    if (UNITS[lang][tokens[num.next] ?? ""] !== undefined) {
      i = num.next;
      continue;
    }
    // "one" is usually a pronoun in this shape ("another ONE five minutes
    // before that"), so it counts as a quantity only where a quantity is
    // syntactically due: right after "at", or right before "before".
    if (num.value <= 1) {
      const prev = tokens[i - 1] ?? "";
      const next = tokens[num.next] ?? "";
      const isQuantityPosition =
        AT_WORDS[lang].includes(prev) || BEFORE_WORDS[lang].includes(next);
      if (!isQuantityPosition) {
        i = num.next - 1;
        continue;
      }
    }
    out.push({
      seconds: num.value * 60,
      start: i,
      end: num.next,
      value: num.value,
      unitSeconds: null,
    });
    i = num.next - 1;
  }
  return out;
}

/**
 * Reads a timer + earlier-warning pair out of one utterance.
 *
 * The warning quantity is the one NEAREST the warning phrase, whichever side it
 * falls on — that is what makes "warn me five minutes before" and "with a
 * five-minute warning" the same shape despite the opposite word order. The
 * other quantity is the timer itself.
 *
 * Then the arithmetic: "five BEFORE" counts back from the end (45 → warn at
 * 40), "a warning AT forty" is already the warning's own length (45 → warn at
 * 40). With neither word ("a five-minute warning") it counts back, which is
 * what a warning means.
 *
 * Exactly two quantities are required. One is not a pair ("give me a warning
 * sometime before forty-five minutes"), three is not a shape this should guess
 * at, and none is just a warning phrase with nothing to measure.
 */
export function findWarningPair(
  tokens: string[],
  lang: Language,
  opts: { allowGeneric?: boolean; allowBareNumbers?: boolean } = {},
): WarningPair {
  const marker = findWarningMarker(tokens, lang, opts.allowGeneric ?? false);
  if (!marker) return { kind: "none" };

  let quantities = scanDurationQuantities(tokens, lang);
  if (quantities.length < 2 && opts.allowBareNumbers) {
    // No units spoken ("forty five ... forty"), or only one of the two carried
    // a unit ("two hours ... at one"): read bare numbers too.
    //
    // Gated by the caller on there being no alarm/reminder/calendar in the
    // utterance, because there a bare number is usually a clock time: "remind
    // me to call mum at six and take the bread out in ten minutes" must not
    // read "six" as a quantity and become a timer pair.
    const bare = bareQuantities(tokens, lang).filter(
      (b) => !quantities.some((q) => b.start < q.end && q.start < b.end),
    );
    quantities = [...quantities, ...bare].sort((a, b) => a.start - b.start);
  }
  if (quantities.length !== 2) return { kind: "unresolved" };

  const warning = pickWarningQuantity(quantities, marker);
  if (!warning) return { kind: "unresolved" };
  const rest = quantities.filter((q) => q !== warning);
  if (rest.length !== 1) return { kind: "unresolved" };
  const main = rest[0];

  // "before" anywhere from the marker on means the warning is an offset back
  // from the end; an "at" immediately before the number means it is absolute.
  const tail = tokens.slice(marker.start);
  const isRelative = BEFORE_WORDS[lang].some((w) => tail.includes(w));
  const isAbsolute =
    !isRelative && AT_WORDS[lang].includes(tokens[warning.start - 1] ?? "");

  if (main.seconds <= 0 || main.seconds > MAX_TIMER_SECONDS) {
    return { kind: "unresolved" };
  }

  // UNIT INHERITANCE. An explicit unit always wins. A bare warning number
  // borrows the timer's unit first — "give me two hours, warn me at one" is one
  // HOUR, not one minute, and reading it as minutes is the dangerous answer
  // because it fires 119 minutes early. Minutes stay as the fallback for when
  // the borrowed unit gives something impossible ("two hours, warn me at
  // ninety" is 90 minutes, since 90 hours cannot be it), and for when neither
  // quantity named a unit at all ("timer for forty five, warning at forty").
  const inheritedUnit = main.unitSeconds ?? 60;
  const candidateLengths =
    warning.unitSeconds !== null
      ? [warning.seconds]
      : [...new Set([warning.value * inheritedUnit, warning.value * 60])];

  for (const length of candidateLengths) {
    const warningSeconds = isAbsolute ? length : main.seconds - length;
    if (warningSeconds > 0 && warningSeconds < main.seconds) {
      return { kind: "pair", durationSeconds: main.seconds, warningSeconds };
    }
  }
  // Nothing plausible: a warning that isn't before the end, or a number no unit
  // makes sense of. Ask.
  return { kind: "unresolved" };
}

// ── Intent detection ────────────────────────────────────────────────────────

/**
 * The words after which a reminder states its own subject.
 *
 * "Remind me TO book the vet at 11am" — everything past the marker is what the
 * user wants to be reminded about, not a second request.
 */
const REMINDER_SUBJECT_MARKERS: Record<Language, string[]> = {
  en: ["to", "that", "about"],
  it: ["di", "che"],
};

/**
 * The markers whose text becomes a reminder's notification text. Narrower than
 * {@link REMINDER_SUBJECT_MARKERS}: "about" and "that" bound the content region
 * but have never produced a subject, and widening that is not this rule's job.
 */
const REMINDER_TEXT_MARKERS: Record<Language, string[]> = {
  en: ["to"],
  it: ["di", "che"],
};

/**
 * A negator that belongs to the reminder's CONTENT although it sits in front of
 * the marker: "remind me NOT to forget my keys" asks for a reminder whose text
 * is "not forget my keys" (docs/BUGS.md #78). English only, and only in front of
 * "to" — Italian puts its negator after the marker ("di non dimenticare"), where
 * it is already part of the subject.
 */
const CONTENT_NEGATORS: Record<Language, string[]> = {
  en: ["not", "never"],
  it: [],
};

/**
 * Where a reminder's subject begins.
 *
 * `marker` is just past the subject marker: where the REQUEST's own words end
 * and the subject's text continues. `negator` is a content negator directly in
 * front of a "to" marker, which is the subject's FIRST word rather than the last
 * word of the frame: "remind me not to forget my keys" → "not" + "forget my
 * keys". The marker itself is dropped either way, so the subject reads "not
 * forget my keys", never "not to forget my keys".
 *
 * `withholdsRequest` still scans up to `marker`, so the negator is judged there
 * exactly as before: "remind me not to forget" is content, and "remind me not
 * to set an alarm" negates an action verb and declines.
 */
interface SubjectBounds {
  marker: number;
  negator: string | null;
}

/**
 * The first subject marker in `text` at or after character `from`, or null.
 *
 * One locator for both callers ({@link reminderSubjectStart} and
 * {@link reminderSubject}), so the marker search and the negator rule are
 * written once. Only the negator IMMEDIATELY before the chosen marker moves:
 * "remind me to call mum, not to text her" keeps the first "to", and "remind me
 * to not forget" already has its "not" inside the subject, so nothing is
 * duplicated. And only one at or after `negatorFrom` — the reminder trigger —
 * so a "not" in front of the request ("Not to bother you, but remind me…") is
 * never read as the reminder's content.
 */
function subjectBoundsFrom(
  text: string,
  from: number,
  negatorFrom: number,
  markers: string[],
  lang: Language,
): SubjectBounds | null {
  let best: { at: number; marker: string } | null = null;
  for (const marker of markers) {
    const at = phraseAt(text.slice(from), marker);
    if (at < 0) continue;
    const end = from + at + marker.length;
    if (best === null || end < best.at + best.marker.length) best = { at: from + at, marker };
  }
  if (best === null) return null;
  let negator: string | null = null;
  if (best.marker === "to") {
    const before = text.slice(0, best.at).trimEnd();
    const wordAt = before.lastIndexOf(" ") + 1;
    const word = before.slice(wordAt);
    if (wordAt >= negatorFrom && CONTENT_NEGATORS[lang].includes(word)) negator = word;
  }
  return { marker: best.at + best.marker.length, negator };
}

/** Where the first reminder trigger begins in `text`, or -1. */
function reminderTriggerAt(text: string, lang: Language): number {
  let trigger = -1;
  for (const phrase of SCHEDULING_TRIGGERS[lang].reminder) {
    const at = phraseAt(text, phrase);
    if (at >= 0 && (trigger === -1 || at < trigger)) trigger = at;
  }
  return trigger;
}

/**
 * Where a reminder's subject begins in a normalized utterance, or null.
 *
 * Null when the utterance names no reminder, or names one without a subject
 * marker ("remind me at four") — in both cases there is no content region and
 * every trigger word in the sentence is the user asking for something.
 */
function reminderSubjectStart(text: string, lang: Language): SubjectBounds | null {
  const trigger = reminderTriggerAt(text, lang);
  if (trigger === -1) return null;
  return subjectBoundsFrom(text, trigger, trigger, REMINDER_SUBJECT_MARKERS[lang], lang);
}

/**
 * The scheduling families this utterance asks for.
 *
 * ONE EXCEPTION, AND IT IS NARROW: a CALENDAR trigger that occurs only inside a
 * reminder's own subject is what the user wants to be reminded about, not a
 * second action. "Remind me to book the vet at 11am" used to be a
 * `compound-request` — two families, so the parser asked which to set first —
 * because `book` is a calendar trigger and it sat in the middle of the reminder's
 * subject. There is nothing compound about that sentence.
 *
 * The exception is the calendar family's ALONE, deliberately. Its triggers are
 * ordinary verbs and nouns for things people do — book, schedule, meeting,
 * appointment, fissa — and they land in reminder subjects constantly. `timer`,
 * `alarm` and `sveglia` name device actions LODNARB itself performs, and "remind me
 * to set a timer for ten minutes" genuinely is two readings ("remind me in ten
 * minutes" / "remind me to set a ten-minute timer"): it stays a
 * `compound-request`, which asks, which is the safe answer to a sentence with two
 * readings.
 */
function detectFamilies(text: string, lang: Language): Family[] {
  const subject = reminderSubjectStart(text, lang)?.marker ?? null;
  const found: Family[] = [];
  for (const family of ["timer", "alarm", "reminder", "calendar"] as Family[]) {
    const hits = SCHEDULING_TRIGGERS[lang][family].flatMap((p) => phraseIndices(text, p));
    if (hits.length === 0) continue;
    if (family === "calendar" && subject !== null && hits.every((at) => at >= subject)) {
      continue;
    }
    found.push(family);
  }
  return found;
}

function isQuestion(raw: string, text: string, lang: Language): boolean {
  if (raw.includes("?")) return true;
  const firstWord = text.split(" ")[0] ?? "";
  // "what time is my alarm" is a question; "when you get a chance" isn't a
  // scheduling command either — both are safest left to the model.
  return QUESTION_OPENERS[lang].includes(firstWord);
}

// ── Label / subject extraction ──────────────────────────────────────────────

function removeSpans(tokens: string[], spans: Span[]): string[] {
  const drop = new Set<number>();
  for (const s of spans) for (let i = s.start; i < s.end; i++) drop.add(i);
  return tokens.filter((_, i) => !drop.has(i));
}

// Whatever survives after the time/duration spans, the trigger words and the
// stopwords. Returns null when nothing meaningful is left — callers must not
// invent a label out of filler.
function leftoverPhrase(
  tokens: string[],
  spans: Span[],
  lang: Language,
): string | null {
  const stop = new Set(STOPWORDS[lang]);
  const rest = removeSpans(tokens, spans)
    .filter((t) => !stop.has(t))
    .filter((t) => !AM_HINTS[lang].includes(t) && !PM_HINTS[lang].includes(t))
    .filter((t) => !TODAY_WORDS[lang].includes(t) && !TOMORROW_WORDS[lang].includes(t))
    .filter((t) => !WEEKDAYS[lang].includes(t));
  if (rest.length === 0) return null;
  return rest.join(" ");
}

/**
 * The name the user gave a timer or alarm.
 *
 * Usually just what is left over once the duration, the trigger words and the
 * filler are gone — "set a PIZZA timer for 30 seconds" leaves "pizza". But an
 * explicit introducer changes where the name starts: in "a 30 second timer
 * called brandon time" the leftover is "called brandon time", and the label is
 * what follows the introducer, not the phrase including it.
 *
 * The LAST introducer in the phrase wins ("called pizza called bread" is
 * "bread"). A correction that opens a new segment ("…called pizza, no, called
 * bread") keeps the first: the label travels with the segment the DURATION was
 * found in, which is the segment the timer itself came from. Rare enough to
 * leave alone rather than complicate value resolution for.
 */
function labelPhrase(
  tokens: string[],
  spans: Span[],
  lang: Language,
): string | null {
  const leftover = leftoverPhrase(tokens, spans, lang);
  if (!leftover) return null;
  const words = leftover.split(" ");
  const introducers = LABEL_INTRODUCERS[lang];
  let start = -1;
  for (let i = 0; i < words.length; i++) {
    if (introducers.includes(words[i])) start = i;
  }
  if (start === -1) return leftover;
  const named = words.slice(start + 1);
  // "set a timer called" — an introducer with nothing after it names nothing.
  return named.length > 0 ? named.join(" ") : null;
}

/**
 * Words that stay in a reminder's subject even though they are stopwords
 * everywhere else.
 *
 * The calendar family's triggers, and only those. `STOPWORDS` carries every
 * family's trigger words so a LABEL cannot be built out of them — "set a timer"
 * must not produce a timer called "timer". But a reminder's subject is the user's
 * own sentence, and the calendar triggers are ordinary verbs and nouns in it:
 * trimming them turned "book the vet" into "vet", "book a table" into "table" and
 * "schedule the meeting" into nothing at all, which came back as
 * `missing-subject` for a sentence that plainly has one.
 *
 * It is the same asymmetry `detectFamilies` applies, for the same reason, and it
 * is the calendar family's alone: `timer`, `alarm` and `sveglia` name what LODNARB
 * does, not what the user is being reminded to do.
 */
function subjectStopwords(lang: Language): Set<string> {
  const keep = new Set(SCHEDULING_TRIGGERS[lang].calendar);
  return new Set(STOPWORDS[lang].filter((word) => !keep.has(word)));
}

/**
 * The word in front of a time expression that belongs TO it, by the scanners'
 * own grammar: the anchor `scanClock` requires before a bare hour ("AT 9 pm",
 * "BY 5", "ALLE 19"), and the preposition that makes a duration an offset
 * ("IN 10 minutes", "TRA 10 minuti"). Neither scanner includes it in its span,
 * so a reminder subject removes it WITH the span rather than leaving it to a
 * trailing trim that cannot tell "at" from the "on" of "leave the oven on"
 * (docs/BUGS.md #83).
 */
const CLOCK_ANCHORS: Record<Language, string[]> = {
  en: ["at", "by", "around", "for"],
  it: ["alle", "all", "le", "ore", "verso"],
};
const DURATION_INTRODUCERS: Record<Language, string[]> = {
  en: ["in", "for", "after"],
  it: ["tra", "fra"],
};

/** `spans`, each widened by one token when the token before it is one of `words`. */
function withIntroducer(tokens: string[], spans: Span[], words: string[]): Span[] {
  return spans.map((s) =>
    s.start > 0 && words.includes(tokens[s.start - 1]) ? { start: s.start - 1, end: s.end } : s,
  );
}

/**
 * Stopwords that are the user's CONTENT at one edge of a reminder subject.
 *
 * `STOPWORDS` was written for timer and alarm labels, where "put", "set" and
 * "on" are frame. At the START of a subject a verb is the thing to do ("PUT the
 * kettle on", "SET up the tent", "WAKE the kids"), and at its END a particle
 * completes that verb ("leave the oven ON", "pick mum UP", "log IN"). Each word
 * stays trimmable at the OTHER edge — "…I have to text Kenji, SET a reminder"
 * still ends at "kenji", and a stray leading "on" is still frame. "off", "out"
 * and "over" were never stopwords and needed nothing. English only: no Italian
 * stopword was found doing either job in a subject.
 */
const SUBJECT_LEADING_VERBS: Record<Language, string[]> = {
  en: ["set", "start", "give", "make", "put", "add", "create", "wake"],
  it: [],
};
const SUBJECT_TRAILING_PARTICLES: Record<Language, string[]> = {
  en: ["on", "up", "in"],
  it: [],
};

// Leading/trailing filler only — internal words are the user's phrasing and
// must survive ("take the bread out" is not "take bread out"). A subject made of
// nothing but stopwords is no subject ("remind me to set a reminder" stays
// `missing-subject`), whichever edge would have kept one of them.
function trimSubject(tokens: string[], lang: Language): string | null {
  const stop = subjectStopwords(lang);
  const lead = new Set([...stop].filter((w) => !SUBJECT_LEADING_VERBS[lang].includes(w)));
  const tail = new Set([...stop].filter((w) => !SUBJECT_TRAILING_PARTICLES[lang].includes(w)));
  let start = 0;
  let end = tokens.length;
  while (start < end && lead.has(tokens[start])) start++;
  while (end > start && tail.has(tokens[end - 1])) end--;
  const rest = tokens.slice(start, end);
  if (rest.every((t) => stop.has(t))) return null;
  return rest.join(" ");
}

// "remind me to call mum" → "call mum". The subject is taken from the FIRST
// segment that has one: a correction usually restates the time, not the task.
//
// The marker is searched from the segment's start, not from the trigger: a
// subject may come BEFORE it ("Thursday at 4 I have to text Kenji, set a
// reminder"). A content negator in front of the marker leads the subject
// ("remind me not to forget my keys" → "not forget my keys", #78), but only one
// that follows the segment's reminder trigger; a correction segment has none
// and is read whole. The time expression leaves with its own anchor (#83).
function reminderSubject(
  segments: string[],
  lang: Language,
): string | null {
  for (const seg of segments) {
    const bounds = subjectBoundsFrom(
      seg,
      0,
      Math.max(0, reminderTriggerAt(seg, lang)),
      REMINDER_TEXT_MARKERS[lang],
      lang,
    );
    if (!bounds) continue;
    const tokens = seg.slice(bounds.marker).split(" ").filter(Boolean);
    if (bounds.negator && tokens.length > 0) tokens.unshift(bounds.negator);
    const clockHit = scanClock(tokens, lang);
    const durHit = scanDuration(tokens, lang);
    const spans = [
      ...withIntroducer(tokens, clockHit?.spans ?? [], CLOCK_ANCHORS[lang]),
      ...withIntroducer(tokens, durHit?.spans ?? [], DURATION_INTRODUCERS[lang]),
    ];
    const phrase = trimSubject(removeSpans(tokens, spans), lang);
    if (phrase) return phrase;
  }
  return null;
}

// ── Resolution ──────────────────────────────────────────────────────────────

export function dateForHit(hit: DayHit | null, now: Date): Date | null {
  if (!hit) return null;
  if (hit.kind === "today") return new Date(now);
  if (hit.kind === "tomorrow") return addDays(now, 1);
  // Next occurrence of that weekday, never today (saying "Friday" on a Friday
  // means the coming Friday to most people; a same-day intent says "today").
  const delta = (hit.weekday - now.getDay() + 7) % 7 || 7;
  return addDays(now, delta);
}

/**
 * A settled clock reading, and WHICH of the rules below settled it.
 *
 * The rule travels with the answer because one of the six is not date-independent.
 * Rules 1-3 fix the hour from the words alone, so the same HH:MM holds whatever day
 * the event lands on. Rule 6 chooses between h and h+12 by which comes sooner FROM
 * `now`, which is only a reading of the user's intent while the event is today or
 * tomorrow. `lib/router/temporal.ts` has to tell those apart: a router that places
 * a bare "at 9" three days out has not contradicted rule 6, it has stepped outside
 * the premise rule 6 rests on, and LODNARB asks rather than refusing or agreeing.
 */
export interface ClockResolution {
  at: Date;
  rule: "as-spoken" | "part-of-day" | "wake-up" | "next-occurrence";
}

export function atTime(day: Date, hour: number, minute: number): Date {
  const d = new Date(day);
  d.setHours(hour, minute, 0, 0);
  return d;
}

/**
 * Turns a spoken clock reading into an actual instant.
 *
 * THE RULE, in order — the first line that applies decides it:
 *
 *  1. An explicit am/pm, or a 24-hour reading ("19:30"), is taken as spoken.
 *  2. A part-of-day word anywhere in the utterance decides it: "in the
 *     morning" → am, "tonight" / "this evening" / "at night" → pm.
 *  3. A wake-up phrasing ("wake me", Italian "sveglia", which is both the noun
 *     and the verb) means morning.
 *  4. A bare "twelve" with none of the above is genuinely two-way — noon and
 *     midnight — so it ASKS.
 *  5. A named FUTURE day ("tomorrow", "Friday") with a bare 1-12 hour: ASK.
 *     Nothing in the sentence says which half of the day it is, and unlike
 *     rule 6 there is no clock to lean on — "tomorrow at four" is a coin flip
 *     between breakfast and teatime, and an alarm that guesses wrong by twelve
 *     hours is worse than one more question.
 *  6. Otherwise (no day, or "today"): the NEXT PLAUSIBLE OCCURRENCE. Of the two
 *     readings (h and h+12), take whichever comes sooner from now, rolling into
 *     tomorrow when both have passed today.
 *
 * Rule 6 is why "alarm for four" means 04:00 said at 02:00 and 16:00 said at
 * 13:00: at 02:00 the morning reading is two hours away and the afternoon one
 * fourteen. It is fully deterministic — the same (utterance, instant) pair
 * always gives the same answer — and it crosses midnight naturally, since a
 * reading that has passed today is simply tried again tomorrow. "Today at four"
 * uses it too, and may roll to tomorrow; the confirmation names the day it
 * landed on.
 */
export function resolveClockInstant(
  clock: ClockHit,
  day: Date | null,
  namedFutureDay: boolean,
  now: Date,
  text: string,
  lang: Language,
  preferAm: boolean,
): ClockResolution | { ambiguous: "ambiguous-meridiem"; hour12: number } {
  const { minute } = clock;

  // The next time this hour:minute comes around, today or tomorrow.
  const nextOccurrence = (hour: number): Date => {
    const today = atTime(now, hour, minute);
    return today.getTime() > now.getTime() ? today : atTime(addDays(now, 1), hour, minute);
  };

  // 1. As spoken.
  if (clock.explicit) {
    return {
      at: day ? atTime(day, clock.hour, minute) : nextOccurrence(clock.hour),
      rule: "as-spoken",
    };
  }

  const fixed = (hour: number, rule: ClockResolution["rule"]): ClockResolution => ({
    at: day ? atTime(day, hour, minute) : nextOccurrence(hour),
    rule,
  });

  // 2. Part of day.
  if (AM_HINTS[lang].some((w) => hasPhrase(text, w))) {
    return fixed(clock.hour === 12 ? 0 : clock.hour, "part-of-day");
  }
  if (PM_HINTS[lang].some((w) => hasPhrase(text, w))) {
    return fixed(clock.hour === 12 ? 12 : (clock.hour % 12) + 12, "part-of-day");
  }

  // 4. Noon or midnight — ask. (Checked before the wake-up rule: "wake me at
  // twelve" is no less ambiguous for being a wake-up.)
  if (clock.hour === 12) {
    return { ambiguous: "ambiguous-meridiem", hour12: 12 };
  }

  // 3. Wake-up phrasing.
  if (preferAm) return fixed(clock.hour, "wake-up");

  // 5. A named future day with nothing to disambiguate it — ask.
  if (namedFutureDay) {
    return { ambiguous: "ambiguous-meridiem", hour12: clock.hour };
  }

  // 6. Next plausible occurrence.
  const am = nextOccurrence(clock.hour);
  const pm = nextOccurrence(clock.hour + 12);
  return { at: am.getTime() <= pm.getTime() ? am : pm, rule: "next-occurrence" };
}

// ── Affirmative request: is the user ASKING for a scheduling action? ────────
//
// Recognizing a scheduling word is not evidence of a request (BUGS #119). "It was an alarm",
// "the timer said 10 minutes", "the alarm went off at 7", 'she yelled "set an alarm for 7"' and
// "I had a meeting yesterday" all contain a family's vocabulary and a readable value, and before
// this gate every one of them opened a clarification, built a confirmation card, granted a
// model calendar authority — or, for the timer, which is not confirm-gated, STARTED one.
//
// So intent is decided before any value is extracted, and from the utterance's SHAPE rather
// than from a list of narrative verbs nobody could finish. A clause is a request when it opens
// (after fillers and a vocative clause) in one of three frames:
//
//   imperative   an action verb or a verb-shaped trigger: "set …", "start …", "wake me …",
//                "remind me …", "imposta …", "svegliami …". A lone verb is not enough
//                ("book" is a noun as often as a verb).
//   desire       "I want / need / would like (you) (to) …", "let's …", "go ahead and …",
//                "voglio / vorrei / mi serve / puoi / potresti …", followed directly by an
//                action verb or by a scheduling noun ("I need a timer").
//   nominal      a spoken command with no verb at all: an optional "a"/"an"/"another", then a
//                scheduling noun or a value, the noun directly followed by a value or by the
//                word that introduces one ("for", "at", "in", "called", "tomorrow", …), and a
//                duration, clock or day somewhere in the clause: "timer 10 minutes", "alarm
//                for 7", "10 minute timer", "meeting with Bob tomorrow at 3", "sveglia alle 7".
//                "The alarm went off at 7", "my alarm is too loud" and "an alarm" are not.
//
// Words inside double quotation marks are someone else's words: they never make a request
// ('she yelled "set an alarm for 7"') and never add a family to one ('set an alarm called
// "timer"' is an alarm). An utterance that is nothing but a quotation asks for nothing.
//
// What this deliberately does not do: read tense, decide fiction, or guess from affection.
// "wake me up in the afternoon, babe" is an imperative and stays a command here; whether this
// conversation executes commands at all is the execution policy's question (PLANNED,
// docs/investigations/2026-12-06-execution-policy.md), not a parser heuristic about "babe".
//
// Fail-closed in the only direction that matters: an utterance this declines reaches the model
// as conversation with no scheduling authority (./authority). A real request it misses costs a
// model turn; a statement it admitted cost the user a real timer.

const QUOTE_SPAN = /["“”«»„][^"“”«»„]*["“”«»„]/g;

/**
 * The utterance without its double-quoted spans, or the utterance itself when it has none.
 * A quoted span becomes a clause break, so the words around it are not run together.
 */
export function withoutQuotations(raw: string): string {
  return raw.replace(QUOTE_SPAN, ", ");
}

const CLAUSE_BREAK = /[,;!?\n]+|\.(?=\s|$)|[—–]\s/;

// Tokens that may open a clause without changing what it is.
const CLAUSE_FILLERS: Record<Language, string[]> = {
  en: [
    "hey", "hi", "hello", "and", "also", "then", "now", "just", "oh", "alright", "right", "quick",
    "quickly", "kindly", "pls", "plz", "actually", "sorry", "wait", "no", "instead", "but", "lodnarb",
  ],
  it: ["ehi", "ciao", "e", "anche", "poi", "ora", "adesso", "subito", "solo", "anzi", "scusa", "no", "ma", "però", "lodnarb", "ok"],
};

// Verbs that open an imperative request. The parser's own action verbs plus the few imperative
// forms they do not list.
const IMPERATIVE_EXTRA: Record<Language, string[]> = {
  en: ["begin", "run", "warn"],
  it: [
    "avvia", "fai", "fammi", "programma", "segna", "inserisci", "ricorda", "ricordamelo", "avvisami",
    // Infinitives, for the polite form ("puoi avviare un timer", BUGS #120).
    "avviare", "programmare", "segnare", "inserire", "avvisarmi",
  ],
};
// Italian imperatives carry their object as a suffix: "mettilo in agenda", "impostala per le 7".
const IT_CLITIC_IMPERATIVE =
  /^(metti|imposta|aggiungi|fissa|crea|segna|programma|avvia|inserisci|ricorda|fa|avvisa)(mi|ti|ci|lo|la|li|le|ne|melo|mela|meli|mele|celo|cela)$/;

// Openers that state the user wants what follows. Multi-word, matched as whole token runs.
const DESIRE_OPENERS: Record<Language, string[][]> = {
  en: [
    // "like" is a filler the normalizer drops: "I'd like to set" arrives as "i d to set".
    ["i", "want"], ["i", "wanna"], ["i", "need"], ["i", "d", "to"], ["id", "to"], ["i", "would", "to"],
    ["i", "have", "to"], ["i", "ve", "got", "to"], ["i", "gotta"], ["let", "s"],
    ["lets"], ["go", "ahead", "and"], ["i", "need", "you", "to"], ["i", "want", "you", "to"],
    // The reminding idiom asks to be reminded: "don't forget to remind me", "make sure I don't
    // forget" (whose negation `withholdsRequest` already reads as no negation of the request).
    ["don", "t", "forget", "to"], ["dont", "forget", "to"], ["do", "not", "forget", "to"],
    ["don", "t", "let", "me", "forget"], ["dont", "let", "me", "forget"],
  ],
  it: [
    ["voglio"], ["vorrei"], ["mi", "serve"], ["serve"], ["ho", "bisogno", "di"], ["devo"],
    ["dovresti"],
    ["non", "dimenticare", "di"], ["non", "farmi", "dimenticare"], ["non", "farmi", "scordare"],
  ],
};
// Polite requests (BUGS #120): "can you set an alarm for 7", "puoi impostare una sveglia per le
// 7?". Phrased as a question, meant as a request. Read with three checks the other frames do not
// need, because a question about LODNARB has the same opening words:
//   - the opener is followed (after POLITE_GAP) by an ACTION VERB — "can you tell me when my
//     alarm is" and "can you even set alarms" are not requests;
//   - a capability question names the family in the bare plural with no value: "can you set
//     alarms?" / "puoi impostare sveglie?" asks what LODNARB can do. "can you set an alarm?"
//     is a request that still lacks its time, and is asked for it like "set an alarm";
//   - a hypothetical marker anywhere in the utterance ("could you set an alarm for 7 if I
//     asked?") makes it a scenario, not a request.
// Neither the "?" nor its absence decides anything: speech recognition adds and drops it.
const POLITE_OPENERS: Record<Language, string[][]> = {
  en: [
    ["can", "you"], ["could", "you"], ["would", "you"], ["will", "you"], ["can", "u"], ["could", "u"],
    ["would", "u"], ["could", "you", "be", "able", "to"], ["would", "you", "be", "able", "to"],
    ["will", "you", "be", "able", "to"],
  ],
  it: [["mi", "puoi"], ["mi", "potresti"], ["puoi"], ["potresti"], ["riesci", "a"], ["ti", "dispiace"]],
};
const POLITE_GAP: Record<Language, string[]> = {
  en: ["just", "also", "quickly", "kindly", "go", "ahead", "and"],
  it: ["per", "favore", "anche", "solo", "gentilmente", "subito"],
};
const HYPOTHETICAL_MARKERS: Record<Language, string[]> = {
  en: ["if", "unless", "suppose", "supposing", "hypothetically", "theoretically", "theory", "imagine", "pretend"],
  it: ["se", "ipoteticamente", "teoricamente", "teoria", "immagina", "supponiamo", "fingi"],
};
// The family named in the bare plural: the object of a capability question.
const BARE_PLURAL_FAMILY: Record<Language, string[]> = {
  en: ["alarms", "timers", "reminders", "events", "appointments", "meetings", "countdowns"],
  it: ["sveglie", "timer", "promemoria", "eventi", "appuntamenti"],
};

// Reported speech (BUGS #120, and #119's narration without quotation marks): a clause that ends
// in a reporting verb reports what someone ELSE said, and the clause after it is that speech.
// "she asked, can you set an alarm for 7" and "he said, set a timer" ask LODNARB for nothing —
// the same answer as without the comma, where the reporting clause opens the request clause and
// no frame matches. The user restating their own request ("I said, set an alarm for 7", "ti ho
// detto, imposta la sveglia") is not narration.
const REPORTING_VERBS: Record<Language, string[]> = {
  en: [
    "said", "says", "asked", "asks", "told", "tells", "yelled", "yells", "shouted", "shouts",
    "screamed", "wrote", "writes", "texted", "texts", "replied", "replies", "whispered",
    "messaged", "emailed", "added", "answered",
  ],
  it: [
    "detto", "disse", "dice", "chiesto", "chiese", "chiede", "scritto", "scrisse", "scrive",
    "urlato", "urlò", "gridato", "risposto", "rispose", "risponde", "aggiunto",
  ],
};
const SELF_RESTATEMENTS: Record<Language, string[][]> = {
  en: [["i", "said"], ["as", "i", "said"], ["i", "told", "you"], ["i", "asked", "you"], ["i", "asked"], ["i", "say"]],
  it: [["ho", "detto"], ["ti", "ho", "detto"], ["ti", "ho", "chiesto"], ["ho", "chiesto"], ["come", "ho", "detto"], ["ripeto"]],
};

// "I'd like an alarm" arrives as "i d an alarm". "I'd" is also "I had" ("I'd set an alarm"), so
// these open a request only before a scheduling NOUN, never directly before a verb.
const NOUN_DESIRE_OPENERS: Record<Language, string[][]> = {
  en: [["i", "d"], ["id"], ["i", "would"]],
  it: [],
};
// What may sit between a desire opener and the verb or noun it introduces.
const DESIRE_GAP: Record<Language, string[]> = {
  en: ["you", "to", "me", "a", "an", "another", "new", "one", "just"],
  it: ["mi", "ti", "di", "a", "un", "una", "uno", "un altra", "nuova", "nuovo"],
};

// What may open a nominal command before its noun or value.
const NOMINAL_OPENERS: Record<Language, string[]> = {
  en: ["a", "an", "another", "new", "one"],
  it: ["un", "una", "uno", "nuova", "nuovo", "altra", "altro"],
};
// What may directly follow the scheduling noun of a nominal command.
const NOMINAL_CONTINUATIONS: Record<Language, string[]> = {
  en: [
    "for", "at", "in", "on", "to", "by", "called", "named", "labeled", "labelled", "titled",
    "with", "tomorrow", "today", "tonight", "this", "next", "every", "about", "of", "set",
    "please", "now", "from", "around",
  ],
  it: [
    "per", "alle", "alla", "all", "a", "tra", "fra", "di", "da", "domani", "oggi", "stasera",
    "chiamato", "chiamata", "con", "il", "lo", "la", "questo", "questa", "prossimo", "prossima",
    "ogni", "su", "verso", "ore",
  ],
};

function tokenRunAt(tokens: string[], i: number, run: string[]): boolean {
  return run.every((w, k) => tokens[i + k] === w);
}

function triggerAt(tokens: string[], i: number, lang: Language): { end: number; phrase: string } | null {
  const rest = tokens.slice(i).join(" ");
  let best: { end: number; phrase: string } | null = null;
  for (const phrases of Object.values(SCHEDULING_TRIGGERS[lang])) {
    for (const p of phrases) {
      if (phraseAt(rest, p) !== 0) continue;
      const end = i + p.split(" ").length;
      if (!best || end > best.end) best = { end, phrase: p };
    }
  }
  return best;
}

function isImperativeVerb(t: string | undefined, lang: Language): boolean {
  if (t === undefined) return false;
  if (ACTION_VERBS[lang].includes(t) || IMPERATIVE_EXTRA[lang].includes(t)) return true;
  return lang === "it" && IT_CLITIC_IMPERATIVE.test(t);
}

/** Index just past a value (clock, duration or day) that starts exactly at `i`, or -1. */
function valueEndAt(tokens: string[], i: number, lang: Language): number {
  const rest = tokens.slice(i);
  let end = -1;
  const clock = scanClock(rest, lang);
  if (clock && clock.spans[0].start === 0) end = Math.max(end, clock.spans[clock.spans.length - 1].end);
  for (const q of scanDurationQuantities(rest, lang)) if (q.start === 0) end = Math.max(end, q.end);
  const day = scanDay(rest, lang);
  if (day && day.spans[0].start === 0) end = Math.max(end, day.spans[day.spans.length - 1].end);
  return end < 0 ? -1 : i + end;
}

/**
 * True when the utterance states a value anywhere: a clock, a duration, a day, or a bare
 * number ("timer for forty five"). An article is not a number here: "an alarm" states nothing.
 */
function statesValue(tokens: string[], lang: Language): boolean {
  if (scanClock(tokens, lang) || scanDuration(tokens, lang) || scanDay(tokens, lang)) return true;
  return tokens.some((t, i) => !ARTICLES[lang].includes(t) && readNumber(tokens, i, lang) !== null);
}

/**
 * True when one normalized clause is phrased as a request (see the table above). `all` is the
 * whole utterance's tokens: a nominal command may state its value in another clause ("Timer,
 * 30 seconds").
 */
type RequestKind = "imperative" | "desire" | "polite" | "nominal";

function clauseRequests(tokens: string[], all: string[], lang: Language): RequestKind | null {
  let i = 0;
  while (i < tokens.length && CLAUSE_FILLERS[lang].includes(tokens[i])) i++;
  if (i >= tokens.length) return null;

  // Imperative. A verb alone is not a request.
  if (isImperativeVerb(tokens[i], lang)) return i + 1 < tokens.length ? "imperative" : null;
  // "time me" is the one verb-shaped trigger whose verb is not an action verb on its own.
  if (triggerAt(tokens, i, lang)?.phrase === "time me") return "imperative";

  // Polite: the opener, then an action verb — unless it is a capability question or a scenario.
  // The longest opener wins ("could you be able to" over "could you").
  const polite = POLITE_OPENERS[lang]
    .filter((run) => tokenRunAt(tokens, i, run))
    .sort((a, b) => b.length - a.length)[0];
  if (polite) {
    let j = i + polite.length;
    while (j < tokens.length && POLITE_GAP[lang].includes(tokens[j])) j++;
    const verbal = isImperativeVerb(tokens[j], lang) || triggerAt(tokens, j, lang)?.phrase === "time me";
    if (!verbal || j + 1 >= tokens.length) return null;
    if (all.some((t) => HYPOTHETICAL_MARKERS[lang].includes(t))) return null;
    let k = j + 1;
    while (k < tokens.length && ["me", "up", "mi"].includes(tokens[k])) k++;
    if (BARE_PLURAL_FAMILY[lang].includes(tokens[k] ?? "") && !statesValue(all, lang)) return null;
    return "polite";
  }

  // Desire: the opener, then an action verb or a scheduling noun.
  for (const run of DESIRE_OPENERS[lang]) {
    if (!tokenRunAt(tokens, i, run)) continue;
    // "don't let me forget …" is itself the request to be reminded.
    if (FORGET_WORDS[lang].includes(run[run.length - 1]) && i + run.length < tokens.length) return "desire";
    let j = i + run.length;
    while (j < tokens.length && DESIRE_GAP[lang].includes(tokens[j])) j++;
    if (isImperativeVerb(tokens[j], lang) || triggerAt(tokens, j, lang)) return "desire";
  }
  for (const run of NOUN_DESIRE_OPENERS[lang]) {
    if (!tokenRunAt(tokens, i, run)) continue;
    let j = i + run.length;
    while (j < tokens.length && NOMINAL_OPENERS[lang].includes(tokens[j])) j++;
    if (!isImperativeVerb(tokens[j], lang) && triggerAt(tokens, j, lang)) return "desire";
  }

  // Nominal: [opener] (value)* noun, the noun followed by a value, an introducer or the end.
  let j = i;
  while (j < tokens.length && NOMINAL_OPENERS[lang].includes(tokens[j])) j++;
  for (;;) {
    const v = valueEndAt(tokens, j, lang);
    if (v > j) {
      j = v;
      continue;
    }
    if (["at", "for", "in", "on", "alle", "per", "tra", "fra"].includes(tokens[j] ?? "") && valueEndAt(tokens, j + 1, lang) > j + 1) {
      j++;
      continue;
    }
    break;
  }
  const noun = triggerAt(tokens, j, lang);
  if (!noun) return null;
  // A verb-shaped trigger after leading values ("tomorrow at 7 wake me up") is an imperative.
  if (isImperativeVerb(tokens[j], lang)) return "imperative";
  const next = tokens[noun.end];
  const continues =
    next === undefined || NOMINAL_CONTINUATIONS[lang].includes(next) || valueEndAt(tokens, noun.end, lang) > noun.end;
  return continues && statesValue(all, lang) ? "nominal" : null;
}

/** True when a normalized clause reports someone else's words, so the next clause is theirs. */
function reportsSpeech(tokens: string[], lang: Language): boolean {
  let i = 0;
  while (i < tokens.length && CLAUSE_FILLERS[lang].includes(tokens[i])) i++;
  const rest = tokens.slice(i);
  if (SELF_RESTATEMENTS[lang].some((run) => run.length === rest.length && tokenRunAt(rest, 0, run))) return false;
  return rest.slice(-3).some((t) => REPORTING_VERBS[lang].includes(t));
}

/** The request shapes of the utterance's clauses, quotations and reported speech excluded. */
function requestKinds(raw: string, lang: Language): RequestKind[] {
  const unquoted = withoutQuotations(raw);
  const all = normalizeUtterance(unquoted, lang).text.split(" ").filter(Boolean);
  const kinds: RequestKind[] = [];
  let reported = false;
  for (const clause of unquoted.split(CLAUSE_BREAK)) {
    const tokens = normalizeUtterance(clause, lang).text.split(" ").filter(Boolean);
    if (tokens.length === 0) continue;
    const kind = reported ? null : clauseRequests(tokens, all, lang);
    if (kind) kinds.push(kind);
    reported = reportsSpeech(tokens, lang);
  }
  return kinds;
}

/**
 * True when the utterance affirmatively asks for a scheduling action: some clause outside its
 * quotations is phrased as a request. Says nothing about WHICH action or its values; the parser
 * decides those, and only after this has said yes.
 */
export function asksForScheduling(raw: string, lang: Language): boolean {
  return requestKinds(raw, lang).length > 0;
}

/**
 * True when the utterance asks for scheduling in the polite, question-shaped form ("can you set
 * an alarm for 7?"), which the parser must not decline as a question (BUGS #120).
 */
export function politelyAsksForScheduling(raw: string, lang: Language): boolean {
  return requestKinds(raw, lang).includes("polite");
}

const POLITE_OPENER_TEXT: Record<Language, RegExp> = {
  en: /\b(?:can|could|would|will)\s+(?:you|u)(?:\s+be\s+able\s+to)?\s+/i,
  it: /\b(?:mi\s+)?(?:puoi|potresti)\s+|\briesci\s+a\s+|\bti\s+dispiace\s+/i,
};

/**
 * The polite request as the command it is: the first polite opener and the question marks
 * removed ("can you set an alarm for 7?" → "set an alarm for 7"). Nothing else changes, so every
 * value, label and correction is read from the user's own words exactly as before.
 */
function asCommand(raw: string, lang: Language): string {
  return raw.replace(POLITE_OPENER_TEXT[lang], "").replace(/\?/g, " ").trim();
}

export interface ParseOptions {
  now: Date;
  lang: Language;
}

export function parseSchedulingCommand(
  raw: string,
  opts: ParseOptions,
): ScheduleParse {
  const { now, lang } = opts;
  // A polite request is read as the command it is (BUGS #120). Everything below — negation,
  // another device, a message that mentions scheduling, quotations, compound requests,
  // clarification and confirmation — applies to it unchanged. The opener is removed once per
  // pass; a reading that removes nothing falls through rather than recursing.
  if (politelyAsksForScheduling(raw, lang)) {
    const command = asCommand(raw, lang);
    if (command && command !== raw) return parseSchedulingCommand(command, opts);
  }
  const norm = normalizeUtterance(raw, lang);
  if (!norm.text) return { status: "none" };

  // THREE REQUESTS THIS PARSER MUST DECLINE RATHER THAN RESOLVE.
  //
  // Both were real defects, and both had the same shape: the utterance is
  // recognizably about scheduling, so every scanner below found a perfectly good
  // time in it, and the thing the user actually asked for was not a local
  // scheduling action at all.
  //
  //   another person's device   "Set an alarm on my wife's phone for 6." armed a
  //                             local alarm for 18:00. LODNARB cannot reach another
  //                             handset, and reinterpreting an unsupported remote
  //                             request as a local one is the worst available
  //                             answer — it silently does something else.
  //   a message that MENTIONS   "Text Noemi that I set an alarm for 6." armed a
  //   scheduling                local alarm. The requested action is the message;
  //                             the alarm is its content.
  //
  // Declining means `none`, which hands the turn to routing and then to the chat
  // model — the project's standing asymmetry: an unnecessary escalation costs
  // latency, a false executable action costs the user something real. Nothing is
  // reinterpreted here and nothing is answered; `lib/guards/admission.ts` refuses
  // the same two shapes again at router admission and at dispatch, so a model
  // that proposes what this declined is refused there rather than obeyed.
  //
  // The guard reads the RAW utterance, not `norm.text`: normalization strips
  // apostrophes, and "my wife's phone" becomes "my wife s phone".
  const guarded = guardText(raw);
  if (remoteDeviceTarget(guarded, lang, reminderContentFrom(guarded, lang))) {
    return { status: "none" };
  }
  if (leadingActionClass(guarded, lang) === "communicate") {
    return { status: "none" };
  }
  //   a negated or withdrawn    "Don't start a timer for 10 minutes." STARTED one
  //   request                   (docs/BUGS.md #77). Declined, never deferred: it
  //                             reaches the model as conversation, with no
  //                             scheduling authority (./authority), and it
  //                             leaves no clarification to answer. Only a
  //                             negation that governs the REQUEST counts — see
  //                             `withholdsRequest`, which keeps "remind me to
  //                             cancel the gym" and "for 7, not 8" working.
  if (withholdsRequest(raw, lang)) {
    return { status: "none" };
  }

  const text = norm.text;
  // Quoted words are someone else's: they name no family of this request (see
  // `withoutQuotations`). Values are still read from the whole utterance.
  const unquoted = withoutQuotations(raw);
  const families = detectFamilies(unquoted === raw ? text : normalizeUtterance(unquoted, lang).text, lang);
  const tokens = text.split(" ").filter(Boolean);

  // An implicit timer ("give me forty-five minutes") counts only with a
  // duration. Detected even when another family already matched: that is
  // precisely the compound case ("45 minutes, but remind me 5 before").
  const implicitTimer =
    !families.includes("timer") &&
    IMPLICIT_TIMER[lang].some((p) => hasPhrase(text, p)) &&
    scanDuration(tokens, lang) !== null;
  if (implicitTimer) families.push("timer");

  if (isQuestion(raw, text, lang)) return { status: "none" };

  // Vocabulary is not a request (BUGS #119). Declined, never deferred: a statement, a story, a
  // quotation or a bare noun reaches the model as conversation with no scheduling authority,
  // and leaves no clarification behind. See `asksForScheduling`.
  //
  // Asked only of an utterance that names a family. The familyless timer-with-warning shape
  // below ("forty-five minutes, with a five-minute warning") has its own, stricter test: two
  // durations, a warning phrase and a command-sized utterance.
  if (families.length > 0 && !asksForScheduling(raw, lang)) return { status: "none" };

  // A timer with an earlier warning is ONE request in two parts, so it is read
  // before anything is called compound.
  //
  // Attempted on the strength of the warning phrase alone, not on a timer
  // trigger: "set thirty minutes, no wait forty-five, and warn me five before"
  // never says "timer". It is safe because it only ACCEPTS a result that holds
  // two durations and a warning phrase — a shape nothing else produces. "Remind
  // me to call mum at six" has one time and no second duration, so it falls
  // straight through to the reminder branch.
  //
  // The last segment is tried first so a correction wins (45 + 40 above, not
  // 30 + 40); the whole utterance is the fallback for when the correction
  // restated only part of it.
  // Without a timer trigger, a pair rests entirely on the warning phrase, so
  // keep it to utterance lengths a spoken command actually has. It stops a
  // narrative sentence that happens to contain two durations and the word
  // "warning" ("the warning said it takes forty-five minutes and five minutes
  // to cool") from silently setting two timers. Commands of this shape are
  // short: the longest one this is built for is eight tokens.
  const MAX_FAMILYLESS_PAIR_TOKENS = 14;
  const hasTimerFamily = families.includes("timer");
  const pairOpts = {
    allowGeneric: hasTimerFamily,
    // Bare numbers are quantities only where nothing else in the utterance
    // wants a clock time. With an alarm, a reminder or an event in it, "at six"
    // is six o'clock.
    allowBareNumbers: !families.some(
      (f) => f === "alarm" || f === "reminder" || f === "calendar",
    ),
  };
  const pairAllowed = (segment: string[]) =>
    hasTimerFamily || segment.length <= MAX_FAMILYLESS_PAIR_TOKENS;
  const lastSegment = segmentsOf(norm.segments).at(-1) ?? tokens;
  const fromLast = pairAllowed(lastSegment)
    ? findWarningPair(lastSegment, lang, pairOpts)
    : ({ kind: "none" } as WarningPair);
  const warningPair: WarningPair =
    fromLast.kind === "pair"
      ? fromLast
      : pairAllowed(tokens)
        ? findWarningPair(tokens, lang, pairOpts)
        : { kind: "none" };

  if (warningPair.kind === "pair") {
    return {
      status: "resolved",
      normalized: text,
      intent: {
        kind: "timerWithWarning",
        durationSeconds: warningPair.durationSeconds,
        warningSeconds: warningPair.warningSeconds,
      },
    };
  }

  // Nothing recognizable as a scheduling command (and not the pair shape
  // above, which needs no trigger word of its own).
  if (families.length === 0) return { status: "none" };

  // Two different actions in one utterance ("set an alarm for seven and a timer
  // for ten minutes"). One turn executes one action, and picking which is
  // exactly the guess this parser must not make.
  if (families.length > 1) {
    return { status: "ambiguous", reason: "compound-request", normalized: text };
  }

  // A warning phrase alongside a timer, but no usable pair. Which question to
  // ask depends on which half is missing — asking "how long should the timer
  // be?" at someone who just said "ten minute timer" is the same failure as the
  // marker collision above, only quieter.
  if (warningPair.kind === "unresolved" && families.includes("timer")) {
    const stated = scanDuration(tokens, lang);
    return {
      status: "ambiguous",
      reason: stated ? "missing-warning-time" : "missing-duration",
      normalized: text,
      family: "timer",
    };
  }

  const family = families[0];

  // Values are read from the LAST segment that states one: a self-correction
  // supersedes everything before it. A qualifier the correction didn't restate
  // (typically the day) still carries over from the earlier segment.
  const segmentTokens = segmentsOf(norm.segments);
  const pickLast = <T,>(fn: (t: string[]) => T | null): { hit: T; tokens: string[] } | null => {
    for (let i = segmentTokens.length - 1; i >= 0; i--) {
      const hit = fn(segmentTokens[i]);
      if (hit) return { hit, tokens: segmentTokens[i] };
    }
    return null;
  };

  const duration = pickLast((t) => scanDuration(t, lang));
  const clock = pickLast((t) => scanClock(t, lang));
  const day = pickLast((t) => scanDay(t, lang));

  if (family === "timer") {
    if (!duration) {
      // "set a timer" with no length, or only a clock time ("timer at 7"),
      // which is an alarm the user phrased loosely — ask rather than arm.
      return { status: "ambiguous", reason: "missing-duration", normalized: text, family };
    }
    if (duration.hit.seconds <= 0 || duration.hit.seconds > MAX_TIMER_SECONDS) {
      return { status: "ambiguous", reason: "out-of-range", normalized: text, family };
    }
    const label = labelPhrase(duration.tokens, duration.hit.spans, lang);
    return {
      status: "resolved",
      normalized: text,
      intent: {
        kind: "timer",
        durationSeconds: duration.hit.seconds,
        ...(label ? { label } : {}),
      },
    };
  }

  // Said a time-shaped value that cannot be read: ask about THAT, never "what time?" as if
  // nothing had been said (BUGS #111). `withoutHeard` is what an answer completes.
  const unreadable = (seg: string[], span: Span): ScheduleParse => {
    const heard = heardText(seg, span);
    const removed = [...seg.slice(0, span.start), ...seg.slice(span.end)].join(" ");
    const withoutHeard = text.includes(seg.join(" ")) ? text.replace(seg.join(" "), removed).replace(/\s+/g, " ").trim() : text;
    return { status: "ambiguous", reason: "unreadable-time", normalized: text, detail: { heard, withoutHeard }, family };
  };
  const missingTime = (): ScheduleParse => {
    const u = pickLast((t) => findUnreadableClock(t, lang));
    return u ? unreadable(u.tokens, u.hit) : { status: "ambiguous", reason: "missing-time", normalized: text, family };
  };

  if (family === "alarm") {
    if (!clock) return missingTime();
    const residue = clockResidue(clock.tokens, clock.hit.spans[clock.hit.spans.length - 1].end, lang);
    if (residue) return unreadable(clock.tokens, residue);
    const targetDay = dateForHit(day?.hit ?? null, now);
    const settled = resolveClockInstant(
      clock.hit,
      targetDay,
      isNamedFutureDay(day?.hit ?? null),
      now,
      text,
      lang,
      prefersMorning(text, lang),
    );
    if ("ambiguous" in settled) {
      return {
        status: "ambiguous",
        reason: settled.ambiguous,
        normalized: text,
        detail: { hour12: settled.hour12 },
        family,
      };
    }
    const time = `${pad2(settled.at.getHours())}:${pad2(settled.at.getMinutes())}`;
    const label = labelPhrase(clock.tokens, clock.hit.spans, lang);
    return {
      status: "resolved",
      normalized: text,
      intent: {
        kind: "alarm",
        time,
        // Always carry the resolved day, even when the user didn't name one:
        // rule 6 may have rolled past midnight, and the confirmation should say
        // so. intent-to-tool adds Android's next-occurrence caveat when the
        // date is one the AlarmClock intent cannot honour.
        date: localDateStr(settled.at),
        ...(label ? { label } : {}),
      },
    };
  }

  if (family === "reminder") {
    const subject = reminderSubject(norm.segments, lang);
    if (!subject) {
      return { status: "ambiguous", reason: "missing-subject", normalized: text, family };
    }
    // "remind me in 10 minutes" — a duration means an offset from now.
    if (duration && !clock) {
      if (duration.hit.seconds <= 0) {
        return { status: "ambiguous", reason: "out-of-range", normalized: text, family };
      }
      return {
        status: "resolved",
        normalized: text,
        intent: {
          kind: "reminder",
          dateTime: new Date(now.getTime() + duration.hit.seconds * 1000),
          text: subject,
        },
      };
    }
    if (!clock) return missingTime();

    const targetDay = dateForHit(day?.hit ?? null, now);
    const settled = resolveClockInstant(
      clock.hit,
      targetDay,
      isNamedFutureDay(day?.hit ?? null),
      now,
      text,
      lang,
      prefersMorning(text, lang),
    );
    if ("ambiguous" in settled) {
      return {
        status: "ambiguous",
        reason: settled.ambiguous,
        normalized: text,
        detail: { hour12: settled.hour12 },
        family,
      };
    }
    const when = settled.at;
    // Only reachable when the user named a day and that time on it has gone.
    if (when.getTime() <= now.getTime()) {
      return { status: "ambiguous", reason: "time-in-past", normalized: text, family };
    }
    return {
      status: "resolved",
      normalized: text,
      intent: { kind: "reminder", dateTime: when, text: subject },
    };
  }

  // Calendar events carry a title the user cares about, and titles are where a
  // deterministic parser is weakest. Resolve only when there is both a clear
  // time and a clear leftover title; otherwise hand the utterance to the model,
  // which is good at exactly this.
  // Both hand-offs are `deferred`: the request is recognized and only finishing
  // it is the model's job, so a model's create_event may answer it — and no
  // other scheduling call may (see ./authority). A negated mention ("don't put
  // lunch on my calendar") never gets here: it was declined above.
  if (!clock) return { status: "none", deferred: family };
  // Title first: an event we cannot name goes to the model regardless, and
  // asking AM/PM about it would be a question with no useful answer.
  const title = leftoverPhrase(clock.tokens, clock.hit.spans, lang);
  if (!title) return { status: "none", deferred: family };
  const targetDay = dateForHit(day?.hit ?? null, now);
  const settled = resolveClockInstant(
    clock.hit,
    targetDay,
    isNamedFutureDay(day?.hit ?? null),
    now,
    text,
    lang,
    false,
  );
  if ("ambiguous" in settled) {
    return {
      status: "ambiguous",
      reason: settled.ambiguous,
      normalized: text,
      detail: { hour12: settled.hour12 },
      family,
    };
  }
  const start = settled.at;
  return {
    status: "resolved",
    normalized: text,
    intent: { kind: "calendarEvent", start, title },
  };
}

// ── Clarifications: what LODNARB is waiting on, and what answers it ──────────
//
// When this parser asks ("What time should I set it for?") it has recognized a
// scheduling request and found one slot it cannot fill. That recognition is
// the ONLY thing that may later let a reply complete an action: a thread's
// transcript cannot, because a model-proposed call, an assistant's offer and a
// refused tool result all live there too, and none of them is the user asking
// (docs/BUGS.md #76). So the question is recorded as the parser's own fact —
// family, slot, the utterance to resume — and a reply is read AGAINST it.
//
// A reply is an answer only when it is nothing but a value for the slot that
// was asked about, as this parser's own scanners read it. "7am" answers "What
// time?"; "my alarm clock says 7am", "does 7am work?", "now" and "forget the
// alarm" do not. Finding a temporal-looking token somewhere in the reply is
// not the test — that is how "now" became an alarm.

// WHEN A REQUEST IS WITHHELD — negated or withdrawn rather than asked for.
//
// "Don't start a timer for 10 minutes" used to START one (docs/BUGS.md #77):
// nothing in this parser read negation, so every scanner found a perfectly good
// duration and the trigger word, and the one word that reversed the sentence
// was dropped as filler. The answer is to decline (`none`), exactly as a
// question or another person's device is declined — but negation words are
// everywhere in ordinary scheduling requests, so the rule is about what a word
// GOVERNS, not whether it occurs:
//
//   counts      "Don't set an alarm", "Never remind me", "I don't want a
//               timer", "I'm not asking you to set an alarm", "I'm talking
//               about an alarm, not asking you to set one", "No alarm",
//               "Forget the alarm", "Cancel my timer", "Non impostare la sveglia"
//   does not    the item's own content ("Remind me to CANCEL the gym",
//               "Remind me NOT to forget my keys", "Ricordami di NON
//               dimenticare"), a value correction ("for 7, NOT 8", "at 5pm,
//               NO, 6pm", "10 minutes, NO wait, 15"), a clause about something
//               else ("…so I DON'T burn the pasta", "I DON'T want to be late",
//               "I DON'T think…"), and the reminding idiom ("DON'T FORGET to
//               remind me", "Make sure I DON'T FORGET") — not forgetting is
//               what a reminder is for.
//
// Three word classes, each with its own scope, all outside the item's content:
//
//   negators     "don't", "do not", "not", "never", "non", "mai" — only when
//                what they negate is the request: a scheduling word, an action
//                verb ("set", "start", "imposta"), or a wanting/asking verb that
//                itself leads to one ("want an alarm", "asking you to set one").
//   "no"/"niente"  only directly before a scheduling NOUN ("no alarm", "niente
//                sveglia"); anywhere else it is a correction cue or "no, set…".
//   withdrawals  "forget", "cancel", "stop", "delete", "remove" and their
//                Italian forms — only BEFORE the first scheduling word, where
//                they say what to do with the item instead of being part of it.
//
// Fail-closed both ways it can be wrong: a false match declines to the model,
// which then holds no scheduling authority (./authority), so it can only cost a
// request, never grant one. Matched on normalized text, where "don't" is
// "don t".

const NEGATORS: Record<Language, string[][]> = {
  en: [
    ["don", "t"], ["doesn", "t"], ["didn", "t"], ["won", "t"], ["shouldn", "t"],
    ["dont"], ["do", "not"], ["not"], ["never"],
  ],
  it: [["non"], ["mai"]],
};
const NO_WORDS: Record<Language, string[]> = { en: ["no"], it: ["no", "niente"] };
const WITHDRAWALS: Record<Language, string[]> = {
  en: ["forget", "cancel", "stop", "delete", "remove"],
  it: ["annulla", "cancella", "ferma", "togli", "elimina", "dimentica", "scordati"],
};
// Verbs that perform a scheduling action themselves.
const ACTION_VERBS: Record<Language, string[]> = {
  en: ["set", "start", "make", "create", "add", "put", "schedule", "book", "wake", "remind", "give"],
  it: [
    "imposta", "impostare", "impostarmi", "metti", "mettere", "mettermi", "crea", "creare",
    "fissa", "fissare", "aggiungi", "aggiungere", "svegliami", "svegliarmi", "ricordami",
    "ricordarmi", "dammi", "darmi", "fare",
  ],
};
// Verbs that ask for something else; they govern a request only through it.
const DESIRE_VERBS: Record<Language, string[]> = {
  en: ["want", "wanna", "need", "ask", "asking", "asked", "going", "gonna"],
  it: ["voglio", "vorrei", "serve", "servono", "chiedo", "chiedendo", "sto"],
};
// What may sit between a negator and the word it negates.
const NEGATION_GAP: Record<Language, string[]> = {
  en: ["you", "me", "i", "really", "even", "just", "please", "actually", "ever", "to"],
  it: ["mi", "ti", "lo", "la", "più", "piu", "ancora", "di", "a"],
};
// "don't want ONE" / "non ne voglio NESSUNA".
const PRONOUN_OBJECTS: Record<Language, string[]> = {
  en: ["one", "it", "any", "anything"],
  it: ["uno", "una", "nulla", "niente", "nessuna", "nessuno"],
};
// "don't forget", "don't let me forget", "non dimenticare", "non farmi scordare".
const FORGET_WORDS: Record<Language, string[]> = {
  en: ["forget", "forgetting"],
  it: ["dimenticare", "dimenticarmi", "dimenticarti", "dimenticartelo", "scordare", "scordarmi", "scordarti"],
};
const IDIOM_GAP: Record<Language, string[]> = {
  en: ["let", "me", "you", "ever", "i"],
  it: ["farmi", "lasciarmi", "mi", "ti"],
};

/** Length in tokens of the negator starting at `i`, or 0. */
function negatorAt(tokens: string[], i: number, lang: Language): number {
  for (const form of NEGATORS[lang]) {
    if (form.every((w, k) => tokens[i + k] === w)) return form.length;
  }
  return 0;
}

/** Index of a forget-word following `from` past at most two filler tokens, or -1. */
function forgetAfter(tokens: string[], from: number, lang: Language): number {
  for (let j = from; j < Math.min(tokens.length, from + 3); j++) {
    if (FORGET_WORDS[lang].includes(tokens[j])) return j;
    if (!IDIOM_GAP[lang].includes(tokens[j])) return -1;
  }
  return -1;
}

/** True when a scheduling trigger begins at token `from`. */
function triggerAtToken(tokens: string[], from: number, lang: Language): boolean {
  const rest = tokens.slice(from).join(" ");
  return Object.values(SCHEDULING_TRIGGERS[lang]).some((phrases) =>
    phrases.some((p) => phraseAt(rest, p) === 0),
  );
}

/**
 * True when the words from `from` on are a scheduling request — what a negator
 * in front of them would be negating. Bounded: each step moves forward.
 */
function governsRequest(tokens: string[], from: number, lang: Language, depth = 0): boolean {
  let j = from;
  while (j < tokens.length && (NEGATION_GAP[lang].includes(tokens[j]) || ARTICLES[lang].includes(tokens[j]))) {
    j++;
  }
  const t = tokens[j];
  if (t === undefined) return false;
  if (triggerAtToken(tokens, j, lang) || ACTION_VERBS[lang].includes(t)) return true;
  if (depth < 2 && DESIRE_VERBS[lang].includes(t)) {
    if (PRONOUN_OBJECTS[lang].includes(tokens[j + 1] ?? "")) return true;
    return governsRequest(tokens, j + 1, lang, depth + 1);
  }
  return false;
}

/** Token index of the token starting at character `at` (or the next one). */
function tokenAtChar(tokens: string[], at: number): number {
  let pos = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (pos >= at) return i;
    pos += tokens[i].length + 1;
  }
  return tokens.length;
}

/**
 * True when the request itself is negated or withdrawn — "Don't start a timer",
 * "I'm not asking you to set an alarm", "Forget the alarm" — rather than a
 * negation word occurring in its content, a correction, a clause about
 * something else, or the reminding idiom. See the table above.
 */
export function withholdsRequest(raw: string, lang: Language): boolean {
  const text = normalizeUtterance(raw, lang).text;
  if (!text) return false;
  const tokens = text.split(" ");

  // Where the request's own words end: at the scheduled item's content. The
  // MARKER bound, not the content bound — a negator directly before "to" is
  // still judged here, so "remind me not to set an alarm" keeps declining.
  const subject = reminderSubjectStart(text, lang)?.marker ?? null;
  const contentAt = subject === null ? tokens.length : tokenAtChar(tokens, subject);
  // The first scheduling word; a withdrawal verb before it acts on the item.
  const triggerChars = Object.values(SCHEDULING_TRIGGERS[lang])
    .flat()
    .map((p) => phraseAt(text, p))
    .filter((at) => at >= 0);
  const triggerAt = triggerChars.length
    ? tokenAtChar(tokens, Math.min(...triggerChars))
    : tokens.length;

  for (let i = 0; i < contentAt; i++) {
    const neg = negatorAt(tokens, i, lang);
    if (neg > 0) {
      // "don't (let me) forget" asks to be reminded; skip through the forget-word.
      const forget = forgetAfter(tokens, i + neg, lang);
      if (forget >= 0) {
        i = forget;
        continue;
      }
      if (governsRequest(tokens, i + neg, lang)) return true;
      i += neg - 1;
      continue;
    }
    // "no alarm" withholds; "no, set an alarm" is a reply opening a request.
    if (
      NO_WORDS[lang].includes(tokens[i]) &&
      !ACTION_VERBS[lang].includes(tokens[i + 1] ?? "") &&
      triggerAtToken(tokens, i + 1, lang)
    ) {
      return true;
    }
    if (i < triggerAt && WITHDRAWALS[lang].includes(tokens[i])) return true;
  }
  return false;
}

/**
 * True when a clarification REPLY contains any negation or withdrawal at all.
 *
 * Deliberately broader than {@link withholdsRequest}: a reply is supposed to be
 * nothing but a value for the asked slot, so a negation anywhere in it ("not
 * now", "no, I don't want one") means it is not one — there is no content or
 * correction position in a bare answer to protect.
 */
function replyNegates(reply: string, lang: Language): boolean {
  const tokens = normalizeUtterance(reply, lang).text.split(" ").filter(Boolean);
  return tokens.some(
    (_, i) =>
      negatorAt(tokens, i, lang) > 0 ||
      NO_WORDS[lang].includes(tokens[i]) ||
      WITHDRAWALS[lang].includes(tokens[i]),
  );
}

/**
 * A scheduling question this parser asked and is waiting on.
 *
 * Built only by {@link clarificationToHold}, from this parser's own
 * `ambiguous` result for an affirmative request — never from a transcript.
 */
export interface SchedulingClarification {
  /** The family the request asked for. */
  family: Family;
  /** Which slot is missing — and therefore what a reply must be. */
  reason: AmbiguityReason;
  /** The utterance a valid answer completes, as the user said it. */
  resume: string;
}

/**
 * The clarification to remember after `parsed`, or null when there is nothing
 * an answer could complete: no question was asked, the request named two
 * things at once, or the utterance negated or withdrew what it mentioned.
 */
export function clarificationToHold(
  raw: string,
  parsed: ScheduleParse,
  lang: Language,
): SchedulingClarification | null {
  if (parsed.status !== "ambiguous" || !parsed.family) return null;
  // Already true of every ambiguity the parser returns (a withheld request is
  // declined before any is built); restated here so the hold cannot outlive a
  // change to that order.
  if (withholdsRequest(raw, lang)) return null;
  // An unreadable time is answered in place of the words that could not be read: the answer
  // completes the request WITHOUT them, so they cannot linger as a label or a second time.
  const resume =
    parsed.reason === "unreadable-time" && parsed.detail?.withoutHeard ? parsed.detail.withoutHeard : raw;
  return { family: parsed.family, reason: parsed.reason, resume };
}

/** The family a parse speaks for, whatever its status, or null for none. */
export function familyOfParse(parsed: ScheduleParse): Family | null {
  switch (parsed.status) {
    case "resolved":
      switch (parsed.intent.kind) {
        case "timer":
        case "timerWithWarning":
          return "timer";
        case "alarm":
          return "alarm";
        case "reminder":
          return "reminder";
        case "calendarEvent":
          return "calendar";
      }
      return null;
    case "ambiguous":
      return parsed.family ?? null;
    case "none":
      return parsed.deferred ?? null;
  }
}

type Slot = "duration" | "time" | "subject";

function slotOf(c: SchedulingClarification): Slot | null {
  switch (c.reason) {
    case "missing-duration":
    case "missing-warning-time":
    case "out-of-range":
      return "duration";
    case "missing-time":
    case "time-in-past":
    case "ambiguous-meridiem":
    case "unreadable-time":
      return "time";
    case "missing-subject":
      return "subject";
    case "compound-request":
      return null;
  }
}

// Nothing but slot vocabulary is left once the value's own spans are removed:
// the parser's own leftover reading (stopwords, day words, part-of-day hints),
// plus the "before"/"at" a warning or a time is phrased with.
function onlyAnswers(tokens: string[], spans: Span[], lang: Language): boolean {
  const kept = removeSpans(tokens, spans).filter(
    (t) => !BEFORE_WORDS[lang].includes(t) && !AT_WORDS[lang].includes(t),
  );
  return leftoverPhrase(kept, [], lang) === null;
}

/**
 * The value part of a reply to a duration or time question, as tokens: the reply's last
 * self-correction segment, provided everything before it is itself only a superseded value.
 *
 * "Actually, make it 8 PM", "make it 8 PM", "actually 8 pm", "8 pm instead" and "7, I mean
 * 8 pm" all answer "What time?" with 8 PM (BUGS #119): the normalizer already splits them at
 * the correction words, so the answer is what the last segment says. A reply whose earlier
 * part says something other than a value ("the meeting moved, make it 8") is not one.
 */
const TRAILING_CORRECTIONS: Record<Language, string[]> = { en: ["instead", "then"], it: ["invece", "allora"] };

function correctedAnswerTokens(norm: { segments: string[] }, lang: Language): string[] | null {
  const segs = segmentsOf(norm.segments).filter((seg) => seg.length > 0);
  const said = segs.at(-1);
  if (!said) return null;
  // "8 pm instead": a trailing correction word, which the normalizer only splits on when a
  // value follows it.
  const last = said.at(-1) && TRAILING_CORRECTIONS[lang].includes(said.at(-1)!) ? said.slice(0, -1) : said;
  if (last.length === 0) return null;
  for (const seg of segs.slice(0, -1)) {
    const spans = [
      ...(scanClock(seg, lang)?.spans ?? []),
      ...(scanDuration(seg, lang)?.spans ?? []),
      ...(scanDay(seg, lang)?.spans ?? []),
    ];
    const bare = seg.every((t, i) => readNumber(seg, i, lang) !== null || STOPWORDS[lang].includes(t));
    if (!bare && !onlyAnswers(seg, spans, lang)) return null;
  }
  return last;
}

/**
 * A reply to a pending TIME question that holds a time-shaped value the parser cannot read
 * ("1375 pm", "19:01 pm") and nothing else: the same question again, as `unreadable-time`,
 * naming what was heard. Null for anything else — a readable answer is
 * {@link answerClarification}'s, and a reply that is not about the time is a new utterance.
 */
export function unreadableAnswer(
  pending: SchedulingClarification,
  reply: string,
  opts: ParseOptions,
): ScheduleParse | null {
  const { lang } = opts;
  if (slotOf(pending) !== "time") return null;
  const norm = normalizeUtterance(reply, lang);
  if (!norm.text) return null;
  if (isQuestion(reply, norm.text, lang) || replyNegates(reply, lang)) return null;
  if (detectFamilies(norm.text, lang).length > 0) return null;
  const tokens = correctedAnswerTokens(norm, lang);
  if (!tokens) return null;
  if (scanClock(tokens, lang)) return null;
  const span = findUnreadableClock(tokens, lang);
  if (!span || !onlyAnswers(tokens, [span, ...(scanDay(tokens, lang)?.spans ?? [])], lang)) return null;
  return {
    status: "ambiguous",
    reason: "unreadable-time",
    normalized: norm.text,
    detail: { heard: heardText(tokens, span), withoutHeard: pending.resume },
    family: pending.family,
  };
}

/**
 * Reads `reply` as the answer to `pending`, or returns null when it is not one.
 *
 * Not an answer: an empty reply, a question, a negation or withdrawal, a reply
 * naming a scheduling family of its own (a new request, or a mention — "my
 * alarm clock says 7am"), and any reply with words left over once the asked
 * slot's value is read out of it. An answer is then completed AS the original
 * request and parsed by {@link parseSchedulingCommand} itself, so the day,
 * meridiem and next-occurrence rules are the ones a single utterance gets; the
 * result must still speak for the pending family, or it is not an answer.
 *
 * A bare clock reply is read as the "at …" it answers: "What time?" — "7am" is
 * "at 7am", and that anchor is what the single-utterance reading requires of a
 * bare number. It is supplied only after the reply was shown to hold nothing
 * but the slot's value.
 */
export function answerClarification(
  pending: SchedulingClarification,
  reply: string,
  opts: ParseOptions,
): { text: string; parse: ScheduleParse } | null {
  const { lang } = opts;
  const slot = slotOf(pending);
  if (slot === null) return null;
  const norm = normalizeUtterance(reply, lang);
  if (!norm.text) return null;
  if (isQuestion(reply, norm.text, lang)) return null;
  if (replyNegates(reply, lang)) return null;
  if (detectFamilies(norm.text, lang).length > 0) return null;
  // A duration or time answer may come phrased as a correction ("actually, make it 8 PM"): its
  // value is the last segment. A subject is free text, read whole.
  const valueTokens = slot === "subject" ? null : correctedAnswerTokens(norm, lang);
  if (slot !== "subject" && !valueTokens) return null;
  const tokens = valueTokens ?? norm.text.split(" ").filter(Boolean);
  // What is appended to the request: the value as said, without the correction words.
  const said = valueTokens && valueTokens.length !== norm.text.split(" ").filter(Boolean).length ? valueTokens.join(" ") : reply;
  const daySpans = scanDay(tokens, lang)?.spans ?? [];

  let text: string;
  if (slot === "duration") {
    const duration = scanDuration(tokens, lang);
    if (!duration || !onlyAnswers(tokens, [...duration.spans, ...daySpans], lang)) return null;
    text = `${pending.resume} ${said}`;
  } else if (slot === "time") {
    const clock = scanClock(tokens, lang);
    // A reminder may be answered with an offset ("in ten minutes").
    const offset = !clock && pending.family === "reminder" ? scanDuration(tokens, lang) : null;
    // "Do you mean 4 AM or 4 PM?" — "PM" is the whole answer.
    const meridiem =
      !clock &&
      pending.reason === "ambiguous-meridiem" &&
      tokens.some((t) => AM_HINTS[lang].includes(t) || PM_HINTS[lang].includes(t));
    if (!clock && !offset && !meridiem) return null;
    const spans = [...(clock?.spans ?? []), ...(offset?.spans ?? []), ...daySpans];
    if (!onlyAnswers(tokens, spans, lang)) return null;
    // Only a clock that OPENS the reply lacks an anchor once it is appended; one
    // further in was already anchored by the reply's own words, or not found.
    const anchored = !clock || clock.spans[0].start !== 0;
    text = anchored
      ? `${pending.resume} ${said}`
      : `${pending.resume} ${lang === "it" ? "alle" : "at"} ${said}`;
  } else {
    // A reminder's subject is free text, so there is no value to scan for:
    // what makes it an answer is that it says something and is none of the
    // things screened above.
    if (leftoverPhrase(tokens, [], lang) === null) return null;
    const joined = ["to", "that", "about", "di", "che"].includes(tokens[0]);
    text = joined
      ? `${pending.resume} ${reply}`
      : `${pending.resume} ${lang === "it" ? "di" : "to"} ${reply}`;
  }

  const parse = parseSchedulingCommand(text, opts);
  if (familyOfParse(parse) !== pending.family) return null;
  return { text, parse };
}
