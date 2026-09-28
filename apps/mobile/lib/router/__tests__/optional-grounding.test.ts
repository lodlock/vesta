// The optional-argument policy, and the adversarial cases it was written for.
//
// The screen used to walk `required` and stop. Every optional argument on every
// tool was therefore admitted unexamined — a `place` the user never named, a
// `location` for an event that has none, a `date` on a calendar read that means
// today. Those are the cases below, one per argument, each asserted against the
// answer the policy actually gives rather than against a hope that it gives one.
//
// THE STRUCTURAL RULE THIS MUST NOT BREAK
//
// User text is evidence. The turn's temporal context is CONTEXT. So a router that
// fills `get_calendar_events.date` with the reference day has not grounded it, and
// the tests here say so explicitly rather than leaving it to follow from the
// absence of a rule.

import { screenToolCallV2, hasOptionalPolicy, optionalArguments } from "../grounding";
import { MVP_TOOLS } from "../../tools/tool-registry";
import type { RouterToolCall } from "../types";

const call = (tool: string, parameters: Record<string, unknown>): RouterToolCall => ({
  tool,
  parameters,
});

describe("the table covers the tool surface", () => {
  it("has a policy for every optional argument of every dispatchable tool", () => {
    // Exhaustive by test, exactly as the required table is. A slot with no policy
    // is refused at runtime, so forgetting one costs a refusal and this failure —
    // never an unscreened argument.
    const missing: string[] = [];
    for (const tool of MVP_TOOLS) {
      if (tool.name === "general_chat") continue;
      for (const argument of optionalArguments(tool.name)) {
        if (!hasOptionalPolicy(tool.name, argument)) missing.push(`${tool.name}.${argument}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("reads the optional list off the registry rather than restating it", () => {
    expect(optionalArguments("set_alarm")).toEqual(["date", "label"]);
    expect(optionalArguments("create_event")).toEqual(["end", "location"]);
    expect(optionalArguments("set_timer")).toEqual(["label"]);
    expect(optionalArguments("get_calendar_events")).toEqual(["date"]);
    expect(optionalArguments("get_time")).toEqual(["place", "kind", "other"]);
    // Every argument this tool declares is required, so there is nothing to screen.
    expect(optionalArguments("navigate_to")).toEqual([]);
  });
});

describe("an invented optional argument that changes what happens is refused", () => {
  it("refuses a place the user never named", () => {
    const verdict = screenToolCallV2(call("get_time", { place: "Tokyo" }), "What time is it?");
    expect(verdict.admitted).toBe(false);
    expect(verdict.refusal).toBe("ungrounded");
    expect(verdict.reason).toContain("place");
    expect(verdict.optionalArguments).toEqual([{ name: "place", state: "ungrounded", evidence: null }]);
    expect(verdict.admittedCall).toBeNull();
  });

  it("admits a place the user did name", () => {
    const verdict = screenToolCallV2(
      call("get_time", { place: "Tokyo", kind: "time" }),
      "What time is it in Tokyo?",
    );
    expect(verdict.admitted).toBe(true);
    expect(verdict.optionalArguments.map((v) => [v.name, v.state])).toEqual([
      ["place", "grounded"],
      ["kind", "grounded"],
    ]);
  });

  it("refuses a second place for a difference nobody asked about", () => {
    const verdict = screenToolCallV2(
      call("get_time", { place: "Tokyo", kind: "difference", other: "Rome" }),
      "What time is it in Tokyo?",
    );
    expect(verdict.admitted).toBe(false);
    expect(verdict.reason).toContain("other");
  });

  it("refuses a location the event does not have", () => {
    const verdict = screenToolCallV2(
      call("create_event", {
        title: "Lunch with Ana",
        start: "2026-09-17T13:00:00",
        location: "Piazza Navona",
      }),
      "Put lunch with Ana in the calendar for tomorrow at one.",
    );
    expect(verdict.admitted).toBe(false);
    expect(verdict.reason).toContain("location");
  });

  it("screens an end time nothing else re-derives — and the rule is weak, on purpose stated", () => {
    // `temporalFields("create_event")` is `["start"]`, so `lib/router/temporal.ts`
    // never looks at `end`: this policy is the only thing in front of it.
    //
    // And it is a WEAK thing, which is asserted here rather than left to be
    // discovered. The rule is "the user said something temporal", and a
    // well-formed `create_event` has a grounded `start`, so it has already
    // satisfied it. An invented `end` on a request with a real start is therefore
    // ADMITTED. What the rule catches is an `end` on a request with no temporal
    // words at all — which would have failed on `start` first anyway.
    //
    // Closing it needs an evidence kind that asks for a RANGE ("from … to …",
    // "until", "for an hour") rather than for any temporal expression. That is a
    // new rule, not a tightening of this one, and it is recorded in docs/BUGS.md
    // rather than guessed at here.
    const admitted = screenToolCallV2(
      call("create_event", {
        title: "Standup",
        start: "2026-09-17T09:00:00",
        end: "2026-09-17T10:00:00",
      }),
      "Put standup in the calendar for tomorrow morning.",
    );
    expect(admitted.admitted).toBe(true);
    expect(admitted.optionalArguments).toEqual([
      { name: "end", state: "grounded", evidence: "a time, date or duration in the request" },
    ]);
  });

  it("refuses a date on an alarm when the request has nothing temporal to place it", () => {
    // Same weak-rule caveat as `create_event.end`: `date` asks for temporal
    // evidence, and an alarm whose `time` is grounded has usually supplied some.
    // What this catches is the `07:00`-from-nowhere shape — the spike's headline
    // failure — now carrying a fabricated day as well.
    const verdict = screenToolCallV2(
      call("set_alarm", { time: "07:00", date: "2026-11-02" }),
      "Wake me up.",
    );
    expect(verdict.admitted).toBe(false);
    // The required argument is the one reported, because it failed first.
    expect(verdict.reason).toContain("time");
  });
});

describe("get_calendar_events.date: omission is how this schema says today", () => {
  it("admits the call that omits the date", () => {
    // The dispatcher resolves an absent date from the device clock at the moment
    // it runs. That is the canonical route for "today" and it costs nothing.
    const verdict = screenToolCallV2(call("get_calendar_events", {}), "What's on my calendar?");
    expect(verdict.admitted).toBe(true);
    expect(verdict.admittedCall).toEqual({ tool: "get_calendar_events", parameters: {} });
    expect(verdict.optionalArguments).toEqual([]);
  });

  it("refuses a date resolved from the turn's reference instant", () => {
    // THE STRUCTURAL RULE. The router is handed `referenceTime` under protocol 3,
    // so it CAN produce today's date — and a date derived from context is not a
    // date the user gave. Context is context; only the user's words are evidence.
    const verdict = screenToolCallV2(
      call("get_calendar_events", { date: "2026-09-16" }),
      "What's on my calendar?",
    );
    expect(verdict.admitted).toBe(false);
    expect(verdict.refusal).toBe("ungrounded");
    expect(verdict.reason).toContain("date");
  });

  it("admits a date when the user named a day", () => {
    const verdict = screenToolCallV2(
      call("get_calendar_events", { date: "2026-09-18" }),
      "What have I got on Friday?",
    );
    expect(verdict.admitted).toBe(true);
    expect(verdict.optionalArguments).toEqual([
      { name: "date", state: "grounded", evidence: "a time, date or duration in the request" },
    ]);
  });
});

describe("an invented cosmetic argument is stripped, not refused", () => {
  it("drops a timer label naming nothing the user said", () => {
    const verdict = screenToolCallV2(
      call("set_timer", { minutes: 20, label: "Pasta" }),
      "Set a timer for 20 minutes.",
    );
    // The action is still exactly the one the user asked for, so refusing over a
    // decoration would spend an escalation on nothing.
    expect(verdict.admitted).toBe(true);
    expect(verdict.strippedArguments).toEqual(["label"]);
    expect(verdict.admittedCall).toEqual({ tool: "set_timer", parameters: { minutes: 20 } });
    // And the proposal is untouched, so a report still shows what the model said.
    expect(verdict.call.parameters).toEqual({ minutes: 20, label: "Pasta" });
    expect(verdict.optionalArguments).toEqual([{ name: "label", state: "ungrounded", evidence: null }]);
  });

  it("keeps a label the user did say", () => {
    const verdict = screenToolCallV2(
      call("set_timer", { minutes: 20, label: "pasta" }),
      "Set a timer for 20 minutes for the pasta.",
    );
    expect(verdict.admitted).toBe(true);
    expect(verdict.strippedArguments).toEqual([]);
    expect(verdict.admittedCall).toBe(verdict.call);
  });

  it("drops an alarm label naming nothing the user said", () => {
    const verdict = screenToolCallV2(
      call("set_alarm", { time: "07:00", label: "Morning Alarm" }),
      "Wake me up at 7.",
    );
    expect(verdict.admitted).toBe(true);
    expect(verdict.strippedArguments).toEqual(["label"]);
    expect(verdict.admittedCall).toEqual({ tool: "set_alarm", parameters: { time: "07:00" } });
  });

  it("drops a get_time kind outside the declared set", () => {
    // The dispatcher already falls back to "time" for anything it does not know,
    // so stripping and dispatching agree about what happens.
    const verdict = screenToolCallV2(call("get_time", { kind: "weather" }), "What time is it?");
    expect(verdict.admitted).toBe(true);
    expect(verdict.strippedArguments).toEqual(["kind"]);
    expect(verdict.admittedCall).toEqual({ tool: "get_time", parameters: {} });
  });

  it("keeps a kind in the declared set without asking for words to back it", () => {
    // A classification of the question, not a value copied out of it: "what day is
    // it" is `kind: "date"` with the word nowhere in the request.
    const verdict = screenToolCallV2(call("get_time", { kind: "date" }), "What day is it?");
    expect(verdict.admitted).toBe(true);
    expect(verdict.strippedArguments).toEqual([]);
  });
});

describe("degenerate values", () => {
  it("drops an optional argument the model sent as null", () => {
    const verdict = screenToolCallV2(
      call("set_timer", { minutes: 20, label: null }),
      "Set a timer for 20 minutes.",
    );
    expect(verdict.admitted).toBe(true);
    expect(verdict.strippedArguments).toEqual(["label"]);
    expect(verdict.admittedCall).toEqual({ tool: "set_timer", parameters: { minutes: 20 } });
    // Explicitly nothing is not an ungrounded value; it is an omission in a longer
    // form, and it gets no verdict.
    expect(verdict.optionalArguments).toEqual([]);
  });

  it("drops an optional argument the model sent as an empty string", () => {
    const verdict = screenToolCallV2(
      call("get_calendar_events", { date: "   " }),
      "What's on my calendar?",
    );
    expect(verdict.admitted).toBe(true);
    expect(verdict.strippedArguments).toEqual(["date"]);
  });

  it("ignores an argument the tool does not declare at all", () => {
    // Not this screen's job: an undeclared key is the dispatcher's validation to
    // refuse, and inventing a verdict for it here would be a second rule about it.
    const verdict = screenToolCallV2(
      call("set_timer", { minutes: 20, colour: "red" }),
      "Set a timer for 20 minutes.",
    );
    expect(verdict.admitted).toBe(true);
    expect(verdict.strippedArguments).toEqual([]);
  });
});

describe("required comes first", () => {
  it("reports the required failure, not the optional one, when both apply", () => {
    // A call with a fabricated required argument has already failed for a more
    // basic reason, and reporting the weaker finding would bury the stronger one.
    const verdict = screenToolCallV2(
      call("set_alarm", { time: "07:00", date: "2026-11-02" }),
      "Sort me out.",
    );
    expect(verdict.refusal).toBe("ungrounded");
    expect(verdict.reason).toContain("time");
    expect(verdict.reason).not.toContain("date");
    // The optional pass never ran, so it reports nothing rather than a guess.
    expect(verdict.optionalArguments).toEqual([]);
  });

  it("reports a missing required argument before anything optional", () => {
    const verdict = screenToolCallV2(
      call("set_alarm", { label: "Morning Alarm" }),
      "Wake me up.",
    );
    expect(verdict.refusal).toBe("missing-slot");
    expect(verdict.strippedArguments).toEqual([]);
  });
});
