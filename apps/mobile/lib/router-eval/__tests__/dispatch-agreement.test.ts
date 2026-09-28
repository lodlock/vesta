// The evaluator and the dispatcher must not drift apart about what runs.
//
// `lib/router-eval/temporal.ts` mirrors two things it cannot import — the
// dispatcher's format validation and its ISO-datetime-to-date truncation —
// because `tool-dispatcher.ts` pulls in the native modules and the document
// retriever, and a harness that needed a device to unit-test would not be worth
// having. A mirror that nobody checks is a copy that slowly becomes a fork, so
// this file runs the REAL dispatcher functions beside the evaluator's over the
// same probe values.
//
// THE INVARIANT, AND ITS DIRECTION
//
//     nothing the dispatcher refuses may be canonical to the evaluator.
//
// One-directional on purpose. The evaluator is deliberately stricter in three
// places, each because a later layer refuses the value and the harness would
// otherwise score a call that could never fire:
//
//   * `minutes: 0` and `minutes: -5` pass `validateParams` — it checks the TYPE
//     of a number and has no range rule — and `setTimer` in
//     `lib/native/system-actions.ts` refuses them.
//   * a duration that rounds to under a second is refused in the same place.
//   * a non-string on an OPTIONAL string argument (`set_alarm.date`,
//     `create_event.end`) is not format-checked at all: the validator only looks
//     at string values. An expectation written that way is a corpus defect
//     whatever the dispatcher does with it.
//
// Those are listed below rather than left as a gap in an assertion, so the list
// has to be edited on purpose if it ever changes.

// tool-dispatcher transitively imports the embedding engine via
// document-retriever; mock that away so the real dispatcher module loads.
jest.mock("../../orchestrator/document-retriever", () => ({
  queryDocuments: jest.fn(),
}));

import { normalizeToolParams, validateParams } from "../../orchestrator/tool-dispatcher";
import { canonicalTemporal, temporalFormat } from "../temporal";

/** A complete, valid call for a tool, with one temporal argument substituted. */
const PROBES: { tool: string; argument: string; base: Record<string, unknown>; values: unknown[] }[] = [
  {
    tool: "set_alarm",
    argument: "time",
    base: {},
    values: [
      "07:30",
      "7:30",
      "0:05",
      "23:59",
      "24:00",
      "18:60",
      "6pm",
      "6:00 PM",
      "18.00",
      "Thursday 18:00",
      "",
      "  ",
    ],
  },
  {
    tool: "set_alarm",
    argument: "date",
    base: { time: "07:30" },
    values: ["2026-07-02", "2026-07-02T00:00:00", "2026-07-02T15:30:00", "2026-02-30", "next Friday", ""],
  },
  {
    tool: "get_calendar_events",
    argument: "date",
    base: {},
    values: ["2026-07-02", "2026-07-02T00:00:00", "2026-13-01", "Friday"],
  },
  {
    tool: "set_reminder",
    argument: "datetime",
    base: { text: "call the dentist" },
    values: [
      "2026-09-24T18:00:00",
      "2026-09-24T18:00",
      "2026-09-24T18:00:00Z",
      "2026-09-24T18:00:00+02:00",
      "2026-09-24",
      "2026-09-24 18:00:00",
      "2026-9-24T8:00:00",
      "2026-02-30T18:00:00",
      "Thursday 18:00",
      "Thursday at 6pm",
      "18:00",
      "",
    ],
  },
  {
    tool: "create_event",
    argument: "start",
    base: { title: "Lunch with Ana" },
    values: [
      "2026-09-24T12:30:00",
      "2026-09-24T12:30",
      "2026-09-24T12:30:00Z",
      "2026-09-24",
      "2026-09-24 12:30:00",
      "noon on Thursday",
      "",
    ],
  },
  {
    tool: "set_timer",
    argument: "minutes",
    base: {},
    // Only the values the two layers agree on; the three the evaluator refuses
    // ahead of the native layer have their own test below.
    values: [20, 20.0, 0.5, 1 / 60, "20", "twenty", null, true],
  },
];

describe("the evaluator never admits a value the dispatcher refuses", () => {
  for (const probe of PROBES) {
    for (const value of probe.values) {
      const label = `${probe.tool}.${probe.argument} = ${JSON.stringify(value)}`;
      it(label, () => {
        const format = temporalFormat(probe.tool, probe.argument);
        expect(format).not.toBeNull();

        const raw = { ...probe.base, [probe.argument]: value };
        // The real order: normalize, then validate. A full ISO datetime on a
        // date-formatted argument is CORRECT because of the first step.
        const dispatcherError = validateParams(probe.tool, normalizeToolParams(probe.tool, raw));
        const evaluator = canonicalTemporal(format!, value);

        if (dispatcherError !== null) {
          expect({ label, state: evaluator.state }).toEqual({ label, state: "undispatchable" });
        } else {
          expect({ label, undispatchable: evaluator.state === "undispatchable" }).toEqual({
            label,
            undispatchable: false,
          });
        }
      });
    }
  }
});

describe("where the evaluator is stricter, and why", () => {
  it("refuses a duration the schema validator lets through and the timer does not", () => {
    // 1/200 of a minute is 0.3 seconds, which rounds to zero. A timer of 1/120
    // does NOT belong here: it rounds to one second and the native module arms
    // it, because it applies the same `Math.round(minutes * 60)`.
    for (const minutes of [0, -5, 1 / 200]) {
      // No range rule in the schema: the validator only checks that it is a number.
      expect(validateParams("set_timer", { minutes })).toBeNull();
      expect(canonicalTemporal("duration-minutes", minutes).state).toBe("undispatchable");
    }
  });

  it("refuses a non-string on an optional date argument, which the validator skips", () => {
    // validateParams format-checks string values only, so a number here reaches
    // the native module unexamined. An expectation written that way is a corpus
    // defect regardless of what the dispatcher does with it.
    expect(validateParams("set_alarm", { time: "07:30", date: 20260702 })).toBeNull();
    expect(canonicalTemporal("YYYY-MM-DD", 20260702).state).toBe("undispatchable");
  });
});

describe("the truncation the evaluator mirrors is the dispatcher's own", () => {
  it("agrees on every date-formatted argument", () => {
    for (const [tool, argument] of [
      ["set_alarm", "date"],
      ["get_calendar_events", "date"],
    ] as const) {
      for (const value of ["2026-07-02T00:00:00", "2026-07-02T23:59:59", "2026-07-02"]) {
        const normalized = normalizeToolParams(tool, { time: "07:30", [argument]: value })[argument];
        const canonical = canonicalTemporal("YYYY-MM-DD", value);
        expect(canonical).toEqual({ state: "canonical", value: normalized });
      }
    }
  });

  it("does NOT mirror the absent-calendar-date rule, which reads the clock", () => {
    // The dispatcher fills an absent get_calendar_events.date from the device
    // clock. A scorer that did the same would answer differently at midnight.
    expect(normalizeToolParams("get_calendar_events", {}).date).toEqual(expect.any(String));
    expect(canonicalTemporal("YYYY-MM-DD", undefined).state).toBe("undispatchable");
  });
});
