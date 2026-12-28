// The completed result card's dismissal window.
//
// Build 1113 took the card away ~400 ms after speech ended, too soon to reach Open chat or
// Done. The window is now a setting (5/8/10/15/30/60 s, default 10) and it is counted from the
// LATER of two facts: the card has been drawn (the overlay's `resultPresented`), and speech has
// ended — finished, stopped, failed, unavailable, switched off, or given up on by the ceiling.
// It runs once per invocation; Done, Back, Open chat and a newer invocation all pre-empt it.
//
// The same window governs every ordinary completed result card: a completed device action and
// a short model answer are the same card (same Done / Open chat footer). A long answer is not on
// it — it needs scrolling, and keeps its own scroll-restarted inactivity window.

import { useAssistStore, LONG_ANSWER_IDLE_WINDOW_MS } from "../assist-store";
import {
  processMessage,
  processDeterministic,
  executeToolCall,
} from "../../orchestrator/orchestrator";
import {
  finishAssistantActivity,
  finishAssistInvocation,
  moveAssistantTaskToBack,
} from "../../native/assist";
import { speak, stopSpeaking, type SpeechOutcome } from "../../native/speech";
import { getConfig, createConversation, saveMessage } from "../../storage/database";
import type { Message } from "../../orchestrator/types";
import type { MessageProducer } from "../../orchestrator/message-producer";
import { RESULT_DISMISS_CHOICES, RESULT_DISMISS_KEY } from "../../assist/result-dismiss";
import { presentResultCards } from "./assist-overlay-fixtures";

jest.mock("../../orchestrator/orchestrator", () => ({
  processMessage: jest.fn(),
  processDeterministic: jest.fn(),
  executeToolCall: jest.fn(),
}));
jest.mock("../../native/assist", () => ({
  startAssistCapture: jest.fn(async () => {}),
  finishAssistantActivity: jest.fn(),
  moveAssistantTaskToBack: jest.fn(),
  finishAssistInvocation: jest.fn(async () => "finished"),
  transferAssistInvocation: jest.fn(async () => "transferred"),
}));
jest.mock("../../native/speech", () => ({
  speak: jest.fn(async () => "done"),
  stopSpeaking: jest.fn(), setSpeechPowerButtonSilences: jest.fn(),
}));
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  getConfig: jest.fn(async () => null),
  createConversation: jest.fn(async () => {}),
  saveMessage: jest.fn(async () => {}),
  updateConversationTitle: jest.fn(async () => {}),
  touchConversation: jest.fn(async () => {}),
}));
jest.mock("uuid", () => {
  let n = 0;
  return { v4: () => `id-${++n}` };
});
const PREVIOUS_CHAT = "chat-open-before-the-assistant-was-invoked";
let mockOpened: string | null = null;
const mockSend = jest.fn(async (_text: string) => {});
jest.mock("../chat-store", () => ({
  useChatStore: {
    getState: () => ({
      language: "en",
      conversationId: mockOpened ?? PREVIOUS_CHAT,
      ensureModelLoaded: jest.fn(async () => {}),
      sendMessage: mockSend,
    }),
  },
}));

const mockScheduling = processDeterministic as jest.MockedFunction<typeof processDeterministic>;
const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
const mockExecute = executeToolCall as jest.MockedFunction<typeof executeToolCall>;
const mockFinish = finishAssistantActivity as jest.MockedFunction<typeof finishAssistantActivity>;
const mockTokenFinish = finishAssistInvocation as jest.MockedFunction<typeof finishAssistInvocation>;
const mockToBack = moveAssistantTaskToBack as jest.MockedFunction<typeof moveAssistantTaskToBack>;
const mockSpeak = speak as jest.MockedFunction<typeof speak>;
const mockStopSpeaking = stopSpeaking as jest.MockedFunction<typeof stopSpeaking>;
const mockConfig = getConfig as jest.MockedFunction<typeof getConfig>;
const mockCreate = createConversation as jest.MockedFunction<typeof createConversation>;
const mockSave = saveMessage as jest.MockedFunction<typeof saveMessage>;

const state = () => useAssistStore.getState();

