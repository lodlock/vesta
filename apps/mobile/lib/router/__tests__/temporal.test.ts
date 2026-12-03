// LODNARB's temporal rules, as the routing lane enforces them.
//
// THIS FILE IS THE EXECUTABLE FORM OF `docs/router-temporal-rules.md`
//
// Every rule the `vesta-router` side has to mirror is asserted here against the real
// `lib/scheduling/parse.ts`, so a change to LODNARB's semantics breaks a test rather
// than silently changing what a router model is graded against. When the document and
// this file disagree, this file is right and the document is the bug.
//
// WHY EVERY CONTEXT IS BUILT, NOT WRITTEN
//
// `captureRouterTemporalContext(new Date(...))` produces a context in the DEVICE's
// zone from an injected instant. LODNARB's scheduling resolves in local date fields
// against the OS timezone (`docs/ARCHITECTURE.md` §4.3), so a hard-coded
// `Europe/Rome` context would make every assertion below pass only on a machine set
// to Rome. Building it means these tests assert the RULES rather than a timezone.

import { screenRoutedTemporal, refusesDispatch } from "../temporal";
import { captureRouterTemporalContext } from "../temporal-context";
import type { RouterToolCall } from "../types";
import type { Language } from "../../orchestrator/types";

/** The context for a local wall-clock instant, in whatever zone this machine is in. */
function at(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
): ReturnType<typeof captureRouterTemporalContext> {
  return captureRouterTemporalContext(new Date(year, month - 1, day, hour, minute, 0));
}

function screen(
  tool: string,
  parameters: Record<string, unknown>,
  text: string,
  context: ReturnType<typeof captureRouterTemporalContext>,
  lang: Language = "en",
) {
  const call: RouterToolCall = { tool, parameters };
  return screenRoutedTemporal(call, text, context, lang);
}

// 2026-09-24 is a Thursday; 2026-09-25 is a Friday; 2026-10-01 is the next Thursday.
const THURSDAY_10 = at(2026, 9, 24, 10);
const FRIDAY_13 = at(2026, 9, 25, 13);
const FRIDAY_18 = at(2026, 9, 25, 18);
const FRIDAY_02 = at(2026, 9, 25, 2);

describe("rule 1 — a bare weekday never means today", () => {
  const TEXT = "Don't let me forget to call the vet Thursday at 3pm.";

  it("resolves Thursday asked on a Thursday to the NEXT Thursday", () => {
    // `dateForHit`: `(weekday - now.getDay() + 7) % 7 || 7`. The `|| 7` is the rule —
    // a same-day intent says "today", so a bare weekday name is always the coming one.
    // Whether 15:00 is still ahead of us today makes no difference.
    expect(
      screen("set_reminder", { text: "call the vet", datetime: "2026-10-01T15:00:00" }, TEXT, THURSDAY_10),
    ).toMatchObject({ state: "agreed" });
  });

  it("refuses today, even though 15:00 has not passed yet at 10:00", () => {
    const verdict = screen(
      "set_reminder",
      { text: "call the vet", datetime: "2026-09-24T15:00:00" },
      TEXT,
      THURSDAY_10,
    );
    expect(verdict).toMatchObject({ state: "disagreed", argument: "datetime" });
    expect(refusesDispatch(verdict)).toBe(true);
  });

  it("resolves a weekday later in the same week to that day", () => {
    // Friday asked on a Thursday is tomorrow — the `|| 7` only fires on a match.
    expect(
      screen(
        "set_reminder",
        { text: "call the vet", datetime: "2026-09-25T15:00:00" },
        "Don't let me forget to call the vet Friday at 3pm.",
        THURSDAY_10,
      ),
    ).toMatchObject({ state: "agreed" });
  });
});

