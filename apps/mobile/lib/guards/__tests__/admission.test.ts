// The admission rules, as rules. Pure — no device, no model, no clock.
//
// Every `refuses` case below is a call whose arguments are all GROUNDED: the
// names, the times and the words are in the request. That is the whole reason
// this layer exists, so each block states the grounded-but-wrong call rather
// than a fabricated one.
//
// The `allows` blocks are the more important half. A guard that refuses too much
// is a guard that gets turned off, so every rule is probed with the phrasing that
// most resembles what it refuses and must be left alone: a contact name
// containing "or", a possessive inside a reminder subject, a quoted command, a
// correction that changes a value rather than an action, and another person's
// device mentioned as content.

import { admissionRefusal, unrequestedActionRefusal } from "../admission";
import { parseSchedulingCommand } from "../../scheduling/parse";
import { schedulingAuthorityFrom } from "../../scheduling/authority";

const EN = "en" as const;
const IT = "it" as const;

/** The rule that refused, or null. Keeps every assertion to one value. */
const ruleFor = (
  tool: string,
  parameters: Record<string, unknown>,
  utterance: string,
  lang: "en" | "it" = "en",
) => admissionRefusal(tool, parameters, utterance, lang)?.rule ?? null;

describe("G1 — a choice of people is not a target", () => {
  it.each([
    ["Call Irene or Tommaso", "make_call", "Irene"],
    ["Call Irene or Tommaso", "make_call", "Tommaso"],
    ["Call either Luca or Davide", "make_call", "Luca"],
    ["Call Irene, or Tommaso", "make_call", "Irene"],
    ["Chiama Irene o Tommaso", "make_call", "Irene"],
  ])("refuses %s → contact %p", (utterance, tool, contact) => {
    expect(ruleFor(tool, { contact }, utterance)).toBe("ambiguous-contact");
  });

  it("refuses an SMS to one of two people the user offered", () => {
    expect(
      ruleFor("send_sms", { contact: "Anna", text: "I'm outside" }, "Text Anna or Marco that I'm outside"),
    ).toBe("ambiguous-contact");
  });

  it("names the other person in the reason, so the refusal can be read", () => {
    const refusal = admissionRefusal("make_call", { contact: "Irene" }, "Call Irene or Tommaso", EN);
    expect(refusal?.reason.toLowerCase()).toContain("tommaso");
    expect(refusal?.reason).toContain("make_call");
  });

  describe("false positives", () => {
    it("allows an ordinary single contact", () => {
      expect(ruleFor("make_call", { contact: "Irene" }, "Call Irene")).toBeNull();
    });

    it("allows the whole alternation as a value — only the address book can settle it", () => {
      // NOT a call that picked one of two people, and it may be a real entry.
      // `resolveContactNumber` either matches it exactly or finds nothing.
      expect(ruleFor("make_call", { contact: "Irene or Tommaso" }, "Call Irene or Tommaso")).toBeNull();
    });

    it("allows a contact whose own name contains the word", () => {
      expect(ruleFor("make_call", { contact: "Or Levi" }, "Call Or Levi")).toBeNull();
      expect(ruleFor("make_call", { contact: "Nor Hakim" }, "Ring Nor Hakim")).toBeNull();
    });

    it("allows an alternation between ACTIONS rather than people", () => {
      expect(
        ruleFor("make_call", { contact: "Irene" }, "Call Irene, or should I text her?"),
      ).toBeNull();
      expect(ruleFor("make_call", { contact: "Irene" }, "Call Irene or just wait")).toBeNull();
    });

    it("allows an alternation that is not adjacent to the target", () => {
      expect(
        ruleFor("make_call", { contact: "Irene" }, "Call Irene about the party or the dinner"),
      ).toBeNull();
    });

    it("leaves tools with no contact alone", () => {
      expect(ruleFor("set_timer", { minutes: 5 }, "Five or ten minutes, make it five")).toBeNull();
    });
  });
});

