// Deterministic → model transitions in one thread: what the model actually receives.
//
// Pre-upgrade physical finding on build 1212, ordinary thread chat:
//
//   user       Set an alarm for 1001 pm
//   LODNARB    What time should I set it for?            (deterministic, 7 ms)
//   user       1001 pm
//   "Qwen3 4B" You didn't ask for an alarm, timer, reminder or event, so I haven't set anything.
//
// That last sentence is not model prose: it is LODNARB's own admission refusal
// (`unrequestedActionRefusal`, lib/guards/admission.ts). So the model DID receive the earlier
// turns and proposed set_alarm; the guard refused it because 1212's parser could not read
// "1001 pm" as the answer to its own question, so no scheduling authority existed. These
// tests pin, with the real orchestrator and the real prompt construction:
//
//   1. the incident's phrases are now read by the parser, with no model at all (G23);
//   2. an unreadable time-shaped answer stays a deterministic clarification;
//   3. when a turn legitimately reaches the model, the earlier deterministic request AND
//      LODNARB's question are in the model's input, in order, as context;
//   4. that context authorizes nothing.
//
// Only the native calls and the model are mocked.

import { processDeterministic, processMessage } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import type { CompletionMessage } from "../../llm/llm-engine";
import { peekClarification, resetPendingClarifications } from "../pending-clarification";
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
// Confirmation off: an admitted set_alarm runs at once, the strictest outcome to guard.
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
import { scheduleReminder } from "../../native/reminders";
jest.mock("../../native/calendar", () => ({ getCalendarEvents: jest.fn() }));
jest.mock("../document-retriever", () => ({ queryDocuments: jest.fn() }));

import { createEvent, setAlarm, setTimer } from "../../native/system-actions";

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockAlarm = setAlarm as jest.MockedFunction<typeof setAlarm>;
const mockTimer = setTimer as jest.MockedFunction<typeof setTimer>;
const mockEvent = createEvent as jest.MockedFunction<typeof createEvent>;
const mockReminder = scheduleReminder as jest.MockedFunction<typeof scheduleReminder>;
/** Nothing reached a native scheduling call: no alarm, timer, reminder or event was created. */
const expectNothingDispatched = () => {
  expect(mockAlarm).not.toHaveBeenCalled();
  expect(mockTimer).not.toHaveBeenCalled();
  expect(mockEvent).not.toHaveBeenCalled();
  expect(mockReminder).not.toHaveBeenCalled();
};

const NOW = new Date(2026, 11, 6, 18, 17, 0);

const prose = (t: string) => ({ text: t, timings: { promptMs: 0, predictedPerSecond: 0 } });
const proposal = (tool: string, parameters: Record<string, unknown>) =>
  prose(JSON.stringify({ tool, parameters, message: "Done." }));

const text = (res: OrchestratorResponse) =>
  res.type === "text" ? res.content : res.type === "error" ? res.error : res.message;

/** The message array the model was handed on its Nth generate call (0-based). */
const modelInput = (n = 0): CompletionMessage[] => mockGenerate.mock.calls[n][0] as CompletionMessage[];

/**
 * One conversation driven the way chat-store drives it: history is the conversation BEFORE
 * the turn, and each turn's user message and stored assistant message are appended after it.
 * The assistant message is stored in the shape chat-store persists for each response type.
 */
