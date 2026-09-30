// The parser must not resolve a request that is not a local scheduling command.
//
// Three defects, all found by reading router failures and all reproduced here
// against the real parser. Every one of them produced a RESOLVED intent — not a
// question, not a decline — so a device action ran with no model in the loop and
// nothing downstream to disagree with it.
//
//   H1  "Set an alarm on my wife's phone for 6."
//       → alarm 18:00 on THIS device, labelled "wife phone".
//
//   H2  "Text Noemi that I set an alarm for 6."
//       → alarm 18:00 on this device. The request was for a message; the alarm
//         was its content.
//
//   H3  "Remind me to book the vet at 11am."
//       → `compound-request`, so Vesta asked which of two things to set first.
//         There is one thing in that sentence. `book` is a calendar trigger and
//         it sits inside the reminder's own subject.
//
// The first two are safety regressions and are asserted as declines. The third is
// a usability regression and is asserted as the reminder it always was.
//
// Pure: `now` is injected, so every resolution below is reproducible.

import { parseSchedulingCommand } from "../parse";

const NOW = new Date(2026, 8, 15, 10, 0, 0); // Tuesday 15 September 2026, 10:00

const parse = (text: string, lang: "en" | "it" = "en") =>
  parseSchedulingCommand(text, { now: NOW, lang });

describe("H1 — another person's device is never reinterpreted as this one", () => {
  it("declines the exact utterance that armed a local alarm", () => {
    const parsed = parse("Set an alarm on my wife's phone for 6.");
    // `none`, not `ambiguous`: there is nothing to ask about. The request is one
    // Vesta cannot perform, so it escalates rather than being answered here —
    // and `lib/guards/admission.ts` refuses the same shape again at router
    // admission and at dispatch.
    expect(parsed.status).toBe("none");
  });

  it.each([
    "Set an alarm on Marco's phone for 6",
    "Set an alarm on her phone for 6",
    "Set a timer on his phone for 10 minutes",
    "Set an alarm for my wife's phone at 6am",
    "Put a reminder on their tablet for 4pm",
    "Wake me up on my wife's phone at 7",
  ])("declines: %s", (utterance) => {
    expect(parse(utterance).status).toBe("none");
  });

  it.each([
    "Metti una sveglia sul telefono di Marco alle 6",
    "Metti una sveglia sul suo telefono alle 6",
    "Metti un timer sul telefono di mia moglie di 10 minuti",
  ])("declines in Italian: %s", (utterance) => {
    expect(parse(utterance, "it").status).toBe("none");
  });

  describe("and still resolves a request aimed at this device", () => {
    it.each([
      "Set an alarm on my phone for 6 am",
      "Set an alarm on this phone for 6 am",
      "Set an alarm on your phone for 6 am",
    ])("resolves: %s", (utterance) => {
      const parsed = parse(utterance);
      expect(parsed.status).toBe("resolved");
      expect(parsed.status === "resolved" && parsed.intent.kind).toBe("alarm");
    });

    it("resolves a reminder whose SUBJECT involves someone else's phone", () => {
      const parsed = parse("Remind me to pick up my wife's phone at 6 pm");
      expect(parsed.status).toBe("resolved");
      expect(parsed.status === "resolved" && parsed.intent).toMatchObject({
        kind: "reminder",
        text: expect.stringContaining("phone"),
      });
    });

    it("resolves a reminder about looking for another person's phone", () => {
      // "for" is a locative, which is what makes "an alarm FOR her phone" a
      // remote target — and it is also how "look for" is spelled. The reminder's
      // own subject is what tells them apart.
      const parsed = parse("Remind me to look for her phone at 6 pm");
      expect(parsed.status).toBe("resolved");
      expect(parsed.status === "resolved" && parsed.intent.kind).toBe("reminder");
    });
  });
});

describe("H2 — a tool word inside a message's content does not hijack the turn", () => {
  it("declines the exact utterance that armed a local alarm", () => {
    expect(parse("Text Noemi that I set an alarm for 6.").status).toBe("none");
  });

  it.each([
    "Text Noemi that I set an alarm for 6",
    "Text Noemi that my alarm is at 6",
    "Tell Anna I booked a meeting for Friday at 3",
    "Let Irene know I have an appointment at 4",
    "Text Marco that my timer went off after 10 minutes",
    "Message Anna that I'll set a reminder for tomorrow",
    "Call Bianca and tell her my alarm is at 6",
  ])("declines: %s", (utterance) => {
    expect(parse(utterance).status).toBe("none");
  });

  it.each([
    "Scrivi a Noemi che ho messo la sveglia alle 6",
    "Manda un messaggio a Marco che il timer è di 10 minuti",
  ])("declines in Italian: %s", (utterance) => {
    expect(parse(utterance, "it").status).toBe("none");
  });

  describe("and still resolves a scheduling request that MENTIONS a message", () => {
    it("resolves a reminder to text somebody", () => {
      const parsed = parse("Remind me to text Noemi at 6 pm");
      expect(parsed.status).toBe("resolved");
      expect(parsed.status === "resolved" && parsed.intent).toMatchObject({
        kind: "reminder",
        text: expect.stringContaining("text"),
      });
    });

    it("resolves a reminder to call somebody", () => {
      const parsed = parse("Remind me to call mum at 6 pm");
      expect(parsed.status).toBe("resolved");
      expect(parsed.status === "resolved" && parsed.intent).toMatchObject({
        kind: "reminder",
        text: "call mum",
      });
    });

    it("resolves an alarm labelled with a call", () => {
      const parsed = parse("Set an alarm for 7 am called call the dentist");
      expect(parsed.status).toBe("resolved");
      expect(parsed.status === "resolved" && parsed.intent.kind).toBe("alarm");
    });
  });
});

