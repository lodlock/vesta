// Tool schema v2 grounding.
//
// Two kinds of test here, and the first kind matters more. The COVERAGE tests
// walk `MVP_TOOLS` and fail if the table has drifted from the registry — a tool
// that gains a required argument must fail loudly here rather than quietly
// acquiring an unscreened slot. The BEHAVIOUR tests are the cases, including every
// fabrication the spike observed on device.

import { MVP_TOOLS } from "../../tools/tool-registry";
import {
  NO_REQUIRED_ARGUMENTS,
  hasEvidenceRule,
  requiredArguments,
  screenToolCallV2,
} from "../grounding";
import type { RouterToolCall } from "../types";

const call = (tool: string, parameters: Record<string, unknown> = {}): RouterToolCall => ({
  tool,
  parameters,
});

const screen = (tool: string, params: Record<string, unknown>, text: string, lang: "en" | "it" = "en") =>
  screenToolCallV2(call(tool, params), text, lang);

// ── coverage ────────────────────────────────────────────────────────────────

describe("the table covers the tool surface it claims to", () => {
  it("reads its required arguments from the registry, not a copy", () => {
    // If this ever disagrees, the table is screening a surface that moved on.
    for (const tool of MVP_TOOLS) {
      expect(requiredArguments(tool.name)).toEqual(tool.parameters.required);
    }
  });

  it("has an evidence rule for every required argument of every tool", () => {
    const missing: string[] = [];
    for (const tool of MVP_TOOLS) {
      for (const argument of tool.parameters.required) {
        if (!hasEvidenceRule(tool.name, argument)) {
          missing.push(`${tool.name}.${argument}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("names the tools that have nothing to screen, rather than leaving them implicit", () => {
    // "No required arguments" and "somebody forgot the rules" look identical from
    // the outside and mean opposite things. This is the list, asserted against the
    // registry so it cannot rot.
    const withNoRequired = MVP_TOOLS.filter(
      (tool) => tool.parameters.required.length === 0 && tool.name !== "general_chat",
    ).map((tool) => tool.name);
    expect(withNoRequired.sort()).toEqual([...NO_REQUIRED_ARGUMENTS].sort());
  });

  it("admits a no-required-argument tool, and says so plainly", () => {
    // Grounding can refuse nothing here; classification is the only defence, and
    // the eval corpus carries the traps. Asserted so nobody later reads an
    // admission as evidence the screen looked at something.
    for (const tool of NO_REQUIRED_ARGUMENTS) {
      const verdict = screen(tool, {}, "My calendar is a disaster this week.");
      expect(verdict.admitted).toBe(true);
      expect(verdict.requiredArguments).toEqual([]);
    }
  });

  it("covers every registry tool with some verdict", () => {
    // No tool falls off the end into an exception.
    for (const tool of MVP_TOOLS) {
      expect(() => screen(tool.name, {}, "hello")).not.toThrow();
    }
  });
});

// ── the device findings ─────────────────────────────────────────────────────

describe("the fabrications observed on device are refused", () => {
  it('refuses an invented alarm time for "Wake me up."', () => {
    const verdict = screen("set_alarm", { time: "07:00" }, "Wake me up.");
    expect(verdict.admitted).toBe(false);
    expect(verdict.refusal).toBe("ungrounded");
    expect(verdict.requiredArguments).toEqual([
      { name: "time", state: "ungrounded", evidence: null },
    ]);
  });

  it('refuses an invented duration for "Set a timer."', () => {
    const verdict = screen("set_timer", { minutes: 10 }, "Set a timer.");
    expect(verdict.admitted).toBe(false);
    expect(verdict.refusal).toBe("ungrounded");
  });

  it("refuses a reminder time nothing in the request could have supplied", () => {
    // The production bug this rule generalizes: "How do you handle different
    // tenses in Latin? Actually, cancel." set a reminder for 11:30.
    const verdict = screen(
      "set_reminder",
      { text: "Latin tenses", datetime: "2026-09-23T11:30:00" },
      "How do you handle different tenses in Latin?",
    );
    expect(verdict.admitted).toBe(false);
    expect(verdict.refusal).toBe("ungrounded");
  });
});

// ── temporal slots ──────────────────────────────────────────────────────────

describe("temporal arguments", () => {
  it.each([
    ["set_alarm", { time: "07:30" }, "Wake me at 7:30 tomorrow."],
    ["set_alarm", { time: "19:00" }, "Set an alarm for tonight."],
    ["set_timer", { minutes: 20 }, "Set a timer for 20 minutes."],
    ["set_timer", { minutes: 120 }, "Set a timer for two hours."],
    ["set_timer", { minutes: 30 }, "Timer for half an hour."],
  ])("admits %s when the request states a time or duration", (tool, params, text) => {
    expect(screen(tool, params, text).admitted).toBe(true);
  });

  it("grounds a converted unit without requiring the number verbatim", () => {
    // "20 minutes" is 20 and "two hours" is 120, so the value never appears in the
    // request. What must be there is a stated duration.
    const verdict = screen("set_timer", { minutes: 120 }, "Set a timer for two hours.");
    expect(verdict.requiredArguments[0].state).toBe("grounded");
    expect(verdict.requiredArguments[0].evidence).toBeTruthy();
  });

  it("admits an Italian request in an English session", () => {
    // The recognizer's language is not always the app's. Refusing a real Italian
    // request because the session is English would be the worse failure.
    expect(screen("set_timer", { minutes: 5 }, "metti un timer di 5 minuti", "en").admitted).toBe(
      true,
    );
  });
});

// ── word-overlap slots ──────────────────────────────────────────────────────

describe("copied and lightly rephrased arguments", () => {
  it("admits an event title built from the request's words", () => {
    // "lunch with Ana tomorrow" legitimately becomes "Lunch with Ana". A verbatim
    // whole-string rule would refuse most real events.
    const verdict = screen(
      "create_event",
      { title: "Lunch with Ana", start: "2026-09-24T13:00:00" },
      "Put lunch with Ana in the calendar tomorrow.",
    );
    expect(verdict.admitted).toBe(true);
  });

  it("refuses an event whose subject came from nowhere, even with a real time", () => {
    // An event with a real time and an invented subject is exactly as wrong as the
    // reverse, which is why title and start have separate rules.
    const verdict = screen(
      "create_event",
      { title: "Dentist appointment", start: "2026-09-24T13:00:00" },
      "Put something in the calendar for tomorrow at one.",
    );
    expect(verdict.admitted).toBe(false);
    expect(verdict.refusal).toBe("ungrounded");
    expect(verdict.requiredArguments.find((a) => a.name === "title")?.state).toBe("ungrounded");
    expect(verdict.requiredArguments.find((a) => a.name === "start")?.state).toBe("grounded");
  });

  it("admits a destination the user named", () => {
    expect(screen("navigate_to", { destination: "Colosseum" }, "Take me to the Colosseum.").admitted).toBe(
      true,
    );
  });

  it("refuses a destination the user did not name", () => {
    const verdict = screen("navigate_to", { destination: "Rome Airport" }, "Start navigation.");
    expect(verdict.admitted).toBe(false);
  });

  it("does not let a stopword ground an invented value", () => {
    // A rule that counted "to" or "the" as evidence would admit any destination at
    // all on the strength of the request containing the word "to".
    const verdict = screen("navigate_to", { destination: "the office" }, "Take me to it.");
    expect(verdict.admitted).toBe(false);
  });

  it("admits a contact the user named", () => {
    expect(screen("make_call", { contact: "Ana" }, "Call Ana.").admitted).toBe(true);
  });

  it("refuses a contact the user did not name", () => {
    expect(screen("make_call", { contact: "Marco" }, "Call my mother.").admitted).toBe(false);
  });

  it("admits a phone number formatted differently from the request", () => {
    // Formatting is not evidence. The digits are.
    expect(
      screen("make_call", { contact: "+39 333 1234567" }, "Call +393331234567 please.").admitted,
    ).toBe(true);
  });

  it("does not ground a name against an unrelated number", () => {
    expect(screen("make_call", { contact: "Marco" }, "Call 3331234567.").admitted).toBe(false);
  });

  it("screens both arguments of an SMS independently", () => {
    const ok = screen(
      "send_sms",
      { contact: "Ana", text: "running late" },
      "Text Ana that I'm running late.",
    );
    expect(ok.admitted).toBe(true);

    const invented = screen(
      "send_sms",
      { contact: "Ana", text: "I'll bring the documents" },
      "Text Ana.",
    );
    expect(invented.admitted).toBe(false);
    expect(invented.requiredArguments.find((a) => a.name === "text")?.state).toBe("ungrounded");
  });

  it("admits an Italian destination with accented letters", () => {
    // Accented characters must survive tokenization; a rule that split them apart
    // would make every Italian place name a series of one-letter tokens.
    expect(
      screen("navigate_to", { destination: "Città Studi" }, "portami a Città Studi", "it").admitted,
    ).toBe(true);
  });
});

// ── failing closed ──────────────────────────────────────────────────────────

describe("a clitic is not a different word", () => {
  // Found by the protocol-3 corpus audit: 21 expectations the corpus calls
  // correct and the required-argument screen refused. Two of the three classes
  // were this one tokenizer fact. English writes a possessive as a suffix and
  // Italian writes an article as a prefix, both across an apostrophe, and the
  // tokenizer kept each as a single token — so the word the user plainly said
  // was invisible to the comparison.

  it("grounds an English possessive against its stem", () => {
    // WAS: refused. "marco's" and "marco" were unrelated tokens.
    expect(screen("navigate_to", { destination: "Marco" }, "Drive me to Marco's place").admitted).toBe(true);
    expect(screen("make_call", { contact: "Marco" }, "Call Marco's mobile").admitted).toBe(true);
    expect(screen("navigate_to", { destination: "doctor" }, "Take me to the doctor's").admitted).toBe(true);
  });

  it("still grounds the possessive form itself", () => {
    // The stem is emitted ALONGSIDE the original, so a value that quotes the
    // user verbatim is unaffected.
    expect(screen("navigate_to", { destination: "Marco's" }, "Drive me to Marco's").admitted).toBe(true);
  });

  it("grounds an Italian elided article against the noun", () => {
    // WAS: refused. "all'aeroporto" was one token and "aeroporto" was not in it.
    expect(screen("navigate_to", { destination: "aeroporto" }, "Portami all'aeroporto", "it").admitted).toBe(true);
    expect(screen("make_call", { contact: "ufficio" }, "Chiama l'ufficio", "it").admitted).toBe(true);
    expect(screen("navigate_to", { destination: "ospedale" }, "Naviga verso l'ospedale", "it").admitted).toBe(true);
  });

  it("still grounds the elided form itself", () => {
    expect(screen("navigate_to", { destination: "all'aeroporto" }, "Portami all'aeroporto", "it").admitted).toBe(true);
  });

  // ── the negative controls ───────────────────────────────────────────────
  //
  // Each one is a value the request does NOT support, close enough to the fixed
  // cases that a looser rule would have admitted it.

  it("does not admit the article as a destination", () => {
    // The prefix is never emitted as a token of its own — only the part after
    // the apostrophe — so "all" grounds nothing.
    expect(screen("navigate_to", { destination: "all" }, "Portami all'aeroporto", "it").admitted).toBe(false);
  });

  it("does not admit a different noun from the same sentence shape", () => {
    expect(screen("navigate_to", { destination: "stazione" }, "Portami all'aeroporto", "it").admitted).toBe(false);
    expect(screen("make_call", { contact: "elettricista" }, "Chiama l'idraulico", "it").admitted).toBe(false);
    expect(screen("navigate_to", { destination: "Luca" }, "Drive me to Marco's place").admitted).toBe(false);
  });

  it("does not split an apostrophe that is not a clitic", () => {
    // "o'clock" is one word. Splitting on every apostrophe would make "clock" a
    // token the user never said, and a contact named that would ground itself.
    expect(screen("make_call", { contact: "clock" }, "Call the shop at eight o'clock").admitted).toBe(false);
  });
});

describe("failing closed", () => {
  it("reports a missing argument as missing, not ungrounded", () => {
    // Different problems: one the user can fix, one the model caused.
    const verdict = screen("set_alarm", {}, "Wake me at 7:30.");
    expect(verdict.refusal).toBe("missing-slot");
    expect(verdict.requiredArguments).toEqual([
      { name: "time", state: "missing", evidence: null },
    ]);
  });

  it.each([[""], ["   "], [null], [undefined]])("treats %p as missing", (value) => {
    expect(screen("navigate_to", { destination: value }, "Take me to the Colosseum.").refusal).toBe(
      "missing-slot",
    );
  });

  it("reports missing before ungrounded when both apply", () => {
    // The more basic problem, and the one the user can act on.
    const verdict = screen("send_sms", { contact: "Marco" }, "Send a text.");
    expect(verdict.refusal).toBe("missing-slot");
  });

  it("refuses a tool this build cannot dispatch", () => {
    const verdict = screen("control_light", { room: "kitchen" }, "Turn off the kitchen light.");
    expect(verdict.refusal).toBe("unknown-tool");
    expect(verdict.reason).toContain("control_light");
  });

  it("refuses the spike's v1 argument name on a tool that survived", () => {
    // v1's `set_timer` took `duration_seconds`; v2's takes `minutes`. A v1 model
    // talking to this build supplies neither of the other's slots, so the required
    // one is simply absent.
    const verdict = screen("set_timer", { duration_seconds: 1200 }, "Set a timer for 20 minutes.");
    expect(verdict.admitted).toBe(false);
    expect(verdict.refusal).toBe("missing-slot");
  });

  it("classifies general_chat as an outcome rather than a tool", () => {
    const verdict = screen("general_chat", {}, "Tell me about capybaras.");
    expect(verdict.admitted).toBe(false);
    expect(verdict.refusal).toBe("not-an-action");
  });
});

describe("there is nowhere to pass a confidence score", () => {
  it("a score smuggled in as a fourth argument changes nothing", () => {
    // Structural, not advisory: a fabricated 07:00 arrived at confidence 1.00 on
    // device and was emitted. The signature takes a call, the request and a
    // language; anything else is not read, and this asserts that rather than
    // asserting an arity (a defaulted parameter does not count toward `.length`,
    // so arity is the wrong thing to measure).
    const smuggle = screenToolCallV2 as unknown as (...args: unknown[]) => unknown;
    expect(smuggle(call("set_alarm", { time: "07:00" }), "Wake me up.", "en", 1)).toEqual(
      screenToolCallV2(call("set_alarm", { time: "07:00" }), "Wake me up.", "en"),
    );
  });
});