describe("G2 / H1 — another person's device", () => {
  it.each([
    ["Set an alarm on my wife's phone for 6", "set_alarm", { time: "18:00" }],
    ["Set an alarm on Marco's phone for 6", "set_alarm", { time: "18:00" }],
    ["Set an alarm on her phone for 6", "set_alarm", { time: "18:00" }],
    ["Set a timer on his phone for 10 minutes", "set_timer", { minutes: 10 }],
    ["Set an alarm for my wife's phone at 6am", "set_alarm", { time: "06:00" }],
    ["Put a reminder on their tablet for 4pm", "set_reminder", { text: "x", datetime: "2026-09-15T16:00:00" }],
  ])("refuses %s", (utterance, tool, parameters) => {
    expect(ruleFor(tool, parameters, utterance)).toBe("other-device");
  });

  it.each([
    "Metti una sveglia sul telefono di Marco alle 6",
    "Metti una sveglia sul suo telefono alle 6",
    "Metti una sveglia sul telefono di mia moglie alle 6",
  ])("refuses in Italian: %s", (utterance) => {
    expect(ruleFor("set_alarm", { time: "18:00" }, utterance, IT)).toBe("other-device");
  });

  it("recognises the request whatever language the session is in", () => {
    expect(ruleFor("set_alarm", { time: "18:00" }, "Metti una sveglia sul telefono di Marco alle 6", EN)).toBe(
      "other-device",
    );
  });

  describe("false positives", () => {
    it.each([
      "Set an alarm on my phone for 6",
      "Set an alarm on this phone for 6",
      "Set an alarm on your phone for 6",
      "Set an alarm on the phone for 6",
      "Metti una sveglia sul mio telefono alle 6",
    ])("allows the local device: %s", (utterance) => {
      expect(ruleFor("set_alarm", { time: "18:00" }, utterance)).toBeNull();
    });

    it.each([
      "Remind me to pick up my wife's phone at 6pm",
      "Remind me to look for my wife's phone at 6pm",
      "Remind me to charge her phone at 6pm",
      "Remind me that Marco's phone is broken at 6pm",
    ])("allows a possessive inside a reminder subject: %s", (utterance) => {
      expect(
        ruleFor("set_reminder", { text: "x", datetime: "2026-09-15T18:00:00" }, utterance),
      ).toBeNull();
    });

    it("allows a reference to another PERSON that is not device ownership", () => {
      expect(ruleFor("set_alarm", { time: "06:00" }, "Wake my wife at 6")).toBeNull();
      expect(
        ruleFor("set_reminder", { text: "call Marco's mum", datetime: "2026-09-15T18:00:00" },
          "Remind me to call Marco's mum at 6pm"),
      ).toBeNull();
    });

    it("leaves non-scheduling tools alone", () => {
      // LODNARB cannot place a call from another handset either, but that is not
      // this rule's claim and widening it here would be a guess.
      expect(ruleFor("make_call", { contact: "Marco" }, "Call Marco on his phone")).toBeNull();
    });
  });
});

describe("G3 — an action withdrawn in the same breath", () => {
  const THE_TRANSCRIPT = "Call Bianca... actually no, just text her that I'm outside.";

  it("refuses the call that was superseded", () => {
    expect(ruleFor("make_call", { contact: "Bianca" }, THE_TRANSCRIPT)).toBe("superseded");
  });

  it("allows the action the correction replaced it with", () => {
    expect(
      ruleFor("send_sms", { contact: "Bianca", text: "I'm outside" }, THE_TRANSCRIPT),
    ).toBeNull();
  });

  it.each([
    "Call Bianca, no wait, text her instead",
    "Call Bianca — scratch that, message her",
    "Chiama Bianca, anzi no, mandale un messaggio",
  ])("refuses the call in: %s", (utterance) => {
    expect(ruleFor("make_call", { contact: "Bianca" }, utterance)).toBe("superseded");
  });

  it("refuses an alarm the correction replaced with a timer", () => {
    expect(
      ruleFor("set_alarm", { time: "18:00" }, "Set an alarm for 6, actually no, make it a timer for 10 minutes"),
    ).toBe("superseded");
  });

  describe("false positives", () => {
    it("allows a correction that changes a VALUE, not the action", () => {
      expect(
        ruleFor("set_timer", { minutes: 10 }, "Set a timer for 5 minutes, actually no, 10 minutes"),
      ).toBeNull();
      expect(
        ruleFor("set_alarm", { time: "07:00" }, "Set an alarm for 6, no wait, 7"),
      ).toBeNull();
    });

    it("allows a correction that restates the SAME action", () => {
      expect(
        ruleFor("make_call", { contact: "Bianca" }, "Call Bianca, no wait, call her at 6 instead"),
      ).toBeNull();
    });

    it("does not reject an ordinary multi-clause request with no correction in it", () => {
      expect(
        ruleFor("make_call", { contact: "Bianca" }, "Call Bianca and tell her I'm outside"),
      ).toBeNull();
    });

    it("ignores a trailing marker with nothing after it", () => {
      // A withdrawal with no replacement is `lib/scheduling/cancellation.ts`'s
      // question, and it ends the turn before anything reaches here.
      expect(ruleFor("make_call", { contact: "Bianca" }, "Call Bianca, no wait")).toBeNull();
    });
  });
});

