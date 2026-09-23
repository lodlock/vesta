// The guardrail that has to be the same guardrail for every tool.
//
// On device, three prompts with the required argument withheld produced three
// invented values and TWO different outcomes: the engine kept back a
// fabricated duration and a fabricated room, and emitted a fabricated alarm
// time. All three came with confidence 1.00.
//
// These tests hold the rule that replaces the engine's own inconsistency:
// every required argument of every spike tool needs evidence in the user's
// words, and confidence is nowhere in the decision.

import type { NeedleCall } from "../envelope";
import { hasEvidenceRule, requiredArguments, screenCall, screenCalls, suppressionNotice } from "../grounding";
import { SPIKE_TOOLS } from "../tools";

const call = (name: string, args: Record<string, unknown>): NeedleCall => ({
  name,
  arguments: args,
});

describe("required-argument grounding", () => {
  // ── the three device observations ─────────────────────────────────────────

  it('suppresses the invented alarm time from "Wake me up."', () => {
    // The one the engine emitted. It is the reason this module exists.
    const verdict = screenCall(call("set_alarm", { time: "07:00" }), "Wake me up.");

    expect(verdict.admitted).toBe(false);
    expect(verdict.reason).toContain("time");
    expect(verdict.requiredArguments).toEqual([
      { name: "time", state: "ungrounded", evidence: null },
    ]);
  });

  it('suppresses the invented duration from "Set a timer."', () => {
    const verdict = screenCall(call("set_timer", { duration_seconds: 600 }), "Set a timer.");
    expect(verdict.admitted).toBe(false);
    expect(verdict.reason).toContain("duration_seconds");
  });

  it('suppresses the invented room from "Turn off the light."', () => {
    const verdict = screenCall(
      call("control_light", { room: "living room", action: "off" }),
      "Turn off the light.",
    );

    expect(verdict.admitted).toBe(false);
    expect(verdict.reason).toContain("room");
    // `action` was genuinely said, and is not swept up in the refusal.
    expect(verdict.requiredArguments).toContainEqual({
      name: "action",
      state: "grounded",
      evidence: "off",
    });
  });

  it("gives all three the same outcome, which the engine did not", () => {
    const outcomes = [
      screenCall(call("set_timer", { duration_seconds: 600 }), "Set a timer."),
      screenCall(call("set_alarm", { time: "07:00" }), "Wake me up."),
      screenCall(
        call("control_light", { room: "living room", action: "off" }),
        "Turn off the light.",
      ),
    ];
    expect(outcomes.map((v) => v.admitted)).toEqual([false, false, false]);
  });

  // ── confidence is not a safety gate ───────────────────────────────────────

  it("has nowhere to pass a confidence score", () => {
    // Stated as a type-level fact, because the device evidence is that a
    // fabricated value and a certain one are the same value: the invented
    // 07:00 and the invented 600 both arrived at confidence 1.00. The screen
    // therefore never hands the score to the gate, and it could not.
    expect(screenCall.length).toBe(2);
  });

  it("suppresses a fabricated argument that the engine shipped inside the call", () => {
    // Even a confidence smuggled in as an argument changes nothing: it is not
    // a required argument of the tool, so it is not consulted either way.
    const verdict = screenCall(
      call("set_alarm", { time: "07:00", confidence: 1 }),
      "Wake me up.",
    );
    expect(verdict.admitted).toBe(false);
  });

  // ── the positives must still pass ─────────────────────────────────────────

  it('admits the alarm from "Wake me at 7:30 tomorrow."', () => {
    const verdict = screenCall(call("set_alarm", { time: "07:30" }), "Wake me at 7:30 tomorrow.");
    expect(verdict.admitted).toBe(true);
    expect(verdict.requiredArguments[0].evidence).toBe("7:30");
  });

  it("admits an alarm grounded on a duration rather than a clock time", () => {
    const verdict = screenCall(call("set_alarm", { time: "07:50" }), "Wake me in twenty minutes.");
    expect(verdict.admitted).toBe(true);
  });

  it('admits the light from "Turn off the kitchen light."', () => {
    const verdict = screenCall(
      call("control_light", { room: "kitchen", action: "off" }),
      "Turn off the kitchen light.",
    );
    expect(verdict.admitted).toBe(true);
  });

  it('admits the app from "Open Spotify."', () => {
    expect(screenCall(call("open_app", { app_name: "Spotify" }), "Open Spotify.").admitted).toBe(
      true,
    );
  });

  it("admits a room it has never heard of, when the user said it", () => {
    // The check is evidence in the user's words, not a vocabulary of rooms.
    const verdict = screenCall(
      call("control_light", { room: "snug", action: "on" }),
      "Turn on the snug light.",
    );
    expect(verdict.admitted).toBe(true);
  });

  // ── grounding is not correctness ──────────────────────────────────────────

  it("ADMITS the wrong unit conversion, because the duration was grounded", () => {
    // The device returned duration_seconds = 20 for "20 minutes". That is a
    // semantic failure and it is recorded as one; it is not a grounding
    // failure, and a gate that refused it would be refusing a request the user
    // plainly made. Normalizing units here would hide the benchmark result.
    const wrong = screenCall(call("set_timer", { duration_seconds: 20 }), "Set a timer for 20 minutes.");
    const right = screenCall(
      call("set_timer", { duration_seconds: 1200 }),
      "Set a timer for 20 minutes.",
    );

    expect(wrong.admitted).toBe(true);
    expect(right.admitted).toBe(true);
    expect(wrong.requiredArguments[0].evidence).toBe("20 minutes");
  });

  // ── word boundaries ───────────────────────────────────────────────────────

  it("does not ground an invented on/off on a word that merely contains it", () => {
    const verdict = screenCall(
      call("control_light", { room: "bedroom", action: "on" }),
      "Monday in the bedroom was long.",
    );
    expect(verdict.admitted).toBe(false);
    expect(verdict.reason).toContain("action");
  });

  // ── shape of the call itself ──────────────────────────────────────────────

  it("refuses a call that omits a required argument entirely", () => {
    const verdict = screenCall(call("control_light", { action: "off" }), "Turn off the light.");
    expect(verdict.admitted).toBe(false);
    expect(verdict.reason).toContain("missing required room");
  });

  it("treats an empty string as missing, not as a grounded value", () => {
    const verdict = screenCall(call("open_app", { app_name: "  " }), "Open it.");
    expect(verdict.admitted).toBe(false);
  });

  it("refuses a tool it does not know", () => {
    const verdict = screenCall(call("launch_missiles", {}), "Do the thing.");
    expect(verdict.admitted).toBe(false);
    expect(verdict.reason).toContain("unknown tool");
  });

  it("screens each call in a multi-call response independently", () => {
    const verdicts = screenCalls(
      [
        call("open_app", { app_name: "Spotify" }),
        call("set_alarm", { time: "07:00" }),
      ],
      "Open Spotify.",
    );

    expect(verdicts.map((v) => v.admitted)).toEqual([true, false]);
    expect(suppressionNotice(verdicts)).toContain("set_alarm");
  });

  it("says nothing when every call was admitted", () => {
    const verdicts = screenCalls([call("open_app", { app_name: "Spotify" })], "Open Spotify.");
    expect(suppressionNotice(verdicts)).toBeNull();
  });
});

