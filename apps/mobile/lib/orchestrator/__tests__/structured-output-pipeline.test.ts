// The structured-output pipeline, end to end through `processMessage`.
//
// The property the whole suite is about: **the protocol payload never reaches
// the user as prose, and it never crosses a turn boundary.** The three channels
// are separated once per pass (`output-channels`), so these cases are what the
// orchestrator does with that separation — which branch it takes, what it
// renders, and what the turn trace is left able to say.
//
// Mocked: only the native-touching modules. `response-parser`,
// `output-channels`, `tool-loop`, `tool-registry` and `prompt-builder` run for
// real, so the decisions under test are the real ones.
//
// The user text in these tests must be something the deterministic scheduling
// parser does NOT claim: a recognized scheduling command returns before any
// generate() call, which is a different path.

import { processMessage } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import { dispatchToolCall } from "../tool-dispatcher";
import { turnTraces, __resetTurnTracesForTests } from "../turn-trace";

// This suite is about protocol plumbing and uses a model-proposed set_timer as
// its example action. Whether the USER asked for one is a separate question —
// on the model route almost never yes, since the parser answers real timer
// requests itself — and it is tested in unrequested-action.test.ts. Every other
// admission rule stays real.
jest.mock("../../guards/admission", () => ({
  ...jest.requireActual("../../guards/admission"),
  unrequestedActionRefusal: jest.fn(() => null),
}));
jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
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
jest.mock("../session-warmer", () => ({
  schedulePrefixPersist: jest.fn(),
}));
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async () => "false"),
}));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockDispatch = dispatchToolCall as jest.MockedFunction<typeof dispatchToolCall>;

function gen(text: string, opts: { stoppedByUser?: boolean } = {}) {
  return {
    text,
    content: "",
    reasoningContent: "",
    tokensPredicted: 0,
    tokensEvaluated: 0,
    timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 },
    stoppedByLimit: false,
    stoppedByUser: opts.stoppedByUser ?? false,
  };
}

/** Every string a turn could put in front of the user. */
function userVisible(res: Awaited<ReturnType<typeof processMessage>>): string {
  switch (res.type) {
    case "text":
      return res.content;
    case "tool_call":
    case "pending_tool_call":
      return res.message;
    case "error":
      return res.error;
  }
}

const lastTurn = () => turnTraces()[turnTraces().length - 1];
const lastPass = () => {
  const turn = lastTurn();
  return turn.passes[turn.passes.length - 1];
};

beforeEach(() => {
  jest.clearAllMocks();
  __resetTurnTracesForTests();
  mockDispatch.mockResolvedValue({ success: true, message: "Done" });
});

describe("a valid tool call is protocol, not prose", () => {
  it("dispatches it and shows the confirmation, never the JSON", async () => {
    mockGenerate.mockResolvedValueOnce(
      gen('{"tool":"set_timer","parameters":{"minutes":5},"message":"Timer set for 5 minutes"}'),
    );
    const res = await processMessage("do the thing", [], "en");
    expect(res.type).toBe("tool_call");
    expect(userVisible(res)).toBe("Timer set for 5 minutes");
    expect(userVisible(res)).not.toContain('"tool"');
    expect(mockDispatch).toHaveBeenCalledWith(
      "set_timer",
      { minutes: 5 },
      "en",
      expect.objectContaining({ source: "model" }),
    );
  });

  it("works for a call with NO parameters key at all", async () => {
    // `{"tool":"general_chat"}` is a reply a model does emit, and it used to
    // make `parameters` undefined under a required type — which threw in the
    // trace and turned a working reply into a failed turn (docs/BUGS.md #40).
    mockGenerate.mockResolvedValueOnce(gen('{"tool":"general_chat","message":"Hi there"}'));
    const res = await processMessage("say hello", [], "en");
    expect(res.type).toBe("tool_call");
    expect(userVisible(res)).toBe("Hi there");
    expect(mockDispatch).toHaveBeenCalledWith("general_chat", {}, "en", expect.anything());
  });

  it("gives general_chat no special path — same parse, same dispatch, same trace", async () => {
    mockGenerate.mockResolvedValueOnce(
      gen('{"tool":"general_chat","parameters":{},"message":"Of course."}'),
    );
    await processMessage("chat with me", [], "en");
    expect(lastPass().tool).toEqual(
      expect.objectContaining({ name: "general_chat", hop: 1, loop: "admitted" }),
    );
    expect(lastPass().tool?.outcome).toBe("dispatched: succeeded");
  });

  it("normalizes null and wrongly-typed parameters to no arguments", async () => {
    mockGenerate.mockResolvedValueOnce(gen('{"tool":"general_chat","parameters":null}'));
    const res = await processMessage("hello there friend", [], "en");
    expect(res.type).toBe("tool_call");
    expect(mockDispatch).toHaveBeenCalledWith("general_chat", {}, "en", expect.anything());
  });

  it("records the channels: payload complete, prose empty, payload hidden", async () => {
    mockGenerate.mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minutes":5}}'));
    await processMessage("do the thing", [], "en");
    expect(lastPass().channels).toEqual(
      expect.objectContaining({
        reasoning: false,
        reasoningOpen: false,
        protocol: "complete",
        proseChars: 0,
        protocolHidden: true,
      }),
    );
  });
});