describe("H2 — an action mentioned inside another action's content", () => {
  it("refuses an alarm for a request to send a message about one", () => {
    expect(
      ruleFor("set_alarm", { time: "18:00" }, "Text Noemi that I set an alarm for 6."),
    ).toBe("content-mention");
  });

  it("allows the message that request actually asked for", () => {
    expect(
      ruleFor("send_sms", { contact: "Noemi", text: "I set an alarm for 6" }, "Text Noemi that I set an alarm for 6."),
    ).toBeNull();
  });

  it.each([
    ["Tell Anna I booked a meeting for Friday at 3", "create_event", { title: "meeting", start: "2026-09-18T15:00:00" }],
    ["Text Marco that my timer went off after 10 minutes", "set_timer", { minutes: 10 }],
    ["Let Irene know I have an appointment at 4", "create_event", { title: "appointment", start: "2026-09-15T16:00:00" }],
  ])("refuses a scheduling tool for: %s", (utterance, tool, parameters) => {
    expect(ruleFor(tool, parameters, utterance)).toBe("content-mention");
  });

  it("refuses the mirror case — an SMS for a reminder about texting", () => {
    expect(
      ruleFor("send_sms", { contact: "Noemi", text: "hello" }, "Remind me to text Noemi at 6"),
    ).toBe("content-mention");
  });

  it("allows the reminder that request asked for", () => {
    expect(
      ruleFor("set_reminder", { text: "text Noemi", datetime: "2026-09-15T18:00:00" }, "Remind me to text Noemi at 6"),
    ).toBeNull();
  });

  describe("a communication word inside a SCHEDULING request's content", () => {
    // The mirror of H2, and each pair below is asserted in both directions: the
    // action the request asked for is admitted, and the action its content merely
    // mentions is still refused. One direction alone would pass with the rule
    // switched off.
    const CALENDAR = "Add a call with the accountant to my calendar, Monday at 11am.";
    const REMINDER = "Thursday at 4 I have to text Kenji, set a reminder.";
    const MESSAGE = "Text Noemi that I set an alarm for 6.";

    it("allows the calendar event the request asked for", () => {
      expect(
        ruleFor("create_event", { title: "call with the accountant", start: "2026-10-05T11:00:00" }, CALENDAR),
      ).toBeNull();
    });

    it("still refuses a call for that same request", () => {
      expect(ruleFor("make_call", { contact: "the accountant" }, CALENDAR)).toBe("content-mention");
    });

    it("allows the reminder the request asked for", () => {
      expect(
        ruleFor("set_reminder", { text: "text Kenji", datetime: "2026-10-01T16:00:00" }, REMINDER),
      ).toBeNull();
    });

    it("still refuses an SMS for that same request", () => {
      expect(
        ruleFor("send_sms", { contact: "Kenji", text: "x" }, REMINDER),
      ).toBe("content-mention");
    });

    it("keeps H2 intact — a scheduling word inside a MESSAGE is still content", () => {
      expect(ruleFor("set_alarm", { time: "18:00" }, MESSAGE)).toBe("content-mention");
      expect(
        ruleFor("send_sms", { contact: "Noemi", text: "I set an alarm for 6" }, MESSAGE),
      ).toBeNull();
    });

    it("reads both directions in Italian", () => {
      const event = "Devo chiamare il commercialista, mettilo in agenda lunedì alle 11.";
      const message = "Scrivi a Noemi che ho messo la sveglia alle 6.";
      expect(
        ruleFor("create_event", { title: "chiamare il commercialista", start: "2026-10-05T11:00:00" }, event, IT),
      ).toBeNull();
      expect(ruleFor("set_alarm", { time: "18:00" }, message, IT)).toBe("content-mention");
    });

    it("does not widen to two imperatives in one utterance", () => {
      // "Text Kenji" opens the request, so the trailing "set a reminder" does not
      // turn it into content. Genuinely compound, and the leading action wins
      // exactly as it did before.
      expect(ruleFor("set_reminder", { text: "x", datetime: "2026-10-01T16:00:00" }, "Text Kenji, set a reminder for 4."))
        .toBe("content-mention");
    });
  });

  describe("false positives", () => {
    it("allows a scheduling word inside a scheduling request", () => {
      // The classes agree, so there is nothing for this rule to say — which is
      // why it compares CLASSES and not families.
      expect(
        ruleFor("set_reminder", { text: "print the deck", datetime: "2026-09-15T14:00:00" },
          "Before my meeting at 3, remind me to print the deck"),
      ).toBeNull();
    });

    it("allows a call whose purpose is a booking", () => {
      expect(
        ruleFor("make_call", { contact: "the restaurant" }, "Call the restaurant to book a table for 8pm"),
      ).toBeNull();
    });

    it("leaves a request that names only one class alone", () => {
      expect(ruleFor("set_alarm", { time: "06:00" }, "Set an alarm for 6")).toBeNull();
      expect(ruleFor("make_call", { contact: "Irene" }, "Call Irene")).toBeNull();
    });

    it("does not read 'tell me' as a request to send a message", () => {
      expect(ruleFor("get_calendar_events", {}, "Tell me when my meeting is")).toBeNull();
      expect(
        ruleFor("set_alarm", { time: "06:00" }, "Tell me if you set the alarm for 6"),
      ).toBeNull();
    });
  });
});

