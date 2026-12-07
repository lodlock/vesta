// Conversation history is CONTEXT, not AUTHORITY.
//
// Build 1094, physically: turn A — "Before output is still after loading the
// model I noticed." — ran on a fallback 1.7B that emitted a bogus set_alarm
// whose `message` was the system prompt's own placeholder, "Confirmation
// message for the user". It was refused. The thread returned to default and the
// user said "Let's try this on default now"; the QAIRT 4B emitted
// set_alarm(time: "09:53", label: "default") and it RAN (docs/BUGS.md #76).
//
// The first repair let a scheduling call through when the raw text of this
// turn or the previous user turn contained a scheduling word. That made
// "Why did you try to set an alarm now?" an authorization. The rule now is:
//
//   NEW ACTION     the parser recognized THIS utterance as a scheduling request
//                  (in practice it then answers it itself; a model's call is
//                  admitted only for a request it deliberately handed over).
//   CONTINUATION   the conversation holds the parser's own pending clarification
//                  and this utterance is a valid answer to the slot it asked for.
//
// Nothing else — not a model's proposal, an assistant's offer, a tool result, a
// refused call, or a scheduling word somewhere in a user's message.
//
// Real parser, real admission, real dispatcher; only the native calls and the
// model are mocked.

import { processMessage } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import {
  peekClarification,
  resetPendingClarifications,
} from "../pending-clarification";
import type { Message, OrchestratorResponse } from "../types";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({ getKnowledgeForPrompt: jest.fn(async () => null) }));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
// `confirm_destructive_actions` off, so a set_alarm that passes every screen
// runs at once — the physical outcome.
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => "false") }));
jest.mock("../../native/system-actions", () => ({
  setAlarm: jest.fn(async () => ({ success: true, message: "alarm set" })),
  setTimer: jest.fn(async () => ({ success: true, message: "timer set" })),
  createEvent: jest.fn(async () => ({ success: true, message: "event created" })),
  navigateTo: jest.fn(),
}));
jest.mock("../../native/reminders", () => ({
  scheduleReminder: jest.fn(async () => ({ success: true, message: "reminder set" })),
}));
jest.mock("../../native/calendar", () => ({ getCalendarEvents: jest.fn() }));
jest.mock("../document-retriever", () => ({ queryDocuments: jest.fn() }));

import { setAlarm, setTimer } from "../../native/system-actions";
import { scheduleReminder } from "../../native/reminders";

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockAlarm = setAlarm as jest.MockedFunction<typeof setAlarm>;
const mockTimer = setTimer as jest.MockedFunction<typeof setTimer>;
const mockReminder = scheduleReminder as jest.MockedFunction<typeof scheduleReminder>;

const NOW = new Date(2026, 9, 20, 9, 53, 0);

const proposal = (tool: string, parameters: Record<string, unknown>, message = "Done.") => ({
  text: JSON.stringify({ tool, parameters, message }),
  timings: { promptMs: 0, predictedPerSecond: 0 },
});

/** Every model pass proposes this, whatever it is asked. */
const modelAlwaysProposes = (tool: string, parameters: Record<string, unknown>) =>
  mockGenerate.mockResolvedValue(proposal(tool, parameters) as never);

const anyAlarm = () => modelAlwaysProposes("set_alarm", { time: "09:53" });
const anyTimer = () => modelAlwaysProposes("set_timer", { minutes: 10 });

const scheduledAnything = () =>
  mockAlarm.mock.calls.length + mockTimer.mock.calls.length + mockReminder.mock.calls.length;

/**
 * One conversation, driven the way chat-store drives it: each turn's user
 * message and the response are appended to the history the next turn sees.
 */
function thread(id: string, lang: "en" | "it" = "en") {
  const history: Message[] = [];
  let n = 0;
  return {
    history,
    async say(text: string): Promise<OrchestratorResponse> {
      n += 1;
      const at = NOW.getTime() + n * 10_000;
      const user: Message = { id: `${id}-u${n}`, conversationId: id, role: "user", content: text, createdAt: at };
      const res = await processMessage(text, [...history], lang, undefined, undefined, new Date(at), {
        conversationId: id,
        messageId: user.id,
      });
      history.push(user);
      const content =
        res.type === "text" ? res.content : res.type === "error" ? res.error : res.message;
      history.push({
        id: `${id}-a${n}`,
        conversationId: id,
        role: "assistant",
        content,
        ...(res.type === "tool_call"
          ? {
              toolCall: JSON.stringify({ tool: res.tool, parameters: res.parameters }),
              toolResult: JSON.stringify(res.result),
            }
          : {}),
        createdAt: at + 1,
      });
      return res;
    },
    /** An assistant message LODNARB did not produce from a parser question. */
    assistantSaid(content: string) {
      history.push({ id: `${id}-x${history.length}`, conversationId: id, role: "assistant", content, createdAt: NOW.getTime() });
    },
  };
}

