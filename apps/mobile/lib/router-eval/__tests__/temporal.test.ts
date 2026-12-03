// Which temporal values are the same answer, and which are not.
//
// The rule under test is one sentence: two temporal values are equivalent when
// LODNARB would execute them identically. So the equivalences below are all cases
// where the same integers reach the same Android intent, and the refusals are all
// cases where they do not — either because nothing would be executed at all, or
// because what WOULD be executed lands at a different moment.
//
// The second list is the important one. A benchmark that quietly equated "6pm"
// with "18:00" would be scoring a convention nobody implemented; one that equated
// "6:00" with "18:00" would be reporting a twelve-hour error as a pass.

import {
  canonicalTemporal,
  matchesTemporalPartial,
  temporalFormat,
  temporalPartialProblems,
} from "../temporal";

describe("which arguments carry a time at all", () => {
  it("reads the format off the tool registry", () => {
    expect(temporalFormat("set_alarm", "time")).toBe("HH:MM");
    expect(temporalFormat("set_alarm", "date")).toBe("YYYY-MM-DD");
    expect(temporalFormat("get_calendar_events", "date")).toBe("YYYY-MM-DD");
    expect(temporalFormat("set_reminder", "datetime")).toBe("ISO8601");
    expect(temporalFormat("create_event", "start")).toBe("ISO8601");
    expect(temporalFormat("create_event", "end")).toBe("ISO8601");
    expect(temporalFormat("set_timer", "minutes")).toBe("duration-minutes");
  });

  it("says no for everything else, including a label that looks like one", () => {
    expect(temporalFormat("set_alarm", "label")).toBeNull();
    expect(temporalFormat("set_reminder", "text")).toBeNull();
    expect(temporalFormat("create_event", "title")).toBeNull();
    expect(temporalFormat("navigate_to", "destination")).toBeNull();
    expect(temporalFormat("set_alarm", "nonexistent")).toBeNull();
    expect(temporalFormat("no_such_tool", "time")).toBeNull();
  });
});

/** The canonical value, or the state that explains why there isn't one. */
function canon(format: Parameters<typeof canonicalTemporal>[0], value: unknown) {
  const result = canonicalTemporal(format, value);
  return result.state === "canonical" ? result.value : result.state;
}

describe("the same answer, written differently", () => {
  it("zero-pads a clock, because the intent gets two integers either way", () => {
    expect(canon("HH:MM", "6:30")).toBe("06:30");
    expect(canon("HH:MM", "06:30")).toBe("06:30");
    expect(canon("HH:MM", " 06:30 ")).toBe("06:30");
    expect(canon("HH:MM", "0:05")).toBe("00:05");
    expect(canon("HH:MM", "23:59")).toBe("23:59");
  });

  it("treats a missing seconds field as the same instant", () => {
    expect(canon("ISO8601", "2026-09-24T18:00")).toBe("2026-09-24T18:00:00");
    expect(canon("ISO8601", "2026-09-24T18:00:00")).toBe("2026-09-24T18:00:00");
  });

  it("truncates a datetime on a date slot, because the dispatcher does", () => {
    expect(canon("YYYY-MM-DD", "2026-07-02T00:00:00")).toBe("2026-07-02");
    expect(canon("YYYY-MM-DD", "2026-07-02T15:30:00")).toBe("2026-07-02");
    expect(canon("YYYY-MM-DD", "2026-07-02")).toBe("2026-07-02");
  });

  it("reads a duration as the integer seconds that reach ACTION_SET_TIMER", () => {
    expect(canon("duration-minutes", 20)).toBe(1200);
    expect(canon("duration-minutes", 20.0)).toBe(1200);
    // Spoken sub-minute timers arrive as a fraction of a minute; 30 seconds is
    // 30 seconds however the fraction was written.
    expect(canon("duration-minutes", 0.5)).toBe(30);
    expect(canon("duration-minutes", 1 / 2)).toBe(30);
  });
});

