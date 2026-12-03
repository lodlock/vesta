// The deterministic failure bubble must never reach the model, and must not
// cost a re-prefill either.
//
// It is LODNARB's OWN prose about a turn that produced nothing. Replaying it as an
// assistant turn would do two separate kinds of damage:
//
//   • it would put a sentence no model wrote into the prompt as something a
//     model had said — the same mistake the generation-metadata and
//     build-provenance isolation suites exist to prevent;
//   • it would change the prompt of every turn after a failure, so the KV
//     prefix would diverge at the failure, which is exactly what the device
//     retest found NOT to happen: the next ordinary turn reused the existing
//     session and answered normally.
//
// So the claim is byte-level: the prompt built from a history that contains a
// failure bubble is byte-identical to the prompt built from the same history
// without it.
//
// generate() is mocked to capture the exact messages; prompt-builder and
// tool-registry run for real. Mock set mirrors history-stability.test.ts.

import { processMessage } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import type { CompletionMessage } from "../../llm/llm-engine";
import type { Message } from "../types";
import type { TurnFailure } from "../../llm/turn-failure";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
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
  extractMemories: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => null),
}));
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async () => "true"),
}));
jest.mock("../session-warmer", () => ({
  schedulePrefixPersist: jest.fn(),
}));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;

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

const FAILURE: TurnFailure = {
  version: 1,
  userMessageId: "m1",
  stage: "cleanup",
  terminal: "cleanup-unconfirmed",
  failureClass: "generation-failed-before-output",
  reason: "Injected cleanup-unconfirmed (test failure injection).",
  detail: "Cleanup unknown: No receipt was produced for the failed session.",
  fallbackAttempted: false,
  cleanupConfirmed: false,
  injectedCase: "cleanup-unconfirmed",
};

const AT = new Date(2026, 6, 1, 10, 0, 0).getTime();

const userMsg = (id: string, content: string, at: number): Message => ({
  id,
  conversationId: "c1",
  role: "user",
  content,
  createdAt: at,
});

/** What the store appends for a terminal failure: no content, a sibling record. */
const failureBubble = (id: string, at: number): Message => ({
  id,
  conversationId: "c1",
  role: "assistant",
  content: "",
  failure: FAILURE,
  createdAt: at,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockResolvedValue(gen("Sunny, 22°C."));
});

describe("a failure bubble in history", () => {
  it("changes not one byte of the next turn's prompt", async () => {
    const withoutBubble: Message[] = [userMsg("m1", "what is the weather", AT)];
    const withBubble: Message[] = [
      userMsg("m1", "what is the weather", AT),
      failureBubble("m2", AT + 400),
    ];

    const sentAt = new Date(AT + 60_000);
    await processMessage("and now a normal question", withoutBubble, "en", undefined, undefined, sentAt);
    const clean: CompletionMessage[] = mockGenerate.mock.calls[0][0];

    await processMessage("and now a normal question", withBubble, "en", undefined, undefined, sentAt);
    const afterFailure: CompletionMessage[] = mockGenerate.mock.calls[1][0];

    expect(JSON.stringify(afterFailure)).toBe(JSON.stringify(clean));
  });

  it("puts none of LODNARB's own failure prose into the prompt", async () => {
    const sentAt = new Date(AT + 60_000);
    await processMessage(
      "and now a normal question",
      [userMsg("m1", "what is the weather", AT), failureBubble("m2", AT + 400)],
      "en",
      undefined,
      undefined,
      sentAt,
    );
    const prompt: CompletionMessage[] = mockGenerate.mock.calls[0][0];
    const flat = prompt.map((m) => `${m.role}:${m.content}`).join("\n");

    // Nothing from the structured record, and nothing from the rendered copy.
    expect(flat).not.toMatch(/cleanup-unconfirmed/i);
    expect(flat).not.toMatch(/could not confirm/i);
    expect(flat).not.toMatch(/TEST INJECTION/i);
    expect(flat).not.toMatch(/fallback/i);
    expect(flat).not.toMatch(/LODNARB_INJECTED_FAILURE/);
    // And no empty assistant turn was left behind in its place, which would be
    // a prompt change of its own.
    expect(prompt.filter((m) => m.role === "assistant")).toEqual([]);
  });

  it("still replays an ordinary assistant turn beside it", async () => {
    // The skip is keyed on the `failure` sibling, not on an empty content or on
    // the assistant role, so a real answer in the same window is unaffected.
    const sentAt = new Date(AT + 60_000);
    await processMessage(
      "a third question",
      [
        userMsg("m1", "what is the weather", AT),
        failureBubble("m2", AT + 400),
        userMsg("m3", "try again", AT + 1_000),
        {
          id: "m4",
          conversationId: "c1",
          role: "assistant",
          content: "Sunny, 22°C.",
          createdAt: AT + 1_400,
        },
      ],
      "en",
      undefined,
      undefined,
      sentAt,
    );
    const prompt: CompletionMessage[] = mockGenerate.mock.calls[0][0];
    expect(prompt.map((m) => m.role)).toEqual([
      "system",
      "user",
      "user",
      "assistant",
      "user",
    ]);
    expect(prompt[3].content).toBe("Sunny, 22°C.");
  });
});
