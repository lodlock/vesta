// Dictated clock forms from the 1212 incident (BUGS #110-#112), through the real parser and
// its own answer reader. `now` is the incident's: 2026-12-06 18:17.

import {
  answerClarification,
  clarificationToHold,
  parseSchedulingCommand,
  type ScheduleParse,
} from "../parse";
import { clarificationFor } from "../intent-to-tool";
import type { Language } from "../../orchestrator/types";

const NOW = new Date(2026, 11, 6, 18, 17, 0);
const opts = (lang: Language = "en") => ({ now: NOW, lang });
const parse = (text: string, lang: Language = "en") => parseSchedulingCommand(text, opts(lang));

function alarm(p: ScheduleParse): { time: string; label?: string } | string {
  if (p.status === "resolved" && p.intent.kind === "alarm") {
    return p.intent.label ? { time: p.intent.time, label: p.intent.label } : { time: p.intent.time };
  }
  return p.status === "ambiguous" ? `ambiguous:${p.reason}` : p.status;
}

describe("initial requests", () => {
  it.each([
    ["Set an alarm for 7:01 PM", "19:01"],
    ["Set an alarm for 7:01 p.m.", "19:01"],
    ["Set an alarm for 701 p.m.", "19:01"],
    ["Set an alarm for 701pm", "19:01"],
    ["Set an alarm for 1230 a.m.", "00:30"],
    ["Set an alarm for 1230 p.m.", "12:30"],
    ["Set an alarm at 1901", "19:01"],
    ["Set an alarm for seven oh one PM", "19:01"],
    ["Set an alarm for seven o one p.m.", "19:01"],
    ["Set an alarm for 7 oh 1 pm", "19:01"],
    ["Set an alarm for nineteen oh five", "19:05"],
    ["Set an alarm for 7 o'clock PM", "19:00"],
    ["Set an alarm for seven o'clock pm", "19:00"],
  ])("%s → %s, with no label", (text, time) => {
    expect(alarm(parse(text))).toEqual({ time });
  });

  // The wrong action the 1212 investigation found: 19:00 labelled "oh one" for a 19:01 request.
  it("never sets 19:00 labelled 'oh one' for seven oh one PM", () => {
    const r = alarm(parse("set an alarm for seven oh one PM"));
    expect(r).toEqual({ time: "19:01" });
    expect(JSON.stringify(r)).not.toMatch(/oh one|19:00/);
  });

  it("a genuine AM/PM ambiguity still asks which, naming the hour", () => {
    // The parser's rules settle "7:01" by the next occurrence on an unnamed day; on a named
    // future day both readings are plausible, and it asks.
    const p = parse("Set an alarm for Friday at 701");
    expect(alarm(p)).toBe("ambiguous:ambiguous-meridiem");
    const p2 = parse("Set an alarm for Friday at seven oh one");
    expect(alarm(p2)).toBe("ambiguous:ambiguous-meridiem");
    expect(clarificationFor("ambiguous-meridiem", "en", { hour12: 7 })).toBe("Do you mean 7 AM or 7 PM?");
  });

  it("'seven o'clock' with no am/pm is the meridiem question, not a guess", () => {
    expect(alarm(parse("Set an alarm for Friday at seven o'clock"))).toBe("ambiguous:ambiguous-meridiem");
  });

  it.each([
    ["Set an alarm for 1901", "1901"],
    ["Set an alarm for 1375 pm", "1375 pm"],
    ["Set an alarm for 19:01 pm", "19:01 pm"],
    ["Set an alarm for 19 p.m.", "19 p.m."],
    ["Set an alarm for 7:01 PM 7", "7"],
    ["Set an alarm for 7:01 PM 7 o'clock", "7 o clock"],
  ])("malformed: %s asks unreadable-time about “%s”, never missing-time", (text, heard) => {
    const p = parse(text);
    expect(p).toMatchObject({ status: "ambiguous", reason: "unreadable-time", family: "alarm", detail: { heard } });
    expect(clarificationFor("unreadable-time", "en", (p as { detail?: object }).detail)).toContain(`“${heard}”`);
  });

  it("an alarm with no time at all is still missing-time", () => {
    expect(alarm(parse("Set an alarm"))).toBe("ambiguous:missing-time");
  });

  it("valid labels survive", () => {
    expect(alarm(parse("Set an alarm for 701 p.m. called medicine"))).toEqual({ time: "19:01", label: "medicine" });
    expect(alarm(parse("Set an alarm for seven oh one pm called gym"))).toEqual({ time: "19:01", label: "gym" });
  });

  it("does not turn durations, years or counts into clocks", () => {
    // A duration is still a duration.
    expect(parse("set a timer for 1500 minutes")).toMatchObject({ status: "ambiguous", reason: "out-of-range" });
    expect(parse("set a timer for 15 minutes")).toMatchObject({ status: "resolved", intent: { kind: "timer", durationSeconds: 900 } });
    // "for 2026" is not read as 20:26; it is asked about.
    expect(alarm(parse("set an alarm for 2026"))).toBe("ambiguous:unreadable-time");
    // Not a scheduling request at all.
    expect(parse("I have 701 problems")).toEqual({ status: "none" });
  });

  it("Italian: dictation's 19:01 resolves, and an anchored compact reading is read", () => {
    expect(alarm(parse("imposta una sveglia alle 19:01", "it"))).toEqual({ time: "19:01" });
    expect(alarm(parse("imposta una sveglia alle 1901", "it"))).toEqual({ time: "19:01" });
  });
});