describe("rule 2 — a time that has passed today rolls to tomorrow", () => {
  const TEXT = "Don't let me forget to call mum at 3pm.";

  it("rolls forward rather than asking", () => {
    // `nextOccurrence`: today's 15:00 is behind us at 18:00, so tomorrow's is the
    // next one. Silent and deterministic — the same (utterance, instant) pair always
    // gives the same answer. The deterministic path's confirmation names the day it
    // landed on; the routed path's message is a generic tool description, which is a
    // known gap recorded in docs/BUGS.md.
    expect(
      screen("set_reminder", { text: "call mum", datetime: "2026-09-26T15:00:00" }, TEXT, FRIDAY_18),
    ).toMatchObject({ state: "agreed" });
  });

  it("refuses a time already behind the reference instant", () => {
    expect(
      screen("set_reminder", { text: "call mum", datetime: "2026-09-25T15:00:00" }, TEXT, FRIDAY_18),
    ).toMatchObject({ state: "disagreed" });
  });

  it("keeps today when the time is still ahead", () => {
    expect(
      screen("set_reminder", { text: "call mum", datetime: "2026-09-25T15:00:00" }, TEXT, FRIDAY_13),
    ).toMatchObject({ state: "agreed" });
  });

  it("asks when the user named a day and that time on it has gone", () => {
    // `time-in-past`, the parser's own reason. Reachable only with a named day: with
    // no day the next-occurrence rule has already rolled it forward.
    const verdict = screen(
      "set_reminder",
      { text: "call mum", datetime: "2026-09-25T15:00:00" },
      "Don't let me forget to call mum today at 3pm.",
      FRIDAY_18,
    );
    expect(verdict).toMatchObject({ state: "clarify", reason: "time-in-past" });
  });
});

describe("rule 3 — a bare hour is settled by proximity, never by assuming AM", () => {
  it("reads a bare evening hour as the sooner reading", () => {
    // At 13:00, 19:00 is six hours away and 07:00 is eighteen. So "at 7" is 19:00.
    // There is NO implicit-AM rule in English.
    expect(screen("set_alarm", { time: "19:00" }, "I need an alarm for 7.", FRIDAY_13)).toMatchObject({
      state: "agreed",
    });
  });

  it("refuses the AM reading of the same words at the same instant", () => {
    const verdict = screen("set_alarm", { time: "07:00" }, "I need an alarm for 7.", FRIDAY_13);
    expect(verdict).toMatchObject({ state: "disagreed", argument: "time", resolved: "19:00" });
  });

  it("reads the same words as AM when that is the sooner reading", () => {
    // At 02:00, 07:00 is five hours away and 19:00 is seventeen. Same utterance,
    // different answer — which is exactly why a corpus case must carry its own
    // reference instant.
    expect(screen("set_alarm", { time: "07:00" }, "I need an alarm for 7.", FRIDAY_02)).toMatchObject({
      state: "agreed",
    });
  });

  it("takes a wake-up phrasing as morning whatever the clock says", () => {
    expect(
      screen("set_alarm", { time: "07:00" }, "Wake me at 7.", FRIDAY_13),
    ).toMatchObject({ state: "agreed" });
  });

  it("takes Italian `sveglia` as morning, because it is the verb as well as the noun", () => {
    // The asymmetry is deliberate and documented in `prefersMorning`: "metti la
    // sveglia alle sette" is 07:00 to any Italian speaker, while English needs an
    // explicit "wake me". A router must not carry the Italian rule into English.
    expect(
      screen("set_alarm", { time: "07:00" }, "metti la sveglia alle sette", FRIDAY_13, "it"),
    ).toMatchObject({ state: "agreed" });
    expect(
      screen("set_alarm", { time: "19:00" }, "metti la sveglia alle sette", FRIDAY_13, "it"),
    ).toMatchObject({ state: "disagreed" });
  });

  it("takes a part-of-day word over proximity", () => {
    expect(
      screen("set_alarm", { time: "21:00" }, "I need an alarm for nine tonight.", FRIDAY_13),
    ).toMatchObject({ state: "agreed" });
    expect(
      screen("set_alarm", { time: "04:00" }, "I need an alarm for four in the morning.", FRIDAY_13),
    ).toMatchObject({ state: "agreed" });
  });
});

describe("rule 4 — a named future day with a bare hour ASKS", () => {
  it("asks rather than guessing which half of tomorrow", () => {
    const verdict = screen(
      "set_alarm",
      { time: "04:00" },
      "I need an alarm tomorrow at four.",
      FRIDAY_13,
    );
    expect(verdict).toMatchObject({ state: "clarify", reason: "ambiguous-meridiem" });
    if (verdict.state === "clarify") expect(verdict.detail?.hour12).toBe(4);
  });

  it("asks for a weekday too, and does not prefer the model's reading", () => {
    // Both 04:00 and 16:00 are refused. An alarm that guesses wrong by twelve hours
    // is worse than one more exchange.
    for (const time of ["04:00", "16:00"]) {
      expect(
        screen("set_alarm", { time }, "I need an alarm on Friday at four.", THURSDAY_10),
      ).toMatchObject({ state: "clarify" });
    }
  });

  it("resolves as soon as anything disambiguates it", () => {
    expect(
      screen("set_alarm", { time: "16:00" }, "I need an alarm tomorrow at four pm.", FRIDAY_13),
    ).toMatchObject({ state: "agreed" });
  });

  it("asks about a bare twelve whatever else the sentence says", () => {
    const verdict = screen("set_alarm", { time: "12:00" }, "I need an alarm for twelve.", FRIDAY_13);
    expect(verdict).toMatchObject({ state: "clarify", reason: "ambiguous-meridiem" });
    if (verdict.state === "clarify") expect(verdict.detail?.hour12).toBe(12);
  });
});