describe("not the same answer, and not made so here", () => {
  it("refuses a clock LODNARB cannot parse", () => {
    expect(canon("HH:MM", "6pm")).toBe("undispatchable");
    expect(canon("HH:MM", "6:00 PM")).toBe("undispatchable");
    expect(canon("HH:MM", "18.00")).toBe("undispatchable");
    expect(canon("HH:MM", "Thursday 18:00")).toBe("undispatchable");
    expect(canon("HH:MM", "24:00")).toBe("undispatchable");
    expect(canon("HH:MM", "18:60")).toBe("undispatchable");
  });

  it("never infers a meridiem: 6:00 and 18:00 are twelve hours apart", () => {
    expect(canon("HH:MM", "6:00")).toBe("06:00");
    expect(canon("HH:MM", "18:00")).toBe("18:00");
    expect(canon("HH:MM", "6:00")).not.toBe(canon("HH:MM", "18:00"));
  });

  it("keeps an offset-bearing datetime apart from a naive one", () => {
    // It dispatches; it just names a different instant unless the device happens
    // to sit at that offset. Equating them would make the score a property of the
    // machine that computed it.
    expect(canon("ISO8601", "2026-09-24T18:00:00Z")).toBe("dispatchable");
    expect(canon("ISO8601", "2026-09-24T18:00:00+02:00")).toBe("dispatchable");
    expect(canon("ISO8601", "2026-09-24T18:00:00")).toBe("2026-09-24T18:00:00");
  });

  it("keeps a bare date apart from midnight on a datetime slot", () => {
    // new Date() reads it as UTC midnight and Kotlin's LocalDateTime.parse
    // refuses it outright, so set_reminder and create_event disagree about it.
    expect(canon("ISO8601", "2026-09-24")).toBe("dispatchable");
    expect(canon("ISO8601", "2026-09-24T00:00:00")).toBe("2026-09-24T00:00:00");
  });

  it("keeps a space-separated datetime apart from the T form", () => {
    // V8 accepts the space; Kotlin does not, so create_event dies natively.
    expect(canon("ISO8601", "2026-09-24 18:00:00")).toBe("dispatchable");
  });

  it("refuses the corpus-style relative string outright", () => {
    expect(canon("ISO8601", "Thursday 18:00")).toBe("undispatchable");
    expect(canon("ISO8601", "Thursday at 6pm")).toBe("undispatchable");
    expect(canon("ISO8601", "tomorrow 18:00")).toBe("undispatchable");
  });

  it("refuses an impossible date, and refuses to canonicalize a rolled-over one", () => {
    expect(canon("YYYY-MM-DD", "2026-02-30")).toBe("undispatchable");
    expect(canon("ISO8601", "2026-9-24T8:00:00")).toBe("undispatchable");
    // Worth knowing: the two validators are NOT symmetric. `isValidYMD` rejects
    // an impossible day, and the ISO8601 validator is `new Date()`, which rolls
    // 2026-02-30 over to March 2 without complaint. So this dispatches — as
    // something other than what it says — and it is not canonical, which is what
    // keeps a corpus from being written in it.
    expect(canon("ISO8601", "2026-02-30T18:00:00")).toBe("dispatchable");
  });

  it("refuses a duration the dispatcher would not accept", () => {
    // validateParams requires a JSON number for a number-typed argument.
    expect(canon("duration-minutes", "20")).toBe("undispatchable");
    expect(canon("duration-minutes", 0)).toBe("undispatchable");
    expect(canon("duration-minutes", -5)).toBe("undispatchable");
    // A second is a second; a minute is not.
    expect(canon("duration-minutes", 1 / 60)).toBe(1);
    expect(canon("duration-minutes", 1)).toBe(60);
    expect(canon("duration-minutes", 1 / 60)).not.toBe(canon("duration-minutes", 1));
  });
});