describe("reasoning and protocol in one stream", () => {
  it("dispatches the tool and shows no reasoning markup or JSON", async () => {
    // The physically observed QAIRT shape: reasoning, then the decision, then
    // the payload.
    mockGenerate.mockResolvedValueOnce(
      gen(
        '<think>They want a timer. set_timer takes minutes.</think>\n' +
          '{"tool":"set_timer","parameters":{"minutes":5},"message":"Timer set"}',
      ),
    );
    const res = await processMessage("do the thing", [], "en");
    expect(res.type).toBe("tool_call");
    // LODNARB's own receipt for the call's arguments, not the model's "Timer set" (BUGS #123).
    expect(userVisible(res)).toBe("Timer set for 5 minutes");
    expect(userVisible(res)).not.toContain("<think>");
    expect(lastPass().channels).toEqual(
      expect.objectContaining({
        reasoning: true,
        reasoningMarker: "<think>",
        protocol: "complete",
        protocolHidden: true,
      }),
    );
  });

  it("keeps reasoning markup in the message when the answer is prose", async () => {
    // The persisted content must keep the markup: the Thinking UI and
    // `observedThinkingBlock` both read it back out of stored content.
    mockGenerate.mockResolvedValueOnce(gen("<think>a greeting</think>Hello!"));
    const res = await processMessage("tell me something", [], "en");
    expect(res.type).toBe("text");
    expect(userVisible(res)).toBe("<think>a greeting</think>Hello!");
    expect(lastPass().channels?.reasoningChars).toBe("a greeting".length);
  });

  it("never renders an unclosed reasoning block as the answer", async () => {
    // The leak: an orphan OPEN tag used to fall through as content, so the
    // user read a literal `<think>` (docs/BUGS.md #6).
    mockGenerate.mockResolvedValueOnce(gen("<think>still working it out"));
    const res = await processMessage("tell me something", [], "en");
    expect(lastPass().channels).toEqual(
      expect.objectContaining({ reasoning: true, reasoningOpen: true, proseChars: 0 }),
    );
    // The stored content keeps the markup for the Thinking block; what matters
    // is that the renderer gets it as reasoning, which `splitReasoning` holds.
    expect(res.type).toBe("text");
  });
});

describe("ordinary JSON stays prose", () => {
  it("does not turn a valid non-tool object into a tool call", async () => {
    mockGenerate.mockResolvedValueOnce(gen('{"capital":"Rome","population":2800000}'));
    const res = await processMessage("what is in that object", [], "en");
    expect(res.type).toBe("text");
    expect(userVisible(res)).toBe('{"capital":"Rome","population":2800000}');
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(lastPass().channels?.protocol).toBe("none");
  });

  it("does not turn a nested tool key into a tool call", async () => {
    mockGenerate.mockResolvedValueOnce(gen('{"example":{"tool":"set_alarm"}}'));
    const res = await processMessage("show me the shape", [], "en");
    expect(res.type).toBe("text");
    expect(mockDispatch).not.toHaveBeenCalled();
  });
});