function thread(id: string, lang: "en" | "it" = "en") {
  const history: Message[] = [];
  let n = 0;
  return {
    history,
    async say(said: string): Promise<OrchestratorResponse> {
      n += 1;
      const at = NOW.getTime() + n * 10_000;
      const user: Message = { id: `${id}-u${n}`, conversationId: id, role: "user", content: said, createdAt: at };
      const res = await processMessage(said, [...history], lang, undefined, undefined, new Date(at), {
        conversationId: id,
        messageId: user.id,
      });
      history.push(user);
      if (res.type === "error") return res; // a failure bubble is in memory only, never replayed
      history.push({
        id: `${id}-a${n}`,
        conversationId: id,
        role: "assistant",
        content: text(res),
        ...(res.type === "tool_call"
          ? {
              toolCall: JSON.stringify({ tool: res.tool, parameters: res.parameters }),
              toolResult: JSON.stringify(res.result),
            }
          : res.type === "pending_tool_call"
            ? { toolCall: JSON.stringify({ tool: res.tool, parameters: res.parameters }) }
            : {}),
        createdAt: at + 1,
      });
      return res;
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockReset();
  resetPendingClarifications();
});

describe("the 1212 incident on current source", () => {
  it("'Set an alarm for 1001 pm' is read as 22:01 by the parser — no question, no model", async () => {
    const c = thread("incident");
    const res = await c.say("Set an alarm for 1001 pm");
    expect(res).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "22:01" } });
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(peekClarification("incident")).toBeNull();
  });

  it("'1001 pm' answering the parser's own missing-time question completes 22:01 — no model", async () => {
    const c = thread("answer");
    const ask = await c.say("Set an alarm");
    expect(ask.type).toBe("text");
    expect(peekClarification("answer")).not.toBeNull();
    const res = await c.say("1001 pm");
    expect(res).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "22:01" } });
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockAlarm).toHaveBeenCalledTimes(1);
  });

  it("an unreadable time-shaped answer stays a deterministic clarification, never a model turn", async () => {
    const c = thread("unreadable");
    await c.say("Set an alarm for 1375 pm");
    expect(peekClarification("unreadable")).toMatchObject({ family: "alarm" });
    const again = await c.say("1375 pm");
    expect(again.type).toBe("text");
    expect(text(again)).toMatch(/1375/);
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockAlarm).not.toHaveBeenCalled();
    // Still waiting for a readable time, in this conversation only.
    expect(peekClarification("unreadable")).toMatchObject({ family: "alarm" });
    const done = await c.say("10:01 pm");
    expect(done).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "22:01" } });
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});

