// Tool schema v2 grounding — the evidence table for the tools Vesta dispatches.
//
// THE RULE
//
//   A tool call may be admitted only when every REQUIRED argument has evidence
//   in the user's own words.
//
// This is the generalization of `lib/scheduling/grounding.ts`, which refuses a
// model-produced time when the utterance contains nothing temporal. That guard
// covers four tools and one kind of value; a router proposes any tool and any
// argument, so the rule has to be per-slot and exhaustive — a fabricated
// destination is not better than a fabricated hour.
//
// WHY THIS FILE EXISTS RATHER THAN THE SPIKE'S
//
// `lib/router-spike/grounding.ts` implements the same rule against tool schema
// **v1**: `set_timer(duration_seconds)`, `set_alarm(time)`, `control_light` and
// `open_app`. Two of those tools exist in no dispatcher and one takes an argument
// Vesta's `set_timer` does not have, so screening a real message with it answers
// `unknown tool` for every tool the app can actually run. Safe, and useless.
//
// v2 is derived from `lib/tools/tool-registry.ts` — the required-argument lists
// are READ from `MVP_TOOLS` rather than restated, so a tool that gains a required
// argument gains an unscreened slot that fails closed and a test that fails loudly.
//
// WHAT THIS IS NOT
//
// It is not a correctness check. `"Set a timer for two hours."` answered with
// `minutes: 2` is GROUNDED — the user did say a duration — and wrong by a factor
// of 60. It is admitted here and caught by the dispatcher's normalization and by
// the eval corpus. A per-tool fix-up wrapped around the model would turn a
// measurable defect into a hidden one.
//
// It is also not a substitute for the dispatcher's guard. A routed call is
// dispatched with `{ source: "model" }` provenance, so `ungroundedTemporalValue`
// runs on it again at the dispatch boundary. Two independent checks on the values
// that arm a device alarm is the intended arrangement, not redundancy.
//
// THE HONEST LIMIT: THREE TOOLS CANNOT BE SCREENED
//
// `get_calendar_events`, `get_time` and `general_chat` have NO required arguments.
// Grounding can refuse nothing there, so for those tools classification is the
// only defence and the eval corpus has to carry the traps ("My calendar is a
// disaster this week."). That is stated in `docs/router-model-contract.md` §4a and
// is repeated here because it is the thing most likely to be forgotten when
// reading a file whose job is refusing.
//
// NO CONFIDENCE. `screenCall` takes a call and the user's words. There is
// deliberately nowhere for a third parameter: on device a fabricated 07:00
// arrived at 1.00 and was emitted.

import { hasTemporalEvidence } from "../scheduling/grounding";
import { MVP_TOOLS } from "../tools/tool-registry";
import type { Language } from "../orchestrator/types";
import type { RouterCallVerdict, RouterSlotVerdict, RouterToolCall } from "./types";

/**
 * Finds the text in the utterance that supports `value` for this slot, or null.
 *
 * Returns the matched text rather than a boolean, for the same reason the spike's
 * version does: a guard that refuses has to be able to say what it was looking
 * for, and a guard that admits has to be able to show what convinced it.
 */
type Evidence = (input: string, value: unknown, lang: Language) => string | null;

// ── evidence kinds ──────────────────────────────────────────────────────────

/**
 * A time, date or duration the user stated.
 *
 * Delegates to `hasTemporalEvidence`, which is the SAME predicate the dispatch
 * guard and the prompt builder's time-context gate use. Sharing it is the point:
 * three layers that each re-derived "is there a time in here" would eventually
 * disagree, and the disagreement would be a call one layer admitted and another
 * refused with no way to tell which was right.
 *
 * It returns a boolean rather than the matched span, so the evidence string says
 * what was established rather than quoting it. A fabricated label is worse than a
 * vaguer true one.
 */
const temporalEvidence: Evidence = (input, _value, lang) =>
  hasTemporalEvidence(input, lang) ? "a time, date or duration in the request" : null;

/**
 * Words the value shares with the request.
 *
 * The right test for a slot the model is COPYING or lightly rephrasing rather
 * than deriving: a title, a destination, a contact, a message body, a search
 * query. A verbatim whole-string match would be wrong here — "lunch with Ana
 * tomorrow" legitimately becomes the title "Lunch with Ana", and a guard that
 * refused that would refuse most real events.
 *
 * So the test is overlap: at least one SIGNIFICANT word of the value appears in
 * the request. Significant means not a stopword, because "the" and "a" ground
 * nothing — a rule that accepted them would admit an entirely invented
 * destination on the strength of the word "to".
 */
const overlapEvidence: Evidence = (input, value, lang) => {
  const digits = digitEvidence(input, value);
  if (digits) return digits;

  const wanted = significantTokens(String(value ?? ""), lang);
  if (wanted.length === 0) {
    // Nothing to check. A value made entirely of stopwords or punctuation is not
    // thereby grounded — fall back to requiring it verbatim, which is strict and
    // still lets a genuine one-word answer through.
    return verbatim(input, value);
  }

  const haystack = new Set(significantTokens(input, lang));
  const matched = wanted.filter((token) => haystack.has(token));
  return matched.length > 0 ? matched.join(" ") : null;
};

