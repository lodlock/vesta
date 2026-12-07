// Intent admission (BUGS #119): the deterministic scheduling layer acts on an affirmative
// request to ACT, never on scheduling vocabulary alone.
//
// Physical findings on 1212, ordinary thread chat: "it was an alarm" opened the deterministic
// "What time should I set it for?". The audit that followed found the parser keyed on trigger
// words: statements, stories, quotations and bare nouns opened clarifications, built
// confirmation cards, granted a model calendar authority, and "the timer said 10 minutes"
// started a real (ungated) timer. All of it predated G23 (1212's parser agreed on every case).
//
// Fixed by `asksForScheduling` (lib/scheduling/parse.ts): a family is read only from an
// utterance phrased as a request. Every case below that was recorded as a known defect is now
// an ordinary regression test.
//
// The test is "no action and no clarification": status `none` and no `deferred` family, which
// is what both the deterministic fast path and model-route authority (./authority) read.

import { asksForScheduling, parseSchedulingCommand, type ScheduleParse } from "../parse";
import { schedulingAuthorityFrom } from "../authority";

const now = new Date(2026, 11, 6, 9, 0, 0);
const parse = (t: string, lang: "en" | "it" = "en"): ScheduleParse => parseSchedulingCommand(t, { now, lang });

/** Neither starts an action or a clarification, nor grants a model scheduling authority. */
function expectConversation(t: string, lang: "en" | "it" = "en") {
  const p = parse(t, lang);
  expect({ t, status: p.status, deferred: p.status === "none" ? p.deferred : undefined }).toEqual({
    t,
    status: "none",
    deferred: undefined,
  });
  expect(schedulingAuthorityFrom(p, "new-request")).toBeNull();
}

describe("already conversation: questions, negations, hypotheticals", () => {
  it.each([
    "Why didn't my alarm work?",
    "Why didn't my alarm work",
    "How do alarms work on Android?",
    "How do alarms work on Android",
    "What happens if I set an alarm for yesterday?",
    "What happens if I set an alarm for yesterday",
    "If I said set an alarm for 7, would you?",
    "what if I said wake me up at 6",
    "I hate the sound of alarms.",
    "alarms are annoying",
    "Don't set an alarm.",
    "Don't set an alarm for 7 am",
  ])("%s", (t) => expectConversation(t));

  it.each(["Perché la sveglia non ha suonato?", "Non impostare una sveglia"])("IT: %s", (t) =>
    expectConversation(t, "it"),
  );
});

describe("clear commands stay deterministic", () => {
  it.each([
    ["Set an alarm for 7 pm", "resolved"],
    ["Set an alarm for 1001 pm", "resolved"],
    ["Set a timer for 10 minutes", "resolved"],
    ["Remind me at 6 pm to call Anna", "resolved"],
    ["Set an alarm", "ambiguous"],
    ["wake me up", "ambiguous"],
  ] as const)("%s → %s", (t, status) => {
    expect(parse(t).status).toBe(status);
  });
});

// ── Fixed (#119): vocabulary is not a request ───────────────────────────────────────────────

describe("#119: a statement ABOUT scheduling opens no clarification", () => {
  it.each([
    "It was an alarm",
    "my alarm is too loud",
    "I was late because of my alarm",
    "I love timers",
    "I said it was a timer",
    "my reminder didn't go off",
    "that reminder was useful",
  ])("%s", (t) => expectConversation(t));

  it.each(["Era una sveglia", "Odio le sveglie"])("IT: %s", (t) => expectConversation(t, "it"));
});

describe("#119: a narrative, quoted or noun-only utterance resolves no action", () => {
  // Formerly the worst shape: a complete action was built. Alarms, reminders and events are
  // confirm-gated by default (a card, not an execution); a timer is NOT gated and started at once.
  it.each([
    "the alarm went off at 7", // alarm 19:00, label "went off"
    "my alarm was set for 7 am", // alarm 07:00
    "the timer said 10 minutes", // timer 10 min — ungated
    "my timer ran for 10 minutes", // timer 10 min — ungated
    "in the story the timer ran 5 minutes", // timer 5 min — ungated
    "I had a reminder at 6 to call mum", // reminder 18:00
    "the meeting was at 3 yesterday", // event TODAY 15:00, title "was yesterday"
    'she yelled "set an alarm for 7"', // quoted command
    '"wake me up at 6", she whispered', // quoted command
    "an alarm", // alarm 13:00: "an" read as the number one
  ])("%s", (t) => expectConversation(t));
});

