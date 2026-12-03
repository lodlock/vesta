// The four parses the protocol-3 corpus audit found wrong, and the phrases the
// fixes for them must not have broken.
//
// Every one of these was a RESOLVED parse — the deterministic layer armed a real
// device action, with no question asked, on a value that was not what the user
// said. That is the failure mode this parser exists to prevent, so the cases live
// in a file named after where they came from rather than scattered into the
// grammar tests, and each one records what it used to answer.
//
// The reference instant is fixed at Thursday 2026-09-24 10:00 local, which is the
// instant the audit ran at. Two of the cases below are sensitive to it: a bare
// hour that has already passed today resolves differently from one that has not.

import { parseSchedulingCommand } from "../parse";
import { hasTemporalEvidence } from "../grounding";

const NOW = new Date(2026, 8, 24, 10, 0, 0); // Thursday 2026-09-24 10:00 local

function timer(text: string): number | "not-a-timer" {
  const parse = parseSchedulingCommand(text, { now: NOW, lang: "en" });
  if (parse.status !== "resolved" || parse.intent.kind !== "timer") return "not-a-timer";
  return parse.intent.durationSeconds;
}

function alarm(text: string, lang: "en" | "it" = "en"): string | "not-an-alarm" {
  const parse = parseSchedulingCommand(text, { now: NOW, lang });
  if (parse.status !== "resolved" || parse.intent.kind !== "alarm") return "not-an-alarm";
  return parse.intent.time;
}

describe("a decimal duration is the number the user said", () => {
  // WAS: 5 hours. `basicClean` stripped the point, "1.5 hours" became "1 5
  // hours", and the duration scanner read the FRACTIONAL part as the whole
  // quantity — a three-and-a-half-hour overshoot, silently.
  it('reads "1.5 hours" as ninety minutes', () => {
    expect(timer("Set a timer for 1.5 hours")).toBe(90 * 60);
  });

  it('reads "0.5 hours" as half an hour, not five', () => {
    expect(timer("Set a timer for 0.5 hours")).toBe(30 * 60);
  });

  it('reads "2.5 minutes" as two and a half minutes, not five', () => {
    expect(timer("Set a timer for 2.5 minutes")).toBe(150);
  });

  it("reads a decimal written with a comma", () => {
    expect(timer("Set a timer for 1,5 hours")).toBe(90 * 60);
  });

  it("leaves a thousands separator alone", () => {
    // "1,500 minutes" is over the 24-hour ceiling either way, so what is asserted
    // is that the decimal rule did not turn it into 1.5 — three digits after the
    // separator is not a decimal fraction.
    expect(timer("Set a timer for 1,500 minutes")).not.toBe(90);
  });

  it("does not read a dotted CLOCK time as a decimal", () => {
    // "3.30pm" is half past three, not three and a third of an hour. The point
    // only survives in front of a duration unit, which is what tells them apart.
    expect(alarm("Set an alarm for 3.30pm")).toBe("15:30");
    expect(alarm("Set an alarm for 7.45")).toBe("19:45");
  });
});

describe("half and quarter of a unit that is not an hour", () => {
  // WAS: 1 minute. The idiom was hard-coded to "half an hour", so "half" fell out
  // of the sentence entirely and "a minute" was read as the whole duration.
  it('reads "half a minute" as thirty seconds', () => {
    expect(timer("Set a timer for half a minute")).toBe(30);
  });

  it('reads "half a second" as half a second', () => {
    expect(timer("Set a timer for half a second")).toBe(0.5);
  });

  it('reads "a quarter of a minute" as fifteen seconds', () => {
    expect(timer("Set a timer for a quarter of a minute")).toBe(15);
  });

  it("still reads the hour forms it always did", () => {
    expect(timer("Set a timer for half an hour")).toBe(30 * 60);
    expect(timer("Set a timer for a quarter of an hour")).toBe(15 * 60);
    expect(timer("Set a timer for an hour and a half")).toBe(90 * 60);
  });

  it("reads the Italian forms, including the ones below an hour", () => {
    const it = (text: string) => {
      const parse = parseSchedulingCommand(text, { now: NOW, lang: "it" });
      return parse.status === "resolved" && parse.intent.kind === "timer"
        ? parse.intent.durationSeconds
        : "not-a-timer";
    };
    expect(it("Metti un timer di mezz'ora")).toBe(30 * 60);
    expect(it("Metti un timer di mezzo minuto")).toBe(30);
    expect(it("Metti un timer di un quarto d'ora")).toBe(15 * 60);
  });

  it("does not read a clock idiom as a fraction of a unit", () => {
    // "half past seven" and "quarter to eight" share the opening word and are
    // clock readings; the unit test above is what keeps them apart.
    expect(alarm("Set an alarm for half past seven")).toBe("19:30");
    expect(alarm("Set an alarm for quarter to eight")).toBe("19:45");
  });
});

