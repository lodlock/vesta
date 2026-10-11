// A completed tool turn keeps the Thinking block it streamed — and that block
// never reaches the model.
//
// Physical validation, QAIRT Qwen3 0.6B, prompt "How are you doing?": a
// 766-character reasoning block streamed, the model emitted a `general_chat`
// call, the tool ran, `general chat ✓` appeared — and the Thinking block
// disappeared with it. Nothing was wrong with the channel separation (the
// protocol payload stayed hidden, the prose channel was empty, the tool result
// rendered): the reasoning simply lived in the streaming buffer, and the
// message that replaced it carried no trace of it.
//
// So there are two claims here, and they pull in opposite directions:
//
//   1. a turn whose rendered answer is NOT the model's prose carries the
//      reasoning beside the message, bounded, as display state;
//   2. that sibling is invisible to every path that turns messages into a
//      prompt — byte-for-byte, like `Message.failure` and `Message.generation`
//      before it. Reasoning replayed into later history is `docs/BUGS.md` #54,
//      and this fix must not widen it.
//
// generate() is mocked to capture the exact messages; prompt-builder and
// tool-registry run for real. Mock set mirrors turn-failure-isolation.test.ts.

import { processMessage } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import type { CompletionMessage } from "../../llm/llm-engine";
import { dispatchToolCall } from "../tool-dispatcher";
import { MAX_RETAINED_REASONING_CHARS, type Message } from "../types";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  stopRequestedBy: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
  estimatePromptTokens: jest.fn(() => 0),
  getContextSize: jest.fn(() => 4096),
}));
jest.mock("../tool-dispatcher", () => ({
  dispatchToolCall: jest.fn(),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => null),
}));
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async () => "false"),
}));
jest.mock("../session-warmer", () => ({
  schedulePrefixPersist: jest.fn(),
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

/** The exact shape the device produced: reasoning, then a `general_chat` call. */
const REASONED_TOOL_CALL =
  "<think>The user is greeting me and asking how I am. This is small talk, " +
  "not an action, so general_chat is the right tool and I should answer " +
  "warmly without inventing anything about myself.</think>" +
  '{"tool":"general_chat","parameters":{},"message":"Doing well, thanks for asking!"}';

const AT = new Date(2026, 6, 1, 10, 0, 0).getTime();

const userMsg = (id: string, content: string, at: number): Message => ({
  id,
  conversationId: "c1",
  role: "user",
  content,
  createdAt: at,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDispatch.mockResolvedValue({ success: true, message: "Doing well, thanks for asking!" });
});

describe("a completed tool turn keeps its reasoning", () => {
  it("carries the streamed block beside the tool result", async () => {
    mockGenerate.mockResolvedValueOnce(gen(REASONED_TOOL_CALL));
    const response = await processMessage("How are you doing?", [], "en", () => {});

    expect(response.type).toBe("tool_call");
    if (response.type !== "tool_call") throw new Error("expected a tool call");
    // The block the user watched stream, without its markers: a presentation
    // value for a collapsible block, not the raw span.
    expect(response.reasoning).toContain("small talk");
    expect(response.reasoning).not.toContain("<think>");
    // And the visible text is still the tool's own sentence.
    expect(response.message).toBe("Doing well, thanks for asking!");
  });

  it("carries it on a confirm card too, where the sentence is the proposal's", async () => {
    // A destructive tool with the confirm gate ON: the card's text is the
    // model's `message` field, so the reasoning behind the proposal would
    // otherwise be gone before the user decides.
    const dbMock = jest.requireMock("../../storage/database") as {
      getConfig: jest.Mock;
    };
    dbMock.getConfig.mockResolvedValue("true");
    mockGenerate.mockResolvedValueOnce(
      gen(
        "<think>They want a message sent to a person they named, so send_sms " +
          "with their own words as the body.</think>" +
          '{"tool":"send_sms","parameters":{"contact":"Noemi","message":"on my way"},' +
          '"message":"Send \\"on my way\\" to Noemi?"}',
      ),
    );
    const response = await processMessage(
      'text Noemi "on my way"',
      [],
      "en",
      () => {},
    );
    expect(response.type).toBe("pending_tool_call");
    if (response.type !== "pending_tool_call") throw new Error("expected a confirm card");
    expect(response.reasoning).toContain("their own words");
  });

  it("adds nothing on an ordinary prose turn, whose content already has it", async () => {
    // The raw text is persisted with its markers, so `ChatBubble` finds the
    // block in `content`. A second copy would draw it twice.
    mockGenerate.mockResolvedValueOnce(
      gen("<think>Just a friendly reply.</think>I'm doing well, thank you!"),
    );
    const response = await processMessage("How are you doing?", [], "en", () => {});
    expect(response.type).toBe("text");
    if (response.type !== "text") throw new Error("expected text");
    expect(response.reasoning).toBeUndefined();
    expect(response.content).toContain("<think>");
  });

  it("bounds the block rather than carrying a runaway one whole", async () => {
    const runaway = "loop ".repeat(4000);
    mockGenerate.mockResolvedValueOnce(
      gen(`<think>${runaway}</think>{"tool":"general_chat","parameters":{},"message":"hi"}`),
    );
    const response = await processMessage("How are you doing?", [], "en", () => {});
    if (response.type !== "tool_call") throw new Error("expected a tool call");
    expect(response.reasoning?.length).toBe(MAX_RETAINED_REASONING_CHARS);
  });
});

describe("the retained block never reaches the model", () => {
  /** What the store appends for a tool turn: the tool's text, plus the sibling. */
  const toolBubble = (id: string, at: number): Message => ({
    id,
    conversationId: "c1",
    role: "assistant",
    content: "Doing well, thanks for asking!",
    toolCall: JSON.stringify({ tool: "general_chat", parameters: {} }),
    reasoning: "The user is greeting me. This is small talk, so general_chat.",
    createdAt: at,
  });

  it("changes not one byte of the next turn's prompt", async () => {
    const sentAt = new Date(AT + 60_000);
    const { reasoning: _dropped, ...withoutSibling } = toolBubble("m2", AT + 400);
    void _dropped;

    mockGenerate.mockResolvedValue(gen("Sure."));
    await processMessage(
      "and now a normal question",
      [userMsg("m1", "How are you doing?", AT), withoutSibling as Message],
      "en",
      undefined,
      undefined,
      sentAt,
    );
    const clean: CompletionMessage[] = mockGenerate.mock.calls[0][0];

    await processMessage(
      "and now a normal question",
      [userMsg("m1", "How are you doing?", AT), toolBubble("m2", AT + 400)],
      "en",
      undefined,
      undefined,
      sentAt,
    );
    const withSibling: CompletionMessage[] = mockGenerate.mock.calls[1][0];

    expect(JSON.stringify(withSibling)).toBe(JSON.stringify(clean));
  });

  it("puts none of the reasoning text into the prompt", async () => {
    mockGenerate.mockResolvedValue(gen("Sure."));
    await processMessage(
      "and now a normal question",
      [userMsg("m1", "How are you doing?", AT), toolBubble("m2", AT + 400)],
      "en",
      undefined,
      undefined,
      new Date(AT + 60_000),
    );
    const flat: string = (mockGenerate.mock.calls[0][0] as CompletionMessage[])
      .map((m) => `${m.role}:${m.content}`)
      .join("\n");
    expect(flat).not.toMatch(/small talk/i);
    expect(flat).not.toMatch(/<think>/);
    // The assistant turn itself is still replayed — the skip is keyed on the
    // sibling being invisible, not on dropping the message.
    expect(flat).toContain("Doing well, thanks for asking!");
  });
});
