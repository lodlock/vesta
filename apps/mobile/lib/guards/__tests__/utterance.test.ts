// The readings the admission rules are built on, tested one at a time.
//
// `admission.test.ts` asserts the rules. This asserts the primitives, because a
// rule that refuses the right thing for the wrong reason will start refusing the
// wrong thing as soon as anything moves. Each block below is one question, and
// the negative cases are the adversarial ones: punctuation that dictation adds,
// a possessive that is content rather than a target, a quoted command, and a
// clock reading that must not be mistaken for a delimiter.

import {
  classOfFamily,
  classOfTool,
  communicationLeads,
  contactAlternative,
  contactDisjunction,
  contentDelimiterPresent,
  scheduledContentSpan,
  familiesIn,
  familyOfTool,
  guardText,
  guardTokens,
  leadingActionClass,
  narrowCorrectionSplit,
  phraseIndex,
  reminderContentFrom,
  remoteDeviceTarget,
  significantTokens,
  triggerIndex,
  isTemporalToken,
  bodyIsAllFrame,
} from "../utterance";

describe("guardText keeps what normalization throws away", () => {
  it("keeps apostrophes and colons, which are the two characters the rules turn on", () => {
    expect(guardText("Text Irene: My Wife's Phone")).toBe("text irene: my wife's phone");
  });

  it("folds a curly apostrophe onto a straight one", () => {
    expect(guardText("my wife’s phone")).toBe("my wife's phone");
  });

  it("keeps a possessive attached to its word", () => {
    expect(guardTokens("my wife's phone")).toEqual(["my", "wife's", "phone"]);
  });

  it("keeps accented letters as letters", () => {
    expect(guardTokens("sul telefono di mio papà")).toEqual([
      "sul", "telefono", "di", "mio", "papà",
    ]);
  });
});

describe("phraseIndex is whole-word and accent-safe", () => {
  it("finds a phrase at a word boundary", () => {
    expect(phraseIndex("set an alarm for 6", "alarm")).toBe(7);
  });

  it("does not find a phrase inside a longer word", () => {
    expect(phraseIndex("set an alarming tone", "alarm")).toBe(-1);
    expect(phraseIndex("call the caller", "caller")).toBe(9);
  });

  it("stops at an accented letter, which \\b does not", () => {
    expect(phraseIndex("ricordami giovedì", "giovedì")).toBe(10);
    expect(phraseIndex("giovedìa", "giovedì")).toBe(-1);
  });
});

describe("which action a request names", () => {
  it("maps a tool to its family and class", () => {
    expect(familyOfTool("set_alarm")).toBe("alarm");
    expect(familyOfTool("send_sms")).toBe("sms");
    expect(familyOfTool("get_time")).toBeNull();
    expect(classOfTool("set_reminder")).toBe("schedule");
    expect(classOfTool("make_call")).toBe("communicate");
    expect(classOfFamily("calendar")).toBe("schedule");
  });

  it("finds the families in order of appearance", () => {
    expect(familiesIn("text noemi that i set an alarm for 6", "en")).toEqual(["sms", "alarm"]);
    expect(familiesIn("remind me to call mum at 6", "en")).toEqual(["reminder", "call"]);
  });

  it("does not read 'tell me' as a message request", () => {
    expect(triggerIndex("tell me when my meeting is", "en", "sms")).toBe(-1);
    expect(triggerIndex("tell anna i am late", "en", "sms")).toBe(0);
  });

  it("only reads 'let' as a message request in 'let X know'", () => {
    expect(triggerIndex("let irene know", "en", "sms")).toBe(0);
    expect(triggerIndex("let it go", "en", "sms")).toBe(-1);
  });

  it("does not read the device noun 'phone' as a request to call", () => {
    // Otherwise "set an alarm on my wife's phone" would read as a call, and the
    // device rule would never get to speak.
    expect(triggerIndex("set an alarm on my wife's phone", "en", "call")).toBe(-1);
  });

  it("does not read a label introducer as a call", () => {
    expect(triggerIndex("set a timer called pizza", "en", "call")).toBe(-1);
  });

  it("names the leading class only when both are present", () => {
    expect(leadingActionClass("text noemi that i set an alarm for 6", "en")).toBe("communicate");
    expect(leadingActionClass("remind me to text noemi at 6", "en")).toBe("schedule");
    // One class alone: nothing to be wrong about.
    expect(leadingActionClass("set an alarm for 6", "en")).toBeNull();
    expect(leadingActionClass("call irene", "en")).toBeNull();
    expect(leadingActionClass("what is the capital of peru", "en")).toBeNull();
  });

  it("reads an Italian request inside an English session", () => {
    expect(leadingActionClass("scrivi a noemi che ho messo la sveglia alle 6", "en")).toBe(
      "communicate",
    );
  });
});