describe("a bare hour placed outside today and tomorrow leaves rule 3's premise", () => {
  it("asks rather than refusing, because that is rule 4's situation", () => {
    // "at four" three days out: the proximity rule says nothing about a day it was
    // not reasoning about, and a future day with a bare hour is exactly what LODNARB
    // asks about. So it asks — it does not silently accept the model's half of the
    // day, and it does not report a disagreement it cannot actually establish.
    const verdict = screen(
      "set_reminder",
      { text: "call mum", datetime: "2026-09-28T16:00:00" },
      "Don't let me forget to call mum at four.",
      FRIDAY_13,
    );
    expect(verdict).toMatchObject({ state: "clarify", reason: "ambiguous-meridiem" });
  });

  it("still compares the clock inside the window", () => {
    expect(
      screen(
        "set_reminder",
        { text: "call mum", datetime: "2026-09-25T16:00:00" },
        "Don't let me forget to call mum at four.",
        FRIDAY_13,
      ),
    ).toMatchObject({ state: "agreed" });
    expect(
      screen(
        "set_reminder",
        { text: "call mum", datetime: "2026-09-26T04:00:00" },
        "Don't let me forget to call mum at four.",
        FRIDAY_13,
      ),
    ).toMatchObject({ state: "disagreed" });
  });
});

describe("LODNARB constrains what it can read, and nothing else", () => {
  const TEXT = "Book the dentist on the 14th at 10am.";

  it("leaves the date unconstrained when it cannot derive the day", () => {
    // LODNARB's day vocabulary is today / tomorrow / the seven weekday names. "the
    // 14th" is not in it, so the date is the router's to choose — and the clock,
    // which LODNARB CAN read, is still compared.
    expect(
      screen("create_event", { title: "dentist", start: "2026-10-14T10:00:00" }, TEXT, FRIDAY_13),
    ).toMatchObject({ state: "agreed" });
  });

  it("still refuses a wrong clock on a date it could not derive", () => {
    expect(
      screen("create_event", { title: "dentist", start: "2026-10-14T22:00:00" }, TEXT, FRIDAY_13),
    ).toMatchObject({ state: "disagreed", argument: "start" });
  });

  it("refuses a date beyond the sanity window", () => {
    const verdict = screen(
      "create_event",
      { title: "dentist", start: "2031-10-14T10:00:00" },
      TEXT,
      FRIDAY_13,
    );
    expect(verdict).toMatchObject({ state: "disagreed" });
    if (verdict.state === "disagreed") expect(verdict.note).toMatch(/400 days/);
  });

  it("refuses a date already behind the reference day", () => {
    expect(
      screen("create_event", { title: "dentist", start: "2020-10-14T10:00:00" }, TEXT, FRIDAY_13),
    ).toMatchObject({ state: "disagreed" });
  });
});

describe("durations", () => {
  it("catches a unit the router did not convert", () => {
    // The spike's finding 1, now caught in production rather than only by the eval
    // corpus: "two hours" answered as `minutes: 2` is GROUNDED — the user did state a
    // duration — and wrong by a factor of sixty.
    const verdict = screen("set_timer", { minutes: 2 }, "Give me two hours.", FRIDAY_13);
    expect(verdict).toMatchObject({ state: "disagreed", argument: "minutes", resolved: 7200 });
  });

  it("admits the converted one", () => {
    expect(screen("set_timer", { minutes: 120 }, "Give me two hours.", FRIDAY_13)).toMatchObject({
      state: "agreed",
    });
  });

  it("admits a sub-minute timer as the fraction the schema takes", () => {
    expect(screen("set_timer", { minutes: 0.5 }, "Give me thirty seconds.", FRIDAY_13)).toMatchObject({
      state: "agreed",
    });
  });

  it("reads a reminder's duration as an offset from the reference instant", () => {
    expect(
      screen(
        "set_reminder",
        { text: "the oven", datetime: "2026-09-25T13:10:00" },
        "Don't let me forget the oven in ten minutes.",
        FRIDAY_13,
      ),
    ).toMatchObject({ state: "agreed" });
  });
});

