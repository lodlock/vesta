// The normalized decision reader. Every malformation fails closed.

import { parseNormalizedDecision } from "../envelope";

describe("a well-formed block", () => {
  it("reads calls in LODNARB's own terms", () => {
    const result = parseNormalizedDecision({
      calls: [{ tool: "set_timer", parameters: { minutes: 20 } }],
      withheldCalls: [{ tool: "set_alarm", parameters: { time: "07:00" } }],
    });
    expect(result.problems).toEqual([]);
    expect(result.calls).toEqual([{ tool: "set_timer", parameters: { minutes: 20 } }]);
    expect(result.withheldCalls).toEqual([
      { tool: "set_alarm", parameters: { time: "07:00" } },
    ]);
  });

  it("treats an omitted list as empty, with no complaint", () => {
    // A host that proposed nothing sends no list. That is the normal chat case and
    // is not a problem to report.
    const result = parseNormalizedDecision({});
    expect(result).toEqual({ calls: [], withheldCalls: [], problems: [] });
  });

  it("accepts a call with no parameters", () => {
    // Three of LODNARB's tools have no required arguments, so this is a legitimate
    // shape — which is exactly why a BROKEN parameter bag must not look like it.
    const result = parseNormalizedDecision({ calls: [{ tool: "get_time" }] });
    expect(result.problems).toEqual([]);
    expect(result.calls).toEqual([{ tool: "get_time", parameters: {} }]);
  });
});

describe("failing closed", () => {
  it("reports a missing block rather than inventing an empty one", () => {
    const result = parseNormalizedDecision(undefined);
    expect(result.calls).toEqual([]);
    expect(result.problems).toEqual(["the host returned no decision block"]);
  });

  it.each([[null], ["{}"], [42], [[]]])("refuses %p as a block", (value) => {
    const result = parseNormalizedDecision(value);
    expect(result.calls).toEqual([]);
    expect(result.problems.length).toBe(1);
  });

  it("refuses a calls value that is not an array", () => {
    const result = parseNormalizedDecision({ calls: { tool: "set_timer" } });
    expect(result.calls).toEqual([]);
    expect(result.problems).toEqual(["calls is not an array"]);
  });

  it("drops an entry with no tool name", () => {
    // Unscreenable, undispatchable and unnameable in anything a user would read.
    const result = parseNormalizedDecision({
      calls: [{ parameters: { minutes: 20 } }, { tool: "set_timer", parameters: {} }],
    });
    expect(result.calls).toEqual([{ tool: "set_timer", parameters: {} }]);
    expect(result.problems).toEqual(["calls[0] has no tool name"]);
  });

  it("drops an entry whose tool name is blank", () => {
    const result = parseNormalizedDecision({ calls: [{ tool: "   " }] });
    expect(result.calls).toEqual([]);
    expect(result.problems).toEqual(["calls[0] has no tool name"]);
  });

  it("turns an unreadable parameter bag into one the screen will refuse", () => {
    // `{}` is the STRICT choice here. Every required argument then reads as
    // MISSING, so the call is refused — whereas keeping the broken value would
    // hand a garbage argument to the dispatcher, and dropping the call silently
    // would lose the fact that the host proposed one.
    const result = parseNormalizedDecision({
      calls: [{ tool: "set_alarm", parameters: "07:00" }],
    });
    expect(result.calls).toEqual([{ tool: "set_alarm", parameters: {} }]);
    expect(result.problems).toEqual(["calls[0].parameters is not an object"]);
  });

  it("collects every problem rather than stopping at the first", () => {
    const result = parseNormalizedDecision({
      calls: [{ tool: "a", parameters: 1 }, null, { parameters: {} }],
    });
    expect(result.problems).toEqual([
      "calls[0].parameters is not an object",
      "calls[1] is not an object",
      "calls[2] has no tool name",
    ]);
  });
});

describe("there is nowhere for a confidence score", () => {
  it("drops one a host sends anyway", () => {
    // Structural, not advisory. A fabricated 07:00 arrived at 1.00 on device, so
    // the score has no field to arrive in and cannot be read back out.
    const result = parseNormalizedDecision({
      confidence: 1,
      calls: [{ tool: "set_alarm", parameters: { time: "07:00" }, confidence: 1 }],
    });
    expect(JSON.stringify(result)).not.toContain("confidence");
  });
});