describe("a whole number plus a fraction is both of them", () => {
  // WAS: 30 seconds for "two and a half minutes". The fraction idiom was the
  // only thing in the phrase the scanner could read: "two" was followed by
  // "and" rather than a unit so it was dropped, and "half minutes" was then
  // read on its own. Every combination below was wrong in the same direction —
  // SHORTER than asked, with no question asked.
  it('reads "two and a half minutes" as a hundred and fifty seconds', () => {
    expect(timer("Set a timer for two and a half minutes")).toBe(150);
  });

  it('reads "two and a half hours" as two and a half hours, not fifteen minutes', () => {
    expect(timer("Set a timer for two and a half hours")).toBe(9000);
  });

  it("reads the same shape with a digit", () => {
    expect(timer("Set a timer for 2 and a half minutes")).toBe(150);
  });

  it('reads "two and a quarter hours"', () => {
    expect(timer("Set a timer for two and a quarter hours")).toBe(8100);
  });

  it('reads "five and a half seconds"', () => {
    // WAS: half a second — an eleven-fold undershoot.
    expect(timer("Set a timer for five and a half seconds")).toBe(5.5);
  });

  it("reads the fraction spoken after the unit, for units that are not hours", () => {
    // WAS: 60 seconds. The trailing "and a half" was hard-coded to hours.
    expect(timer("Set a timer for a minute and a half")).toBe(90);
    expect(timer("Set a timer for two minutes and a half")).toBe(150);
  });

  it('reads "an hour and a quarter"', () => {
    // WAS: one hour; the trailing idiom only knew the word "half".
    expect(timer("Set a timer for an hour and a quarter")).toBe(4500);
  });

  it("reads the Italian trailing forms below an hour", () => {
    const it = (text: string) => {
      const parse = parseSchedulingCommand(text, { now: NOW, lang: "it" });
      return parse.status === "resolved" && parse.intent.kind === "timer"
        ? parse.intent.durationSeconds
        : "not-a-timer";
    };
    // WAS: 120 seconds — "e mezzo" was gated on hours here too.
    expect(it("Metti un timer di due minuti e mezzo")).toBe(150);
    expect(it("Metti un timer di un'ora e un quarto")).toBe(4500);
    // Still an hour and a half, and still two separate quantities summed.
    expect(it("Metti un timer di un'ora e mezza")).toBe(5400);
    expect(it("Metti un timer di due ore e mezz'ora")).toBe(9000);
  });

  it("does not invent a duration when no unit follows the fraction", () => {
    // "two and a half" names no unit, and reading the fraction alone is what
    // produced the bug. The whole shape is abandoned, so the parser asks.
    const parse = parseSchedulingCommand("Set a timer for two and a half", { now: NOW, lang: "en" });
    expect(parse.status).toBe("ambiguous");
  });

  it("does not read an ordinary conjunction as a fraction", () => {
    // "and a break" shares the first two tokens of the idiom and is not one; the
    // remainder is the timer's label, exactly as before.
    expect(timer("Set a timer for 3 minutes and a break")).toBe(3 * 60);
  });

  it("does not eat a fraction that names its own unit", () => {
    // "and a half hour" is a SECOND quantity. Read as a fraction of the first it
    // would be thirty seconds instead of thirty minutes.
    expect(timer("Set a timer for 3 minutes and a half hour")).toBe(3 * 60 + 30 * 60);
  });

  it("counts a restated fractional duration once", () => {
    expect(timer("Set a timer for two and a half minutes, yes, two and a half minutes")).toBe(150);
  });

  it("measures a bare follow-up number in the fraction's finer unit", () => {
    // `unitSeconds` drops to the finer unit whenever a fraction was spoken, the
    // same rule "half an hour, warn me at ten" already relied on. Ten HOURS of
    // warning on a ninety-minute timer would be rejected, not merely wrong.
    const parse = parseSchedulingCommand("Set a timer for an hour and a half, warn me at ten", {
      now: NOW,
      lang: "en",
    });
    expect(parse.status).toBe("resolved");
    if (parse.status !== "resolved" || parse.intent.kind !== "timerWithWarning") {
      throw new Error("expected a timer with a warning");
    }
    expect(parse.intent.durationSeconds).toBe(90 * 60);
    expect(parse.intent.warningSeconds).toBe(10 * 60);
  });
});

