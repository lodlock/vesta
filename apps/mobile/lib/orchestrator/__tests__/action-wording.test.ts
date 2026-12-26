// One vocabulary for an action's life (BUGS #123): a proposal asks, a completion is claimed only
// from a successful result, and a failure, refusal or cancellation never reads as done.

import {
  actionLifecycle,
  actionWording,
  isDeclinedResult,
  outcomeText,
  successStateOf,
} from "../action-wording";
import type { ToolCallResult } from "../types";

// Monday 2026-12-07, 17:00 local.
const NOW = new Date(2026, 11, 7, 17, 0, 0);
const ok = (message = "ok"): ToolCallResult => ({ success: true, message });
const fail = (message = "Failed"): ToolCallResult => ({ success: false, message, error: "x" });
const declined: ToolCallResult = { success: false, message: "Canceled", error: "declined" };

describe("pending wording asks; completed wording claims", () => {
  it.each([
    ["en", "Set an alarm for 20:00 today?", "Alarm set for 20:00 today"],
    ["it", "Imposto una sveglia alle 20:00 oggi?", "Sveglia alle 20:00 oggi"],
  ] as const)("alarm (%s)", (lang, pending, completed) => {
    const w = actionWording("set_alarm", { time: "20:00", date: "2026-12-07" }, lang, NOW);
    expect(w.pending).toBe(pending);
    expect(w.completed).toBe(completed);
    expect(w.pending).not.toMatch(/Alarm set|Sveglia alle/);
  });

  it("timer, reminder, call, SMS, navigation each have a question form", () => {
    for (const [tool, params] of [
      ["set_timer", { minutes: 5 }],
      ["set_reminder", { text: "call mom", datetime: "2026-12-08T09:00:00" }],
      ["make_call", { contact: "Anna" }],
      ["send_sms", { contact: "Anna", text: "hi" }],
      ["navigate_to", { destination: "Colosseum" }],
      ["create_event", { title: "Dentist", start: "2026-12-08T10:00:00" }],
    ] as const) {
      for (const lang of ["en", "it"] as const) {
        const w = actionWording(tool, params as Record<string, unknown>, lang, NOW);
        expect(w.pending.trim().endsWith("?")).toBe(true);
        expect(w.completed).not.toBe(w.pending);
      }
    }
  });

  it("an unknown tool still gets a proposal form, never 'Done!' before it ran", () => {
    const w = actionWording("open_app", { app: "x" }, "en", NOW);
    expect(w.pending).toMatch(/^Proposed: .*Confirm\?$/);
    expect(w.successState).toBe("dispatched");
  });
});

describe("outcome comes from the result", () => {
  it("shows a notice the fixed wording cannot know, and nothing extra without one", () => {
    const w = { completed: "Reminder today 11:35: x", failed: "f", cancelled: "c", successState: "completed" as const };
    expect(outcomeText(w, { success: true, message: "m", notice: "It may arrive late." }, "en")).toBe(
      "Reminder today 11:35: x. It may arrive late.",
    );
    expect(outcomeText(w, { success: true, message: "m" }, "en")).toBe("Reminder today 11:35: x");
  });

  const alarm = actionWording("set_alarm", { time: "20:00", date: "2026-12-07" }, "en", NOW);

  it("completed only on success", () => {
    expect(outcomeText(alarm, ok(), "en")).toBe("Alarm set for 20:00 today");
  });
  it("failure: says it was not set, with the reason", () => {
    expect(outcomeText(alarm, fail("No clock app"), "en")).toBe("The alarm for 20:00 today was not set. No clock app");
  });
  it("declined: nothing was done", () => {
    expect(outcomeText(alarm, declined, "en")).toBe("Cancelled: no alarm was set.");
    expect(isDeclinedResult(declined)).toBe(true);
  });
  it("held by the lock policy is refused, never completed", () => {
    const held = { ...ok("held"), success: false, lockEscalation: {} } as unknown as ToolCallResult;
    expect(actionLifecycle(held, { successState: "completed" })).toBe("refused");
    expect(outcomeText(alarm, held, "en")).not.toMatch(/Alarm set/);
  });
  it("no result: awaiting while the card is live, otherwise cancelled", () => {
    expect(actionLifecycle(null, { awaiting: true })).toBe("awaiting_confirmation");
    expect(actionLifecycle(null)).toBe("cancelled");
  });
  it("a hand-off action shows the app's receipt, as dispatched", () => {
    const sms = actionWording("send_sms", { contact: "Anna", text: "hi" }, "en", NOW);
    expect(actionLifecycle(ok(), { successState: sms.successState })).toBe("dispatched");
    expect(outcomeText(sms, ok("SMS composer opened for Anna"), "en")).toBe("SMS composer opened for Anna");
    expect(successStateOf("set_timer")).toBe("completed");
    expect(successStateOf("create_event")).toBe("dispatched");
  });
  it("Italian failure and cancellation", () => {
    const it = actionWording("set_timer", { minutes: 5 }, "it", NOW);
    expect(outcomeText(it, fail("Errore"), "it")).toBe("Il timer di 5 minuti non è stato impostato. Errore");
    expect(outcomeText(it, declined, "it")).toBe("Annullato: nessun timer impostato.");
  });
});
