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

import { processMessage } from "../orchestrator";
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
jest.mock("../../native/calendar", () => ({ getCalendarEvents: jest.fn() }));
jest.mock("../document-retriever", () => ({ queryDocuments: jest.fn() }));

import { setAlarm, setTimer } from "../../native/system-actions";

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockAlarm = setAlarm as jest.MockedFunction<typeof setAlarm>;
const mockTimer = setTimer as jest.MockedFunction<typeof setTimer>;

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
