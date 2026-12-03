// Turning a proposal into a decision — the half of routing that needs no device.
//
// Every property here is the reason `RouterProposal` and `RouterDecision` are two
// types. A backend cannot reach `act`; only this function can, and only for a call
// that passed the screen.

import { decide } from "../decide";
import type { RouterCallScreen } from "../screen";
import type { RouterProposal, RouterRefusalKind, RouterToolCall } from "../types";

function proposal(over: Partial<RouterProposal> = {}): RouterProposal {
  return {
    backend: "needle3",
    status: "proposed",
    calls: [],
    withheldCalls: [],
    reason: null,
    transport: { engine: "needle", code: "OK", roundTripMs: 412, nativeMs: 388 },
    ...over,
  };
}

const call = (tool: string, parameters: Record<string, unknown> = {}): RouterToolCall => ({
  tool,
  parameters,
});

/** A screen that admits everything. Isolates the outcome logic from the rules. */
const admitAll: RouterCallScreen = (c) => ({
  call: c,
  admitted: true,
  refusal: null,
  reason: null,
  requiredArguments: [],
  optionalArguments: [],
  strippedArguments: [],
  admittedCall: c,
});

/** A screen that refuses everything with a chosen kind. */
const refuseAllWith =
  (refusal: RouterRefusalKind): RouterCallScreen =>
  (c) => ({
    call: c,
    admitted: false,
    refusal,
    reason: `${c.tool} refused (${refusal})`,
    requiredArguments: [],
    optionalArguments: [],
    strippedArguments: [],
    admittedCall: null,
  });

const refuseAll = refuseAllWith("missing-slot");

describe("outcomes", () => {
  it("acts on a single admitted call", () => {
    const decision = decide(
      proposal({ calls: [call("set_timer", { minutes: 20 })] }),
      "Set a timer for 20 minutes.",
      "en",
      admitAll,
    );
    expect(decision.outcome).toBe("act");
    expect(decision.call).toEqual(call("set_timer", { minutes: 20 }));
    expect(decision.reason).toBeNull();
  });

  it("answers chat when the engine proposed nothing", () => {
    // A routing ANSWER, not a failure, so it carries no reason: nothing is wrong.
    const decision = decide(
      proposal({ status: "no-call" }),
      "Monday is a terrible name for a cat.",
    );
    expect(decision.outcome).toBe("chat");
    expect(decision.call).toBeNull();
    expect(decision.reason).toBeNull();
  });

  it("asks rather than chats when a required slot is missing", () => {
    // The distinction that has cost real bugs twice in the deterministic layer: a
    // refusal has something to say, and handing the turn on as though no action
    // had been proposed loses that it was.
    const decision = decide(
      proposal({ calls: [call("set_alarm")] }),
      "Wake me up.",
      "en",
      refuseAll,
    );
    expect(decision.outcome).toBe("ask");
    expect(decision.call).toBeNull();
    expect(decision.reason).toBe("set_alarm refused (missing-slot)");
  });

  it("reports every user-facing refusal, not just the first", () => {
    const decision = decide(
      proposal({ calls: [call("set_alarm"), call("set_timer")] }),
      "Sort my morning out.",
      "en",
      refuseAll,
    );
    expect(decision.reason).toBe(
      "set_alarm refused (missing-slot); set_timer refused (missing-slot)",
    );
  });

  it("refuses a multi-action proposal instead of picking one", () => {
    // LODNARB has no execution semantics for several actions in one turn — no
    // ordering, no partial-failure story, no single confirmation to show. Silently
    // running the first would act on something the user never saw.
    const decision = decide(
      proposal({ calls: [call("set_timer"), call("set_alarm")] }),
      "Timer and an alarm please.",
      "en",
      admitAll,
    );
    expect(decision.outcome).toBe("ask");
    expect(decision.call).toBeNull();
    expect(decision.reason).toContain("2 actions at once");
    expect(decision.reason).toContain("set_timer, set_alarm");
  });

  it("passes an unavailable backend straight through", () => {
    const decision = decide(
      proposal({ status: "unavailable", reason: "this build has no router module" }),
      "Set a timer for 20 minutes.",
    );
    expect(decision.outcome).toBe("unavailable");
    expect(decision.reason).toBe("this build has no router module");
  });

  it("keeps an error distinct from an unavailable backend", () => {
    // Different problems with different fixes: one is a configuration answer, the
    // other is a fault.
    const decision = decide(
      proposal({ status: "error", reason: "the engine call failed" }),
      "Set a timer for 20 minutes.",
    );
    expect(decision.outcome).toBe("error");
    expect(decision.reason).toBe("the engine call failed");
  });
});

