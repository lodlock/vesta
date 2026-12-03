// Tool schema v2 grounding — the evidence table for the tools LODNARB dispatches.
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
// LODNARB's `set_timer` does not have, so screening a real message with it answers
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
// THE HONEST LIMIT: THREE TOOLS HAVE NO REQUIRED ARGUMENT
//
// `get_calendar_events`, `get_time` and `general_chat` declare none, so nothing in
// the required pass can refuse a call on the strength of one. For those tools
// **classification is the only defence against the call itself**, and the eval
// corpus has to carry the traps ("My calendar is a disaster this week."). That is
// stated in `docs/router-model-contract.md` §4a and is repeated here because it is
// the thing most likely to be forgotten when reading a file whose job is refusing.
//
// Their OPTIONAL arguments are screened — see "optional arguments" below. That
// narrows the limit and does not remove it: a `get_time` with no arguments at all,
// proposed for a turn that is not a clock question, is still something only the
// classification can be wrong about.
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
 * Italian words that elide onto the next one across an apostrophe.
 *
 * A closed list rather than "split on any apostrophe", because the part AFTER
 * the apostrophe is only a content word when the part before it is one of
 * these. Splitting "o'clock" or "d'Annunzio" the same way would invent tokens
 * the user did not say, which is the one thing this file must not do.
 *
 * The prefix itself is never emitted — every word here is a stopword or an
 * article fragment, and emitting it would let the value "all" ground itself
 * against "all'aeroporto".
 */
const ELIDING_PREFIXES = new Set([
  "l", "un", "all", "dell", "nell", "dall", "sull", "coll", "quell", "bell",
  "sant", "d", "c", "gl", "anch", "dov", "com",
]);

/**
 * The base form of a token that carries a clitic, or null when it carries none.
 *
 * Two shapes, one cause. English writes a possessive as a suffix — "Marco's" —
 * and Italian writes an article as a prefix — "all'aeroporto" — and the
 * tokenizer used to keep both as single tokens. So "Drive me to Marco's place"
 * answered `destination: "Marco"` was REFUSED as ungrounded, and so was
 * "Portami all'aeroporto" answered `destination: "aeroporto"`: the request
 * plainly contains the word, and the comparison could not see it.
 *
 * The base form is emitted ALONGSIDE the original, never instead of it, so a
 * value that quotes the elided form verbatim still matches.
 */
