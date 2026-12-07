// The parser's own clarification, and what may answer it.
//
// A reply completes a pending scheduling request only when it is nothing but a
// value for the slot that was asked about, as the parser's scanners read it —
// never because a temporal-looking token appears somewhere in it.

import {
  answerClarification,
  clarificationToHold,
  familyOfParse,
  parseSchedulingCommand,
  withholdsRequest,
  type SchedulingClarification,
} from "../parse";
import { schedulingAuthorityFrom } from "../authority";
import {
  forgetClarification,
  holdClarification,
  peekClarification,
  resetPendingClarifications,
  takeClarification,
} from "../../orchestrator/pending-clarification";

const now = new Date(2026, 9, 21, 9, 53, 0);
const en = { now, lang: "en" as const };
const it_ = { now, lang: "it" as const };

const held = (text: string, opts: { now: Date; lang: "en" | "it" } = en) =>
  clarificationToHold(text, parseSchedulingCommand(text, opts), opts.lang);

const answer = (
  pending: SchedulingClarification,
  reply: string,
  opts: { now: Date; lang: "en" | "it" } = en,
) =>
  answerClarification(pending, reply, opts);

describe("clarificationToHold — only an affirmative request leaves a question to answer", () => {
  it("holds the parser's family and slot for a real request", () => {
    expect(held("Set an alarm.")).toEqual({ family: "alarm", reason: "missing-time", resume: "Set an alarm." });
    expect(held("Set a timer.")).toEqual({ family: "timer", reason: "missing-duration", resume: "Set a timer." });
    expect(held("Remind me to call Anna")).toMatchObject({ family: "reminder", reason: "missing-time" });
    expect(held("Imposta una sveglia", it_)).toMatchObject({ family: "alarm" });
  });

  it.each([
    "I don't want an alarm.",
    "Don't start a timer.",
    "I'm talking about an alarm, not asking you to set one.",
    "No alarm.",
    "Forget the alarm",
  ])("holds nothing for %j — the parser declines it (#77), and the hold refuses it anyway", (utterance) => {
    expect(parseSchedulingCommand(utterance, en).status).toBe("none");
    expect(held(utterance)).toBeNull();
    // The hold's own screen, independent of the parser's order: even an
    // ambiguity built for this utterance is not held.
    expect(
      clarificationToHold(
        utterance,
        { status: "ambiguous", reason: "missing-time", normalized: "", family: "alarm" },
        "en",
      ),
    ).toBeNull();
  });

  it("holds nothing for a compound request — there is no single slot", () => {
    expect(held("Set a timer and an alarm")).toBeNull();
  });

  it("holds nothing for a resolved request or a non-request", () => {
    expect(held("Set an alarm for 7am")).toBeNull();
    expect(held("Why did you try to set an alarm now?")).toBeNull();
  });
});

describe("answerClarification — answers", () => {
  const alarm = held("Set an alarm.")!;
  const timer = held("Set a timer.")!;

  it.each([
    ["7am", "07:00"],
    ["At 7.", "19:00"], // next occurrence: it is 09:53, so 7 o'clock is this evening
    ["7:30 tomorrow morning", "07:30"],
  ])("alarm time %j", (reply, time) => {
    const a = answer(alarm, reply);
    expect(a?.parse).toMatchObject({ status: "resolved", intent: { kind: "alarm", time } });
  });

  it.each(["10 minutes.", "for 10 minutes", "ten minutes please"])("timer duration %j", (reply) => {
    expect(answer(timer, reply)?.parse).toMatchObject({ status: "resolved", intent: { kind: "timer", durationSeconds: 600 } });
  });

  it("a reminder's time, its offset, and its subject", () => {
    const when = held("Remind me to call Anna")!;
    expect(answer(when, "at 5pm")?.parse).toMatchObject({ intent: { kind: "reminder", text: "call anna" } });
    expect(answer(when, "in 10 minutes")?.parse).toMatchObject({ intent: { kind: "reminder" } });
    const what = held("Remind me at 5pm")!;
    expect(answer(what, "call Anna")?.parse).toMatchObject({ intent: { kind: "reminder", text: "call anna" } });
  });

  it("a warning answer", () => {
    const warn = held("Set a 10 minute timer and warn me")!;
    expect(answer(warn, "5 minutes before")?.parse).toMatchObject({
      intent: { kind: "timerWithWarning", durationSeconds: 600, warningSeconds: 300 },
    });
  });

  it("Italian", () => {
    const sveglia = held("Imposta una sveglia", it_)!;
    expect(answer(sveglia, "alle 7", it_)?.parse).toMatchObject({ intent: { kind: "alarm", time: "07:00" } });
    expect(answer(sveglia, "7", it_)?.parse).toMatchObject({ intent: { kind: "alarm", time: "07:00" } });
    expect(answer(held("Imposta un timer", it_)!, "10 minuti", it_)?.parse).toMatchObject({ intent: { kind: "timer" } });
  });
});