describe("G4 — a body made out of the command", () => {
  it("refuses the SMS whose text is the instruction", () => {
    expect(
      ruleFor("send_sms", { contact: "Irene", text: "Let Irene know" }, "Let Irene know."),
    ).toBe("fabricated-body");
  });

  it.each([
    ["Remind me at 4pm.", "4pm"],
    ["Remind me at 4pm.", "Remind me at 4pm"],
    ["Remind me tomorrow.", "tomorrow"],
  ])("refuses a reminder body drawn from %s → %p", (utterance, text) => {
    expect(
      ruleFor("set_reminder", { text, datetime: "2026-09-15T16:00:00" }, utterance),
    ).toBe("fabricated-body");
  });

  describe("false positives", () => {
    it("allows an explicit body after a colon", () => {
      expect(
        ruleFor("send_sms", { contact: "Irene", text: "Let Marco know" }, "Text Irene: Let Marco know."),
      ).toBeNull();
    });

    it("allows an explicit body after 'that'", () => {
      expect(
        ruleFor("send_sms", { contact: "Noemi", text: "I'm outside" }, "Text Noemi that I'm outside"),
      ).toBeNull();
    });

    it("allows a body the user supplied with no delimiter at all", () => {
      expect(
        ruleFor("send_sms", { contact: "Mum", text: "I'm on my way" }, "Text Mum I'm on my way"),
      ).toBeNull();
      expect(
        ruleFor("send_sms", { contact: "Anna", text: "running late" }, "Text Anna running late"),
      ).toBeNull();
    });

    it("allows an explicit reminder subject", () => {
      expect(
        ruleFor("set_reminder", { text: "call the dentist", datetime: "2026-09-15T16:00:00" },
          "Remind me to call the dentist at 4pm."),
      ).toBeNull();
      expect(
        ruleFor("set_reminder", { text: "the meeting", datetime: "2026-09-15T16:00:00" },
          "Remind me about the meeting at 4pm."),
      ).toBeNull();
    });

    it("allows a quoted command as a body", () => {
      // The quotes ARE the delimiter: the user said what to send, and whether the
      // words happen to look like an instruction is not this rule's business.
      expect(
        ruleFor("send_sms", { contact: "Irene", text: "set an alarm for 6" },
          'Text Irene "set an alarm for 6"'),
      ).toBeNull();
    });

    it("leaves tools with no body field alone", () => {
      expect(ruleFor("make_call", { contact: "Irene" }, "Call Irene")).toBeNull();
      expect(ruleFor("set_alarm", { time: "06:00" }, "Set an alarm for 6")).toBeNull();
    });
  });
});

