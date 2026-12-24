// Locks the two things the prompt layout has to get right at once.
//
// PERFORMANCE: the system prompt is fully STATIC (persona + rules + tool
// schemas + memories/knowledge, nothing time-derived), and a user message's
// rendering is a pure function of its own text and its own timestamp. llama.rn
// reuses the KV cache only for the longest common token prefix across
// completions, so time-derived content in the system prompt — or a rendering
// that depends on WHEN a message is replayed — silently re-prefills the whole
// history.
//
// PROMPT QUALITY: a message that says nothing temporal is sent as the user's
// own words and nothing else. The previous layout put a [Contesto temporale:
// ...] line on every user message and physical testing found the cost: "This
// is a new message." came back with the current date, reasoning models
// re-processed the annotation instead of the message, a 0.6B mixed the clock
// into unrelated memories. (It did NOT cure the 1.7B NPU reasoning loop, which
// persists on an unannotated message — see docs/BUGS.md #3.) Both invariants
// hold together — the gate reads the message text, which does not change.
//
// tool-registry runs for real, so the schemas the invariant protects are the
// production ones.

import {
  buildStablePrefix,
  buildTurnContext,
  annotateUserMessage,
  needsTimeContext,
  TIME_CONTEXT_MARKER,
} from "../prompt-builder";
import { localDateStr, addDays } from "../date-utils";
import type { Language } from "../types";

const LANGS: Language[] = ["it", "en"];
const TOOLS_MARKER: Record<Language, string> = {
  it: "Strumenti disponibili:",
  en: "Available tools:",
};

afterEach(() => {
  jest.useRealTimers();
});

describe.each(LANGS)("prompt-builder: cache invariant + prompt purity (%s)", (lang) => {
  test("system prompt is byte-identical across clock changes", () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 6, 1, 22, 41, 37));
    const promptA = buildStablePrefix(lang, "- (fact) loves espresso", "notes");

    // Different year, month, day, hour, minute, second — so even year- or
    // month-derived interpolation trips byte-equality.
    jest.setSystemTime(new Date(2027, 1, 3, 5, 7, 9));
    const promptB = buildStablePrefix(lang, "- (fact) loves espresso", "notes");

    expect(promptB).toBe(promptA);
  });

  test("no time-derived content leaks into the system prompt", () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 6, 1, 22, 41, 0));
    const now = new Date();
    const prompt = buildStablePrefix(lang, "- (fact) loves espresso", "notes");
    expect(prompt).not.toContain(localDateStr(now)); // today
    expect(prompt).not.toContain(localDateStr(addDays(now, 1))); // tomorrow
    expect(prompt).not.toContain("22:41"); // current time
    // No concrete calendar date AT ALL — neither live (volatile) nor
    // hardcoded (goes stale, and small models copy prompt examples).
    expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  test("ordering: rules reference the time context, then tools, then memories/knowledge", () => {
    const prompt = buildStablePrefix(lang, "MEMORY_MARKER", "KNOWLEDGE_MARKER");
    const ruleIdx = prompt.indexOf(TIME_CONTEXT_MARKER[lang]);
    const toolsIdx = prompt.indexOf(TOOLS_MARKER[lang]);
    const memIdx = prompt.indexOf("MEMORY_MARKER");
    const knowIdx = prompt.indexOf("KNOWLEDGE_MARKER");

    expect(ruleIdx).toBeGreaterThan(-1); // the rules explain the annotation
    expect(toolsIdx).toBeGreaterThan(ruleIdx);
    expect(memIdx).toBeGreaterThan(toolsIdx);
    expect(knowIdx).toBeGreaterThan(memIdx);
  });

  test("turn context is a pure function of (lang, at) with minute precision", () => {
    const at = new Date(2026, 6, 1, 22, 41, 37);
    const ctx = buildTurnContext(lang, at);
    // Deterministic given the instant — no wall-clock dependency.
    expect(ctx).toBe(buildTurnContext(lang, at));
    // Seconds omitted: turns in the same minute render identical bytes.
    expect(ctx).toContain("2026-07-01T22:41");
    expect(ctx).not.toContain("22:41:37");
    expect(ctx).toBe(buildTurnContext(lang, new Date(2026, 6, 1, 22, 41, 59)));
    // Different instants must produce different contexts (this divergence is
    // what the session-cache boundary probe relies on).
    expect(buildTurnContext(lang, new Date(2020, 0, 2, 3, 4))).not.toBe(ctx);
    // Single line wrapped in the marker brackets.
    expect(ctx.startsWith(TIME_CONTEXT_MARKER[lang])).toBe(true);
    expect(ctx.endsWith("]")).toBe(true);
    expect(ctx).not.toContain("\n");
  });

  test("a temporal message: context on the first line, text after", () => {
    const at = new Date(2026, 6, 1, 22, 41, 0);
    const annotated = annotateUserMessage(lang, at, "svegliami alle 7");
    expect(annotated).toBe(`${buildTurnContext(lang, at)}\nsvegliami alle 7`);
  });

  // THE prompt-purity rule. An ordinary message reaches the model as itself.
  test("an ordinary message is sent verbatim, with no time preamble", () => {
    const at = new Date(2026, 6, 1, 22, 41, 0);
    for (const text of [
      "This is a new message.",
      "Questo e un nuovo messaggio.",
      "how do you handle different tenses in Latin?",
      "write me a haiku about the sea",
    ]) {
      expect(annotateUserMessage(lang, at, text)).toBe(text);
      expect(needsTimeContext(text, lang)).toBe(false);
    }
  });

  test("a message that needs a date resolved still gets one", () => {
    const at = new Date(2026, 6, 1, 22, 41, 0);
    for (const text of [
      "remind me tomorrow at 3",
      "what day is next Friday?",
      "what's on my calendar Friday?",
      "ricordami domani alle 15",
      "che appuntamenti ho venerdi",
    ]) {
      expect(needsTimeContext(text, lang)).toBe(true);
      expect(annotateUserMessage(lang, at, text)).toBe(
        `${buildTurnContext(lang, at)}\n${text}`,
      );
    }
  });

  // The orchestrator's synthetic turns (read-tool query loop, malformed-JSON
  // retry) are LODNARB's own scaffolding, and inherit the opening utterance's
  // decision rather than being judged on their own wording.
  test("forceTimeContext annotates text the gate would have left alone", () => {
    const at = new Date(2026, 6, 1, 22, 41, 0);
    const scaffold = "Reply again with ONLY the tool JSON object.";
    expect(annotateUserMessage(lang, at, scaffold)).toBe(scaffold);
    expect(annotateUserMessage(lang, at, scaffold, true)).toBe(
      `${buildTurnContext(lang, at)}\n${scaffold}`,
    );
  });

  // The gate is part of a message's BYTES. If it ever consulted the clock,
  // a replayed history would change shape under a model that had cached it.
  test("the gate depends on the text alone, never on the wall clock", () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 6, 1, 22, 41, 0));
    const before = [
      annotateUserMessage(lang, new Date(2026, 6, 1, 9, 0), "ciao"),
      annotateUserMessage(lang, new Date(2026, 6, 1, 9, 0), "sveglia alle 7"),
    ];
    jest.setSystemTime(new Date(2031, 10, 25, 3, 4, 5));
    expect([
      annotateUserMessage(lang, new Date(2026, 6, 1, 9, 0), "ciao"),
      annotateUserMessage(lang, new Date(2026, 6, 1, 9, 0), "sveglia alle 7"),
    ]).toEqual(before);
  });
});