const PRODUCER: MessageProducer = {
  v: 1,
  kind: "deterministic",
  layer: "scheduling",
  router: { invoked: false },
  action: { tool: "set_timer", status: "executed" },
  visible: "tool_receipt",
  startedAt: 1000,
  finishedAt: 1004,
};

const timer = (message = "Timer set for 30 seconds", success = true) =>
  mockScheduling.mockResolvedValueOnce({
    response: {
      type: "tool_call",
      tool: "set_timer",
      parameters: { seconds: 30 },
      message,
      result: success ? { success: true, message: "ok" } : { success: false, message: "Action failed", error: "no clock app" },
      producer: PRODUCER,
    },
    layer: "scheduling",
  } as never);

const SHORT_ANSWER = "It is quarter past four.";
const LONG_ANSWER = "In original D&D, dwarves were a class rather than a race. ".repeat(12);

/** The parser declines and the model answers in prose. */
const modelAnswers = (content = SHORT_ANSWER) => {
  mockScheduling.mockResolvedValueOnce(null);
  mockProcess.mockResolvedValueOnce({ type: "text", content } as never);
};

/** Config as stored: the window (raw string, or a read that throws) and the speech switch. */
function configure({ window, speakOn = true }: { window?: string | Error; speakOn?: boolean } = {}) {
  mockConfig.mockImplementation(async (key: string) => {
    if (key === RESULT_DISMISS_KEY) {
      if (window instanceof Error) throw window;
      return window ?? null;
    }
    if (key === "assist_speak") return speakOn ? null : "false";
    return null;
  });
}

// Speech that ends only when the test says so, with the outcome the native speaker reports.
let utterances: ((outcome: SpeechOutcome) => void)[] = [];
const endSpeech = async (outcome: SpeechOutcome = "done") => {
  utterances.forEach((resolve) => resolve(outcome));
  utterances = [];
  await jest.advanceTimersByTimeAsync(0);
};
const flush = () => jest.advanceTimersByTimeAsync(0);
const advance = (ms: number) => jest.advanceTimersByTimeAsync(ms);

// Native invocation ids only grow within a process; the store's session ids follow them.
let lastId = 1000;
const nextId = () => ++lastId;

async function invoke(text: string, token: string | null = null) {
  const id = nextId();
  const turn = state().handle(text, id, { foreground: true, token });
  await flush();
  return { turn, id };
}

/** Leaves the store fully settled at the moment speech ends: from here only the window runs. */
async function heardAndShown(token: string | null = null): Promise<number> {
  timer();
  const { turn, id } = await invoke("set a 30 second timer", token);
  expect(state()).toMatchObject({ active: true, phase: "done", sessionId: id });
  await endSpeech();
  await turn;
  return id;
}

let unpresent: () => void = () => {};
beforeEach(() => {
  jest.clearAllMocks();
  mockScheduling.mockReset();
  mockProcess.mockReset();
  jest.useFakeTimers();
  utterances = [];
  state().dismiss();
  useAssistStore.setState({ leaving: false });
  configure();
  mockCreate.mockImplementation(async () => {});
  mockSave.mockImplementation(async () => {});
  mockTokenFinish.mockImplementation(async () => "finished");
  mockSpeak.mockImplementation(
    () => new Promise<SpeechOutcome>((resolve) => utterances.push(resolve)),
  );
  // Stopping speech ends the utterance, as the native speaker does.
  mockStopSpeaking.mockImplementation(() => {
    utterances.forEach((resolve) => resolve("stopped"));
    utterances = [];
  });
  unpresent = presentResultCards();
});

afterEach(() => {
  unpresent();
  utterances.forEach((resolve) => resolve("done"));
  state().dismiss();
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
});

describe("the configured window", () => {
  it("defaults to 10 seconds after speech ends", async () => {
    await heardAndShown();
    expect(state().autoFinishPending).toBe(true);
    await advance(9_999);
    expect(state()).toMatchObject({ active: true, phase: "done" });
    expect(mockFinish).not.toHaveBeenCalled();
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, leaving: true });
  });

  it.each(RESULT_DISMISS_CHOICES.map((s) => [s]))("honours a stored %is", async (seconds) => {
    configure({ window: String(seconds) });
    await heardAndShown();
    await advance(seconds * 1000 - 1);
    expect(state().active).toBe(true);
    expect(mockFinish).not.toHaveBeenCalled();
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it.each([["0"], ["3"], ["-10"], ["ten"], [new Error("SQLITE_BUSY")]])(
    "an unusable stored value (%p) falls back to 10 seconds",
    async (window) => {
      configure({ window });
      await heardAndShown();
      await advance(9_999);
      expect(state().active).toBe(true);
      await advance(1);
      expect(mockFinish).toHaveBeenCalledTimes(1);
    },
  );
});