describe("the refusal kind decides the outcome, not the prose", () => {
  it("treats a classified-as-conversation proposal as chat", () => {
    // `general_chat` is an outcome, not an action. Reporting it as a refusal would
    // invent a problem out of the router doing its job.
    const decision = decide(
      proposal({ calls: [call("general_chat")] }),
      "What do you make of Moby Dick?",
      "en",
      refuseAllWith("not-an-action"),
    );
    expect(decision.outcome).toBe("chat");
    expect(decision.reason).toBeNull();
  });

  it("treats an unknown tool as an error, not a question for the user", () => {
    // A tool this build cannot dispatch is a model/app mismatch. Asking the user
    // about it would blame them for a version skew.
    const decision = decide(
      proposal({ calls: [call("control_light")] }),
      "Turn off the kitchen light.",
      "en",
      refuseAllWith("unknown-tool"),
    );
    expect(decision.outcome).toBe("error");
    expect(decision.reason).toContain("control_light");
  });

  it("treats an invented argument as a question, not a fault", () => {
    const decision = decide(
      proposal({ calls: [call("set_alarm", { time: "07:00" })] }),
      "Wake me up.",
      "en",
      refuseAllWith("ungrounded"),
    );
    expect(decision.outcome).toBe("ask");
  });

  it("prefers the user-facing refusal when kinds are mixed", () => {
    // One unknown tool must not turn a real missing-slot refusal into a fault, and
    // the reason names only what the user can act on.
    const screen: RouterCallScreen = (c) =>
      c.tool === "control_light"
        ? {
            call: c,
            admitted: false,
            refusal: "unknown-tool",
            reason: "unknown tool",
            requiredArguments: [],
            optionalArguments: [],
            strippedArguments: [],
            admittedCall: null,
          }
        : {
            call: c,
            admitted: false,
            refusal: "missing-slot",
            reason: "set_alarm needs time",
            requiredArguments: [],
            optionalArguments: [],
            strippedArguments: [],
            admittedCall: null,
          };
    const decision = decide(
      proposal({ calls: [call("control_light"), call("set_alarm")] }),
      "Sort the room out.",
      "en",
      screen,
    );
    expect(decision.outcome).toBe("ask");
    expect(decision.reason).toBe("set_alarm needs time");
  });
});

describe("diagnostics", () => {
  it("says which backend handled the request, and which engine answered", () => {
    const decision = decide(
      proposal({ calls: [call("set_timer")] }),
      "Set a timer for 20 minutes.",
      "en",
      admitAll,
    );
    expect(decision.diagnostics.backend).toBe("needle3");
    expect(decision.diagnostics.backendLabel).toBe("Needle 3");
    expect(decision.diagnostics.engine).toBe("needle");
  });

  it("reports the engine the HOST named, not the backend's own", () => {
    // The whole reason the engine is echoed back. A host that answered with a
    // different engine than the one asked for is the failure the parameter exists
    // to make visible, and it can only be seen if the answer says which ran.
    const decision = decide(
      proposal({ transport: { engine: "something-else", code: "OK" } }),
      "Set a timer for 20 minutes.",
    );
    expect(decision.diagnostics.engine).toBe("something-else");
  });

  it("carries timings through unchanged, absences included", () => {
    const decision = decide(
      proposal({ transport: { engine: "needle", code: "OK", roundTripMs: 412 } }),
      "hello",
    );
    expect(decision.diagnostics.transport.roundTripMs).toBe(412);
    // Absent, not zero. A 0 on a queue row reads as proof of no contention.
    expect(decision.diagnostics.transport.queuedMs).toBeUndefined();
  });

  it("records calls the engine itself withheld, without trusting them", () => {
    const decision = decide(
      proposal({ status: "no-call", withheldCalls: [call("set_timer", { minutes: 10 })] }),
      "Set a timer.",
    );
    expect(decision.outcome).toBe("chat");
    expect(decision.call).toBeNull();
    expect(decision.diagnostics.withheldCalls).toEqual([call("set_timer", { minutes: 10 })]);
  });

  it("carries raw output only when the proposal had it", () => {
    expect(decide(proposal(), "hello").diagnostics.raw).toBeUndefined();
    expect(decide(proposal({ raw: "{}" }), "hello").diagnostics.raw).toBe("{}");
  });

  it("has nowhere to carry a confidence score", () => {
    const decision = decide(
      proposal({ calls: [call("set_timer")] }),
      "Set a timer for 20 minutes.",
      "en",
      admitAll,
    );
    expect(JSON.stringify(decision).toLowerCase()).not.toContain("confidence");
  });
});

describe("the real v2 screen is the one that decides", () => {
  // No substituted screen: this is the wiring to `lib/router/grounding.ts`, and it
  // is the property that makes every test above worth having. The tool names are
  // the ones LODNARB actually dispatches.
  it("admits a grounded call", () => {
    const decision = decide(
      proposal({ calls: [call("set_timer", { minutes: 20 })] }),
      "Set a timer for 20 minutes.",
    );
    expect(decision.outcome).toBe("act");
    expect(decision.call).toEqual(call("set_timer", { minutes: 20 }));
  });

  it("refuses a required argument the user never gave", () => {
    // The device finding, screened: "Wake me up." contains no time, and 07:00
    // arrived at confidence 1.00 and was emitted by the engine.
    const decision = decide(
      proposal({ calls: [call("set_alarm", { time: "07:00" })] }),
      "Wake me up.",
    );
    expect(decision.outcome).toBe("ask");
    expect(decision.call).toBeNull();
    expect(decision.reason).toContain("set_alarm");
  });

  it("admits a value that is grounded and wrong", () => {
    // Grounding is not correctness. The user did say a duration, so `2` is
    // grounded and wrong by a factor of 60. Normalizing it here would turn a
    // measurable defect into a hidden one; the dispatcher normalizes and the eval
    // corpus measures.
    const decision = decide(
      proposal({ calls: [call("set_timer", { minutes: 2 })] }),
      "Set a timer for two hours.",
    );
    expect(decision.outcome).toBe("act");
  });

  it("reports a v1 tool as an error rather than asking the user about it", () => {
    // `control_light` was the spike's toy schema. A model trained on v1 talking to
    // a v2 build is a version skew, not a user mistake.
    const decision = decide(
      proposal({ calls: [call("control_light", { room: "kitchen", action: "off" })] }),
      "Turn off the kitchen light.",
    );
    expect(decision.outcome).toBe("error");
    expect(decision.reason).toContain("unknown tool");
  });

  it("answers chat for a general_chat proposal", () => {
    const decision = decide(
      proposal({ calls: [call("general_chat")] }),
      "Tell me about capybaras.",
    );
    expect(decision.outcome).toBe("chat");
  });
});
