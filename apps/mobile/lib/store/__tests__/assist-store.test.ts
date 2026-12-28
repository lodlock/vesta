// The assistant turn: system gesture → transcript → action, or an answer.
//
// The claims worth locking down are about WHEN the model is loaded and WHAT
// gets spoken. A scheduling command must reach the device intent with the
// weights untouched; an unhandled request must reach the model without the user
// tapping anything; and nothing the model thought to itself may be shown or
// said. So ensureModelLoaded and speak are mocked and asserted against, not
// just the visible outcome.

import { useAssistStore } from "../assist-store";
import {
  processMessage,
  processDeterministic,
  executeToolCall,
} from "../../orchestrator/orchestrator";
import { startAssistCapture, finishAssistantActivity } from "../../native/assist";
import { speak, stopSpeaking } from "../../native/speech";
import { getConfig } from "../../storage/database";
import { presentResultCards, DEFAULT_RESULT_WINDOW_MS } from "./assist-overlay-fixtures";

jest.mock("../../orchestrator/orchestrator", () => ({
  processMessage: jest.fn(),
  processDeterministic: jest.fn(),
  executeToolCall: jest.fn(),
}));
jest.mock("../../native/assist", () => ({
  startAssistCapture: jest.fn(async () => {}),
  finishAssistantActivity: jest.fn(),
  moveAssistantTaskToBack: jest.fn(),
}));
jest.mock("../../native/speech", () => ({
  speak: jest.fn(async () => "done"),
  stopSpeaking: jest.fn(), setSpeechPowerButtonSilences: jest.fn(),
}));
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  getConfig: jest.fn(async () => null), // unset → both assistant settings ON
  createConversation: jest.fn(async () => {}),
  saveMessage: jest.fn(async () => {}),
  updateConversationTitle: jest.fn(async () => {}),
  touchConversation: jest.fn(async () => {}),
}));
// uuid ships ESM that jest-expo does not transform.
jest.mock("uuid", () => {
  let n = 0;
  return { v4: () => `id-${++n}` };
});

// `mock`-prefixed so the factory may close over it (jest hoists these).
const mockEnsureModelLoaded = jest.fn(async () => {});
jest.mock("../chat-store", () => ({
  useChatStore: {
    getState: () => ({ language: "en", ensureModelLoaded: mockEnsureModelLoaded }),
  },
}));

const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
// The assistant asks the deterministic parser DIRECTLY. It used to ask via
// processMessage and read "No model loaded" as "not a scheduling command",
// which silently became a full chat generation the moment a model was
// resident. Mocking the two separately is what keeps that distinction
// testable: a null here means declined, and nothing else can.
const mockScheduling = processDeterministic as jest.MockedFunction<
  typeof processDeterministic
>;
/** The parser declines the utterance, so the turn goes to the model. */
const declines = () => mockScheduling.mockResolvedValue(null);
const mockExecute = executeToolCall as jest.MockedFunction<typeof executeToolCall>;
const mockCapture = startAssistCapture as jest.MockedFunction<typeof startAssistCapture>;
const mockFinish = finishAssistantActivity as jest.MockedFunction<
  typeof finishAssistantActivity
>;
const mockSpeak = speak as jest.MockedFunction<typeof speak>;
const mockStop = stopSpeaking as jest.MockedFunction<typeof stopSpeaking>;
const mockConfig = getConfig as jest.MockedFunction<typeof getConfig>;

let unpresent: () => void = () => {};
afterEach(() => {
  unpresent();
  jest.useRealTimers();
});

beforeEach(() => {
  jest.clearAllMocks();
  unpresent = presentResultCards();
  useAssistStore.getState().dismiss();
  declines();
  mockSpeak.mockResolvedValue("done");
  mockConfig.mockResolvedValue(null);
});

// The deterministic layers return { response, resume }. `resume` present means
// "a question the user still owes an answer to"; absent means "finished". That
// distinction is the whole reason the type exists — see DeterministicResult.
const resolves = (response: unknown) =>
  mockScheduling.mockResolvedValue({ response } as never);
const resolvesOnce = (response: unknown) =>
  mockScheduling.mockResolvedValueOnce({ response } as never);
/** A clarification question, and the text a follow-up completes. */
const asks = (content: string, resume: string) =>
  mockScheduling.mockResolvedValueOnce({
    response: { type: "text", content },
    resume,
  } as never);