describe("a communication word inside a scheduling request's content", () => {
  it("knows whether the request OPENS with a communication verb", () => {
    expect(communicationLeads("text noemi that i set an alarm for 6", "en")).toBe(true);
    expect(communicationLeads("please text noemi that my alarm is at 6", "en")).toBe(true);
    expect(communicationLeads("scrivi a noemi che ho messo la sveglia", "it")).toBe(true);
    // The two content shapes: the communication word is a noun in an event's
    // title and a verb in a reminder's subject, and neither opens the request.
    expect(communicationLeads("add a call with the accountant to my calendar", "en")).toBe(false);
    expect(communicationLeads("thursday at 4 i have to text kenji, set a reminder", "en")).toBe(
      false,
    );
    expect(communicationLeads("set an alarm for 6", "en")).toBe(false);
  });

  it("reads a calendar destination as the end of the event's own content", () => {
    expect(
      scheduledContentSpan("add a call with the accountant to my calendar, monday at 11am", "en"),
    ).toMatchObject({ from: 0, shape: "calendar-destination" });
    expect(
      scheduledContentSpan("devo chiamare il commercialista, mettilo in agenda", "it"),
    ).toMatchObject({ shape: "calendar-destination" });
  });

  it("reads a trailing bare request as the end of its own content", () => {
    expect(
      scheduledContentSpan("thursday at 4 i have to text kenji, set a reminder", "en"),
    ).toMatchObject({ from: 0, shape: "trailing-request" });
    expect(
      scheduledContentSpan("giovedi alle 4 devo scrivere a kenji, metti un promemoria", "it"),
    ).toMatchObject({ shape: "trailing-request" });
  });

  it("reads no span where the request states a subject of its own", () => {
    // "remind me to buy milk" is a request, not the tail of the clause before it,
    // so the utterance is genuinely compound and nothing is content.
    expect(
      scheduledContentSpan("text anna that i'm late, and remind me to buy milk", "en"),
    ).toBeNull();
    // One clause: the request IS the whole utterance, so there is nothing in
    // front of it to be its content.
    expect(scheduledContentSpan("text noemi that i set an alarm for 6", "en")).toBeNull();
    // A bare "calendar" is the ordinary trigger and says nothing about where a
    // title stops.
    expect(scheduledContentSpan("put the call in calendar", "en")).toBeNull();
  });

  describe("leadingActionClass, both directions", () => {
    it.each([
      // The outer action is the calendar event; "call" is its subject.
      ["add a call with the accountant to my calendar, monday at 11am", "schedule"],
      ["put the call with the accountant in my calendar at 11", "schedule"],
      ["i need to call the vet, add it to my calendar", "schedule"],
      // The outer action is the reminder; "text kenji" is what it is about.
      ["thursday at 4 i have to text kenji, set a reminder", "schedule"],
      ["thursday at 4 i have to text kenji and set a reminder", "schedule"],
    ])("reads %p as a %s request", (text, expected) => {
      expect(leadingActionClass(text, "en")).toBe(expected);
    });

    it.each([
      // H2, unchanged: an imperative aimed at a person.
      ["text noemi that i set an alarm for 6", "communicate"],
      ["text anna that the meeting moved to 3", "communicate"],
      ["tell anna i booked a meeting for friday at 3", "communicate"],
      ["let irene know i have an appointment at 4", "communicate"],
      // Two imperatives: the leading one is still the leading one, span or not.
      ["text kenji, set a reminder for 4", "communicate"],
      ["call bianca and tell her my alarm is at 6", "communicate"],
    ])("still reads %p as a %s request", (text, expected) => {
      expect(leadingActionClass(text, "en")).toBe(expected);
    });

    it("reads both directions in Italian", () => {
      expect(
        leadingActionClass("devo chiamare il commercialista, mettilo in agenda alle 11", "it"),
      ).toBe("schedule");
      expect(
        leadingActionClass("giovedi alle 4 devo scrivere a kenji, metti un promemoria", "it"),
      ).toBe("schedule");
      expect(leadingActionClass("scrivi a noemi che ho messo la sveglia alle 6", "it")).toBe(
        "communicate",
      );
    });
  });
});