describe("follow-up answers through the parser's own answer reader", () => {
  const ask = (text: string) => {
    const p = parse(text);
    const hold = clarificationToHold(text, p, "en");
    expect(hold).not.toBeNull();
    return hold!;
  };
  const answer = (hold: ReturnType<typeof ask>, reply: string) => {
    const r = answerClarification(hold, reply, opts());
    return r ? alarm(r.parse) : null;
  };

  it.each([
    ["7:01 PM", "19:01"],
    ["701 p.m.", "19:01"],
    ["1230 a.m.", "00:30"],
    ["1901", "19:01"],
    ["seven oh one PM", "19:01"],
    ["7 o'clock pm", "19:00"],
  ])("'set an alarm' + %s → %s", (reply, time) => {
    expect(answer(ask("Set an alarm"), reply)).toEqual({ time });
  });

  it("'set an alarm' + '7 o'clock' is read as a time (the incident's second reply)", () => {
    // 18:17 now: the next 7 o'clock is 19:00, by the parser's ordinary next-occurrence rule.
    expect(answer(ask("Set an alarm"), "7 o'clock")).toEqual({ time: "19:00" });
    // On a named future day the same reply is the meridiem question, not the same question again.
    expect(answer(ask("Set an alarm for Friday"), "7 o'clock")).toBe("ambiguous:ambiguous-meridiem");
  });

  it("an unreadable request is completed without the unreadable words", () => {
    const hold = ask("Set an alarm for 1901 called gym");
    expect(hold.reason).toBe("unreadable-time");
    expect(hold.resume).not.toMatch(/1901/);
    expect(answer(hold, "7:01 PM")).toEqual({ time: "19:01", label: "gym" });
  });

  it("the meridiem question is answered by 'PM'", () => {
    expect(answer(ask("Set an alarm for Friday at 701"), "PM")).toEqual({ time: "19:01" });
  });

  it("a malformed reply is not an answer", () => {
    const hold = ask("Set an alarm");
    expect(answerClarification(hold, "1375 pm", opts())?.parse.status ?? "not an answer").not.toBe("resolved");
    expect(answerClarification(hold, "what?", opts())).toBeNull();
    expect(answerClarification(hold, "never mind", opts())).toBeNull();
  });
});

describe("grounding agrees with the parser (D-A4, ROUTER_ADMISSION_POLICY_VERSION 2)", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { hasTemporalEvidence } = require("../grounding") as typeof import("../grounding");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ROUTER_ADMISSION_POLICY_VERSION } = require("../../guards/admission-policy") as typeof import("../../guards/admission-policy");

  it.each(["Set an alarm 701 p.m.", "wake me 1230am", "alarm seven oh one", "alarm 7 o 1 pm", "at 1901"])(
    "%s carries temporal evidence",
    (text) => {
      expect(hasTemporalEvidence(text, "en")).toBe(true);
    },
  );

  it.each(["I have 701 problems", "room 1230 is free", "oh no", "she said oh one more thing"])(
    "%s still does not",
    (text) => {
      expect(hasTemporalEvidence(text, "en")).toBe(false);
    },
  );

  it("the widened evidence is recorded as admission policy 2", () => {
    expect(ROUTER_ADMISSION_POLICY_VERSION).toBe(2);
  });
});