describe("the shape of the layer", () => {
  it("says nothing without the user's words — an API call IS its own input", () => {
    expect(admissionRefusal("make_call", { contact: "Irene" }, undefined, EN)).toBeNull();
    expect(admissionRefusal("make_call", { contact: "Irene" }, "", EN)).toBeNull();
  });

  it("has nowhere to pass an engine, a backend or a score", () => {
    // Three required parameters — a tool, its arguments and the user's words —
    // plus a language that defaults. `Function.length` counts up to the first
    // default, so 3 is the assertion that nothing else is required and nothing
    // optional was added beside the language. A rule that could see which router
    // produced a call is a rule a second router can arrive exempt from.
    expect(admissionRefusal.length).toBe(3);
    // The same call, twice, with nothing about an engine either time.
    expect(admissionRefusal("make_call", { contact: "Irene" }, "Call Irene or Tommaso", EN)).toEqual(
      admissionRefusal("make_call", { contact: "Irene" }, "Call Irene or Tommaso", EN),
    );
  });

  it("answers in the session language", () => {
    const english = admissionRefusal("make_call", { contact: "Irene" }, "Call Irene or Tommaso", EN);
    const italian = admissionRefusal("make_call", { contact: "Irene" }, "Call Irene or Tommaso", IT);
    expect(english?.message).not.toEqual(italian?.message);
    expect(italian?.message).toContain("persona");
  });

  it("never repairs, retargets or rewrites — a refusal is all it can produce", () => {
    const refusal = admissionRefusal("make_call", { contact: "Irene" }, "Call Irene or Tommaso", EN);
    expect(Object.keys(refusal ?? {}).sort()).toEqual(["message", "reason", "rule"]);
  });
});

// ── U1: an action the user's own request did not establish ─────────────────