describe("prompt content guards", () => {
  test("turn context carries no time zone — get_time owns zones", () => {
    // The zone was the one field the model could do nothing with (turning
    // "Friday" into a date needs no zone) and the most data-shaped thing in
    // the line. Zone questions are answered by world-time before routing, or
    // by get_time, which reads the IANA database itself.
    for (const lang of LANGS) {
      const ctx = buildTurnContext(lang, new Date(2026, 6, 1, 23, 59, 0));
      expect(ctx).not.toContain("/"); // no IANA zone id, e.g. Europe/Rome
      expect(ctx).not.toContain("(");
    }
  });

  test("turn context carries LOCAL today/tomorrow/weekday near midnight", () => {
    const ctx = buildTurnContext("it", new Date(2026, 6, 1, 23, 59, 0));
    expect(ctx).toContain("mercoledì 2026-07-01T23:59");
    expect(ctx).toContain("Oggi: 2026-07-01");
    expect(ctx).toContain("Domani: 2026-07-02");
    const ctxEn = buildTurnContext("en", new Date(2026, 6, 1, 23, 59, 0));
    expect(ctxEn).toContain("Wednesday 2026-07-01T23:59");
    expect(ctxEn).toContain("Tomorrow: 2026-07-02");
  });

  test("rules describe the annotation as OCCASIONAL system machinery", () => {
    expect(buildStablePrefix("it")).toContain("[Contesto temporale: ...]");
    expect(buildStablePrefix("en")).toContain("[Time context: ...]");
    // "Only some" is the load-bearing word. The old rule opened with "User
    // messages start with a [Time context: ...] line", which is now false and
    // was always an invitation to go looking for one — the models that
    // fixated on the annotation had been told to expect it on every turn.
    expect(buildStablePrefix("en")).toContain("ONLY SOME user messages");
    expect(buildStablePrefix("it")).toContain("SOLO ALCUNI messaggi");
    // And the prompt says what to do when there isn't one: answer the
    // message. Not "work out the date", and not "say you cannot know".
    expect(buildStablePrefix("en")).toContain("just answer the message");
    expect(buildStablePrefix("it")).toContain("rispondi al messaggio e basta");
  });

  test("no rule claims every user message carries a time context", () => {
    for (const lang of LANGS) {
      const prompt = buildStablePrefix(lang);
      expect(prompt).not.toContain("- User messages start with a [Time context:");
      expect(prompt).not.toContain(
        "- I messaggi dell'utente iniziano con una riga [Contesto temporale:",
      );
      // The date-format rule no longer sends the model to the annotation for
      // "the actual date" — a turn that has no annotation would read that as
      // a contradiction to resolve, which is how a 1.7B ends up in a loop.
      expect(prompt).not.toContain("MOST RECENT");
      expect(prompt).not.toContain("PIÙ RECENTE");
    }
  });

  test("the time context is not the FIRST thing the rules talk about", () => {
    // Primacy is salience. The annotation used to lead the RULES block; the
    // response-format rules do now, and the annotation sits next to get_time
    // where it belongs.
    for (const lang of LANGS) {
      const prompt = buildStablePrefix(lang);
      const rulesIdx = prompt.indexOf(lang === "it" ? "REGOLE:" : "RULES:");
      const markerIdx = prompt.indexOf(TIME_CONTEXT_MARKER[lang], rulesIdx);
      const formatIdx = prompt.indexOf("HH:MM", rulesIdx);
      expect(rulesIdx).toBeGreaterThan(-1);
      expect(formatIdx).toBeGreaterThan(rulesIdx);
      expect(markerIdx).toBeGreaterThan(formatIdx);
    }
  });

  test("late-night terms are quoted in both languages", () => {
    expect(buildStablePrefix("it")).toContain('"stanotte" significa');
    expect(buildStablePrefix("en")).toContain('"late tonight" means');
  });

  // The rule that stops a required field being filled in with a plausible
  // time. On device, "How do you handle different tenses in Latin? Actually,
  // cancel." became a reminder for 11:30 — the model had to produce SOMETHING
  // for a required parameter, and produced a time. The dispatch guard is the
  // hard stop (see scheduling/grounding); this is the instruction that should
  // mean the guard is never reached.
  test("forbids inventing a time outright, in both languages", () => {
    expect(buildStablePrefix("en")).toContain("NEVER invent a time, date or duration");
    expect(buildStablePrefix("it")).toContain("Non inventare MAI un orario");
    for (const lang of LANGS) {
      // The old wording told the model to DEFAULT a missing time. Nothing in
      // the prompt may read as permission to supply one.
      expect(buildStablePrefix(lang)).not.toContain("default to 19:00 if no specific time");
      expect(buildStablePrefix(lang)).not.toContain("orario predefinito se non specificato");
    }
  });

  test("points the model at the deterministic clock instead of its memory", () => {
    expect(buildStablePrefix("en")).toContain("get_time");
    expect(buildStablePrefix("en")).toContain("no live access");
    expect(buildStablePrefix("it")).toContain("get_time");
  });

  test("no stale hardcoded example date in the rules", () => {
    for (const lang of LANGS) {
      expect(buildStablePrefix(lang)).not.toContain("2026-05-20");
      expect(buildStablePrefix(lang)).toContain("YYYY-MM-DDTHH:MM:SS");
    }
  });
});

// #137: writing requests are named as conversation, so small models neither turn them into
// actions nor refuse them under the JSON rules. English only; the Italian prompt is unchanged.
describe("writing requests are conversation (#137)", () => {
  const LINE =
    "Stories, poems, lists, counting, explanations and other writing are conversation, not actions: always write them out in full, in plain text.";

  it("the English prompt says so once, right after the plain-text rule", () => {
    const en = buildStablePrefix("en");
    expect(en.split(LINE).length).toBe(2);
    expect(en).toContain(`Do NOT generate JSON for general questions, creative requests, or conversations. ${LINE}`);
  });

  it("the Italian prompt does not carry it", () => {
    expect(buildStablePrefix("it")).not.toContain("Stories, poems");
  });

  it("is static: two builds a minute apart are byte-identical", () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date("2026-12-24T10:00:00Z"));
      const first = buildStablePrefix("en", "- (fact) likes tea", null);
      jest.setSystemTime(new Date("2026-12-24T10:01:00Z"));
      expect(buildStablePrefix("en", "- (fact) likes tea", null)).toBe(first);
    } finally {
      jest.useRealTimers();
    }
  });
});