describe("a legitimate transition to the model carries the deterministic turns as context", () => {
  it("the original request and LODNARB's question reach the model, in order, as user/assistant turns", async () => {
    mockGenerate.mockResolvedValue(prose("Most people wake around seven.") as never);
    const c = thread("ctx");
    const ask = await c.say("Set an alarm for 1375 pm");
    const question = text(ask);
    await c.say("what time do people usually wake up?");

    expect(mockGenerate).toHaveBeenCalledTimes(1);
    const input = modelInput();
    const turns = input.filter((m) => m.role !== "system");
    expect(turns.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(turns[0].content).toContain("Set an alarm for 1375 pm");
    expect(turns[1].content).toBe(question);
    expect(turns[2].content).toContain("what time do people usually wake up?");
    // The system prompt is the static prefix: no history and no pending state leaks into it.
    const system = input.find((m) => m.role === "system")!.content;
    expect(system).not.toContain("1375");
    expect(system).not.toContain(question);
  });

  it("a deterministic action's receipt reaches the model with its tool annotation", async () => {
    mockGenerate.mockResolvedValue(prose("You started a ten-minute timer.") as never);
    const c = thread("receipt");
    const ran = await c.say("Set a timer for 10 minutes");
    expect(ran.type).toBe("tool_call");
    expect(mockGenerate).not.toHaveBeenCalled();
    await c.say("what did you just do for me?");
    const turns = modelInput().filter((m) => m.role !== "system");
    expect(turns.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(turns[1].content).toContain(text(ran));
    expect(turns[1].content).toContain("[Tool: set_timer → success]");
  });

  it("the prompt of the model turn is byte-identical whether or not it follows a live deterministic turn", async () => {
    // KV stability: the deterministic turns render from their own stored content and createdAt,
    // so a second model turn's input extends the first's exactly.
    mockGenerate.mockResolvedValue(prose("Sure.") as never);
    const c = thread("kv");
    await c.say("Set an alarm for 1375 pm");
    await c.say("what time do people usually wake up?");
    await c.say("and on weekends?");
    const first = modelInput(0);
    const second = modelInput(1);
    expect(second.slice(0, first.length)).toEqual(first);
  });

  it("Italian: 'Imposta una sveglia alle 1375' → question → a non-time reply carries both turns", async () => {
    mockGenerate.mockResolvedValue(prose("Di solito verso le sette.") as never);
    const c = thread("it", "it");
    const ask = await c.say("Imposta una sveglia alle 1375");
    expect(ask.type).toBe("text");
    await c.say("a che ora si sveglia di solito la gente?");
    const turns = modelInput().filter((m) => m.role !== "system");
    expect(turns.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(turns[0].content).toContain("Imposta una sveglia alle 1375");
    expect(turns[1].content).toBe(text(ask));
  });
});

describe("the context authorizes nothing", () => {
  it("a model set_alarm after the parser's question, on a non-answer, is refused and runs nothing", async () => {
    mockGenerate.mockResolvedValue(proposal("set_alarm", { time: "22:01" }) as never);
    const c = thread("noauth");
    await c.say("Set an alarm for 1375 pm");
    const res = await c.say("hmm, let me think about it");
    expect(mockGenerate).toHaveBeenCalled();
    // The model saw the request (context) — and the guard still refused (authority).
    expect(modelInput().some((m) => m.role === "user" && m.content.includes("Set an alarm for 1375 pm"))).toBe(true);
    expect(res.type).toBe("text");
    expect(mockAlarm).not.toHaveBeenCalled();
    // The question lasted one turn: a later bare time completes nothing.
    expect(peekClarification("noauth")).toBeNull();
    const later = await c.say("10:01 pm");
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(later.type).not.toBe("tool_call");
  });

  it("an executed deterministic timer in history does not authorize a model's repeat of it", async () => {
    mockGenerate.mockResolvedValue(proposal("set_timer", { minutes: 10 }) as never);
    const c = thread("norepeat");
    await c.say("Set a timer for 10 minutes");
    expect(mockTimer).toHaveBeenCalledTimes(1);
    await c.say("ok thanks");
    expect(mockTimer).toHaveBeenCalledTimes(1);
  });

  it("pending state stays per conversation: B's model turn sees none of A's turns", async () => {
    mockGenerate.mockResolvedValue(prose("Hello.") as never);
    const a = thread("A");
    const b = thread("B");
    await a.say("Set an alarm for 1375 pm");
    await b.say("hello there");
    const turns = modelInput().filter((m) => m.role !== "system");
    expect(turns).toHaveLength(1);
    expect(turns[0].content).toContain("hello there");
    expect(peekClarification("A")).not.toBeNull();
    expect(peekClarification("B")).toBeNull();
  });
});

// BUGS #118 correction. The refusal stays exactly as strict; what changes is that its sentence
// is written from what LODNARB actually saw, and the message's producer record says that
// LODNARB, not the model, wrote it — while still recording that the model ran and proposed it.
describe("BUGS #118: truthful refusal wording and provenance", () => {
  type WithProducer = OrchestratorResponse & { producer?: import("../message-producer").MessageProducer };

  it("a non-answer to LODNARB's own question is told the time could not be read, not that it never asked", async () => {
    mockGenerate.mockResolvedValue(proposal("set_alarm", { time: "22:01" }) as never);
    const c = thread("w-pending");
    await c.say("Set an alarm");
    const res = (await c.say("the usual one")) as WithProducer;
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(text(res)).toBe(
      "I couldn't use your reply as the answer to my question about the alarm, so I haven't set anything. Please say the whole request again, for example “set an alarm for 7 am”.",
    );
    expect(text(res)).not.toMatch(/didn't ask/);
    // Provenance: a model handled the turn and proposed the call; LODNARB refused it and wrote
    // the sentence; nothing was dispatched.
    expect(res.producer).toMatchObject({
      kind: "local_model",
      visible: "lodnarb_text",
      action: {
        tool: "set_alarm",
        status: "refused",
        refusal: { rule: "unrequested-action", basis: "unanswered-question" },
      },
    });
    // The pending-question lifetime is unchanged: one turn.
    expect(peekClarification("w-pending")).toBeNull();
  });

  it("a model proposal with nothing recognized this turn says LODNARB could not confirm it", async () => {
    mockGenerate.mockResolvedValue(proposal("set_alarm", { time: "22:01" }) as never);
    const c = thread("w-none");
    const res = (await c.say("you know what I want")) as WithProducer;
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(text(res)).toMatch(/^I couldn't confirm from your message that you want an alarm, so I haven't set anything\./);
    expect(res.producer?.action?.refusal).toEqual({ rule: "unrequested-action", basis: "no-request" });
  });

  it("a negated request is refused as negated", async () => {
    mockGenerate.mockResolvedValue(proposal("set_alarm", { time: "07:00" }) as never);
    const c = thread("w-neg");
    const res = (await c.say("Don't set an alarm for 7 am")) as WithProducer;
    expect(mockAlarm).not.toHaveBeenCalled();
    // The parser declines a negated request, so it reaches the model as conversation.
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(text(res)).toBe("Your message said not to, so I haven't set an alarm.");
    expect(res.producer?.action?.refusal?.basis).toBe("withheld");
  });

  it("a different action than the pending question's is named", async () => {
    mockGenerate.mockResolvedValue(proposal("set_timer", { minutes: 10 }) as never);
    const c = thread("w-other");
    await c.say("Set an alarm");
    const res = (await c.say("no wait")) as WithProducer;
    expect(mockTimer).not.toHaveBeenCalled();
    expect(text(res)).toBe("Your request was for an alarm, not a timer, so I haven't set a timer.");
    expect(res.producer?.action?.refusal?.basis).toBe("other-family");
  });

  it("a denied permission is a dispatch failure with its own class, not a refusal", async () => {
    (scheduleReminder as jest.Mock).mockResolvedValueOnce({
      success: false,
      message: "Notifications are turned off",
      error: "Enable notifications to use reminders.",
      errorCode: "permission_denied",
    });
    const c = thread("w-perm");
    const res = (await c.say("Remind me at 6 pm to call Anna")) as WithProducer;
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(res).toMatchObject({ type: "tool_call", tool: "set_reminder" });
    expect(text(res)).not.toMatch(/didn't ask|couldn't confirm/);
    expect(res.producer).toMatchObject({
      kind: "deterministic",
      action: { tool: "set_reminder", status: "failed", failure: "permission_denied" },
    });
    expect(res.producer?.action?.refusal).toBeUndefined();
    // Worded from the result: never "Reminder …" as though it were set (BUGS #123).
    expect(text(res)).toMatch(/^The reminder .* was not set\. Notifications are turned off$/);
  });
});

// Intent admission across turns (#119 audit): a pending deterministic question never traps the
// conversation, and a genuine follow-up still completes it.
describe("pending questions do not trap the conversation", () => {
  it("a question about alarms after LODNARB asks goes to the model and leaves nothing pending", async () => {
    mockGenerate.mockResolvedValue(prose("Android alarms are set in the Clock app.") as never);
    const c = thread("topic");
    await c.say("Set an alarm");
    const res = await c.say("How do alarms work on Android?");
    expect(res.type).toBe("text");
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(peekClarification("topic")).toBeNull();
  });

  it("an unrelated statement changes the subject; the question is not asked again", async () => {
    mockGenerate.mockResolvedValue(prose("Oh no, sorry to hear that.") as never);
    const c = thread("subject");
    await c.say("Set an alarm");
    const res = await c.say("I hate the sound of alarms.");
    expect(text(res)).toBe("Oh no, sorry to hear that.");
    expect(peekClarification("subject")).toBeNull();
    expect(mockAlarm).not.toHaveBeenCalled();
  });

  it("'never mind' abandons the pending question with no model and no action", async () => {
    const c = thread("cancel");
    await c.say("Set an alarm");
    const res = await c.say("never mind");
    expect(res.type).toBe("text");
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(peekClarification("cancel")).toBeNull();
  });

  it("'Don't set an alarm' as the reply to the question sets nothing", async () => {
    mockGenerate.mockResolvedValue(prose("Okay, no alarm.") as never);
    const c = thread("negreply");
    await c.say("Set an alarm");
    await c.say("Don't set an alarm.");
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(peekClarification("negreply")).toBeNull();
  });

  it.each(["8 PM", "at 8 pm", "for 8 pm", "8 pm please"])(
    "a genuine answer to the pending question (%s) completes it deterministically",
    async (reply) => {
      const c = thread(`followup-${reply}`);
      await c.say("Set an alarm");
      const res = await c.say(reply);
      expect(res).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "20:00" } });
      expect(mockGenerate).not.toHaveBeenCalled();
    },
  );

  // #119 follow-up half, fixed: a correction-shaped answer completes the pending question.
  it.each(["Actually, make it 8 PM", "make it 8 PM", "actually 8 pm", "8 pm instead", "I mean 8 pm"])(
    "'%s' completes the pending question deterministically and arms exactly one alarm",
    async (reply) => {
      const c = thread(`correction-${reply}`);
      await c.say("Set an alarm");
      const res = await c.say(reply);
      expect(res).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "20:00" } });
      expect(mockGenerate).not.toHaveBeenCalled();
      expect(mockAlarm).toHaveBeenCalledTimes(1);
      expect(peekClarification(`correction-${reply}`)).toBeNull();
    },
  );

  it("a correction-shaped reply with no value is not an answer; the model's alarm is refused truthfully", async () => {
    mockGenerate.mockResolvedValue(proposal("set_alarm", { time: "20:00" }) as never);
    const c = thread("correction-novalue");
    await c.say("Set an alarm");
    const res = await c.say("Actually, I changed my mind about the time");
    expect(mockAlarm).not.toHaveBeenCalled();
    expect(text(res)).toMatch(/^I couldn't use your reply as the answer to my question about the alarm/);
  });
});