const state = () => useAssistStore.getState();
const spokenWords = () => mockSpeak.mock.calls.map((c) => c[0]);

const toolCall = (message: string, success = true) =>
  ({
    type: "tool_call" as const,
    tool: "set_timer",
    parameters: { minutes: 5 },
    message,
    result: { success, message: success ? "ok" : "failed" },
  });

describe("scheduling stays local", () => {
  it("runs the action, speaks it, and never loads the model", async () => {
    resolves(toolCall("Timer set for 5 minutes"));

    await state().handle("set a five minute timer");

    expect(mockScheduling).toHaveBeenCalledWith("set a five minute timer", "en", undefined, expect.stringMatching(/^assist-session:\d+$/), null, null);
    expect(mockProcess).not.toHaveBeenCalled();
    expect(mockEnsureModelLoaded).not.toHaveBeenCalled();
    expect(spokenWords()).toEqual(["Timer set for 5 minutes"]);
  });

  it("dismisses AND leaves the screen once the confirmation is spoken", async () => {
    resolves(toolCall("Timer set for 5 minutes"));
    jest.useFakeTimers();

    await state().handle("set a five minute timer");

    // Speech is awaited before the overlay goes, so the tail isn't clipped...
    expect(mockSpeak).toHaveBeenCalled();
    // ...and the card then stays for the result window, so Done / Open chat can be reached.
    expect(state().active).toBe(true);
    await jest.advanceTimersByTimeAsync(DEFAULT_RESULT_WINDOW_MS);
    expect(state().active).toBe(false);
    // ...and the user is returned to whatever they were in, rather than left
    // looking at LODNARB.
    expect(mockFinish).toHaveBeenCalled();
  });

  it("stays put when the action FAILED — nothing to return from yet", async () => {
    resolves(toolCall("No clock app installed", false));

    await state().handle("set a five minute timer");

    expect(mockFinish).not.toHaveBeenCalled();
  });

  it("stays open when the action FAILED", async () => {
    resolves(toolCall("No clock app installed", false));

    await state().handle("set a five minute timer");

    expect(state()).toMatchObject({ active: true, phase: "done", failed: true });
    expect(spokenWords()).toEqual(["No clock app installed"]);
  });

  it("gates a destructive action, then dismisses after confirming", async () => {
    resolves({
      type: "pending_tool_call",
      tool: "set_alarm",
      parameters: { time: "07:00" },
      message: "Alarm set for 07:00 tomorrow",
    });
    jest.useFakeTimers();

    await state().handle("wake me at seven");

    expect(state()).toMatchObject({ active: true, phase: "confirm" });
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockEnsureModelLoaded).not.toHaveBeenCalled();

    mockExecute.mockResolvedValue({ success: true, message: "Alarm set for 07:00" });
    await state().confirm(true);

    // Confirming approves the ACTION; it does not launder where the values
    // came from. The parser's provenance rides through to the dispatch guard.
    expect(mockExecute).toHaveBeenCalledWith(
      "set_alarm",
      { time: "07:00" },
      "en",
      expect.objectContaining({ source: "parser", utterance: "wake me at seven" }),
    );
    await jest.advanceTimersByTimeAsync(DEFAULT_RESULT_WINDOW_MS);
    expect(state().active).toBe(false);
  });
});

describe("clarification stays local", () => {
  it("asks aloud without loading the model, and completes the original", async () => {
    asks("Do you mean 4 AM or 4 PM?", "set an alarm tomorrow at four");

    await state().handle("set an alarm tomorrow at four");

    expect(state()).toMatchObject({ active: true, phase: "clarify" });
    expect(spokenWords()).toEqual(["Do you mean 4 AM or 4 PM?"]);
    expect(mockEnsureModelLoaded).not.toHaveBeenCalled();

    await state().listenAgain();
    expect(mockCapture).toHaveBeenCalled();

    resolvesOnce(toolCall("Alarm set for 16:00 tomorrow"));
    await state().handle("pm");

    expect(mockScheduling).toHaveBeenLastCalledWith(
      "set an alarm tomorrow at four pm",
      "en",
      undefined,
      expect.stringMatching(/^assist-session:\d+$/),
      null,
      null,
    );
    // Resolved by the parser — still no model.
    expect(mockEnsureModelLoaded).not.toHaveBeenCalled();
  });

  it("falls back to the model only if the CLARIFIED request still declines", async () => {
    asks("What time?", "set an alarm");
    await state().handle("set an alarm");
    expect(mockEnsureModelLoaded).not.toHaveBeenCalled();

    mockScheduling.mockResolvedValueOnce(null);
    mockProcess.mockResolvedValueOnce({
      type: "text",
      content: "I couldn't work that out.",
    });
    await state().handle("whenever, you decide");

    expect(mockEnsureModelLoaded).toHaveBeenCalledTimes(1);
  });
});

