// docs/BUGS.md #78 and #83, the two reminder-subject defects.
//
// #78: "Remind me not to forget my keys at 7pm" scheduled a
// reminder whose text was "forget my keys" — the opposite of what was asked.
//
// The subject started after the "to" marker, so a negator directly in front of
// it was consumed with the frame. The repair keeps exactly that negator as the
// subject's first word and nothing else: a later "not", a "to not" already
// inside the subject, and a negation of the REQUEST itself are all unchanged.

import { parseSchedulingCommand, withholdsRequest } from "../parse";

const now = new Date(2026, 9, 21, 9, 53, 0);
const parse = (text: string, lang: "en" | "it" = "en") =>
  parseSchedulingCommand(text, { now, lang });

/** The reminder a resolved parse produced, or a failure naming what came back. */
function reminder(text: string, lang: "en" | "it" = "en") {
  const p = parse(text, lang);
  if (p.status !== "resolved" || p.intent.kind !== "reminder") {
    throw new Error(`expected a resolved reminder for ${JSON.stringify(text)}, got ${JSON.stringify(p)}`);
  }
  return p.intent;
}

const hhmm = (d: Date) => `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;

describe("MUST PRESERVE THE NEGATOR — it is the reminder's content", () => {
  it.each([
    ["Remind me not to forget my keys at 7pm", "not forget my keys", "19:00"],
    ["Remind me at 7pm not to forget my keys", "not forget my keys", "19:00"],
    ["Remind me, not to forget my keys, at 7pm", "not forget my keys", "19:00"],
    ["Remind me tomorrow at 9am not to skip breakfast", "not skip breakfast", "9:00"],
    ["Remind me in 10 minutes not to forget my keys", "not forget my keys", "10:03"],
  ])("%j → %j at %s", (text, subject, time) => {
    expect(withholdsRequest(text, "en")).toBe(false);
    const r = reminder(text);
    expect(r.text).toBe(subject);
    expect(hhmm(r.dateTime)).toBe(time);
  });

  it("'never to' keeps 'never' — and the particle that ends the subject (#83)", () => {
    const r = reminder("Remind me never to leave the oven on at 9pm");
    expect(r.text).toBe("never leave the oven on");
    expect(hhmm(r.dateTime)).toBe("21:00");
  });

  it("a correction segment keeps its negator too", () => {
    const r = reminder("Remind me at 7 pm, no, 8 pm not to forget my keys");
    expect(r.text).toBe("not forget my keys");
    expect(hhmm(r.dateTime)).toBe("20:00");
    expect(reminder("Remind me not to forget my keys at 7, no, 8").text).toBe("not forget my keys");
  });
});

describe("MUST KEEP THE ORDINARY SUBJECT", () => {
  it.each([
    ["Remind me to call mum at 5pm", "call mum"],
    ["Remind me to cancel the gym at 6pm", "cancel the gym"],
    ["Remind me at 5pm to call mum", "call mum"],
    // "to not": the negator is already inside the subject — never duplicated.
    ["Remind me to not forget my keys at 7pm", "not forget my keys"],
    // A LATER "not to" is part of a compound subject, not its start.
    ["Remind me to call mum, not to text her at 5pm", "call mum not to text her"],
    ["Remind me to call mum and not to text her at 5pm", "call mum and not to text her"],
    // A negator is moved only from directly in front of the CHOSEN marker.
    ["Remind me not to text her and to call mum at 5pm", "not text her and to call mum"],
    ["I need you to remind me to call mum at 5pm", "call mum"],
    // A subject that comes BEFORE the trigger is still found.
    ["Thursday at 4pm I have to text Kenji, set a reminder.", "text kenji"],
  ])("%j → %j", (text, subject) => {
    expect(reminder(text).text).toBe(subject);
  });

  it("a negator in front of the REQUEST is never moved into the subject", () => {
    // The subject itself is the pre-existing reading (the first "to" in the
    // segment); what this pins is that the repair adds no "not" to it.
    expect(reminder("Not to bother you, but remind me to call mum at 5pm").text).toBe(
      "bother you but remind me to call mum",
    );
  });

  it("the bare-hour forms keep their subject and their next-occurrence time", () => {
    const five = reminder("Remind me to call mum at 5");
    expect(five.text).toBe("call mum");
    expect(hhmm(five.dateTime)).toBe("17:00");
    const seven = reminder("Remind me to not forget my keys at 7");
    expect(seven.text).toBe("not forget my keys");
    expect(hhmm(seven.dateTime)).toBe("19:00");
  });
});

describe("MUST WITHHOLD — a negation of the request itself", () => {
  it.each([
    "Don't remind me to call mum at 5",
    "Do not remind me to call mum at 5",
    "Never remind me to call mum at 5",
    "Don't remind me not to forget my keys at 7pm",
    // A negator in front of "to" that negates an ACTION VERB is still judged by
    // #77 exactly as before: the content bound did not move for it.
    "Remind me not to set an alarm at 7pm",
    "Remind me not to start a timer at 5pm",
  ])("%j → nothing", (text) => {
    expect(withholdsRequest(text, "en")).toBe(true);
    expect(parse(text)).toEqual({ status: "none" });
  });
});

describe("#77 value corrections and negation work are unchanged", () => {
  it("'Set an alarm for 7, not 8' is still an alarm at 7", () => {
    const p = parse("Set an alarm for 7, not 8");
    expect(p).toMatchObject({ status: "resolved", intent: { kind: "alarm", time: "19:00" } });
  });

  it("'10 minutes, no wait, 15' is still not a scheduling command", () => {
    expect(parse("10 minutes, no wait, 15")).toEqual({ status: "none" });
  });

  it("'I don't want a reminder' still withholds", () => {
    expect(withholdsRequest("I don't want a reminder", "en")).toBe(true);
    expect(parse("I don't want a reminder")).toEqual({ status: "none" });
  });
});

describe("Italian is unaffected — its negator follows the marker", () => {
  it.each([
    ["Ricordami di non dimenticare le chiavi alle 19", "non dimenticare le chiavi"],
    ["Ricordami alle 19 di non dimenticare le chiavi", "non dimenticare le chiavi"],
    ["Ricordami che non devo dimenticare le chiavi alle 19", "non devo dimenticare le chiavi"],
    ["Ricordami di chiamare la mamma alle 19", "chiamare la mamma"],
  ])("%j → %j", (text, subject) => {
    const r = reminder(text, "it");
    expect(r.text).toBe(subject);
    expect(hhmm(r.dateTime)).toBe("19:00");
  });

  it("'Non ricordarmi di chiamare la mamma alle 17' still withholds", () => {
    expect(withholdsRequest("Non ricordarmi di chiamare la mamma alle 17", "it")).toBe(true);
    expect(parse("Non ricordarmi di chiamare la mamma alle 17", "it")).toEqual({ status: "none" });
  });
});

// #83: the subject was cleaned with the timer/alarm LABEL stopword list from
// both ends, so a particle ending the user's phrase ("leave the oven ON") and a
// verb starting it ("PUT the kettle on") were trimmed as filler. The time
// expression now leaves with its own anchor, by the scanners' grammar, and only
// frame words are trimmed at each edge.
describe("#83 — the subject keeps its own particles and verbs", () => {
  it.each([
    ["Remind me to leave the oven on at 9pm", "leave the oven on", "21:00"],
    ["Remind me to turn the lights on at 8", "turn the lights on", "20:00"],
    ["Remind me to put the kettle on at 6", "put the kettle on", "18:00"],
    ["Remind me to turn it on at 5pm", "turn it on", "17:00"],
    ["Remind me to pick mum up at 8", "pick mum up", "20:00"],
    ["Remind me to log in at 8", "log in", "20:00"],
    ["Remind me to check in at 8", "check in", "20:00"],
    ["Remind me to set up the tent at 5pm", "set up the tent", "17:00"],
    // Never stopwords, so never damaged — locked so a widened list cannot start.
    ["Remind me to turn the lights off at 8", "turn the lights off", "20:00"],
    ["Remind me to take the bins out at 8", "take the bins out", "20:00"],
    ["Remind me to hand it over at 8", "hand it over", "20:00"],
    ["Remind me to take the pizza out in 10 minutes", "take the pizza out", "10:03"],
  ])("%j → %j at %s", (text, subject, time) => {
    const r = reminder(text);
    expect(r.text).toBe(subject);
    expect(hhmm(r.dateTime)).toBe(time);
  });

  it("'keep the TV on until 10' is still a question: 'until' anchors no clock reading", () => {
    expect(parse("Remind me to keep the TV on until 10")).toMatchObject({
      status: "ambiguous",
      reason: "missing-time",
      family: "reminder",
    });
  });

  it("a subject of nothing but frame words is still no subject", () => {
    expect(parse("Remind me to set a reminder at 5pm")).toMatchObject({
      status: "ambiguous",
      reason: "missing-subject",
    });
  });
});

describe("#83 — the time expression leaves no preposition behind", () => {
  it.each([
    ["Remind me to call mum at 5", "call mum"],
    ["Remind me to call mum at 5pm please", "call mum"],
    ["Remind me to call mum by 5pm", "call mum"],
    ["Remind me to call mum around 5pm", "call mum"],
    ["Remind me to call mum for 5pm", "call mum"],
    ["Remind me to call mum at half past 5", "call mum"],
    ["Remind me to call mum in 10 minutes", "call mum"],
    ["Remind me to call mum after 10 minutes", "call mum"],
    // The day word itself stays in the subject, as before; its "at" does not.
    ["Remind me to call mum at 5pm tomorrow", "call mum tomorrow"],
    ["Remind me to call mum tomorrow at 5pm", "call mum tomorrow"],
    ["Remind me to call mum on Friday at 5pm", "call mum on friday"],
    // A preposition that is NOT the time's anchor is content.
    ["Remind me to check on mum at 7", "check on mum"],
  ])("%j → %j", (text, subject) => {
    expect(reminder(text).text).toBe(subject);
  });

  it("a request with a day and no time still asks for the time", () => {
    expect(parse("Remind me to call mum on Friday")).toMatchObject({
      status: "ambiguous",
      reason: "missing-time",
    });
  });

  it.each([
    ["Ricordami di chiamare la mamma tra 10 minuti", "chiamare la mamma"],
    ["Ricordami di chiamare la mamma alle 19", "chiamare la mamma"],
    ["Ricordami di accendere il forno alle 19", "accendere il forno"],
    ["Ricordami di chiamare la mamma domani alle 19", "chiamare la mamma domani"],
  ])("Italian %j → %j", (text, subject) => {
    expect(reminder(text, "it").text).toBe(subject);
  });
});