/**
 * A phone-number match, compared as digits.
 *
 * Exists because formatting is not evidence. A user who types `+393331234567`
 * and a model that emits `+39 333 1234567` have said the same number, and a
 * token comparison sees no overlap at all — which would refuse a call the user
 * plainly asked for. Non-digits are stripped from both sides and the value's
 * digits must appear in the request's.
 *
 * Only applies when the value is mostly digits, so it cannot accidentally ground
 * a name against a house number.
 */
function digitEvidence(input: string, value: unknown): string | null {
  const text = String(value ?? "");
  const valueDigits = text.replace(/\D/g, "");
  if (valueDigits.length < 4) return null;
  const letters = text.replace(/[^a-zà-ÿ]/gi, "").length;
  if (letters > valueDigits.length) return null;

  const inputDigits = input.replace(/\D/g, "");
  return inputDigits.includes(valueDigits) ? valueDigits : null;
}

/** The value itself, word-bounded, in the request. The strictest rule here. */
function verbatim(input: string, value: unknown): string | null {
  const text = String(value ?? "").trim().toLowerCase();
  if (text.length === 0) return null;
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const leading = /^[\wÀ-ɏ]/.test(text) ? "\\b" : "";
  const trailing = /[\wÀ-ɏ]$/.test(text) ? "\\b" : "";
  return new RegExp(`${leading}${escaped}${trailing}`).test(input) ? text : null;
}

// ── tokenization ────────────────────────────────────────────────────────────
//
// Both languages' stopwords are always removed, regardless of the session
// language, for the same reason `hasTemporalEvidence` checks both patterns sets:
// the recognizer's language is not always the app's, and an Italian request in an
// English session must not have its articles treated as content words.

const STOPWORDS: Record<Language, string[]> = {
  en: [
    "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "could", "do",
    "for", "from", "get", "he", "her", "him", "his", "how", "i", "if", "in", "is",
    "it", "its", "just", "me", "my", "of", "on", "or", "please", "she", "so",
    "some", "that", "the", "their", "them", "then", "there", "they", "this", "to",
    "up", "us", "was", "we", "what", "when", "where", "which", "who", "will",
    "with", "would", "you", "your", "ll", "re", "ve", "don", "doesn", "didn",
  ],
  it: [
    "a", "ad", "ai", "al", "alla", "alle", "allo", "anche", "che", "chi", "ci",
    "coi", "col", "come", "con", "cosa", "da", "dal", "dalla", "degli", "dei",
    "del", "della", "delle", "dello", "di", "dove", "e", "ed", "gli", "ha",
    "hai", "ho", "i", "il", "in", "io", "la", "le", "lo", "loro", "lui", "ma",
    "mi", "mia", "mie", "miei", "mio", "ne", "nel", "nella", "non", "o", "per",
    "piu", "quando", "quale", "quello", "questo", "sono", "su", "sul", "sulla",
    "ti", "tu", "tua", "tuo", "un", "una", "uno", "vorrei",
  ],
};

const ALL_STOPWORDS = new Set([...STOPWORDS.en, ...STOPWORDS.it]);

/**
 * Content words, lowercased.
 *
 * Splits on anything that is not a letter, a digit or an apostrophe, keeps
 * accented Latin letters (an Italian request is not a series of one-letter
 * tokens), and drops stopwords and single characters. Digits survive at any
 * length, because "7" is content in "flat 7".
 */