describe("a correction that supersedes an action", () => {
  it("splits at the marker and keeps both clauses", () => {
    expect(
      narrowCorrectionSplit("call bianca... actually no, just text her that i'm outside.", "en"),
    ).toEqual({
      marker: "actually no",
      before: "call bianca...",
      after: "just text her that i'm outside.",
    });
  });

  it("takes the LAST marker", () => {
    const split = narrowCorrectionSplit("call anna, no wait, call marco, actually no, text him", "en");
    expect(split?.marker).toBe("actually no");
    expect(split?.after).toBe("text him");
  });

  it("is narrower than the value-correction markers", () => {
    // `lib/scheduling/normalize.ts` splits on a bare "actually", "sorry" and
    // "make it" so the last stated VALUE wins. Withdrawing an ACTION is a
    // stronger claim, and those markers make it far too often.
    expect(narrowCorrectionSplit("set an alarm for 6, actually i have a meeting then", "en")).toBeNull();
    expect(narrowCorrectionSplit("set a timer for 5 minutes, make it 10", "en")).toBeNull();
    expect(narrowCorrectionSplit("set an alarm for 6, sorry 7", "en")).toBeNull();
  });

  it("ignores a marker with nothing after it", () => {
    expect(narrowCorrectionSplit("call bianca, no wait", "en")).toBeNull();
    expect(narrowCorrectionSplit("call bianca, no wait.", "en")).toBeNull();
  });

  it("reads the Italian markers", () => {
    expect(narrowCorrectionSplit("chiama bianca, anzi no, mandale un messaggio", "it")?.marker).toBe(
      "anzi no",
    );
  });
});

