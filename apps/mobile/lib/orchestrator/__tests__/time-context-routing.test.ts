// Where temporal work actually happens, and what the model is shown.
//
// The prompt used to put the current date in front of every user message, and
// physical testing showed what that costs on a 0.6B-4B model: "This is a new
// message." answered with the clock, a reasoning model looping over the
// annotation until it errored, memories blended with the time of day. This
// file is the regression net for the fix, and it is deliberately written as a
// ROUTING test rather than a string test: the reason the date can be dropped
// from ordinary turns is that almost nothing temporal reaches the model at
// all.
//
// Three layers answer before any generation (see tryDeterministicAnswer):
// abandonment, the scheduling parser, world time. What survives them is the
// small set of turns that genuinely need a date, and those still get one.

import { processMessage } from "../orchestrator";
import { generate, isLoaded } from "../../llm/llm-engine";
import { dispatchToolCall } from "../tool-dispatcher";
import type { CompletionMessage } from "../../llm/llm-engine";

jest.mock("../../llm/llm-engine", () => ({
  // The three engine readers the fallback executor needs for its ports. The
  // orchestrator's first generation now goes through `generateWithFallback`,
  // which reads the loaded SESSION before it calls `generate` — `null` here
  // means "no exact installed identity", so these suites exercise the real
  // executor and it terminates at the primary failure exactly as before.
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
  estimatePromptTokens: jest.fn(() => 0),
  getContextSize: jest.fn(() => 4096),
}));
jest.mock("../tool-dispatcher", () => ({ dispatchToolCall: jest.fn() }));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
  queueMemoryExtraction: jest.fn(async () => {}),
}));
jest.mock("../knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => null),
}));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async () => "true"),
}));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockDispatch = dispatchToolCall as jest.MockedFunction<typeof dispatchToolCall>;

function gen(text: string) {
  return {
    text,
    content: "",
    reasoningContent: "",
    tokensPredicted: 10,
    tokensEvaluated: 100,
    timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 },
    stoppedByLimit: false,
    stoppedByUser: false,
  };
}

// A Friday, mid-afternoon. Fixed so every expectation below is exact.
const SENT_AT = new Date(2026, 6, 3, 15, 30, 0);
const CONTEXT_EN =
  "[Time context: Friday 2026-07-03T15:30. Today: 2026-07-03. Tomorrow: 2026-07-04]";

const send = (text: string, lang: "en" | "it" = "en") =>
  processMessage(text, [], lang, undefined, undefined, SENT_AT);

/** The last user message of the Nth generation, as the model saw it. */
function lastUserOf(callIdx: number): string {
  const msgs: CompletionMessage[] = mockGenerate.mock.calls[callIdx][0];
  const users = msgs.filter((m) => m.role === "user");
  return users[users.length - 1].content;
}

beforeEach(() => {
  jest.clearAllMocks();
  (isLoaded as jest.Mock).mockReturnValue(true);
  mockGenerate.mockResolvedValue(gen("plain answer"));
  mockDispatch.mockResolvedValue({ success: true, message: "ok" });
});

describe("temporal requests are answered without the model", () => {
  test.each([
    ["What time is it?", "world time"],
    ["What time is it in Norway?", "world time"],
    ["what day is it?", "world time"],
    ["Remind me in 20 minutes.", "scheduling parser"],
    ["Remind me tomorrow at 3.", "scheduling parser"],
    ["Set an alarm at 7.", "scheduling parser"],
    ["set a 10 minute timer", "scheduling parser"],
  ])("%s is handled by the %s, with no generation", async (text) => {
    await send(text);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  test("get_time stays authoritative: the model may not compute an offset", async () => {
    // The deterministic layer answers the common phrasings; for the rest the
    // model has the tool, and the prompt forbids it from guessing instead.
    await send("How far ahead of us are the clocks in Tokyo?");
    const system: string = mockGenerate.mock.calls[0][0][0].content;
    expect(system).toContain("get_time");
    expect(system).toContain("never work out a UTC offset yourself");
    expect(system).toContain("never answer that you have no live access");
  });
});

describe("what the model is shown", () => {
  test("an ordinary message arrives as the user's own words, nothing else", async () => {
    await send("This is a new message.");
    expect(lastUserOf(0)).toBe("This is a new message.");
  });

  test("a long unrelated paste is not prefixed with the clock", async () => {
    // The device failure: ~1000 characters of unrelated text came back with
    // the current time. Nothing in it is a request, let alone a temporal one.
    const paste = "Lorem ipsum dolor sit amet, consectetur adipiscing. ".repeat(20);
    await send(paste);
    expect(lastUserOf(0)).toBe(paste);
  });

  test("a turn that needs a date resolved still gets one", async () => {
    // A calendar question: the parser declines questions, so this reaches the
    // model, and "Friday" is only a date if the model knows what today is.
    await send("What's on my calendar Friday?");
    expect(lastUserOf(0)).toBe(`${CONTEXT_EN}\nWhat's on my calendar Friday?`);
  });
});

describe("synthetic turns inherit the opening utterance's decision", () => {
  const CALENDAR_JSON = JSON.stringify({
    tool: "get_calendar_events",
    parameters: { date: "2026-07-03" },
    message: "",
  });
  const CONTACTS_JSON = JSON.stringify({
    tool: "search_contacts",
    parameters: { query: "Anna" },
    message: "",
  });

  test("the read-tool query loop carries the date when the turn was temporal", async () => {
    mockGenerate
      .mockResolvedValueOnce(gen(CALENDAR_JSON))
      .mockResolvedValueOnce(gen("You have a dentist appointment."));
    mockDispatch.mockResolvedValue({
      success: true,
      message: "ok",
      data: "10:00 Dentist",
    });

    await send("What's on my calendar Friday?");

    expect(mockGenerate).toHaveBeenCalledTimes(2);
    // The follow-up is now the last user message; phrasing "Friday" back at
    // the user still needs the date.
    expect(lastUserOf(1).startsWith(CONTEXT_EN)).toBe(true);
    expect(lastUserOf(1)).toContain("Result of tool get_calendar_events");
  });

  test("and carries nothing when it was not", async () => {
    mockGenerate
      .mockResolvedValueOnce(gen(CONTACTS_JSON))
      .mockResolvedValueOnce(gen("Anna is on 555 1234."));
    mockDispatch.mockResolvedValue({
      success: true,
      message: "ok",
      data: "Anna 555 1234",
    });

    await send("find Anna's number");

    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(lastUserOf(1)).not.toContain("Time context");
    expect(lastUserOf(1)).toContain("Result of tool search_contacts");
  });

  test("the malformed-JSON retry follows the same rule", async () => {
    // Temporal turn: the retry may re-emit a date-bearing tool call, so it
    // must resolve dates the same way the first attempt was meant to.
    mockGenerate
      .mockResolvedValueOnce(gen('{"tool": "get_calendar_events", "parameters": {'))
      .mockResolvedValueOnce(gen(CALENDAR_JSON))
      .mockResolvedValueOnce(gen("Nothing on Friday."));
    mockDispatch.mockResolvedValue({
      success: true,
      message: "ok",
      data: "(none)",
    });

    await send("What's on my calendar Friday?");

    expect(lastUserOf(1).startsWith(CONTEXT_EN)).toBe(true);
    expect(lastUserOf(1)).toContain("not valid JSON");
  });
});