describe("a partial expectation, for what a router could not have known", () => {
  const thursdaySixPm = { weekday: "thursday", timeOfDay: "18:00" };

  it("matches any absolute datetime with that weekday and time", () => {
    // Two different weeks. The router was given no reference date, so which
    // Thursday it chose is not evidence of anything in either direction.
    expect(matchesTemporalPartial("ISO8601", thursdaySixPm, "2026-09-24T18:00:00")).toBe(true);
    expect(matchesTemporalPartial("ISO8601", thursdaySixPm, "2027-01-07T18:00")).toBe(true);
  });

  it("does not match the wrong day or the wrong hour", () => {
    expect(matchesTemporalPartial("ISO8601", thursdaySixPm, "2026-09-25T18:00:00")).toBe(false);
    expect(matchesTemporalPartial("ISO8601", thursdaySixPm, "2026-09-24T06:00:00")).toBe(false);
    expect(matchesTemporalPartial("ISO8601", thursdaySixPm, "2026-09-24T18:30:00")).toBe(false);
    expect(matchesTemporalPartial("ISO8601", thursdaySixPm, "2026-09-24T18:00:30")).toBe(false);
  });

  it("still requires a value the device could execute", () => {
    // The whole point: relaxing WHICH components are compared never relaxes the
    // requirement that something dispatchable came out.
    expect(matchesTemporalPartial("ISO8601", thursdaySixPm, "Thursday 18:00")).toBe(false);
    expect(matchesTemporalPartial("ISO8601", thursdaySixPm, "2026-09-24T18:00:00Z")).toBe(false);
    expect(matchesTemporalPartial("ISO8601", thursdaySixPm, "")).toBe(false);
  });

  it("checks a month and day for an utterance that named one", () => {
    const marchFifth = { monthDay: "03-05", timeOfDay: "09:00" };
    expect(matchesTemporalPartial("ISO8601", marchFifth, "2027-03-05T09:00:00")).toBe(true);
    expect(matchesTemporalPartial("ISO8601", marchFifth, "2027-03-06T09:00:00")).toBe(false);
  });

  it("works on a bare date slot and on a clock slot", () => {
    expect(matchesTemporalPartial("YYYY-MM-DD", { weekday: "thursday" }, "2026-09-24")).toBe(true);
    expect(matchesTemporalPartial("YYYY-MM-DD", { weekday: "friday" }, "2026-09-24")).toBe(false);
    expect(matchesTemporalPartial("HH:MM", { timeOfDay: "18:00" }, "18:00")).toBe(true);
    expect(matchesTemporalPartial("HH:MM", { timeOfDay: "18:00" }, "6:00")).toBe(false);
  });

  it("derives the weekday in UTC, so it cannot move with the machine", () => {
    // 2026-09-24 is a Thursday everywhere. Constructing the date through the
    // local constructor would make this assertion depend on the runner's zone.
    expect(matchesTemporalPartial("YYYY-MM-DD", { weekday: "thursday" }, "2026-09-24")).toBe(true);
  });
});

describe("a partial the corpus loader must refuse", () => {
  it("rejects a component the slot cannot have", () => {
    expect(temporalPartialProblems("HH:MM", { weekday: "thursday" })).toEqual([
      "$temporal.weekday does not apply to a HH:MM argument",
    ]);
    expect(temporalPartialProblems("YYYY-MM-DD", { timeOfDay: "18:00" })).toEqual([
      "$temporal.timeOfDay does not apply to a YYYY-MM-DD argument",
    ]);
  });

  it("rejects one that constrains nothing", () => {
    expect(temporalPartialProblems("ISO8601", {})).toEqual([
      "$temporal declares no components, so it constrains nothing",
    ]);
  });

  it("rejects a malformed component", () => {
    expect(temporalPartialProblems("ISO8601", { timeOfDay: "6pm" })).toEqual([
      "$temporal.timeOfDay must be HH:MM in 24-hour form",
    ]);
    expect(temporalPartialProblems("ISO8601", { weekday: "thurs" })[0]).toMatch(
      /weekday must be one of/,
    );
    expect(temporalPartialProblems("ISO8601", { monthDay: "3-5" })).toEqual([
      "$temporal.monthDay must be MM-DD",
    ]);
  });

  it("rejects one on an argument that carries no time, and on a duration", () => {
    expect(temporalPartialProblems(null, { timeOfDay: "18:00" })[0]).toMatch(
      /only meaningful on an argument that carries a time/,
    );
    expect(temporalPartialProblems("duration-minutes", { timeOfDay: "18:00" })[0]).toMatch(
      /cannot describe a duration-minutes argument/,
    );
  });
});