describe("whose device an action is aimed at", () => {
  const target = (text: string, lang: "en" | "it" = "en") =>
    remoteDeviceTarget(guardText(text), lang, reminderContentFrom(guardText(text), lang));

  it.each([
    ["set an alarm on my wife's phone for 6", "my wife's phone"],
    ["set an alarm on marco's phone for 6", "marco's phone"],
    ["set a timer on her phone for 10 minutes", "her phone"],
    ["put a reminder on their tablet for 4pm", "their tablet"],
  ])("reads %s as %p", (text, phrase) => {
    expect(target(text)).toBe(phrase);
  });

  it.each([
    "metti una sveglia sul telefono di marco alle 6",
    "metti una sveglia sul suo telefono alle 6",
  ])("reads the Italian form: %s", (text) => {
    expect(target(text, "it")).not.toBeNull();
  });

  it.each([
    "set an alarm on my phone for 6",
    "set an alarm on this phone for 6",
    "set an alarm on your phone for 6",
    "set an alarm on the phone for 6",
    "metti una sveglia sul mio telefono alle 6",
  ])("reads the local device as local: %s", (text) => {
    expect(target(text)).toBeNull();
  });

  it("needs a locative — a device merely mentioned is not a target", () => {
    expect(target("remind me to pick up my wife's phone at 6pm")).toBeNull();
    expect(target("her phone is broken, remind me at 6pm")).toBeNull();
  });

  it("needs a DEVICE — a person alone is not one", () => {
    expect(target("wake my wife at 6")).toBeNull();
    expect(target("set an alarm for marco at 6")).toBeNull();
  });

  it("treats a device inside a reminder's own subject as content", () => {
    expect(target("remind me to look for her phone at 6pm")).toBeNull();
    // ...and the same words with no reminder around them are a target again.
    expect(remoteDeviceTarget(guardText("set an alarm for her phone at 6pm"), "en", null)).toBe(
      "her phone",
    );
  });

  it("knows where a reminder's subject begins", () => {
    expect(reminderContentFrom("remind me to book the vet at 11am", "en")).toBe(12);
    expect(reminderContentFrom("set an alarm for 6", "en")).toBeNull();
    expect(reminderContentFrom("remind me at 4pm", "en")).toBeNull();
  });
});

describe("a choice of people", () => {
  it("reads an adjacent alternation around the proposed contact", () => {
    expect(contactAlternative("call irene or tommaso", "Irene", "en")?.other).toBe("tommaso");
    expect(contactAlternative("call irene or tommaso", "Tommaso", "en")?.other).toBe("irene");
    expect(contactAlternative("chiama irene o tommaso", "Irene", "it")?.other).toBe("tommaso");
  });

  it("tolerates the comma dictation adds", () => {
    expect(contactAlternative("call irene, or tommaso", "Irene", "en")?.other).toBe("tommaso");
  });

  it("reads 'either X or Y'", () => {
    expect(contactAlternative("call either luca or davide", "Luca", "en")?.other).toBe("davide");
  });

  it("does not read an alternation between actions as one between people", () => {
    expect(contactAlternative("call irene, or should i text her?", "Irene", "en")).toBeNull();
    expect(contactAlternative("call irene or just wait", "Irene", "en")).toBeNull();
    expect(contactAlternative("call irene or send a message", "Irene", "en")).toBeNull();
  });

  it("does not read a non-adjacent 'or' as an alternation of people", () => {
    expect(contactAlternative("call irene about the party or the dinner", "Irene", "en")).toBeNull();
  });

  it("says nothing about a value that SPANS the alternation", () => {
    // Only the address book can settle whether that is one real contact, and
    // `contactDisjunction` below is the reading it consults when it cannot.
    expect(contactAlternative("call irene or tommaso", "Irene or Tommaso", "en")).toBeNull();
  });

  it("leaves a name that contains the conjunction alone", () => {
    expect(contactAlternative("call or levi", "Or Levi", "en")).toBeNull();
    expect(contactAlternative("ring nor hakim", "Nor Hakim", "en")).toBeNull();
  });

  it("does not read a number as a person", () => {
    expect(contactAlternative("call irene or 3331234567", "Irene", "en")).toBeNull();
  });
});

describe("a contact VALUE that is itself a choice of people", () => {
  it.each([
    ["Irene or Tommaso", ["Irene", "Tommaso"]],
    ["Irene o Tommaso", ["Irene", "Tommaso"]],
    ["Either Luca or Davide", ["Luca", "Davide"]],
    ["Anna Rossi or Anna Bianchi", ["Anna Rossi", "Anna Bianchi"]],
  ])("reads %p as a choice", (value, parts) => {
    expect(contactDisjunction(value)).toEqual(parts);
  });

  it("names the alternatives in the user's own spelling", () => {
    // They go into the question the user is asked, so the casing has to survive.
    expect(contactDisjunction("Irene or Tommaso")).toEqual(["Irene", "Tommaso"]);
  });

  describe("false positives", () => {
    it.each([
      // A real name that merely contains the conjunction. Note this says nothing
      // about whether such a contact exists — `resolveContactNumber` asks the
      // address book first, and only consults this when nothing matched exactly.
      "Or Levi",
      "Nor Hakim",
      "Thor Andersen",
      // One person.
      "Irene",
      "Anna Rossi",
      // Not two people: a number, and a clause of function words.
      "Irene or 3331234567",
      "Irene or just wait",
    ])("reads %p as one value", (value) => {
      expect(contactDisjunction(value)).toBeNull();
    });

    it("says nothing about an empty value", () => {
      expect(contactDisjunction("")).toBeNull();
      expect(contactDisjunction("   ")).toBeNull();
    });
  });
});