const text = (res: OrchestratorResponse) =>
  res.type === "text" ? res.content : res.type === "error" ? res.error : res.message;

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockReset();
  resetPendingClarifications();
});

describe("the physical failure: model history never becomes authority", () => {
  it("1.7B proposes set_alarm, LODNARB refuses; the thread changes model; 4B's set_alarm on 'now' is refused", async () => {
    const c = thread("phys");
    // Turn 1 — model A, the weaker thread model, with the placeholder message.
    mockGenerate.mockResolvedValueOnce(
      proposal("set_alarm", { time: "08:00" }, "Confirmation message for the user") as never,
    );
    const first = await c.say("Before output is still after loading the model I noticed.");
    expect(first.type).toBe("text");
    expect(mockAlarm).not.toHaveBeenCalled();
    // The refusal is in the transcript the next model will read.
    expect(c.history.map((m) => m.content).join("\n")).toMatch(/couldn't confirm from your message that you want an alarm/);

    // Turn 2 — routing changed; model B, a different model, reads that history.
    mockGenerate.mockResolvedValueOnce(
      proposal("set_alarm", { time: "09:53", label: "default" }, "Alarm set for 09:53.") as never,
    );
    const second = await c.say("Let's try this on default now");

    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(second.type).toBe("text");
    expect(text(second)).toMatch(/^I couldn't confirm from your message that you want an alarm/);
  });

  it("a hallucinated, refused set_alarm in history: a later bare 'now' is still refused", async () => {
    const c = thread("hall");
    anyAlarm();
    await c.say("Before output is still after loading the model I noticed.");
    await c.say("now");
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(peekClarification("hall")).toBeNull();
  });

  it("a persisted refused call (exactly the stored shape) authorizes nothing", async () => {
    anyAlarm();
    const stored: Message[] = [
      { id: "u1", conversationId: "c", role: "user", content: "Before output is still after loading the model I noticed.", createdAt: NOW.getTime() - 120_000 },
      {
        id: "a1",
        conversationId: "c",
        role: "assistant",
        content: "Confirmation message for the user",
        toolCall: JSON.stringify({ tool: "set_alarm", parameters: { time: "08:00" } }),
        toolResult: JSON.stringify({ success: false, message: "x", error: "no time" }),
        createdAt: NOW.getTime() - 110_000,
      },
    ];
    await processMessage("Let's try this on default now", stored, "en", undefined, undefined, NOW, {
      conversationId: "c",
    });
    expect(mockAlarm).not.toHaveBeenCalled();
  });

  it("an assistant overlay's opened receipt (an EXECUTED timer, as Open chat stores it) is context only", async () => {
    // The overlay's own record: the timer already ran once, before this conversation existed.
    anyTimer();
    const opened: Message[] = [
      { id: "u1", conversationId: "o", role: "user", content: "set a 30 second timer", createdAt: NOW.getTime() - 60_000 },
      {
        id: "a1",
        conversationId: "o",
        role: "assistant",
        content: "Timer set for 30 seconds",
        toolCall: JSON.stringify({ tool: "set_timer", parameters: { seconds: 30 } }),
        toolResult: JSON.stringify({ success: true, message: "Timer set for 30 seconds" }),
        createdAt: NOW.getTime() - 59_000,
      },
    ];
    const res = await processMessage("thanks, that's all", opened, "en", undefined, undefined, NOW, {
      conversationId: "o",
    });
    // The model reads the receipt as a text annotation, and its repeated call is refused.
    const prompt = JSON.stringify(mockGenerate.mock.calls[0]);
    expect(prompt).toContain("[Tool: set_timer → success]");
    expect(res.type).toBe("text");
    expect(scheduledAnything()).toBe(0);
  });
});

describe("MUST REFUSE — a scheduling word, a question or a negation is not a request", () => {
  const pairs: [string, string, () => void][] = [
    ["I don't want an alarm.", "Try it now.", anyAlarm],
    ["Why did you try to set an alarm?", "Now?", anyAlarm],
    ["I'm talking about an alarm, not asking you to set one.", "At 7.", anyAlarm],
    ["Do alarms work while Do Not Disturb is on?", "Try now.", anyAlarm],
    ["Don't start a timer.", "10 minutes.", anyTimer],
    ["From now on I'm not using you for reminders.", "now", anyAlarm],
  ];

  it.each(pairs)("%j → %j", async (first, second, model) => {
    model();
    const c = thread("refuse");
    await c.say(first);
    // A negated or questioning utterance never leaves a question to answer
    // (and since #77 the parser does not ask one either).
    expect(peekClarification("refuse")).toBeNull();
    await c.say(second);
    expect(scheduledAnything()).toBe(0);
  });

  it.each([
    "Why did you try to set an alarm now?",
    "I don't want an alarm.",
    "I'm talking about alarms, not asking you to set one.",
    "Do timers work in battery saver?",
    "From now on I'm not using you for reminders.",
  ])("single turn %j", async (utterance) => {
    anyAlarm();
    await thread("single").say(utterance);
    anyTimer();
    await thread("single-t").say(utterance);
    expect(scheduledAnything()).toBe(0);
  });

  it("an assistant OFFER is not user intent: 'Should I set an alarm?' → 'yes, now'", async () => {
    anyAlarm();
    const c = thread("offer");
    c.history.push({ id: "u0", conversationId: "offer", role: "user", content: "I keep oversleeping", createdAt: NOW.getTime() - 60_000 });
    c.assistantSaid("Should I set an alarm?");
    const res = await c.say("yes, now");
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(text(res)).toMatch(/^I couldn't confirm from your message that you want an alarm/);
  });

  it("'ping me in 10 minutes' is not recognized scheduling vocabulary, so a model's timer is refused", async () => {
    anyTimer();
    await thread("ping").say("ping me in 10 minutes");
    modelAlwaysProposes("set_reminder", { text: "ping", datetime: "2026-10-20T10:03:00" });
    await thread("ping2").say("ping me in 10 minutes");
    expect(scheduledAnything()).toBe(0);
  });

  it("Italian: 'proviamo adesso' after a refused alarm authorizes nothing", async () => {
    anyAlarm();
    const c = thread("it", "it");
    await c.say("Ho notato che l'output arriva dopo il caricamento.");
    await c.say("proviamo adesso");
    expect(mockAlarm).not.toHaveBeenCalled();
  });
});

describe("MUST SUCCEED — the parser's own clarification, continued", () => {
  it("'Set an alarm.' → clarification → '7am' sets 07:00, with no model at all", async () => {
    anyAlarm();
    const c = thread("alarm");
    const q = await c.say("Set an alarm.");
    expect(q.type).toBe("text");
    expect(peekClarification("alarm")).toMatchObject({ family: "alarm", reason: "missing-time", userMessageId: "alarm-u1" });
    const done = await c.say("7am");
    expect(done.type).toBe("tool_call");
    expect(mockAlarm).toHaveBeenCalledTimes(1);
    expect(mockAlarm.mock.calls[0][0]).toBe("07:00");
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(peekClarification("alarm")).toBeNull();
  });

  it("'Set a timer.' → clarification → '10 minutes' starts a ten-minute timer", async () => {
    anyAlarm();
    const c = thread("timer");
    await c.say("Set a timer.");
    const done = await c.say("10 minutes");
    expect(done.type).toBe("tool_call");
    expect(mockTimer).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("Italian: 'Imposta una sveglia' → 'alle 7'", async () => {
    anyAlarm();
    const c = thread("sveglia", "it");
    await c.say("Imposta una sveglia");
    await c.say("alle 7");
    expect(mockAlarm).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it.each([
    ["Set an alarm for 7am", () => mockAlarm],
    ["Wake me up at 6:30", () => mockAlarm],
    ["Set a timer for 10 minutes", () => mockTimer],
    ["Remind me to call Anna tomorrow at 5pm", () => mockReminder],
    ["Give me 45 minutes", () => mockTimer],
  ] as const)("single turn %j is still deterministic", async (utterance, native) => {
    anyAlarm();
    await thread("ok").say(utterance);
    expect(native()).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});

describe("a reply that is not an answer to the slot does not fill it", () => {
  it.each([
    "now",
    "from now on I'm not using you for alarms",
    "I don't want an alarm now",
    "why did you ask me what time?",
    "does 7am work for alarms?",
    "my alarm clock says 7am",
    "forget the alarm",
  ])("'Set an alarm.' → %j", async (reply) => {
    anyAlarm();
    const c = thread("slot");
    await c.say("Set an alarm.");
    await c.say(reply);
    expect(mockAlarm).not.toHaveBeenCalled();
  });

  it.each(["cancel that", "actually never mind"])(
    "'Set an alarm.' → %j abandons it, and a later '7am' completes nothing",
    async (reply) => {
      anyAlarm();
      const c = thread("abandon");
      await c.say("Set an alarm.");
      const ack = await c.say(reply);
      expect(text(ack)).toMatch(/cancelled/i);
      expect(peekClarification("abandon")).toBeNull();
      await c.say("7am");
      expect(mockAlarm).not.toHaveBeenCalled();
    },
  );

  it("a question lasts ONE turn: an unrelated message in between drops it", async () => {
    mockGenerate.mockResolvedValue({ text: "Sure.", timings: { promptMs: 0, predictedPerSecond: 0 } } as never);
    const c = thread("drift");
    await c.say("Set an alarm.");
    await c.say("tell me about capybaras");
    expect(peekClarification("drift")).toBeNull();
    anyAlarm();
    await c.say("7am");
    expect(mockAlarm).not.toHaveBeenCalled();
  });
});

describe("docs/BUGS.md #77 end to end — a withheld request does nothing", () => {
  it("'Don't start a timer for 10 minutes.' starts no timer — deterministically or through the model", async () => {
    anyTimer();
    const res = await thread("neg").say("Don't start a timer for 10 minutes.");
    expect(mockTimer).not.toHaveBeenCalled();
    // Declined by the parser, so it reached the model — whose set_timer has no
    // authority to run.
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(text(res)).toBe("Your message said not to, so I haven't set a timer.");
  });

  it.each([
    "Do not set an alarm for 7.",
    "Never remind me about this.",
    "I don't want an alarm at 7.",
    "Don't create an event tomorrow.",
    "Please don't set a timer.",
    "Why did you set an alarm?",
    "I'm not asking you to set an alarm.",
  ])("%j schedules nothing", async (utterance) => {
    anyAlarm();
    await thread("neg-a").say(utterance);
    anyTimer();
    await thread("neg-t").say(utterance);
    expect(scheduledAnything()).toBe(0);
  });

  it.each([
    "Don't set an alarm.",
    "I don't want a timer.",
    "Do not remind me.",
    "I'm not asking you to schedule anything.",
  ])("%j asks no question and leaves nothing for '7am' / '10 minutes' to complete", async (utterance) => {
    mockGenerate.mockResolvedValue({ text: "Okay.", timings: { promptMs: 0, predictedPerSecond: 0 } } as never);
    const c = thread("neg-p");
    const res = await c.say(utterance);
    expect(text(res)).not.toMatch(/What time|How long|What should I remind/);
    expect(peekClarification("neg-p")).toBeNull();
    anyAlarm();
    await c.say("7am");
    anyTimer();
    await c.say("10 minutes");
    expect(scheduledAnything()).toBe(0);
  });

  it.each(["forget the alarm", "cancel that", "never mind"])(
    "withdrawing an existing pending question with %j clears it",
    async (reply) => {
      mockGenerate.mockResolvedValue({ text: "Okay.", timings: { promptMs: 0, predictedPerSecond: 0 } } as never);
      const c = thread("withdraw");
      await c.say("Set an alarm.");
      expect(peekClarification("withdraw")).not.toBeNull();
      await c.say(reply);
      expect(peekClarification("withdraw")).toBeNull();
      anyAlarm();
      await c.say("7am");
      expect(mockAlarm).not.toHaveBeenCalled();
    },
  );

  it("a negation in the item's content still schedules it", async () => {
    anyAlarm();
    await thread("content").say("Remind me to cancel the gym at 6pm");
    expect(mockReminder).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});

describe("pending state is per conversation", () => {
  it("A asks; '7am' in B completes nothing; back in A, '7am' completes A's alarm", async () => {
    anyAlarm();
    const a = thread("A");
    const b = thread("B");
    await a.say("Set an alarm.");
    expect(peekClarification("A")).not.toBeNull();

    await b.say("7am");
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(peekClarification("B")).toBeNull();
    // Still waiting in A: B's turn neither answered nor consumed it.
    expect(peekClarification("A")).toMatchObject({ family: "alarm" });

    await a.say("7am");
    expect(mockAlarm).toHaveBeenCalledTimes(1);
    expect(mockGenerate).toHaveBeenCalledTimes(1); // B's turn only
  });

  it("the assistant surface neither reads nor writes a thread's question", async () => {
    anyAlarm();
    const a = thread("A2");
    await a.say("Set an alarm.");
    await processMessage("7am", [], "en", undefined, undefined, NOW, { assistMode: true, conversationId: "A2" } as never);
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(peekClarification("A2")).not.toBeNull();
  });
});