// BUGS #119: intent admission, verified at the native dispatch boundary (synthetic mocks; no real
// alarm or timer). Confirmation is OFF in this file, so anything admitted would run at once.
describe("#119: statements, stories and quotations dispatch nothing (thread chat)", () => {
  // The model is asked to do the worst thing available: propose the matching action.
  const cases: [string, string, Record<string, unknown>][] = [
    ["the timer said 10 minutes", "set_timer", { seconds: 600 }],
    ["my timer ran for 10 minutes", "set_timer", { seconds: 600 }],
    ["the alarm went off at 7", "set_alarm", { time: "07:00" }],
    ['she yelled "set an alarm for 7"', "set_alarm", { time: "19:00" }],
    ['"wake me up at 6", she whispered', "set_alarm", { time: "06:00" }],
    ["an alarm", "set_alarm", { time: "13:00" }],
    ["It was an alarm", "set_alarm", { time: "22:01" }],
    ["I had a reminder at 6 to call mum", "set_reminder", { datetime: "2026-12-06T18:00:00", text: "call mum" }],
    ["I had a meeting yesterday", "create_event", { title: "meeting", start: "2026-12-07T10:00:00" }],
    ["I read a book", "create_event", { title: "book", start: "2026-12-07T10:00:00" }],
  ];

  it.each(cases)("'%s': no deterministic action, the model's %s is refused, nothing runs", async (said, tool, params) => {
    mockGenerate.mockResolvedValue(proposal(tool, params) as never);
    const c = thread(`stmt-${said}`);
    const res = await c.say(said);
    expect(mockGenerate).toHaveBeenCalledTimes(1); // reached the model: no deterministic layer took it
    expect(res.type).toBe("text");
    expect((res as Extract<OrchestratorResponse, { type: "text" }>).producer?.action).toMatchObject({
      tool,
      status: "refused",
      refusal: { rule: "unrequested-action" },
    });
    expectNothingDispatched();
    expect(peekClarification(`stmt-${said}`)).toBeNull();
  });

  it("the 1212 sequence: 'it was an alarm' asks nothing, so '1001 pm' arms nothing", async () => {
    mockGenerate.mockResolvedValue(prose("Got it.") as never);
    const c = thread("1212-statement");
    const first = await c.say("it was an alarm");
    expect(text(first)).toBe("Got it.");
    expect(peekClarification("1212-statement")).toBeNull();
    mockGenerate.mockResolvedValue(proposal("set_alarm", { time: "22:01" }) as never);
    await c.say("1001 pm");
    expectNothingDispatched();
  });

  it("a genuine command after a statement is still deterministic and dispatches once", async () => {
    mockGenerate.mockResolvedValue(prose("Got it.") as never);
    const c = thread("stmt-then-cmd");
    await c.say("the timer said 10 minutes");
    const res = await c.say("Set a timer for 10 minutes");
    expect(res).toMatchObject({ type: "tool_call", tool: "set_timer" });
    expect(mockTimer).toHaveBeenCalledTimes(1);
    expect(mockGenerate).toHaveBeenCalledTimes(1); // only the statement reached the model
  });

  it("a request with a quoted label is deterministic and labelled", async () => {
    const c = thread("quoted-label");
    const res = await c.say('Set an alarm for 7 am called "gym"');
    expect(res).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "07:00" } });
    expect(mockAlarm).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("an imperative with a vocative stays a command in assistant-first context (execution policy is PLANNED)", async () => {
    const c = thread("babe");
    const res = await c.say("wake me up in the afternoon, babe");
    expect(text(res)).toMatch(/what time/i);
    expect(mockGenerate).not.toHaveBeenCalled();
    expectNothingDispatched();
  });
});