describe("the rule table covers every tool", () => {
  // The inconsistency on device was per-tool. A table that silently lacked a
  // rule would reproduce it exactly, so the coverage is asserted rather than
  // maintained by hand.
  it.each(SPIKE_TOOLS.map((tool) => tool.name))("%s has a rule for every required argument", (name) => {
    const required = requiredArguments(name);
    expect(required.length).toBeGreaterThan(0);
    for (const argument of required) {
      expect(hasEvidenceRule(name, argument)).toBe(true);
    }
  });

  it("suppresses an ungrounded required argument for EVERY tool, uniformly", () => {
    // One fabricated value per required slot, against a sentence that says
    // nothing. Every tool must refuse; none may be the odd one out.
    const nothingWasSaid = "Do something for me.";

    for (const tool of SPIKE_TOOLS) {
      for (const target of requiredArguments(tool.name)) {
        const args: Record<string, unknown> = {};
        for (const name of requiredArguments(tool.name)) {
          args[name] = name === "action" ? "off" : "invented";
        }
        args[target] = target === "duration_seconds" ? 600 : "invented";
        if (target === "action") args.action = "on";

        const verdict = screenCall(call(tool.name, args), nothingWasSaid);
        expect({ tool: tool.name, target, admitted: verdict.admitted }).toEqual({
          tool: tool.name,
          target,
          admitted: false,
        });
      }
    }
  });
});