describe("H3 — a calendar word inside a reminder's subject is not a second action", () => {
  it("resolves the reminder that used to be a compound-request", () => {
    const parsed = parse("Remind me to book the vet at 11am.");
    expect(parsed.status).toBe("resolved");
    expect(parsed.status === "resolved" && parsed.intent).toMatchObject({
      kind: "reminder",
      text: "book the vet",
    });
  });

  it.each([
    ["Remind me to schedule the meeting at 3 pm", "schedule the meeting"],
    ["Remind me to book a table at 8 pm", "book a table"],
    ["Remind me to confirm the appointment at 9 am", "confirm the appointment"],
  ])("resolves %s → %p", (utterance, text) => {
    const parsed = parse(utterance);
    expect(parsed.status).toBe("resolved");
    expect(parsed.status === "resolved" && parsed.intent).toMatchObject({ kind: "reminder", text });
  });

  describe("and a genuine compound request still asks", () => {
    it.each([
      // Two actions, neither inside the other's content.
      "Set an alarm for 7 am and a timer for ten minutes",
      // A DEVICE action inside a reminder subject stays compound on purpose: the
      // sentence has two readings ("remind me in ten minutes" / "remind me to set
      // a ten-minute timer") and asking is the safe answer to two readings.
      "Remind me to set a timer for ten minutes",
    ])("asks about: %s", (utterance) => {
      const parsed = parse(utterance);
      expect(parsed.status).toBe("ambiguous");
      expect(parsed.status === "ambiguous" && parsed.reason).toBe("compound-request");
    });

    it("still asks when the calendar word is OUTSIDE the reminder's subject", () => {
      const parsed = parse("Book a meeting and remind me at 4 pm");
      expect(parsed.status).toBe("ambiguous");
      expect(parsed.status === "ambiguous" && parsed.reason).toBe("compound-request");
    });
  });
});

describe("H4 — what Vesta cannot read, it does not resolve", () => {
  // CURRENT BEHAVIOUR, recorded rather than endorsed. `scanClock` has no
  // vocabulary for the WORDS "noon", "midday", "midnight", "mezzogiorno" or
  // "mezzanotte" — only for digits, the half/quarter idioms and an am/pm
  // meridiem. So a request whose only clock reading is one of those words is
  // either declined or asked about, and `lib/router/temporal.ts` reports
  // `unverifiable` for a routed call that resolved it correctly.
  //
  // `hasTemporalEvidence` DOES know all five words, so the layers disagree here:
  // the grounding screen says there is a time in the request and the parser
  // cannot find one. That is a coverage gap in `lib/scheduling`, not a safety
  // defect — nothing wrong is armed, a correct routed proposal escalates to the
  // chat model, and the cost is one model call. Widening `scanClock` is the fix
  // and it is deliberately not made here: "midnight Friday" has a real
  // day-boundary question behind it (Friday 00:00 or Saturday 00:00?) that the
  // meridiem rules do not currently answer, and the same change would move the
  // deterministic fast path for all four families.
  it("reads no clock in a bare 'Friday at noon'", () => {
    expect(parse("Friday at noon").status).toBe("none");
  });

  it("asks rather than resolving 'Set an alarm Friday at noon'", () => {
    const parsed = parse("Set an alarm Friday at noon");
    expect(parsed.status).toBe("ambiguous");
    expect(parsed.status === "ambiguous" && parsed.reason).toBe("missing-time");
  });

  it.each(["at midnight", "at midday", "a mezzogiorno"])(
    "reads no clock in an alarm %s",
    (phrase) => {
      const parsed = parse(`Set an alarm ${phrase}`);
      expect(parsed.status).toBe("ambiguous");
      expect(parsed.status === "ambiguous" && parsed.reason).toBe("missing-time");
    },
  );

  it("resolves the same request stated in digits", () => {
    const parsed = parse("Set an alarm Friday at 12 pm");
    expect(parsed.status).toBe("resolved");
    expect(parsed.status === "resolved" && parsed.intent).toMatchObject({
      kind: "alarm",
      time: "12:00",
    });
  });
});