describe("what it refuses to have an opinion about", () => {
  it("says nothing about a tool that schedules nothing", () => {
    expect(
      screen("navigate_to", { destination: "the station" }, "Take me to the station.", FRIDAY_13),
    ).toMatchObject({ state: "not-temporal" });
    expect(refusesDispatch({ state: "not-temporal" })).toBe(false);
  });

  it("refuses when it can read no clock and no duration at all", () => {
    // Fail closed. `hasTemporalEvidence` passed ("next month" is temporal), so the
    // grounding screen admitted the call — and LODNARB still has no reading of its own,
    // so the value is unchecked. Escalating costs a model call; trusting a 270M
    // classifier's absolute datetime costs an appointment.
    const verdict = screen(
      "set_reminder",
      { text: "the taxes", datetime: "2026-10-20T09:00:00" },
      "Don't let me forget the taxes next month.",
      FRIDAY_13,
    );
    expect(verdict).toMatchObject({ state: "unverifiable" });
    expect(refusesDispatch(verdict)).toBe(true);
  });

  it("refuses a context anchored in another zone rather than comparing anyway", () => {
    // LODNARB resolves in local date fields against the OS timezone. A context in
    // another zone is a well-formed request whose answer LODNARB cannot re-derive, and
    // saying so is the only honest option.
    const elsewhere = {
      ...FRIDAY_13,
      timeZone: FRIDAY_13.timeZone === "Pacific/Kiritimati" ? "Pacific/Niue" : "Pacific/Kiritimati",
    };
    expect(
      screen("set_alarm", { time: "19:00" }, "I need an alarm for 7.", elsewhere),
    ).toMatchObject({ state: "unverifiable" });
  });
});

describe("a value the dispatcher could not execute", () => {
  it("is reported as a disagreement with the dispatcher's own reason", () => {
    const verdict = screen("set_alarm", { time: "6pm" }, "I need an alarm for six pm.", FRIDAY_13);
    expect(verdict).toMatchObject({ state: "disagreed", argument: "time" });
    if (verdict.state === "disagreed") expect(verdict.note).toMatch(/HH:MM/);
  });

  it("refuses an offset-bearing datetime, which names a different instant", () => {
    const verdict = screen(
      "set_reminder",
      { text: "call mum", datetime: "2026-09-25T15:00:00Z" },
      "Don't let me forget to call mum at 3pm.",
      FRIDAY_13,
    );
    expect(verdict).toMatchObject({ state: "disagreed" });
  });
});

describe("set_alarm.date, when a router sends one", () => {
  it("is compared against the day LODNARB read", () => {
    expect(
      screen(
        "set_alarm",
        { time: "15:00", date: "2026-10-01" },
        "I need an alarm Thursday at 3pm.",
        THURSDAY_10,
      ),
    ).toMatchObject({ state: "agreed" });
    expect(
      screen(
        "set_alarm",
        { time: "15:00", date: "2026-09-24" },
        "I need an alarm Thursday at 3pm.",
        THURSDAY_10,
      ),
    ).toMatchObject({ state: "disagreed", argument: "date" });
  });

  it("is not required — a time-only alarm is the normal shape", () => {
    // Android's ACTION_SET_ALARM ignores a date and always arms the next occurrence of
    // the time, so `date` adds nothing the routed path can use. The corpus must not
    // expect one; a router that sends one is merely screened for consistency.
    expect(
      screen("set_alarm", { time: "15:00" }, "I need an alarm Thursday at 3pm.", THURSDAY_10),
    ).toMatchObject({ state: "agreed" });
  });
});

describe("the same call, read twice, gives the same verdict", () => {
  it("is a pure function of (call, text, context, lang)", () => {
    const once = screen("set_alarm", { time: "19:00" }, "I need an alarm for 7.", FRIDAY_13);
    const twice = screen("set_alarm", { time: "19:00" }, "I need an alarm for 7.", FRIDAY_13);
    expect(once).toEqual(twice);
  });
});
