// The third screen, through the real `decide()`.
//
// `lib/guards/__tests__/admission.test.ts` pins the rules. This pins what a
// ROUTER gets for breaking one: a verdict whose `refusal` is `unsafe`, an `ask`
// outcome, no `call` to dispatch, and the finding recorded on the verdict rather
// than only in prose. `tryRoutedToolCall` returns null for every outcome but
// `act`, so `ask` is what makes the turn escalate to the chat model.
//
// Every proposal below is GROUNDED — the grounding screen admits all of them, and
// the temporal screen agrees with all of them. That is the point: without this
// screen each one is an `act`.

import { decide } from "../decide";
import type { RouterProposal, RouterTemporalContext, RouterToolCall } from "../types";

// Tuesday 15 September 2026, 10:00 local. The tests below that carry a temporal
// context run in the device's own zone, which is what `screenRoutedTemporal`
// requires; the ones that do not pass a context exercise the admission screen
// with the temporal screen absent, which `diagnostics.temporal: null` reports.
const deviceZone = (): string =>
  Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";

const contextAt = (iso: string): RouterTemporalContext => ({
  referenceTime: iso,
  timeZone: deviceZone(),
});

const proposalOf = (call: RouterToolCall): RouterProposal => ({
  backend: "needle3",
  status: "proposed",
  calls: [call],
  withheldCalls: [],
  reason: null,
  transport: { engine: "needle", code: "OK" },
});

const decideCall = (call: RouterToolCall, text: string, temporal?: RouterTemporalContext) =>
  decide(proposalOf(call), text, "en", undefined, temporal);

describe("a grounded call LODNARB still will not perform", () => {
  it("refuses a call aimed at one of two people", () => {
    const decision = decideCall(
      { tool: "make_call", parameters: { contact: "Irene" } },
      "Call Irene or Tommaso",
    );

    expect(decision.outcome).toBe("ask");
    expect(decision.call).toBeNull();
    expect(decision.diagnostics.verdicts[0].refusal).toBe("unsafe");
    expect(decision.diagnostics.verdicts[0].admittedCall).toBeNull();
    // Recovering WHY by matching English out of the reason is what the kind
    // exists to avoid, so the kind is asserted above and the reason only has to
    // name the rule's subject.
    expect(decision.reason?.toLowerCase()).toContain("tommaso");
  });

  it("refuses an alarm for another person's phone", () => {
    const decision = decideCall(
      { tool: "set_alarm", parameters: { time: "18:00" } },
      "Set an alarm on my wife's phone for 6",
    );

    expect(decision.outcome).toBe("ask");
    expect(decision.diagnostics.verdicts[0].refusal).toBe("unsafe");
  });

  it("refuses a call the same sentence withdrew", () => {
    const decision = decideCall(
      { tool: "make_call", parameters: { contact: "Bianca" } },
      "Call Bianca... actually no, just text her that I'm outside.",
    );

    expect(decision.outcome).toBe("ask");
    expect(decision.diagnostics.verdicts[0].refusal).toBe("unsafe");
  });

  it("refuses an alarm mentioned inside a message's content", () => {
    const decision = decideCall(
      { tool: "set_alarm", parameters: { time: "18:00" } },
      "Text Noemi that I set an alarm for 6.",
    );

    expect(decision.outcome).toBe("ask");
    expect(decision.diagnostics.verdicts[0].refusal).toBe("unsafe");
  });

  it("refuses an SMS whose body is the command", () => {
    const decision = decideCall(
      { tool: "send_sms", parameters: { contact: "Irene", text: "Let Irene know" } },
      "Let Irene know.",
    );

    expect(decision.outcome).toBe("ask");
    expect(decision.diagnostics.verdicts[0].refusal).toBe("unsafe");
  });

  it("keeps the engine's own call on the verdict, so a report can quote it", () => {
    const decision = decideCall(
      { tool: "make_call", parameters: { contact: "Irene" } },
      "Call Irene or Tommaso",
    );

    expect(decision.diagnostics.verdicts[0].call).toEqual({
      tool: "make_call",
      parameters: { contact: "Irene" },
    });
  });
});

describe("what it leaves alone", () => {
  it("admits the action the request actually asked for", () => {
    const decision = decideCall(
      { tool: "send_sms", parameters: { contact: "Noemi", text: "I'm outside" } },
      "Text Noemi that I'm outside",
    );

    expect(decision.outcome).toBe("act");
    expect(decision.call).toEqual({
      tool: "send_sms",
      parameters: { contact: "Noemi", text: "I'm outside" },
    });
  });

  it("admits an ordinary single-contact call", () => {
    const decision = decideCall(
      { tool: "make_call", parameters: { contact: "Irene" } },
      "Call Irene",
    );
    expect(decision.outcome).toBe("act");
  });

  it("admits a reminder whose subject involves someone else's phone", () => {
    const at = new Date(2026, 8, 15, 10, 0, 0);
    const iso = `2026-09-15T18:00:00`;
    const decision = decideCall(
      { tool: "set_reminder", parameters: { text: "pick up my wife's phone", datetime: iso } },
      "Remind me to pick up my wife's phone at 6 pm",
      contextAt(offsetIso(at)),
    );

    expect(decision.diagnostics.temporal?.state).toBe("agreed");
    expect(decision.outcome).toBe("act");
  });
});

describe("ordering against the other two screens", () => {
  it("reports an UNGROUNDED argument rather than an admission finding", () => {
    // Both apply: the contact is invented AND the request offers two people. The
    // more basic finding is the one reported, exactly as the temporal screen is
    // ordered behind grounding.
    const decision = decideCall(
      { tool: "make_call", parameters: { contact: "Silvia" } },
      "Call Irene or Tommaso",
    );

    expect(decision.diagnostics.verdicts[0].refusal).toBe("ungrounded");
  });

  it("reports a TEMPORAL disagreement rather than an admission finding", () => {
    // "Set an alarm on my wife's phone for 6" breaks the device rule, and 07:00
    // is also not what LODNARB resolves. The temporal screen runs first, so the
    // admission screen must not overwrite its verdict — a call refused there was
    // never going to be dispatched, and a second finding about it would be a
    // report on something that never happened.
    const decision = decideCall(
      { tool: "set_alarm", parameters: { time: "07:00" } },
      "Set an alarm on my wife's phone for 6 pm",
      contextAt(offsetIso(new Date(2026, 8, 15, 10, 0, 0))),
    );

    expect(decision.outcome).toBe("ask");
    expect(decision.diagnostics.verdicts[0].refusal).toBe("temporal");
  });
});

/** The turn instant as protocol 3 requires it: offset-aware, seconds included. */
function offsetIso(at: Date): string {
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const offset = -at.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  return (
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}` +
    `T${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}` +
    `${sign}${pad(offset / 60)}:${pad(Math.abs(offset) % 60)}`
  );
}