describe("catch-all fallback", () => {
  it("routes a declined utterance to the model with no extra tap", async () => {
    mockProcess.mockResolvedValueOnce({ type: "text", content: "Providence." });

    await state().handle("what is the capital of rhode island");

    expect(mockEnsureModelLoaded).toHaveBeenCalledTimes(1);
    // The model call runs in assist mode, which disables the reasoning pass.
    expect(mockProcess).toHaveBeenLastCalledWith(
      "what is the capital of rhode island",
      [],
      "en",
      undefined,
      undefined,
      undefined,
      { assistMode: true, prompt: null },
    );
    expect(state()).toMatchObject({ phase: "answer", message: "Providence." });
  });

  it("keeps the answer on the assistant overlay and speaks it", async () => {
    mockProcess.mockResolvedValueOnce({ type: "text", content: "Providence." });

    await state().handle("what is the capital of rhode island");

    // No navigation to chat, and the overlay stays up to be read.
    expect(state().active).toBe(true);
    expect(spokenWords()).toEqual(["Providence."]);
  });

  it("shows nothing the model thought to itself", async () => {
    mockProcess.mockResolvedValueOnce({
      type: "text",
      content:
        "<think>The user wants a capital. Rhode Island's capital is Providence.</think>Providence is the capital.",
    });

    await state().handle("what is the capital of rhode island");

    expect(state().message).toBe("Providence is the capital.");
    expect(state().message).not.toMatch(/think|user wants/i);
    expect(spokenWords()).toEqual(["Providence is the capital."]);
  });

  it("does not load the model when the setting is off", async () => {
    mockConfig.mockImplementation(async (key: string) =>
      key === "assist_auto_model" ? "false" : null,
    );
    await state().handle("tell me a story");

    expect(mockEnsureModelLoaded).not.toHaveBeenCalled();
    expect(state().phase).toBe("fallback");

    // ...and the manual button still works.
    mockProcess.mockResolvedValueOnce({ type: "text", content: "Once upon a time." });
    await state().askModel();
    expect(mockEnsureModelLoaded).toHaveBeenCalledTimes(1);
  });
});

describe("speech lifecycle", () => {
  it("says nothing when speaking is turned off", async () => {
    mockConfig.mockImplementation(async (key: string) =>
      key === "assist_speak" ? "false" : null,
    );
    resolves(toolCall("Timer set for 5 minutes"));
    jest.useFakeTimers();

    await state().handle("set a five minute timer");
    await jest.advanceTimersByTimeAsync(DEFAULT_RESULT_WINDOW_MS);

    expect(mockSpeak).not.toHaveBeenCalled();
    // Still dismisses — speech is an enhancement, not a gate.
    expect(state().active).toBe(false);
  });

  it("cuts off the previous answer when invoked again", async () => {
    resolves(toolCall("Timer set for 5 minutes"));
    await state().handle("set a five minute timer");
    mockStop.mockClear();

    await state().handle("set another timer");

    expect(mockStop).toHaveBeenCalled();
  });

  it("cuts off speech when dismissed", () => {
    state().dismiss();
    expect(mockStop).toHaveBeenCalled();
  });

  it("does not let a silent engine hold the overlay open", async () => {
    // An engine that never reports back. The ceiling is derived from the
    // length of the utterance rather than being a flat few seconds: a flat one
    // cannot tell a dead engine from a long answer, and cut real ones off
    // mid-sentence. A short confirmation still gives up quickly.
    mockSpeak.mockImplementation(() => new Promise(() => {}));
    resolves(toolCall("Timer set for 5 minutes"));

    jest.useFakeTimers();
    const turn = state().handle("set a five minute timer");
    await jest.advanceTimersByTimeAsync(180_000);
    await turn;
    jest.useRealTimers();

    expect(state().active).toBe(false);
  });
});