function significantTokens(text: string, _lang: Language): string[] {
  return text
    .toLowerCase()
    .split(/[^0-9a-zÀ-ɏ']+/)
    .map((token) => token.replace(/^'+|'+$/g, ""))
    .filter((token) => {
      if (token.length === 0) return false;
      if (/^\d+$/.test(token)) return true;
      if (token.length < 2) return false;
      return !ALL_STOPWORDS.has(token);
    });
}

// ── the table ───────────────────────────────────────────────────────────────

/**
 * The evidence rule for every required argument of every v2 tool.
 *
 * Exhaustive BY TEST, not by hope: `__tests__/grounding.test.ts` walks
 * `MVP_TOOLS` and fails if any required argument has no rule here. A required
 * argument with no rule is also treated as UNGROUNDED at runtime, so the failure
 * mode of forgetting one is a refusal rather than a silent admission.
 *
 * The required lists themselves are NOT restated here — they are read from the
 * registry. Restating them is how a table ends up screening a tool surface that
 * moved on.
 */
const REQUIRED_EVIDENCE: Record<string, Record<string, Evidence>> = {
  // The value is a clock time the user may have expressed any number of ways
  // ("half seven", "7:30", "in twenty minutes"), so what has to be in the
  // request is a temporal expression, not this string.
  set_alarm: { time: temporalEvidence },

  // `start` is temporal; `title` is words. Splitting them matters: an event with
  // a real time and an invented subject is exactly as wrong as the reverse, and a
  // single rule for the tool could only catch one of them.
  create_event: { title: overlapEvidence, start: temporalEvidence },

  set_reminder: { text: overlapEvidence, datetime: temporalEvidence },

  // Minutes is a unit conversion, so it never appears verbatim: "20 minutes" is
  // 20 and "two hours" is 120. What must be present is a stated duration.
  set_timer: { minutes: temporalEvidence },

  navigate_to: { destination: overlapEvidence },
  search_contacts: { query: overlapEvidence },
  make_call: { contact: overlapEvidence },
  send_sms: { contact: overlapEvidence, text: overlapEvidence },
  query_document: { query: overlapEvidence },

  // get_calendar_events, get_time: no required arguments, so no rules. Listed in
  // NO_REQUIRED_ARGUMENTS below so the exhaustiveness test can tell "nothing to
  // screen" from "somebody forgot".
};

/**
 * Tools that are real actions but have nothing required to screen.
 *
 * Named explicitly rather than inferred from an empty rule set, because those two
 * situations look identical and mean opposite things. For these, classification
 * is the only defence — see the header.
 */
export const NO_REQUIRED_ARGUMENTS = ["get_calendar_events", "get_time"] as const;

/**
 * `general_chat` is an OUTCOME, not an action.
 *
 * Vesta's registry carries it because the chat model is told to emit it; a router
 * that proposes it has classified the turn as conversation, which is a `chat`
 * decision and not a tool to dispatch. Screening it as an unknown tool would
 * report a fault where there is none.
 */
const NOT_AN_ACTION = new Set(["general_chat"]);

const TOOLS_BY_NAME = new Map(MVP_TOOLS.map((tool) => [tool.name, tool]));

/** The required argument names for a v2 tool, in registry order. */
export function requiredArguments(tool: string): string[] {
  return TOOLS_BY_NAME.get(tool)?.parameters.required ?? [];
}

/** Whether an evidence rule exists for this tool's argument. For the exhaustiveness test. */
export function hasEvidenceRule(tool: string, argument: string): boolean {
  return Boolean(REQUIRED_EVIDENCE[tool]?.[argument]);
}

/**
 * Screens one proposed call against the user's own words.
 *
 * Note the parameters: a call, the request, and the language the patterns are
 * anchored in. There is nowhere to pass a score the model chose.
 */
export function screenToolCallV2(
  call: RouterToolCall,
  text: string,
  lang: Language = "en",
): RouterCallVerdict {
  if (NOT_AN_ACTION.has(call.tool)) {
    return {
      call,
      admitted: false,
      refusal: "not-an-action",
      reason: `${call.tool} is a routing outcome, not an action to dispatch`,
      requiredArguments: [],
    };
  }

  if (!TOOLS_BY_NAME.has(call.tool)) {
    return {
      call,
      admitted: false,
      refusal: "unknown-tool",
      reason: `unknown tool "${call.tool}"`,
      requiredArguments: [],
    };
  }

  const haystack = text.toLowerCase().replace(/\s+/g, " ");
  const rules = REQUIRED_EVIDENCE[call.tool] ?? {};
  const verdicts: RouterSlotVerdict[] = [];

  for (const name of requiredArguments(call.tool)) {
    const value = call.parameters[name];
    if (value === null || value === undefined || String(value).trim().length === 0) {
      verdicts.push({ name, state: "missing", evidence: null });
      continue;
    }
    const rule = rules[name];
    if (!rule) {
      // Fail closed. An argument nobody wrote a rule for is not thereby safe.
      verdicts.push({ name, state: "ungrounded", evidence: null });
      continue;
    }
    const evidence = rule(haystack, value, lang);
    verdicts.push({ name, state: evidence === null ? "ungrounded" : "grounded", evidence });
  }

  const missing = verdicts.filter((v) => v.state === "missing").map((v) => v.name);
  const ungrounded = verdicts.filter((v) => v.state === "ungrounded").map((v) => v.name);

  // Missing is reported before ungrounded when both apply: an argument that is
  // not there is a more basic problem than one that is there without support, and
  // it is the one the user can do something about.
  if (missing.length > 0) {
    return {
      call,
      admitted: false,
      refusal: "missing-slot",
      reason: `${call.tool} is missing required ${missing.join(", ")}`,
      requiredArguments: verdicts,
    };
  }
  if (ungrounded.length > 0) {
    return {
      call,
      admitted: false,
      refusal: "ungrounded",
      reason:
        `${call.tool} was given ${ungrounded.join(", ")}, and the request contains ` +
        "nothing it could have come from",
      requiredArguments: verdicts,
    };
  }

  return { call, admitted: true, refusal: null, reason: null, requiredArguments: verdicts };
}