describe("the minutes-to-the-hour idiom", () => {
  // WAS: 10:00 under the wake-up rule, or 22:00 under next-occurrence — the
  // generic reading took "ten" for the hour and "to seven" for nothing at all.
  it('reads "ten to seven" as ten minutes before seven', () => {
    // 06:50 has passed at the reference instant, so LODNARB's rule 6 takes the next
    // occurrence of the same clock reading. The MINUTES are the thing under test.
    expect(alarm("Set an alarm for ten to seven")).toBe("18:50");
  });

  it("settles it as morning under wake-up phrasing, like any other bare hour", () => {
    expect(alarm("Wake me at ten to seven")).toBe("06:50");
  });

  it('reads "twenty past six"', () => {
    expect(alarm("Wake me at twenty past six")).toBe("06:20");
  });

  it("reads the idiom with the unit spoken", () => {
    expect(alarm("Wake me at ten minutes to seven")).toBe("06:50");
  });

  it("reads it with digits", () => {
    expect(alarm("Wake me at 10 to 7")).toBe("06:50");
  });

  it("honours an explicit meridiem", () => {
    expect(alarm("Set an alarm for ten to seven pm")).toBe("18:50");
  });

  it("does not read an unanchored range as a time", () => {
    // "from ten to seven" is two times, not one. The idiom needs the same
    // anchoring preposition the generic reading does, which excludes it.
    const parse = parseSchedulingCommand("The shop is open from ten to seven, set an alarm", {
      now: NOW,
      lang: "en",
    });
    expect(parse.status === "resolved" && parse.intent.kind === "alarm" && parse.intent.time).not.toBe(
      "18:50",
    );
  });

  it("does not read a duration range as a time", () => {
    // "five to ten minutes" is a duration the user has not pinned down. The hour
    // may not be followed by a unit, which is what keeps this out.
    expect(timer("Set a timer for five to ten minutes")).toBe(10 * 60);
  });

  it('leaves "remind me at 10 to call mum" alone', () => {
    const parse = parseSchedulingCommand("Remind me at 10 to call mum", { now: NOW, lang: "en" });
    expect(parse.status).toBe("resolved");
    if (parse.status !== "resolved" || parse.intent.kind !== "reminder") throw new Error("expected a reminder");
    expect(parse.intent.dateTime.getHours()).toBe(22);
    expect(parse.intent.dateTime.getMinutes()).toBe(0);
    expect(parse.intent.text).toBe("call mum");
  });
});

describe("a restated duration is one duration", () => {
  // WAS: 12 minutes. Every quantity in the utterance was summed, so a speaker
  // confirming their own number doubled it.
  it('reads "6 minutes, yes, 6 minutes" as six minutes', () => {
    expect(timer("Set a timer for 6 minutes, yes, 6 minutes")).toBe(6 * 60);
  });

  it("reads a restatement separated by a word the normalizer keeps", () => {
    // "said" is not a filler and not a correction marker, so the normalizer leaves
    // it in place and the restatement rule in `scanDuration` is what catches this.
    expect(timer("Set a timer for 6 minutes, I said 6 minutes")).toBe(6 * 60);
  });

  it("still sums a compound duration", () => {
    expect(timer("Set a timer for one hour and thirty minutes")).toBe(90 * 60);
    expect(timer("Set a timer for 1 minute 30 seconds")).toBe(90);
  });

  it("still sums two different quantities", () => {
    // Two different numbers are two quantities, not a restatement of one.
    expect(timer("Set a timer for 5 minutes and 10 minutes")).toBe(15 * 60);
  });

  it("still lets a correction supersede rather than add", () => {
    expect(timer("Set a timer for 30 minutes, no wait, 45 minutes")).toBe(45 * 60);
  });
});