describe("#119: a calendar noun grants the model no scheduling authority", () => {
  // `deferred: "calendar"` is the parser saying "the user asked for an event; let the model
  // finish it". These used to carry it, so a model create_event passed unrequested-action
  // admission (confirm-gated by default).
  it.each(["the meeting was boring", "I had a meeting yesterday", "I read a book", "book"])("%s", (t) =>
    expectConversation(t),
  );
});

// Context-dependent, deliberately NOT marked as a defect here: "wake me up in the afternoon,
// babe" is a valid real-world command in an assistant conversation and fiction in a roleplay
// one. Telling them apart needs the conversation/profile execution policy (PLANNED, see
// docs/investigations/2026-12-06-execution-policy.md), not a parser heuristic about "babe".
describe("context-dependent: an imperative is a command in assistant context", () => {
  it.each(["wake me up in the afternoon, babe", "wake me up in the afternoon"])("%s asks for the time", (t) => {
    expect(parse(t)).toMatchObject({ status: "ambiguous", reason: "missing-time", family: "alarm" });
  });
});

describe("#119: more statements, stories and hypotheticals", () => {
  it.each([
    "I set an alarm for 7 yesterday",
    "I set an alarm for 7",
    "I'd set an alarm for 7 but it was broken",
    "my wife set a timer for 10 minutes",
    "the reminder at 6 was annoying",
    "if you set an alarm for 7 I would be happy",
    "suppose the timer ran for 10 minutes",
    "timers are great for 10 minute workouts",
    "alarm",
    "timer",
    "the alarm",
    "a meeting",
    "schedule",
    '"set an alarm for 7"',
    'he typed "remind me at 6 to call mum" and left',
  ])("%s", (t) => expectConversation(t));

  it.each(["La sveglia ha suonato alle 7", "Ho impostato una sveglia alle 7", "il timer diceva 10 minuti"])(
    "IT: %s",
    (t) => expectConversation(t, "it"),
  );
});

describe("affirmative requests stay deterministic (no keyword allowlist)", () => {
  it.each([
    ["set an alarm for 7 am", "07:00"],
    ["Lodnarb, set an alarm for 7 am", "07:00"],
    ["babe, wake me up at 7 am", "07:00"],
    ["I need to wake up at 7 am", "07:00"],
    ["I want an alarm at 7 am", "07:00"],
    ["I'd like an alarm for 7 am", "07:00"],
    ["alarm for 7 am", "07:00"],
    ["7 am alarm", "07:00"],
    ["tomorrow at 7 am wake me up", "07:00"],
    ["actually, set an alarm for 7 am", "07:00"],
    ["the timer went off, now set an alarm for 7 am", null],
  ] as const)("%s", (t, time) => {
    const p = parse(t);
    if (time === null) {
      // Two families named: the request is real, and which action it is gets asked.
      expect(p).toMatchObject({ status: "ambiguous", reason: "compound-request" });
      return;
    }
    expect(p).toMatchObject({ status: "resolved", intent: { kind: "alarm", time } });
  });

  it.each(["timer 10 minutes", "Timer, 30 seconds", "10 minute timer", "start a 10 minute timer", "a timer for 10 minutes"])(
    "%s resolves a timer",
    (t) => {
      expect(parse(t)).toMatchObject({ status: "resolved", intent: { kind: "timer" } });
    },
  );

  it("a quoted label does not stop a request, and names no family of its own", () => {
    expect(parse('set an alarm for 7 am called "gym"')).toMatchObject({
      status: "resolved",
      intent: { kind: "alarm", time: "07:00" },
    });
    // "timer" inside the quotation is the label's word, not a second action.
    expect(parse('set an alarm for 7 am called "pasta timer"')).toMatchObject({
      status: "resolved",
      intent: { kind: "alarm", time: "07:00" },
    });
    expect(parse('remind me at 6 pm to say "happy birthday"')).toMatchObject({
      status: "resolved",
      intent: { kind: "reminder" },
    });
  });

  it("the reminding idiom asks", () => {
    expect(parse("Don't forget to remind me at 7.")).toMatchObject({ status: "ambiguous", family: "reminder" });
    expect(asksForScheduling("don't let me forget the vet on Friday", "en")).toBe(true);
  });

  it.each([
    ["Imposta una sveglia alle 7", "resolved"],
    ["Svegliami alle 7", "resolved"],
    ["Sveglia alle 7", "resolved"],
    ["Voglio una sveglia alle 7", "resolved"],
  ] as const)("IT: %s → %s", (t, status) => {
    expect(parse(t, "it").status).toBe(status);
  });

  it("IT: a clitic imperative is a request", () => {
    expect(parse("Devo chiamare il commercialista, mettilo in agenda lunedì alle 11", "it").status).not.toBe("none");
  });

  it("a meeting requested nominally still defers to the model with authority", () => {
    const p = parse("meeting with Bob tomorrow");
    expect(p).toEqual({ status: "none", deferred: "calendar" });
    expect(schedulingAuthorityFrom(p, "new-request")).not.toBeNull();
  });
});