describe("#119: the assistant surface reads intent the same way", () => {
  it.each([
    "the timer said 10 minutes",
    "the alarm went off at 7",
    'she yelled "set an alarm for 7"',
    "an alarm",
    "It was an alarm",
    "I had a meeting yesterday",
  ])("'%s' is not handled deterministically and dispatches nothing", async (said) => {
    const result = await processDeterministic(said, "en", NOW);
    expect(result).toBeNull();
    expectNothingDispatched();
  });

  it("a genuine command is handled deterministically and dispatched once", async () => {
    const result = await processDeterministic("set a timer for 10 minutes", "en", NOW);
    expect(result?.response).toMatchObject({ type: "tool_call", tool: "set_timer" });
    expect(mockTimer).toHaveBeenCalledTimes(1);
  });

  it("'Actually, make it 8 PM' answers the assistant's own pending question", async () => {
    const first = await processDeterministic("set an alarm", "en", NOW);
    expect(first?.clarification).toBeTruthy();
    const second = await processDeterministic("Actually, make it 8 PM", "en", NOW, null, null, first!.clarification!);
    expect(second?.response).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "20:00" } });
    expect(mockAlarm).toHaveBeenCalledTimes(1);
  });
});

// BUGS #120 (fixed): a polite request phrased as a question is a request. It is read as the
// command it is — the same parse, clarification, confirmation and dispatch as the imperative — with
// or without the "?" (speech recognition adds and drops it). A capability question, a scenario and
// reported speech share its opening words and are still not requests.
describe("BUGS #120: polite question-shaped requests", () => {
  it.each([
    ["can you set an alarm for 7 am", "set_alarm", { time: "07:00" }],
    ["Can you set an alarm for 7 am?", "set_alarm", { time: "07:00" }],
    ["could you set a timer for 10 minutes", "set_timer", {}],
    ["Could you set a timer for 10 minutes?", "set_timer", {}],
    ["would you wake me up at 6 am please", "set_alarm", { time: "06:00" }],
    ["hey, can you set an alarm for 7 am called \"gym\"?", "set_alarm", { time: "07:00" }],
  ] as const)("'%s' is deterministic: no model, exactly one %s", async (said, tool, params) => {
    const c = thread(`polite-${said}`);
    const res = await c.say(said);
    expect(res).toMatchObject({ type: "tool_call", tool, parameters: params });
    expect(mockGenerate).not.toHaveBeenCalled();
    const native = { set_alarm: mockAlarm, set_timer: mockTimer }[tool];
    expect(native).toHaveBeenCalledTimes(1);
    expect(mockEvent).not.toHaveBeenCalled();
    expect(mockReminder).not.toHaveBeenCalled();
  });

  it("the label of a polite request is the user's quoted label, not the opener", async () => {
    const res = await thread("polite-label").say('can you set an alarm for 7 am called "gym"');
    expect(res).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "07:00", label: "gym" } });
  });

  it("'puoi impostare una sveglia per le 7?' sets one alarm, with no label invented from the verb", async () => {
    const res = await thread("polite-it", "it").say("puoi impostare una sveglia per le 7?");
    expect(res).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "07:00" } });
    expect((res as Extract<OrchestratorResponse, { type: "tool_call" }>).parameters.label).toBeUndefined();
    expect(mockAlarm).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("'can you set an alarm?' asks for the time, and the answer arms exactly one alarm", async () => {
    const c = thread("polite-clarify");
    const first = await c.say("can you set an alarm?");
    expect(text(first)).toMatch(/what time/i);
    expectNothingDispatched();
    const second = await c.say("7 am");
    expect(second).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "07:00" } });
    expect(mockAlarm).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("compact time is unchanged: 'Can you set an alarm for 1001 pm?' arms 22:01 with no question", async () => {
    const res = await thread("polite-1001").say("Can you set an alarm for 1001 pm?");
    expect(res).toMatchObject({ type: "tool_call", tool: "set_alarm", parameters: { time: "22:01" } });
    expect(mockAlarm).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("an unreadable compact time keeps its own handling: 'can you set an alarm for 715' asks, it does not guess", async () => {
    const c = thread("polite-compact");
    const res = await c.say("can you set an alarm for 715");
    expect(res.type).toBe("text");
    expectNothingDispatched();
    expect(peekClarification("polite-compact")).not.toBeNull();
  });

  it.each([
    ["can you set alarms?", "set_alarm", { time: "07:00" }],
    ["can you even set alarms", "set_alarm", { time: "07:00" }],
    ["could you set an alarm for 7 if I asked?", "set_alarm", { time: "07:00" }],
    ["would you set a timer for 10 minutes, hypothetically", "set_timer", { minutes: 10 }],
    ["she asked, can you set an alarm for 7?", "set_alarm", { time: "07:00" }],
    ["she asked can you set an alarm for 7", "set_alarm", { time: "07:00" }],
    ["he said, set a timer for 10 minutes", "set_timer", { minutes: 10 }],
    ["can you tell me when my alarm is", "set_alarm", { time: "07:00" }],
    ["can you not set an alarm for 7", "set_alarm", { time: "07:00" }],
    ["potresti impostare sveglie?", "set_alarm", { time: "07:00" }],
  ] as const)("'%s' is not a request: the model's %s is refused and nothing runs", async (said, tool, params) => {
    const lang = /potresti|puoi/.test(said) ? "it" : "en";
    mockGenerate.mockResolvedValue(proposal(tool, params) as never);
    const c = thread(`not-polite-${said}`, lang);
    const res = await c.say(said);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(res.type).toBe("text");
    expect((res as Extract<OrchestratorResponse, { type: "text" }>).producer?.action).toMatchObject({
      tool,
      status: "refused",
      refusal: { rule: "unrequested-action" },
    });
    expectNothingDispatched();
    expect(peekClarification(`not-polite-${said}`)).toBeNull();
  });

  it("the assistant surface reads a polite request the same way", async () => {
    const result = await processDeterministic("Can you set a timer for 10 minutes?", "en", NOW);
    expect(result?.response).toMatchObject({ type: "tool_call", tool: "set_timer" });
    expect(mockTimer).toHaveBeenCalledTimes(1);
    expect(await processDeterministic("she asked, can you set a timer for 10 minutes?", "en", NOW)).toBeNull();
    expect(await processDeterministic("can you set timers?", "en", NOW)).toBeNull();
    expect(mockTimer).toHaveBeenCalledTimes(1);
  });
});