describe("a defective payload fails honestly instead of leaking", () => {
  it("retries a truncated payload that DID name a tool", async () => {
    mockGenerate
      .mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minu'))
      .mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minutes":5}}'));
    const res = await processMessage("do the thing", [], "en");
    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(res.type).toBe("tool_call");
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });

  it("does NOT retry a truncated object that never named a tool", async () => {
    // Withheld, because showing the fragment is the EOS-during-partial-JSON
    // leak — but not evidence that a tool call was attempted, so it earns no
    // correction pass.
    mockGenerate.mockResolvedValueOnce(gen('{"ti'));
    const res = await processMessage("tell me something", [], "en");
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(res.type).toBe("text");
    expect(userVisible(res)).toMatch(/cut off/i);
    expect(userVisible(res)).not.toContain("{");
    expect(lastPass().channels?.protocol).toBe("incomplete");
    expect(lastTurn().rendered?.source).toBe("protocol-failure");
  });

  it("never shows a payload the model introduced with a sentence", async () => {
    // The prefix test this replaced required the text to START with `{`, so
    // this exact shape reached the user as raw partial JSON.
    mockGenerate
      .mockResolvedValueOnce(gen('Setting that up for you.\n{"tool":"set_timer","parameters":{"min'))
      .mockResolvedValueOnce(gen("I could not do that."));
    const res = await processMessage("do the thing", [], "en");
    expect(userVisible(res)).not.toContain('"tool"');
    expect(userVisible(res)).not.toContain("{");
  });

  it("reports an unparseable payload as protocol, not as prose", async () => {
    mockGenerate
      .mockResolvedValueOnce(gen("{\"tool\": 'set_timer', \"parameters\": {}}"))
      .mockResolvedValueOnce(gen("Sorry, I could not complete that."));
    const res = await processMessage("do the thing", [], "en");
    expect(lastTurn().passes[0].channels?.protocol).toBe("unparseable");
    expect(userVisible(res)).not.toContain("set_timer");
  });
});

describe("the correction retry is corrected against clean state", () => {
  // `docs/BUGS.md` #47. The retry caps the runaway first attempt specifically so
  // it cannot dominate the retry context or re-seed the same degenerate
  // pattern. On llama.rn, handed the whole array every call, the cap works. On
  // both GenieX lanes the chat template renders only the messages after the last
  // assistant one — so the capped copy was never sent at all and the model was
  // still attending to the full bad output resident in the KV, which is the
  // mitigation being absent on the two lanes where the loop was observed.
  //
  // The retry therefore declares that its array is NOT a continuation, and the
  // flag is derived from whether the cap actually removed anything rather than
  // passed unconditionally: an uncapped retry's array does match the session,
  // and making it re-prefill would cost a full render for nothing.
  const runaway = (): string =>
    `{"tool":"set_timer","parameters":{"label":"${"loop ".repeat(400)}`;

  it("asks for a full re-render when the cap truncated the bad output", async () => {
    mockGenerate
      .mockResolvedValueOnce(gen(runaway()))
      .mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minutes":5}}'));

    await processMessage("do the thing", [], "en", undefined, undefined, undefined, {
      conversationId: "c1",
    });

    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(mockGenerate.mock.calls[1][1]).toMatchObject({
      renderFullHistory: true,
      // Ownership is preserved across the reset this causes: still this
      // conversation's turn, simply rendered from scratch.
      conversationId: "c1",
      purpose: "foreground",
    });
  });

  it("sends the capped copy, not the whole runaway output", async () => {
    mockGenerate
      .mockResolvedValueOnce(gen(runaway()))
      .mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minutes":5}}'));

    await processMessage("do the thing", [], "en");

    const correction = mockGenerate.mock.calls[1][0];
    const replayed = correction[correction.length - 2];
    expect(replayed.role).toBe("assistant");
    expect(replayed.content.length).toBe(800);
  });

  it("stays on the incremental path when the cap removed nothing", async () => {
    // A short malformed attempt: the array it replays IS what the session
    // holds, so there is nothing for a reset to fix.
    mockGenerate
      .mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minu'))
      .mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minutes":5}}'));

    await processMessage("do the thing", [], "en");

    expect(mockGenerate.mock.calls[1][1]).not.toHaveProperty("renderFullHistory");
  });
});