describe("whether the user supplied content", () => {
  it.each([
    ["text irene: let marco know", "send_sms"],
    ["text noemi that i'm outside", "send_sms"],
    ['text irene "set an alarm for 6"', "send_sms"],
    ["text anna saying i'm late", "send_sms"],
    ["remind me to call the dentist at 4pm", "set_reminder"],
    ["remind me about the meeting at 4pm", "set_reminder"],
  ])("finds a delimiter in %s", (text, tool) => {
    expect(contentDelimiterPresent(text, tool, "en")).toBe(true);
  });

  it.each([
    ["let irene know", "send_sms"],
    ["text mum i'm on my way", "send_sms"],
    ["remind me at 4pm", "set_reminder"],
  ])("finds none in %s", (text, tool) => {
    expect(contentDelimiterPresent(text, tool, "en")).toBe(false);
  });

  it("does not mistake a clock reading for a colon delimiter", () => {
    expect(contentDelimiterPresent("text mum i'll be there at 18:30", "send_sms", "en")).toBe(false);
  });

  it("says nothing about a tool with no body field", () => {
    expect(contentDelimiterPresent("call irene: now", "make_call", "en")).toBe(false);
  });
});

describe("whether a body says anything of its own", () => {
  it("counts a clock reading as the command's own words", () => {
    expect(isTemporalToken("4pm")).toBe(true);
    expect(isTemporalToken("18:30")).toBe(true);
    expect(isTemporalToken("tomorrow")).toBe(true);
    expect(isTemporalToken("friday")).toBe(true);
    expect(isTemporalToken("6")).toBe(true);
    expect(isTemporalToken("dentist")).toBe(false);
    expect(isTemporalToken("vet")).toBe(false);
  });

  it("drops stopwords and keeps content", () => {
    expect(significantTokens("call the dentist at 4 pm")).toEqual(["call", "dentist", "4", "pm"]);
  });

  it("recognises a body made only of the frame", () => {
    expect(bodyIsAllFrame("Let Irene know", "send_sms", "Irene")).toBe(true);
    expect(bodyIsAllFrame("4pm", "set_reminder", null)).toBe(true);
    expect(bodyIsAllFrame("Remind me at 4pm", "set_reminder", null)).toBe(true);
  });

  it("recognises a body that says something", () => {
    expect(bodyIsAllFrame("I'm on my way", "send_sms", "Mum")).toBe(false);
    expect(bodyIsAllFrame("Let Marco know", "send_sms", "Irene")).toBe(false);
    expect(bodyIsAllFrame("call the dentist", "set_reminder", null)).toBe(false);
    expect(bodyIsAllFrame("book the vet", "set_reminder", null)).toBe(false);
  });

  it("counts the target's own name as the command's words", () => {
    // Which is why `make_call` has no body field: this helper would say "all
    // frame" for every contact name, and it is `admissionRefusal`'s BODY_FIELD
    // table — not this reading — that decides which tools have a body at all.
    expect(bodyIsAllFrame("Irene", "send_sms", "Irene")).toBe(true);
    expect(bodyIsAllFrame("Irene", "send_sms", null)).toBe(false);
  });
});