describe("the grounding screen agrees with what the parser can read", () => {
  // The prompt builder's time-context gate, the dispatcher's guard and the
  // router's grounding screen all share `hasTemporalEvidence`. A phrase the parser
  // resolves and the screen calls untemporal is a routed call refused for want of
  // evidence that is plainly in the sentence.
  it.each([
    "Set a timer for half a minute",
    "Set a timer for a quarter of a minute",
    "Set an alarm for ten to seven",
    "Wake me at twenty past six",
    "Set a timer for 1.5 hours",
  ])("sees the temporal expression in %p", (text) => {
    expect(hasTemporalEvidence(text, "en")).toBe(true);
  });

  it.each(["Metti un timer di mezzo minuto"])("sees the temporal expression in %p", (text) => {
    expect(hasTemporalEvidence(text, "it")).toBe(true);
  });

  it("still sees nothing temporal in a sentence that has nothing", () => {
    expect(hasTemporalEvidence("Sort me out.", "en")).toBe(false);
    expect(hasTemporalEvidence("Monday is a terrible name for a cat.", "en")).toBe(true);
  });
});

describe("an anchored hour is temporal evidence, spelled or in digits", () => {
  // BUG #29, and the half of it the bug report missed. The screen's only
  // anchored-hour rule was `(?:before|after|at|by|until|till)\s+\d`: no
  // spelled-out numerals at all, and not the two anchors `scanClock` actually
  // uses most — `for` and `around`. So the commonest alarm sentence in English
  // resolved in the parser and was refused by the screen, in BOTH spellings.
  const resolves = (text: string, lang: "en" | "it" = "en") => {
    const parse = parseSchedulingCommand(text, { now: NOW, lang });
    return parse.status === "resolved";
  };

  it.each([
    "Wake me at seven",
    "Set an alarm for seven",
    "Set an alarm for seven thirty",
    "Set an alarm for eleven forty five",
    "Remind me at six to feed the cat",
    // The digit forms, which were refused for want of the `for` anchor.
    "Set an alarm for 7",
    "Set an alarm for 7 30",
  ])("sees the hour in %p, and the parser reads it too", (text) => {
    expect(hasTemporalEvidence(text, "en")).toBe(true);
    expect(resolves(text)).toBe(true);
  });

  it.each([
    "Metti la sveglia alle sette",
    "Svegliami alle otto e mezza",
  ])("sees the Italian hour in %p", (text) => {
    expect(hasTemporalEvidence(text, "it")).toBe(true);
    expect(resolves(text, "it")).toBe(true);
  });

  it("needs the anchor — a bare number word is not a clock", () => {
    expect(hasTemporalEvidence("I have seven cats", "en")).toBe(false);
    expect(hasTemporalEvidence("Ho sette gatti", "it")).toBe(false);
    expect(hasTemporalEvidence("Sort me out.", "en")).toBe(false);
  });

  it("is generous where the anchor is, and that is recorded rather than hidden", () => {
    // `for <number>` also spells a headcount. These read as temporal now, which
    // is the accepted cost of the anchor: the predicate decides whether the user
    // said anything temporal, not what they meant, and `scanClock` reads the
    // same words the same way. A value admitted on this evidence still has to
    // survive `lib/router/temporal.ts` re-deriving it from the same sentence.
    expect(hasTemporalEvidence("Book a table for two", "en")).toBe(true);
    expect(hasTemporalEvidence("It only matters at one point", "en")).toBe(true);
  });
});

describe("the conversions the corpus pins are unchanged", () => {
  // `vesta-router/data/README.md` declares this set closed and complete. None of
  // the fixes above may move one of them; if one did, the frozen corpus would need
  // re-freezing and every baseline taken against it would be void.
  it.each([
    ["Set a timer for 20 minutes.", 20 * 60],
    ["Set a timer for 30 seconds.", 30],
    ["Set a timer for 90 seconds.", 90],
    ["Set a timer for two hours.", 2 * 3600],
    ["Set a timer for half an hour.", 30 * 60],
    ["Set a timer for 1 minute 30 seconds.", 90],
  ])("reads %p as %p seconds", (text, seconds) => {
    expect(timer(text as string)).toBe(seconds);
  });
});