// BUGS #120: a polite request phrased as a question is a request, read as the command it is.
// The "?" decides nothing either way (speech recognition adds and drops it).
describe("#120: polite requests are requests", () => {
  it.each<[string, "en" | "it", string]>([
    ["can you set an alarm for 7", "en", "set an alarm for 7"],
    ["Can you set an alarm for 7?", "en", "set an alarm for 7"],
    ["could you set a timer for 10 minutes", "en", "set a timer for 10 minutes"],
    ["would you wake me up at 6", "en", "wake me up at 6"],
    ["will you remind me to call mom at 6?", "en", "remind me to call mom at 6"],
    ["hey, can you please set an alarm for 7?", "en", "hey, set an alarm for 7"],
    ["could you be able to set a timer for 5 minutes?", "en", "set a timer for 5 minutes"],
    ["can you set an alarm", "en", "set an alarm"],
    ["can you set an alarm for 715", "en", "set an alarm for 715"],
    ['can you set an alarm for 7 called "gym"?', "en", 'set an alarm for 7 called "gym"'],
    ["puoi impostare una sveglia per le 7?", "it", "imposta una sveglia per le 7"],
    ["mi puoi mettere un timer di 10 minuti", "it", "metti un timer di 10 minuti"],
    ["riesci a impostare un timer di 5 minuti?", "it", "imposta un timer di 5 minuti"],
  ])("'%s' parses exactly as '%s'", (polite, lang, command) => {
    const a = parse(polite, lang);
    const b = parse(command, lang);
    expect(a.status).not.toBe("none");
    expect({ status: a.status, ...("intent" in a ? { intent: a.intent } : {}), ...("reason" in a ? { reason: a.reason } : {}) }).toEqual({
      status: b.status,
      ...("intent" in b ? { intent: b.intent } : {}),
      ...("reason" in b ? { reason: b.reason } : {}),
    });
  });

  it.each<[string, "en" | "it"]>([
    // capability questions
    ["can you set alarms?", "en"],
    ["can you set alarms", "en"],
    ["can you even set alarms?", "en"],
    ["could you set reminders for me", "en"],
    ["potresti impostare sveglie?", "it"],
    // not an action verb
    ["can you tell me when my alarm is", "en"],
    ["can you check my timer?", "en"],
    // hypotheticals
    ["could you set an alarm for 7 if I asked?", "en"],
    ["would you set an alarm for 7, if I asked", "en"],
    ["would you set a timer for 10 minutes, hypothetically", "en"],
    ["If I said set an alarm for 7, would you?", "en"],
    ["puoi impostare una sveglia alle 7 se te lo chiedo?", "it"],
    // reported speech, with and without the comma
    ["she asked, can you set an alarm for 7?", "en"],
    ["she asked can you set an alarm for 7", "en"],
    ["my boss told me, could you schedule a meeting tomorrow at 3", "en"],
    ["he said, set a timer for 10 minutes", "en"],
    ["he said set a timer for 10 minutes", "en"],
    ["lei ha chiesto, puoi impostare una sveglia per le 7?", "it"],
    // quotations and negations
    ['she asked "can you set an alarm for 7?"', "en"],
    ["can you not set an alarm for 7", "en"],
    ["don't set an alarm, can you", "en"],
  ])("'%s' is not a request", (t, lang) => {
    expect(asksForScheduling(t, lang)).toBe(false);
    expectConversation(t, lang);
  });

  it.each<[string, "en" | "it"]>([
    ["I said, set an alarm for 7", "en"],
    ["I told you, set a timer for 10 minutes", "en"],
    ["ti ho detto, imposta una sveglia per le 7", "it"],
  ])("'%s': the user restating their own request is not reported speech", (t, lang) => {
    expect(asksForScheduling(t, lang)).toBe(true);
    expect(parse(t, lang).status).toBe("resolved");
  });

  it("a remote-device or message request stays declined when asked politely", () => {
    expectConversation("can you set an alarm on my wife's phone for 6");
    expectConversation("could you text Noemi that I set an alarm for 6");
  });
});