// BUGS #119 (owner decision E-1): a reply phrased as a correction is an answer when its last
// segment is nothing but the asked value. Formerly listed below as a non-answer.
describe("answerClarification — correction-shaped answers", () => {
  const alarm = held("Set an alarm.")!;
  it.each(["make it 7 pm instead", "Actually, make it 7 PM", "actually 7 pm", "I mean 7 pm", "7 pm instead"])("%s", (reply) => {
    expect(answer(alarm, reply)?.parse).toMatchObject({ status: "resolved", intent: { kind: "alarm", time: "19:00" } });
  });
  it("a bare corrected hour still goes through the meridiem rules", () => {
    expect(answer(alarm, "make it 7 instead")).not.toBeNull();
  });
  it.each(["actually, the meeting moved", "make it louder", "actually never mind 7 pm"])("not an answer: %s", (reply) => {
    expect(answer(alarm, reply)).toBeNull();
  });
});

describe("answerClarification — not answers", () => {
  const alarm = held("Set an alarm.")!;

  it.each([
    "now",
    "from now on I'm not using you for alarms",
    "I don't want an alarm now",
    "why did you ask me what time?",
    "does 7am work for alarms?",
    "my alarm clock says 7am",
    "forget the alarm",
    "cancel that",
    "actually never mind",
    "Try it now.",
    "yes, now",
    "",
  ])("%j", (reply) => {
    expect(answer(alarm, reply)).toBeNull();
  });

  it("a duration slot takes only a duration", () => {
    const timer = held("Set a timer.")!;
    expect(answer(timer, "now")).toBeNull();
    expect(answer(timer, "10 minutes from my house")).toBeNull();
    expect(answer(timer, "7am")).toBeNull();
  });

  it("a reminder subject must say something, and not ask", () => {
    const what = held("Remind me at 5pm")!;
    expect(answer(what, "why?")).toBeNull();
    expect(answer(what, "please")).toBeNull();
  });
});

describe("the parse a continuation stands on", () => {
  it("familyOfParse names one family per status", () => {
    expect(familyOfParse(parseSchedulingCommand("Set a timer for 10 minutes", en))).toBe("timer");
    expect(familyOfParse(parseSchedulingCommand("Set an alarm.", en))).toBe("alarm");
    expect(familyOfParse(parseSchedulingCommand("Add lunch with Marco to my calendar", en))).toBe("calendar");
    expect(familyOfParse(parseSchedulingCommand("Why did you try to set an alarm?", en))).toBeNull();
  });

  it("only a deliberate hand-off to the model is authority, never a declined request", () => {
    expect(schedulingAuthorityFrom(parseSchedulingCommand("Add lunch with Marco to my calendar", en), "new-request"))
      .toMatchObject({ family: "calendar", basis: "new-request" });
    for (const t of ["Don't put lunch with Marco on my calendar", "Why did you try to set an alarm?", "Text Noemi that I set an alarm for 6", "Set an alarm on my wife's phone for 6", "now", "Set an alarm."]) {
      expect(schedulingAuthorityFrom(parseSchedulingCommand(t, en), "new-request")).toBeNull();
    }
  });

  it("withholdsRequest reads negations and withdrawals, in both languages", () => {
    expect(withholdsRequest("Don't start a timer", "en")).toBe(true);
    expect(withholdsRequest("Non impostare la sveglia", "it")).toBe(true);
    expect(withholdsRequest("Set an alarm", "en")).toBe(false);
  });
});

describe("pending-clarification store", () => {
  beforeEach(() => resetPendingClarifications());
  const c = held("Set an alarm.")!;

  it("is keyed by conversation and taken once", () => {
    holdClarification("A", c, "m1");
    expect(peekClarification("B")).toBeNull();
    expect(takeClarification("B")).toBeNull();
    expect(takeClarification("A")).toMatchObject({ conversationId: "A", userMessageId: "m1", family: "alarm" });
    expect(takeClarification("A")).toBeNull();
  });

  it("holds nothing without a conversation id, and forgets a deleted one", () => {
    holdClarification("", c, null);
    expect(takeClarification("")).toBeNull();
    holdClarification("A", c, null);
    forgetClarification("A");
    expect(peekClarification("A")).toBeNull();
  });
});