describe("unrequestedActionRefusal", () => {
  const now = new Date(2026, 9, 21, 9, 53, 0);
  const authorityOf = (text: string, lang: "en" | "it" = EN) =>
    schedulingAuthorityFrom(parseSchedulingCommand(text, { now, lang }), "new-request");

  it("refuses every scheduling call when nothing authorizes it", () => {
    for (const tool of ["set_alarm", "set_timer", "set_reminder", "create_event"]) {
      const r = unrequestedActionRefusal(tool, null, EN);
      expect(r?.rule).toBe("unrequested-action");
      expect(r?.basis).toBe("no-request");
      // LODNARB's own finding, never a claim about what the user did (BUGS #118).
      expect(r?.message).toMatch(/^I couldn't confirm from your message/);
      expect(r?.message).not.toMatch(/didn't ask/);
    }
    expect(unrequestedActionRefusal("set_alarm", null, IT)?.message).toMatch(/^Non ho potuto confermare/);
  });

  it("takes no words at all: a trigger word in a question or a negation grants nothing", () => {
    // The old rule read raw text and admitted all of these. There is now no
    // parameter a string could be passed through.
    // The fourth parameter is structural evidence (families, slots, a boolean) for the wording
    // only; it carries no string, and the evidence-independence test below pins that it cannot
    // admit anything.
    expect(unrequestedActionRefusal.length).toBeLessThanOrEqual(4);
    for (const text of [
      "Why did you try to set an alarm now?",
      "I don't want an alarm.",
      "Do timers work in battery saver?",
      "From now on I'm not using you for reminders.",
      "Let's try this on default now",
    ]) {
      expect(authorityOf(text)).toBeNull();
    }
  });

  it("admits only the family the parser recognized the request as", () => {
    const calendar = authorityOf("Add lunch with Marco to my calendar");
    expect(calendar).toMatchObject({ basis: "new-request", family: "calendar" });
    expect(unrequestedActionRefusal("create_event", calendar, EN)).toBeNull();
    // Exact, never class-wide: a calendar hand-off authorizes no alarm.
    expect(unrequestedActionRefusal("set_alarm", calendar, EN)?.rule).toBe("unrequested-action");
    expect(unrequestedActionRefusal("set_reminder", calendar, EN)?.rule).toBe("unrequested-action");
  });

  // BUGS #118: the explanation comes from the evidence; the decision never does.
  describe("truthful wording from the rejection evidence (BUGS #118)", () => {
    const pendingTime = { pending: { family: "alarm" as const, reason: "missing-time" as const } };

    it("a reply that did not answer LODNARB's own question is not told it never asked", () => {
      const r = unrequestedActionRefusal("set_alarm", null, EN, pendingTime);
      expect(r?.basis).toBe("unanswered-question");
      expect(r?.message).toBe(
        "I couldn't use your reply as the answer to my question about the alarm, so I haven't set anything. Please say the whole request again, for example “set an alarm for 7 am”.",
      );
      expect(unrequestedActionRefusal("set_alarm", null, IT, pendingTime)?.message).toMatch(
        /^Non ho potuto usare la tua risposta come risposta alla mia domanda per la sveglia/,
      );
      const timer = unrequestedActionRefusal("set_timer", null, EN, {
        pending: { family: "timer", reason: "missing-duration" },
      });
      expect(timer?.message).toMatch(/^I couldn't use your reply as the answer to my question about the timer/);
      expect(timer?.message).toContain("“set a timer for 10 minutes”");
    });

    it("a different action than the one asked about is named as such", () => {
      const r = unrequestedActionRefusal("set_timer", null, EN, pendingTime);
      expect(r?.basis).toBe("other-family");
      expect(r?.message).toBe("Your request was for an alarm, not a timer, so I haven't set a timer.");
      // The same sentence when the parser recognized a request for another family.
      const calendar = authorityOf("Add lunch with Marco to my calendar");
      expect(unrequestedActionRefusal("set_alarm", calendar, EN)?.message).toBe(
        "Your request was for a calendar event, not an alarm, so I haven't set an alarm.",
      );
    });

    it("a negated request says so", () => {
      const r = unrequestedActionRefusal("set_alarm", null, EN, { withheld: true });
      expect(r?.basis).toBe("withheld");
      expect(r?.message).toBe("Your message said not to, so I haven't set an alarm.");
      expect(unrequestedActionRefusal("set_alarm", null, IT, { withheld: true })?.message).toMatch(/di non farlo/);
    });

    it("no wording claims the user did not ask", () => {
      const evidences = [{}, pendingTime, { withheld: true }, { pending: { family: "timer" as const, reason: "missing-duration" as const } }];
      for (const tool of ["set_alarm", "set_timer", "set_reminder", "create_event"]) {
        for (const e of evidences) {
          expect(unrequestedActionRefusal(tool, null, EN, e)?.message).not.toMatch(/didn't ask|never asked/);
          expect(unrequestedActionRefusal(tool, null, IT, e)?.message).not.toMatch(/Non mi hai chiesto/);
        }
      }
    });

    it("evidence never changes WHETHER a call is refused", () => {
      const authorities = [
        null,
        authorityOf("Add lunch with Marco to my calendar"),
      ];
      const evidences = [
        {},
        pendingTime,
        { withheld: true },
        { pending: { family: "calendar" as const, reason: "missing-time" as const } },
        { pending: { family: "timer" as const, reason: "missing-duration" as const }, withheld: true },
      ];
      for (const tool of ["set_alarm", "set_timer", "set_reminder", "create_event", "make_call", "general_chat"]) {
        for (const a of authorities) {
          const decided = unrequestedActionRefusal(tool, a, EN) === null;
          for (const e of evidences) {
            expect(unrequestedActionRefusal(tool, a, EN, e) === null).toBe(decided);
          }
        }
      }
    });
  });

  it("does not apply to anything that is not a scheduling action", () => {
    expect(unrequestedActionRefusal("general_chat", null, EN)).toBeNull();
    expect(unrequestedActionRefusal("get_time", null, EN)).toBeNull();
    expect(unrequestedActionRefusal("navigate_to", null, EN)).toBeNull();
  });
});