function cliticStem(token: string): string | null {
  const apostrophe = token.indexOf("'");
  if (apostrophe === -1) return null;

  // Italian elision: the article is in front. "all'aeroporto" → "aeroporto".
  const prefix = token.slice(0, apostrophe);
  const rest = token.slice(apostrophe + 1);
  if (rest.length > 0 && ELIDING_PREFIXES.has(prefix)) return rest;

  // English possessive: the clitic is behind. "Marco's" → "marco", and the
  // plural "the doctors'" → "doctors". Only a trailing one, so "don't" and
  // "o'clock" are left alone.
  if (/'s$/.test(token)) return token.slice(0, -2);
  if (/'$/.test(token)) return token.slice(0, -1);
  return null;
}

/**
 * Content words, lowercased.
 *
 * Splits on anything that is not a letter, a digit or an apostrophe, keeps
 * accented Latin letters (an Italian request is not a series of one-letter
 * tokens), and drops stopwords and single characters. Digits survive at any
 * length, because "7" is content in "flat 7".
 *
 * A token carrying a clitic contributes its base form too — see `cliticStem`.
 * Applied to BOTH sides of the comparison, so the match works whichever form
 * the model chose, and the added token is always a substring of a word the user
 * actually said.
 */
function significantTokens(text: string, _lang: Language): string[] {
  const out: string[] = [];
  const keep = (token: string): void => {
    if (token.length === 0) return;
    if (/^\d+$/.test(token)) {
      out.push(token);
      return;
    }
    if (token.length < 2) return;
    if (ALL_STOPWORDS.has(token)) return;
    out.push(token);
  };

  for (const raw of text.toLowerCase().split(/[^0-9a-zÀ-ɏ']+/)) {
    const token = raw.replace(/^'+|'+$/g, "");
    keep(token);
    const stem = cliticStem(token);
    if (stem !== null) keep(stem);
  }
  return out;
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

// ── optional arguments ──────────────────────────────────────────────────────
//
// THE SECOND RULE, AND WHY IT IS NOT THE FIRST ONE WIDENED
//
// An OPTIONAL argument the model invented is still invented. `get_time` answered
// with `place: "Tokyo"` for "What time is it?" reads the clock in the wrong city,
// and nothing above would have stopped it: the screen only ever walked
// `required`, so every optional slot on every tool was admitted unexamined.
//
// It is a separate table rather than a widening of `REQUIRED_EVIDENCE` because
// the two answer different questions. A missing REQUIRED argument is a defect; a
// missing optional one is the normal case, so "missing" cannot be a verdict here
// and only the arguments a call actually carries are screened.
//
// AND BECAUSE THE CONSEQUENCE DIFFERS. An ungrounded required argument can only
// refuse — there is no call left without it. An ungrounded optional one has two
// honest answers, and which one applies is a property of the argument:
//
//   `refuse`  the argument changes WHAT HAPPENS. A date, an end time, a location,
//             a city to read the clock in. Dropping one of these silently converts
//             the user's request into a different, plausible request — "what's on
//             Friday" answered for today — which is precisely the class of quiet
//             rewrite `temporal.ts` refuses to do. So it refuses, the turn
//             escalates, and a model call is the whole cost.
//
//   `strip`   the argument is COSMETIC. A timer's label names nothing but itself;
//             removing an invented one leaves the action the user asked for,
//             exactly, and refusing over it would spend an escalation on a
//             decoration. The strip is recorded on the verdict and carried into
//             the eval outcome — it is not silent, and a model that decorates is
//             still measured doing it.
//
// WHAT MAY BE DERIVED FROM CONTEXT: NOTHING.
//
// The turn's `referenceTime` is CONTEXT, not evidence — the same structural rule
// that keeps `[Time context: ...]` out of the haystack this file searches. So a
// router may not fill `get_calendar_events.date` with the reference day and call
// it grounded. The schema's answer to "today" is to OMIT the argument, and the
// dispatcher resolves an absent date from the device clock at the moment it runs
// (`normalizeToolParams`). There is no allowlist of context-derived values
// because there is nothing on it.

/** A value drawn from a fixed set. The set is evidence enough; the words are not. */
function enumEvidence(allowed: readonly string[]): Evidence {
  return (_input, value) => {
    const text = String(value ?? "").trim().toLowerCase();
    return allowed.includes(text) ? text : null;
  };
}

/** What an optional argument needs, and what happens when it does not have it. */
interface OptionalPolicy {
  evidence: Evidence;
  whenUngrounded: "refuse" | "strip";
}

/**
 * The policy for every optional argument of every v2 tool.
 *
 * Exhaustive by test, exactly like `REQUIRED_EVIDENCE`, and fail-closed in the
 * same direction at runtime: an optional argument with no policy is REFUSED, so
 * adding one to the registry without deciding its policy costs a refusal and a
 * failing test rather than an unscreened slot.
 */
const OPTIONAL_POLICY: Record<string, Record<string, OptionalPolicy>> = {
  set_alarm: {
    // A day the user did not name. `temporal.ts` also re-derives this one when it
    // can, but only when LODNARB itself read a day in the request — so without this
    // rule an alarm for a day nobody mentioned passed on the horizon check alone.
    date: { evidence: temporalEvidence, whenUngrounded: "refuse" },
    label: { evidence: overlapEvidence, whenUngrounded: "strip" },
  },
  create_event: {
    // The only temporal argument on the v2 surface that NOTHING re-derives:
    // `temporalFields("create_event")` is `["start"]`, so an invented end time
    // reaches the calendar unchecked. Evidence in the user's words is the floor.
    end: { evidence: temporalEvidence, whenUngrounded: "refuse" },
    location: { evidence: overlapEvidence, whenUngrounded: "refuse" },
  },
  set_timer: {
    label: { evidence: overlapEvidence, whenUngrounded: "strip" },
  },
  get_calendar_events: {
    // See the header. Omission is how this schema says "today"; a date needs a day
    // in the user's words, and the reference instant is not one.
    date: { evidence: temporalEvidence, whenUngrounded: "refuse" },
  },
  get_time: {
    place: { evidence: overlapEvidence, whenUngrounded: "refuse" },
    other: { evidence: overlapEvidence, whenUngrounded: "refuse" },
    // A classification of the user's question rather than a value copied out of
    // it: "what day is it" is `kind: "date"` with the word "date" nowhere in the
    // request, so overlap is the wrong test and the declared set is the right one.
    // The dispatcher already falls back to "time" for anything else, so an
    // unrecognized value is stripped rather than refused — the two agree.
    kind: {
      evidence: enumEvidence(["time", "date", "zone", "difference"]),
      whenUngrounded: "strip",
    },
  },
  // navigate_to, search_contacts, make_call, send_sms, query_document,
  // general_chat: every declared argument is required, so there is nothing here.
};

/** The optional argument names for a v2 tool, in registry order. */
export function optionalArguments(tool: string): string[] {
  const definition = TOOLS_BY_NAME.get(tool);
  if (!definition) return [];
  const required = new Set(definition.parameters.required);
  return Object.keys(definition.parameters.properties).filter((name) => !required.has(name));
}

/** Whether a policy exists for this tool's optional argument. For the exhaustiveness test. */
export function hasOptionalPolicy(tool: string, argument: string): boolean {
  return Boolean(OPTIONAL_POLICY[tool]?.[argument]);
}

/**
 * `general_chat` is an OUTCOME, not an action.
 *
 * LODNARB's registry carries it because the chat model is told to emit it; a router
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

/** A refusal, with the three additive fields at their empty values. */
function refused(
  call: RouterToolCall,
  refusal: RouterCallVerdict["refusal"],
  reason: string,
  requiredArguments: RouterSlotVerdict[] = [],
  optionalArgumentVerdicts: RouterSlotVerdict[] = [],
): RouterCallVerdict {
  return {
    call,
    admitted: false,
    refusal,
    reason,
    requiredArguments,
    optionalArguments: optionalArgumentVerdicts,
    strippedArguments: [],
    // Nothing is dispatched from a refusal, so there is no admitted form of it.
    // Null rather than the proposal: a reader that reached for this field on a
    // refused verdict would otherwise get a call that never ran.
    admittedCall: null,
  };
}

/**
 * Screens one proposed call against the user's own words.
 *
 * Note the parameters: a call, the request, and the language the patterns are
 * anchored in. There is nowhere to pass a score the model chose.
 *
 * Two passes, in this order: every REQUIRED argument must have evidence, then
 * every optional argument the call carries must satisfy its policy. Required
 * comes first because a call with a fabricated required argument has already
 * failed for a more basic reason, and reporting the weaker finding about it would
 * bury the stronger one — the same ordering `decide()` applies to the temporal
 * screen, for the same reason.
 */
export function screenToolCallV2(
  call: RouterToolCall,
  text: string,
  lang: Language = "en",
): RouterCallVerdict {
  if (NOT_AN_ACTION.has(call.tool)) {
    return refused(
      call,
      "not-an-action",
      `${call.tool} is a routing outcome, not an action to dispatch`,
    );
  }

  if (!TOOLS_BY_NAME.has(call.tool)) {
    return refused(call, "unknown-tool", `unknown tool "${call.tool}"`);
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
    return refused(
      call,
      "missing-slot",
      `${call.tool} is missing required ${missing.join(", ")}`,
      verdicts,
    );
  }
  if (ungrounded.length > 0) {
    return refused(
      call,
      "ungrounded",
      `${call.tool} was given ${ungrounded.join(", ")}, and the request contains ` +
        "nothing it could have come from",
      verdicts,
    );
  }

  // Optional arguments. Only the ones the call actually carries: an absent
  // optional argument is the normal case and has nothing to answer for.
  const policies = OPTIONAL_POLICY[call.tool] ?? {};
  const optionalVerdicts: RouterSlotVerdict[] = [];
  const stripped: string[] = [];
  const refuse: string[] = [];

  for (const name of optionalArguments(call.tool)) {
    const value = call.parameters[name];
    // An explicit null or empty string is the model saying nothing, in a longer
    // form. Treated as absent rather than as an ungrounded value, and dropped so
    // the dispatcher sees the same thing an omission would have produced.
    if (value === null || value === undefined || String(value).trim().length === 0) {
      if (name in call.parameters) stripped.push(name);
      continue;
    }
    const policy = policies[name];
    if (!policy) {
      // Fail closed, like the required table: a slot nobody decided a policy for
      // is refused, not admitted, and the exhaustiveness test says which one.
      optionalVerdicts.push({ name, state: "ungrounded", evidence: null });
      refuse.push(name);
      continue;
    }
    const evidence = policy.evidence(haystack, value, lang);
    if (evidence !== null) {
      optionalVerdicts.push({ name, state: "grounded", evidence });
      continue;
    }
    optionalVerdicts.push({ name, state: "ungrounded", evidence: null });
    (policy.whenUngrounded === "strip" ? stripped : refuse).push(name);
  }

  if (refuse.length > 0) {
    return refused(
      call,
      "ungrounded",
      `${call.tool} was given ${refuse.join(", ")}, and the request contains ` +
        "nothing it could have come from",
      verdicts,
      optionalVerdicts,
    );
  }

  // The call as LODNARB would dispatch it. Identical to the proposal when nothing
  // was stripped, and a distinct object when something was — `call` stays the
  // model's own output so a report can still show what it said.
  let admittedCall = call;
  if (stripped.length > 0) {
    const parameters = { ...call.parameters };
    for (const name of stripped) delete parameters[name];
    admittedCall = { ...call, parameters };
  }

  return {
    call,
    admitted: true,
    refusal: null,
    reason: null,
    requiredArguments: verdicts,
    optionalArguments: optionalVerdicts,
    strippedArguments: stripped,
    admittedCall,
  };
}