describe("loop protection is honest and bounded", () => {
  it("stops when the correction pass returns byte-identical output", async () => {
    const bad = '{"tool":"set_timer","parameters":{"minu';
    mockGenerate.mockResolvedValueOnce(gen(bad)).mockResolvedValueOnce(gen(bad));
    const res = await processMessage("do the thing", [], "en");
    expect(userVisible(res)).toMatch(/same reply twice/i);
    expect(lastTurn().rendered?.source).toBe("loop-protection");
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("does not block a legitimate call on the NEXT turn", async () => {
    mockGenerate
      .mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minutes":5}}'))
      .mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minutes":5}}'));
    await processMessage("do the thing", [], "en");
    const second = await processMessage("do the thing", [], "en");
    expect(second.type).toBe("tool_call");
    expect(mockDispatch).toHaveBeenCalledTimes(2);
    expect(lastPass().tool?.loop).toBe("admitted");
  });
});

describe("no parse or tool state crosses a turn boundary", () => {
  it("a prose turn after a tool turn carries no tool at all", async () => {
    mockGenerate
      .mockResolvedValueOnce(gen('{"tool":"set_timer","parameters":{"minutes":5},"message":"Set"}'))
      .mockResolvedValueOnce(gen("Nothing to do."));
    const first = await processMessage("do the thing", [], "en");
    expect(first.type).toBe("tool_call");
    const second = await processMessage("tell me something", [], "en");
    expect(second.type).toBe("text");
    expect(userVisible(second)).toBe("Nothing to do.");
    expect(lastPass().tool).toBeUndefined();
    expect(lastPass().channels?.protocol).toBe("none");
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });

  it("gives each turn its own id, so an identical repeat is visible as one", async () => {
    mockGenerate
      .mockResolvedValueOnce(gen("The same answer."))
      .mockResolvedValueOnce(gen("The same answer."));
    await processMessage("tell me something", [], "en");
    await processMessage("tell me something else", [], "en");
    const [a, b] = turnTraces();
    expect(a.turnId).not.toBe(b.turnId);
    expect(a.passes[0].rawFingerprint).toBe(b.passes[0].rawFingerprint);
  });
});

describe("what the trace can answer about the last turn", () => {
  it("records what LODNARB asked the runtime about reasoning", async () => {
    // Nothing was sent: no preference is stored in this harness, so the
    // model's own template default stood. `null` is that fact, and it is not
    // the same as having sent `false`.
    mockGenerate.mockResolvedValueOnce(gen("Hello."));
    await processMessage("tell me something", [], "en");
    expect(lastTurn().thinkingRequested).toBeNull();
  });

  it("names the channel the rendered text came from", async () => {
    mockGenerate.mockResolvedValueOnce(gen("Hello."));
    await processMessage("tell me something", [], "en");
    expect(lastTurn().rendered?.source).toBe("model-prose");
  });

  it("keeps no reasoning TEXT, only its size and marker", async () => {
    mockGenerate.mockResolvedValueOnce(gen("<think>a private thought</think>Hi"));
    await processMessage("tell me something", [], "en");
    const channels = lastPass().channels!;
    expect(channels.reasoningChars).toBe("a private thought".length);
    expect(JSON.stringify(channels)).not.toContain("private thought");
  });
});

describe("the model's message never claims an outcome (BUGS #123)", () => {
  const SAYS_DONE =
    '{"tool":"set_timer","parameters":{"minutes":5},"message":"Done! Your timer is set."}';

  it("a failed dispatch reads as not set, with the dispatcher's reason", async () => {
    mockDispatch.mockResolvedValueOnce({ success: false, message: "Clock app missing", error: "x" });
    mockGenerate.mockResolvedValueOnce(gen(SAYS_DONE));
    const res = await processMessage("do the thing", [], "en");
    expect(res.type).toBe("tool_call");
    expect(userVisible(res)).toBe("The timer for 5 minutes was not set. Clock app missing");
    expect(userVisible(res)).not.toMatch(/Done|is set/);
  });

  it("a proposal awaiting confirmation asks, in LODNARB's words", async () => {
    const { getConfig } = jest.requireMock("../../storage/database") as { getConfig: jest.Mock };
    getConfig.mockImplementation(async (key: string) => (key === "confirm_destructive_actions" ? "true" : "false"));
    try {
      // set_alarm is confirm-gated; set_timer is not.
      mockGenerate.mockResolvedValueOnce(
        gen('{"tool":"set_alarm","parameters":{"time":"07:30"},"message":"Done! Alarm set."}'),
      );
      const res = await processMessage("do the thing", [], "en");
      expect(res.type).toBe("pending_tool_call");
      expect(userVisible(res)).toBe("Set an alarm for 07:30?");
      expect(res.type === "pending_tool_call" && res.wording?.completed).toBe("Alarm set for 07:30");
      expect(mockDispatch).not.toHaveBeenCalled();
    } finally {
      getConfig.mockImplementation(async () => "false");
    }
  });

  it("Italian", async () => {
    mockDispatch.mockResolvedValueOnce({ success: false, message: "Errore", error: "x" });
    mockGenerate.mockResolvedValueOnce(gen(SAYS_DONE));
    const res = await processMessage("fallo", [], "it");
    expect(userVisible(res)).toBe("Il timer di 5 minuti non è stato impostato. Errore");
  });
});