describe("the card stays for all of speech, and the window counts from its end", () => {
  it("speech running far past the old 400 ms grace — and past the window itself — keeps the card", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer");
    await advance(15_000); // still speaking, 1.5 windows in
    expect(state()).toMatchObject({ active: true, phase: "done", autoFinishPending: false });
    expect(mockFinish).not.toHaveBeenCalled();

    await endSpeech();
    await turn;
    await advance(9_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("does not start while speech is over but the card has not been drawn", async () => {
    unpresent(); // the overlay has not reported this card yet
    const id = await heardAndShown();
    await advance(60_000);
    expect(state()).toMatchObject({ active: true, phase: "done", autoFinishPending: false });
    expect(mockFinish).not.toHaveBeenCalled();

    state().resultPresented(id);
    await advance(9_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("does not start while the card is drawn but its own Activity has not arrived", async () => {
    timer();
    const turn = state().handle("set a 30 second timer", nextId(), { foreground: false });
    await flush();
    await endSpeech();
    await turn;
    await advance(60_000);
    expect(mockFinish).not.toHaveBeenCalled();

    state().endIfSettled("active"); // the invocation's own arrival: now it is in front
    await advance(9_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it.each([["stopped"], ["error"], ["unavailable"]] as [SpeechOutcome][])(
    "speech that ends %s still opens the window — never a stuck card",
    async (outcome) => {
      timer();
      const { turn } = await invoke("set a 30 second timer");
      await endSpeech(outcome);
      await turn;
      await advance(9_999);
      expect(state().active).toBe(true);
      await advance(1);
      expect(mockFinish).toHaveBeenCalledTimes(1);
    },
  );

  it("speech switched off: the window counts from the card being drawn", async () => {
    configure({ speakOn: false });
    timer();
    const { turn } = await invoke("set a 30 second timer");
    await turn;
    expect(mockSpeak).not.toHaveBeenCalled();
    await advance(9_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("an engine that never reports is given up on by the speech ceiling, then the window runs", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer");
    await advance(20_000); // under any ceiling: still waiting on speech
    expect(state()).toMatchObject({ active: true, autoFinishPending: false });
    await advance(160_000);
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state().active).toBe(false);
  });

  it("a failed result is not on a timer at all (unchanged)", async () => {
    timer("Couldn't set the timer", false);
    const { turn } = await invoke("set a 30 second timer");
    await endSpeech();
    await turn;
    await advance(120_000);
    expect(state()).toMatchObject({ active: true, failed: true, autoFinishPending: false });
    expect(mockFinish).not.toHaveBeenCalled();
  });
});

describe("the user acts before the window ends", () => {
  it.each([
    ["Done", () => state().close()],
    ["Back", () => state().back()],
  ])("%s leaves at once, and the window adds nothing later", async (_label, exit) => {
    await heardAndShown();
    await advance(3_000);
    exit();
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, leaving: true, autoFinishPending: false });
    await advance(60_000);
    expect(mockFinish).toHaveBeenCalledTimes(1);
    // (Legacy path: the leave backstop may still move the task back once; it reveals nothing.)
    expect(mockToBack.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("Done while still speaking leaves at once", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer");
    state().close();
    expect(mockStopSpeaking).toHaveBeenCalled();
    await turn;
    await advance(60_000);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("Open chat cancels the window and opens THIS invocation, from its receipt, without re-running it", async () => {
    jest.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    const id = await heardAndShown();
    const { invokedAt, completedAt } = state().session.evidence!;
    expect(invokedAt).toBeGreaterThanOrEqual(new Date("2026-11-01T12:00:00Z").getTime());
    await advance(8_000); // reading the card, well past build 1113's grace

    const select = jest.fn(async () => {});
    const opened = await state().openChat(select);
    expect(opened).not.toBeNull();
    expect(opened).not.toBe(PREVIOUS_CHAT);
    expect(select).toHaveBeenCalledWith(opened, {});
    expect(state()).toMatchObject({ active: false, leaving: false, autoFinishPending: false });

    await advance(60_000);
    expect(mockFinish).not.toHaveBeenCalled();
    // Written from the receipt, at the times the turn ran — the wait changed none of it.
    const [user, assistant] = mockSave.mock.calls.map((c) => c[0] as Message);
    expect(user).toMatchObject({ content: "set a 30 second timer", conversationId: opened, createdAt: invokedAt });
    // (Written strictly after the prompt — a pre-existing ordering rule — under this frozen clock.)
    expect(assistant).toMatchObject({
      content: "Timer set for 30 seconds",
      producer: PRODUCER,
      createdAt: Math.max(completedAt, invokedAt + 1),
    });
    expect(assistant.createdAt).toBeLessThan(Date.now() - 8_000);
    expect(assistant.turnOrigin).toMatchObject({ origin: "assist_overlay", invocationId: id, invokedAt, completedAt });
    expect(mockScheduling).toHaveBeenCalledTimes(1);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("an Open chat that fails keeps the card past the window; Home then still ends it", async () => {
    const id = await heardAndShown();
    await advance(2_000);
    const opened = await state().openChat(async () => {
      throw new Error("could not load");
    });
    expect(opened).toBeNull();
    await advance(60_000);
    expect(state()).toMatchObject({ active: true, sessionId: id });
    expect(state().openChatError).toMatch(/Couldn't open/);
    expect(mockFinish).not.toHaveBeenCalled();

    // The completion sequence no longer owns the card: a genuine leave ends it as usual.
    state().endIfSettled("background");
    expect(state().active).toBe(false);
  });

  it("Home (owner token) during the window ends the card at once", async () => {
    await heardAndShown("tok-24");
    await advance(4_000);
    state().userLeft("tok-24");
    expect(mockTokenFinish).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, leaving: true });
    await advance(60_000);
    expect(mockTokenFinish).toHaveBeenCalledTimes(1);
  });

  it("the clock app's pause during the window does not cut it short or unmount the card", async () => {
    await heardAndShown();
    await advance(3_000);
    state().endIfSettled("background");
    expect(state()).toMatchObject({ active: true, phase: "done" });
    state().endIfSettled("active");
    await advance(6_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });
});

describe("one window per invocation", () => {
  it("re-renders that report the card again do not restart or duplicate it", async () => {
    const id = await heardAndShown();
    await advance(5_000);
    state().resultPresented(id);
    state().resultPresented(id);
    await advance(4_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
    state().resultPresented(id); // a stale report after the leave
    await advance(60_000);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("a newer invocation invalidates an older window; each card gets its own", async () => {
    await heardAndShown();
    await advance(6_000);

    timer("Timer set for 5 minutes");
    const { turn: second, id: secondId } = await invoke("set a 5 minute timer");
    expect(state()).toMatchObject({ active: true, sessionId: secondId, autoFinishPending: false });
    await advance(10_000); // the first window would have fired 4 s in
    expect(mockFinish).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ active: true, sessionId: secondId, message: "Timer set for 5 minutes" });

    await endSpeech();
    await second;
    await advance(9_999);
    expect(state().sessionId).toBe(secondId);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(mockScheduling).toHaveBeenCalledTimes(2);
  });

  it("an older invocation whose speech ends late arms nothing over the newer card", async () => {
    timer();
    const { turn: first } = await invoke("set a 30 second timer");
    const firstUtterance = utterances.shift()!;
    timer("Timer set for 5 minutes");
    const { turn: second, id: secondId } = await invoke("set a 5 minute timer");

    firstUtterance("done");
    await first;
    await advance(15_000); // the second is still speaking (under its speech ceiling)
    expect(mockFinish).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ active: true, sessionId: secondId, autoFinishPending: false });
    await endSpeech();
    await second;
    await advance(10_000);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });
});

describe("one setting for every ordinary completed result card", () => {
  /** A short model answer, spoken to the end: from here only its window runs. */
  async function answeredAndShown(content = SHORT_ANSWER): Promise<number> {
    modelAnswers(content);
    const { turn, id } = await invoke("what time is it");
    expect(state()).toMatchObject({ active: true, phase: "answer", sessionId: id, failed: false });
    await endSpeech();
    await turn;
    return id;
  }

  it.each([[15], [30]])(
    "a stored %is governs a completed action and a conversational answer alike",
    async (seconds) => {
      configure({ window: String(seconds) });

      await heardAndShown();
      await advance(seconds * 1000 - 1);
      expect(state()).toMatchObject({ active: true, phase: "done" });
      await advance(1);
      expect(mockFinish).toHaveBeenCalledTimes(1);

      await answeredAndShown();
      await advance(seconds * 1000 - 1);
      expect(state()).toMatchObject({ active: true, phase: "answer" });
      expect(mockFinish).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(mockFinish).toHaveBeenCalledTimes(2);
      expect(state().active).toBe(false);
    },
  );

  it("a short answer defaults to 10 seconds — the old fixed 6 s linger is gone", async () => {
    await answeredAndShown();
    await advance(6_000);
    expect(state()).toMatchObject({ active: true, phase: "answer", autoFinishPending: true });
    await advance(3_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("a changed setting applies from the next result on", async () => {
    configure({ window: "15" });
    await answeredAndShown();
    configure({ window: "30" }); // changed while the card is counting: this card keeps 15
    await advance(15_000);
    expect(mockFinish).toHaveBeenCalledTimes(1);

    await answeredAndShown();
    await advance(29_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(2);
  });

  it("an answer's window counts from the end of speech, however long speech runs", async () => {
    configure({ window: "15" });
    modelAnswers();
    const { turn } = await invoke("what time is it");
    await advance(18_000); // still speaking, past the window itself
    expect(state()).toMatchObject({ active: true, phase: "answer", autoFinishPending: false });
    await endSpeech();
    await turn;
    await advance(14_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("speech switched off: an answer's window counts from the card being drawn", async () => {
    configure({ window: "15", speakOn: false });
    modelAnswers();
    const { turn } = await invoke("what time is it");
    await turn;
    expect(mockSpeak).not.toHaveBeenCalled();
    await advance(14_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("an answer not yet drawn is not counting", async () => {
    unpresent();
    const id = await answeredAndShown();
    await advance(60_000);
    expect(state()).toMatchObject({ active: true, phase: "answer", autoFinishPending: false });
    state().resultPresented(id);
    await advance(9_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("Done on an answer leaves at once, and the window adds nothing later", async () => {
    await answeredAndShown();
    await advance(3_000);
    state().close();
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, autoFinishPending: false });
    await advance(60_000);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("Open chat on an answer cancels the window and opens the conversation it was written to, generating nothing again", async () => {
    configure({ window: "30" });
    await answeredAndShown();
    expect(mockCreate).toHaveBeenCalledTimes(1); // a model answer is written before it is spoken
    const written = state().session.persistedChatId;
    const saved = mockSave.mock.calls.map((c) => c[0] as Message);
    await advance(20_000); // past the 10 s default, inside the chosen 30

    const select = jest.fn(async () => {});
    const opened = await state().openChat(select);
    expect(opened).toBe(written);
    expect(opened).not.toBe(PREVIOUS_CHAT);
    expect(select).toHaveBeenCalledWith(written, {});
    expect(state()).toMatchObject({ active: false, autoFinishPending: false });

    await advance(60_000);
    expect(mockFinish).not.toHaveBeenCalled();
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    // The original write is the record: Open chat added nothing and changed nothing.
    expect(mockSave.mock.calls.map((c) => c[0])).toEqual(saved);
    expect(saved.map((m) => [m.role, m.content])).toEqual([
      ["user", "what time is it"],
      ["assistant", SHORT_ANSWER],
    ]);
  });

  it("re-renders that report an answer again do not restart its window", async () => {
    const id = await answeredAndShown();
    await advance(5_000);
    state().resultPresented(id);
    state().resultPresented(id);
    await advance(4_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("a newer invocation invalidates an answer's window; the new action gets its own", async () => {
    configure({ window: "15" });
    await answeredAndShown();
    await advance(10_000);

    timer("Timer set for 5 minutes");
    const { turn, id } = await invoke("set a 5 minute timer");
    await advance(10_000); // the answer's window would have fired 5 s in
    expect(mockFinish).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ active: true, sessionId: id, phase: "done" });
    await endSpeech();
    await turn;
    await advance(14_999);
    expect(state().sessionId).toBe(id);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("scrolling a short answer restarts the configured window; scrolling during speech arms nothing", async () => {
    configure({ window: "15" });
    modelAnswers();
    const { turn } = await invoke("what time is it");
    state().keepAlive(); // still speaking: no window yet
    expect(state().autoFinishPending).toBe(false);
    await endSpeech();
    await turn;

    await advance(12_000);
    state().keepAlive();
    await advance(14_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("a long answer keeps its own scroll-restarted inactivity window, past any choice", async () => {
    configure({ window: "5" });
    await answeredAndShown(LONG_ANSWER);
    await advance(60_000); // the longest window a user can choose
    expect(state()).toMatchObject({ active: true, phase: "answer" });
    state().keepAlive();
    await advance(LONG_ANSWER_IDLE_WINDOW_MS - 1);
    expect(state().active).toBe(true);
    await advance(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("a failed answer is not on a timer (unchanged)", async () => {
    mockScheduling.mockResolvedValueOnce(null);
    mockProcess.mockResolvedValueOnce({ type: "error", error: "The model could not answer." } as never);
    const { turn } = await invoke("what time is it");
    await turn;
    await advance(120_000);
    expect(state()).toMatchObject({ active: true, phase: "answer", failed: true, autoFinishPending: false });
    expect(mockFinish).not.toHaveBeenCalled();
  });
});

describe("an answer that reached its length limit (brief 015)", () => {
  const CUT = "The door opened slowly. Nobody was there. Then the li";
  const move = async (seconds?: string) => {
    mockConfig.mockImplementation(async (key: string) => (key === "assist_long_answer_move_seconds" ? (seconds ?? null) : null));
    mockScheduling.mockResolvedValueOnce(null);
    mockProcess.mockResolvedValueOnce({ type: "text", content: CUT, generation: { stopReason: "length" } } as never);
    return invoke("tell me a story");
  };
  beforeEach(() => {
    mockOpened = null;
    state().setOpenChatSelector(async (id) => { mockOpened = id; });
  });
  afterEach(() => {
    mockOpened = null;
    state().setOpenChatSelector(null as never);
  });

  it("ends at a sentence, says so, counts down while speaking, and goes on in the chat once", async () => {
    await move();
    expect(state().message).toBe("The door opened slowly. Nobody was there.");
    expect(mockSpeak.mock.calls[0][0]).toBe(
      "This is a long answer. It continues in the chat. The door opened slowly. Nobody was there.",
    );
    expect(state().resultDeadline).toMatchObject({ kind: "move_to_chat", ms: 10_000 });
    mockStopSpeaking.mockClear(); // the invocation itself silences an earlier answer
    await advance(9_900);
    expect(mockSend).not.toHaveBeenCalled();
    await advance(200);
    expect(state().active).toBe(false);
    expect(mockOpened).not.toBeNull();
    expect(mockSend.mock.calls).toEqual([["Continue exactly where you stopped."]]);
    expect(mockStopSpeaking).not.toHaveBeenCalled(); // the voice carries on into the chat
    expect(mockSave).toHaveBeenCalledTimes(2); // the request and the answer, once
  });

  it("cancelled: it stays, and closes only after speech and the long-answer window", async () => {
    await move("5");
    state().cancelMoveToChat();
    await advance(20_000);
    expect(state()).toMatchObject({ active: true, phase: "answer", resultDeadline: null });
    await endSpeech();
    expect(state().resultDeadline).toMatchObject({ kind: "long_answer" });
    await advance(LONG_ANSWER_IDLE_WINDOW_MS + 100);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("switched off: nothing moves by itself", async () => {
    await move("0");
    await endSpeech();
    expect(state().resultDeadline?.kind).not.toBe("move_to_chat");
    await advance(LONG_ANSWER_IDLE_WINDOW_MS + 100);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
