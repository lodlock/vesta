// docs/BUGS.md #77: "Don't start a timer for 10 minutes" started a timer.
//
// The parser now DECLINES a request whose own words negate or withdraw it, and
// only those: a negation inside the item's content, a value correction, a
// clause about something else and the reminding idiom are all left alone. The
// over-broad version of this rule — any negation word anywhere — would have
// broken "Remind me to cancel the gym at 6pm" and "for 7, not 8", so both
// directions are locked here.

import {
  clarificationToHold,
  parseSchedulingCommand,
  withholdsRequest,
} from "../parse";
import { schedulingAuthorityFrom } from "../authority";

const now = new Date(2026, 9, 21, 9, 53, 0);
const parse = (text: string, lang: "en" | "it" = "en") =>
  parseSchedulingCommand(text, { now, lang });

describe("MUST NOT SCHEDULE — a withheld request is declined", () => {
  it.each([
    "Don't start a timer for 10 minutes.",
    "Do not set an alarm for 7.",
    "Never remind me about this.",
    "I don't want an alarm at 7.",
    "Don't create an event tomorrow.",
    "Please don't set a timer.",
    "I'm not asking you to set an alarm.",
    "I'm talking about an alarm, not asking you to set one.",
    "Forget the alarm",
    "Cancel my alarm",
    "Stop the timer",
    "No alarm tomorrow",
    "Don't wake me before 7",
  ])("%j", (text) => {
    expect(withholdsRequest(text, "en")).toBe(true);
    const p = parse(text);
    expect(p).toEqual({ status: "none" });
    // Declined, never deferred: no authority for a model's call either.
    expect(schedulingAuthorityFrom(p, "new-request")).toBeNull();
  });

  it.each([
    "Non impostare la sveglia alle 7",
    "Non voglio una sveglia",
    "Niente sveglia domani",
    "Non mi serve un timer",
  ])("Italian %j", (text) => {
    expect(withholdsRequest(text, "it")).toBe(true);
    expect(parse(text, "it")).toEqual({ status: "none" });
  });

  it("a question stays declined as a question (not a negation)", () => {
    expect(withholdsRequest("Why did you set an alarm?", "en")).toBe(false);
    expect(parse("Why did you set an alarm?")).toEqual({ status: "none" });
  });
});

describe("MUST NOT CREATE PENDING CLARIFICATION", () => {
  it.each([
    "Don't set an alarm.",
    "I don't want a timer.",
    "Do not remind me.",
    "I'm not asking you to schedule anything.",
    "Please don't set a timer.",
  ])("%j asks nothing and holds nothing", (text) => {
    const p = parse(text);
    expect(p.status).toBe("none");
    expect(clarificationToHold(text, p, "en")).toBeNull();
  });
});

describe("negation words that do NOT withhold the request", () => {
  it.each([
    // The item's own content.
    ["Remind me to cancel the gym at 6pm", "reminder"],
    ["Remind me to stop by the bakery at 5pm", "reminder"],
    ["Remind me to delete the old photos tomorrow at 9am", "reminder"],
    ["Remind me to remove the laundry in 40 minutes", "reminder"],
    ["Remind me not to forget my keys at 7pm", "reminder"],
    ["Remind me tomorrow at 9am not to skip breakfast", "reminder"],
    // Value corrections.
    ["Set a timer for 10 minutes, no wait, 15", "timer"],
    ["Remind me to call Anna at 5pm, no, 6pm", "reminder"],
    ["Set an alarm for 7, not 8", "alarm"],
    ["Wake me at 7 no 7:30", "alarm"],
    // A clause about something else, and "no" opening a request.
    ["Set a timer for 10 minutes so I don't burn the pasta", "timer"],
    ["Set an alarm for 7, I don't want to be late", "alarm"],
    ["I don't think I'll be late, set an alarm for 7", "alarm"],
    ["No, set an alarm for 7", "alarm"],
    ["Set a timer for 10 minutes and don't let me forget the oven", "timer"],
  ])("%j still resolves", (text, kind) => {
    expect(withholdsRequest(text, "en")).toBe(false);
    const p = parse(text);
    expect(p.status).toBe("resolved");
    if (p.status === "resolved") expect(p.intent.kind).toBe(kind);
  });

  it.each([
    ["Ricordami di non dimenticare le chiavi alle 7", "reminder"],
    ["Imposta una sveglia alle 7, no, alle 8", "alarm"],
    ["Imposta un timer di 10 minuti, non voglio bruciare la pasta", "timer"],
  ])("Italian %j still resolves", (text, kind) => {
    expect(withholdsRequest(text, "it")).toBe(false);
    const p = parse(text, "it");
    expect(p.status).toBe("resolved");
    if (p.status === "resolved") expect(p.intent.kind).toBe(kind);
  });
});

describe("the reminding idiom keeps its existing treatment", () => {
  it("'Don't forget to remind me at 7.' — not withheld; the parser asks what about, as before", () => {
    expect(withholdsRequest("Don't forget to remind me at 7.", "en")).toBe(false);
    const p = parse("Don't forget to remind me at 7.");
    expect(p).toMatchObject({ status: "ambiguous", reason: "missing-subject", family: "reminder" });
    expect(clarificationToHold("Don't forget to remind me at 7.", p, "en")).not.toBeNull();
  });

  it("'Don't let me forget to call Anna tomorrow.' — not withheld; no trigger, so the model's, as before", () => {
    expect(withholdsRequest("Don't let me forget to call Anna tomorrow.", "en")).toBe(false);
    expect(parse("Don't let me forget to call Anna tomorrow.")).toEqual({ status: "none" });
  });

  it("'Make sure I don't forget my appointment at 3.' — not withheld; an event at 3, as before", () => {
    expect(withholdsRequest("Make sure I don't forget my appointment at 3.", "en")).toBe(false);
    expect(parse("Make sure I don't forget my appointment at 3.")).toMatchObject({
      status: "resolved",
      intent: { kind: "calendarEvent" },
    });
  });

  it("Italian 'Non dimenticare di ricordarmi alle 7' — not withheld", () => {
    expect(withholdsRequest("Non dimenticare di ricordarmi alle 7", "it")).toBe(false);
  });
});
