// Per-turn tool accounting: the bound, the repeat rules, and — just as
// important — what it must never refuse.
//
// Everything here is backend-neutral by construction: the ledger takes a tool
// name, arguments and a raw fingerprint, and there is nowhere to pass a lane.
// The loop that motivated it was observed on one backend (`docs/BUGS.md` #3),
// and a rule written against that backend would not have protected the others.

import {
  createToolLoopLedger,
  toolCallFingerprint,
  toolLoopMessage,
  MAX_TOOL_HOPS_PER_TURN,
} from "../tool-loop";

describe("the call fingerprint", () => {
  it("is the same call whatever order the model emitted the keys in", () => {
    // Key order is a property of how a model happened to serialize JSON, not
    // of what the call does. A fingerprint that disagreed would miss exactly
    // the repeat it exists to find.
    expect(toolCallFingerprint("set_alarm", { time: "07:00", label: "gym" })).toBe(
      toolCallFingerprint("set_alarm", { label: "gym", time: "07:00" }),
    );
  });

  it("is a different call when an argument differs", () => {
    expect(toolCallFingerprint("set_timer", { minutes: 5 })).not.toBe(
      toolCallFingerprint("set_timer", { minutes: 10 }),
    );
  });

  it("is a different call when the tool differs", () => {
    expect(toolCallFingerprint("set_timer", {})).not.toBe(
      toolCallFingerprint("set_alarm", {}),
    );
  });

  it("sorts nested objects too, and drops undefined the way JSON does", () => {
    expect(toolCallFingerprint("x", { a: { b: 1, c: 2 } })).toBe(
      toolCallFingerprint("x", { a: { c: 2, b: 1 } }),
    );
    expect(toolCallFingerprint("x", { a: 1 })).toBe(
      toolCallFingerprint("x", { a: 1, b: undefined }),
    );
  });
});

describe("what the ledger refuses", () => {
  it("refuses the same tool with the same arguments twice in one turn", () => {
    const loop = createToolLoopLedger();
    expect(loop.admit("set_timer", { minutes: 5 }).allowed).toBe(true);
    const second = loop.admit("set_timer", { minutes: 5 });
    expect(second.allowed).toBe(false);
    if (!second.allowed) {
      expect(second.rule).toBe("repeat-in-turn");
      expect(second.reason).toContain("already run on this turn");
    }
  });

  it("bounds the number of dispatches per turn, with the rule named", () => {
    const loop = createToolLoopLedger();
    for (let i = 0; i < MAX_TOOL_HOPS_PER_TURN; i++) {
      expect(loop.admit("set_timer", { minutes: i }).allowed).toBe(true);
    }
    const over = loop.admit("set_timer", { minutes: 99 });
    expect(over.allowed).toBe(false);
    if (!over.allowed) {
      expect(over.rule).toBe("hop-limit");
      expect(over.hop).toBe(MAX_TOOL_HOPS_PER_TURN + 1);
    }
    expect(loop.hops()).toBe(MAX_TOOL_HOPS_PER_TURN);
  });

  it("reports a pass whose raw output is byte-identical to an earlier pass", () => {
    const loop = createToolLoopLedger();
    expect(loop.notePass("abc123")).toBeNull();
    const repeat = loop.notePass("abc123");
    expect(repeat?.rule).toBe("identical-payload");
    expect(repeat?.reason).toContain("byte-identical");
  });

  it("keeps every refusal, in order, for the trace", () => {
    const loop = createToolLoopLedger();
    loop.admit("set_timer", { minutes: 5 });
    loop.admit("set_timer", { minutes: 5 });
    loop.notePass("x");
    loop.notePass("x");
    expect(loop.refusals().map((r) => r.rule)).toEqual([
      "repeat-in-turn",
      "identical-payload",
    ]);
  });
});

describe("what the ledger must NEVER refuse", () => {
  it("admits the same tool with different arguments", () => {
    // A timer with an earlier warning is exactly this shape, and it is one
    // legitimate request.
    const loop = createToolLoopLedger();
    expect(loop.admit("set_timer", { minutes: 25 }).allowed).toBe(true);
    expect(loop.admit("set_timer", { minutes: 20 }).allowed).toBe(true);
  });

  it("admits the same call again on a LATER turn", () => {
    // A fresh ledger per turn is the whole mechanism. "Set a 5 minute timer"
    // twice in a row is the most ordinary thing in the product.
    const first = createToolLoopLedger();
    expect(first.admit("set_timer", { minutes: 5 }).allowed).toBe(true);
    const second = createToolLoopLedger();
    expect(second.admit("set_timer", { minutes: 5 }).allowed).toBe(true);
  });

  it("does not count a refused call against the hop budget", () => {
    const loop = createToolLoopLedger();
    loop.admit("set_timer", { minutes: 5 });
    loop.admit("set_timer", { minutes: 5 }); // refused
    expect(loop.hops()).toBe(1);
  });

  it("treats different raw output as different, however similar", () => {
    const loop = createToolLoopLedger();
    expect(loop.notePass("aaa")).toBeNull();
    expect(loop.notePass("aab")).toBeNull();
  });
});

describe("what the user is told", () => {
  it("names the shape of the failure without naming the mechanism", () => {
    // A fingerprint is a diagnostics fact, not an answer. The precise reason
    // lives in the turn trace, where a reader can act on it.
    for (const lang of ["en", "it"] as const) {
      for (const rule of ["hop-limit", "repeat-in-turn", "identical-payload"] as const) {
        const message = toolLoopMessage(rule, lang);
        expect(message.length).toBeGreaterThan(20);
        expect(message).not.toMatch(/fingerprint|hop|ledger/i);
      }
    }
  });

  it("distinguishes too many actions from the same answer twice", () => {
    expect(toolLoopMessage("hop-limit", "en")).not.toBe(
      toolLoopMessage("identical-payload", "en"),
    );
  });
});
