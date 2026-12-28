// The assistant button set a timer, and LODNARB opened the full app on an older chat instead of
// showing the result card (physically observed twice).
//
// The cause: a deterministic timer settles in milliseconds, before the app state transitions
// the invocation itself causes — MainActivity arriving on the warm path, or the clock app
// pausing it while it takes ACTION_SET_TIMER. Both reached `endIfSettled`, which ended the
// "settled" turn with a bare unmount: the overlay went, the Activity was never finished, and
// the root fell through to the navigator on whatever conversation was already selected.
//
// What is locked here: those transitions are owned by the invocation and do not end its card;
// every way the card ends finishes the Activity (and never reveals the app); and Open chat
// opens exactly this invocation's conversation — with what it already did, never re-running
// it — or fails closed on the card.
//
// Real store, real persistence code; the native boundaries and the database are mocked.

import { useAssistStore } from "../assist-store";
import {
  processMessage,
  processDeterministic,
  executeToolCall,
} from "../../orchestrator/orchestrator";
import { finishAssistantActivity, moveAssistantTaskToBack } from "../../native/assist";
import { speak, stopSpeaking } from "../../native/speech";
import { getConfig, createConversation, saveMessage } from "../../storage/database";
import type { Message } from "../../orchestrator/types";
import type { MessageProducer } from "../../orchestrator/message-producer";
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
// The conversation open in the app before the assistant was invoked. Nothing here may
// resolve to it.
const PREVIOUS_CHAT = "chat-open-before-the-assistant-was-invoked";
jest.mock("../chat-store", () => ({
  useChatStore: {
    getState: () => ({
      language: "en",
      conversationId: PREVIOUS_CHAT,
      ensureModelLoaded: jest.fn(async () => {}),
    }),
  },
}));

const mockScheduling = processDeterministic as jest.MockedFunction<typeof processDeterministic>;
const mockProcess = processMessage as jest.MockedFunction<typeof processMessage>;
const mockExecute = executeToolCall as jest.MockedFunction<typeof executeToolCall>;
const mockFinish = finishAssistantActivity as jest.MockedFunction<typeof finishAssistantActivity>;
const mockToBack = moveAssistantTaskToBack as jest.MockedFunction<typeof moveAssistantTaskToBack>;
const mockSpeak = speak as jest.MockedFunction<typeof speak>;
const mockStopSpeaking = stopSpeaking as jest.MockedFunction<typeof stopSpeaking>;
const mockConfig = getConfig as jest.MockedFunction<typeof getConfig>;
const mockCreate = createConversation as jest.MockedFunction<typeof createConversation>;
const mockSave = saveMessage as jest.MockedFunction<typeof saveMessage>;

const state = () => useAssistStore.getState();
const savedMessages = () => mockSave.mock.calls.map((c) => c[0] as Message);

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

const question = (content = "Do you mean 4 AM or 4 PM?", resume = "alarm at four") =>
  mockScheduling.mockResolvedValueOnce({
    response: { type: "text", content },
    resume,
    layer: "scheduling",
  } as never);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Speech that finishes only when told to: holds the turn at exactly the moment the result
// card is on screen and its completion sequence is waiting — the window the race lives in.
let speech: Deferred<"done">[] = [];
const holdSpeech = () => {
  mockSpeak.mockImplementation(() => {
    const d = deferred<"done">();
    speech.push(d);
    return d.promise as never;
  });
};
const finishSpeaking = async () => {
  speech.forEach((d) => d.resolve("done"));
  speech = [];
  // The result window after speech (the card is presented at once here).
  await jest.advanceTimersByTimeAsync(DEFAULT_RESULT_WINDOW_MS);
};

const flush = () => jest.advanceTimersByTimeAsync(0);

/** Lets every turn still in flight run out: speech done, the result window after it elapsed. */
async function settle(...turns: Promise<unknown>[]) {
  speech.forEach((d) => d.resolve("done"));
  speech = [];
  await jest.advanceTimersByTimeAsync(DEFAULT_RESULT_WINDOW_MS + 1000);
  for (const t of turns) await t;
}

/** Starts an invocation and returns once its result is on the card. */
async function invoke(text: string, id: number, foreground?: boolean) {
  const turn = state().handle(text, id, foreground === undefined ? undefined : { foreground });
  await flush();
  // Wrapped: returning the bare promise from an async function would chain onto it and wait
  // for the very end this helper stops short of.
  return { turn };
}

// Plays AssistOverlay's part: a completed card is reported as drawn the moment it is reached.
let unpresent: () => void = () => {};
beforeEach(() => {
  jest.clearAllMocks();
  unpresent = presentResultCards();
  // clearAllMocks keeps queued once-results; a result one test did not consume must not feed the next.
  mockScheduling.mockReset();
  mockExecute.mockReset();
  mockProcess.mockReset();
  jest.useFakeTimers();
  speech = [];
  state().dismiss();
  // A fresh process for every test: nothing the previous test left "leaving" carries over.
  useAssistStore.setState({ leaving: false });
  mockConfig.mockResolvedValue(null);
  mockCreate.mockImplementation(async () => {});
  mockSave.mockImplementation(async () => {});
  holdSpeech();
  // Stopping speech ends the utterance, as the native engine does.
  mockStopSpeaking.mockImplementation(() => {
    speech.forEach((d) => d.resolve("done"));
    speech = [];
  });
});

afterEach(() => {
  unpresent();
  speech.forEach((d) => d.resolve("done"));
  state().dismiss();
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
});

describe("the invocation's own lifecycle does not end its result card", () => {
  it("warm process: MainActivity arriving after the timer settled keeps the card up", async () => {
    timer();
    // The bridge signals JS before MainActivity resumes, so the turn settles in the background.
    const { turn } = await invoke("set a 30 second timer", 7, false);
    expect(state()).toMatchObject({ active: true, phase: "done", message: "Timer set for 30 seconds" });

    // ...and THEN its own Activity arrives.
    state().endIfSettled("active");

    expect(state()).toMatchObject({ active: true, phase: "done", leaving: false });
    expect(mockFinish).not.toHaveBeenCalled();

    // The completion sequence still runs to its end, and finishes the Activity.
    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, leaving: true });
  });

  it("cold start: the card appears and auto-dismisses by finishing the Activity", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 8, true);
    expect(state()).toMatchObject({ active: true, phase: "done" });

    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
    // Never the app: the root renders a bare background until the Activity is gone.
    expect(state()).toMatchObject({ active: false, leaving: true });
  });

  it("the timer completing just before an active event is not the user returning", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 9, true);
    state().endIfSettled("active");
    expect(state()).toMatchObject({ active: true, phase: "done" });
    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("the clock app's pause while taking ACTION_SET_TIMER does not unmount the card", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 10, true);

    state().endIfSettled("background"); // the clock app's handler pauses MainActivity
    expect(state()).toMatchObject({ active: true, phase: "done", leaving: false });
    state().endIfSettled("active"); // and hands it back
    expect(state()).toMatchObject({ active: true, phase: "done" });

    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state().leaving).toBe(true);
  });

  it("a failed timer is still on the card after its own arrival, for the user to read", async () => {
    timer("Couldn't set the timer", false);
    const turn = state().handle("set a 30 second timer", 12, { foreground: false });
    await flush();
    state().endIfSettled("active");
    expect(state()).toMatchObject({ active: true, phase: "done", failed: true });
    // A genuine leave later still ends it.
    state().endIfSettled("background");
    expect(state().active).toBe(false);
    await settle(turn);
  });

  it("a question reached before the warm arrival stays up too", async () => {
    question();
    const turn = state().handle("set an alarm at four", 13, { foreground: false });
    await flush();
    expect(state().phase).toBe("clarify");
    state().endIfSettled("active");
    expect(state()).toMatchObject({ active: true, phase: "clarify" });
    await settle(turn);
  });
});

describe("every way the card ends finishes the Activity, and never reveals the app", () => {
  beforeEach(() => timer());

  it("Done finishes once; the finish landing does not flash the app; late continuations add nothing", async () => {
    const { turn } = await invoke("set a 30 second timer", 20, true);
    state().close();
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, leaving: true });

    // The Activity going to the background IS the leave landing: stay blank.
    state().endIfSettled("background");
    expect(state().leaving).toBe(true);

    // The interrupted completion sequence, and a second Done, change nothing.
    await finishSpeaking();
    await turn;
    state().close();
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(mockToBack).not.toHaveBeenCalled();
  });

  it("a finish that never lands moves the task back instead of showing the app", async () => {
    const { turn } = await invoke("set a 30 second timer", 21, true);
    state().close();
    // No background ever arrives.
    await jest.advanceTimersByTimeAsync(1500);
    expect(mockToBack).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, leaving: true });

    // The user's own later return to LODNARB shows the app as usual.
    state().endIfSettled("background");
    state().endIfSettled("active");
    expect(state()).toMatchObject({ active: false, leaving: false });
    await settle(turn);
  });

  it("does not move the task back when the finish did land", async () => {
    const { turn } = await invoke("set a 30 second timer", 22, true);
    state().close();
    state().endIfSettled("background");
    await jest.advanceTimersByTimeAsync(1500);
    expect(mockToBack).not.toHaveBeenCalled();
    await settle(turn);
  });

  it("a result settled before its own Activity arrived counts down only from that arrival", async () => {
    // Speech off: nothing to wait for but the card actually being in front.
    mockConfig.mockImplementation(async (key: string) => (key === "assist_speak" ? "false" : null));
    const { turn } = await invoke("set a 30 second timer", 27, false);
    await turn;
    await jest.advanceTimersByTimeAsync(60_000);
    expect(mockFinish).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ active: true, phase: "done", autoFinishPending: false });

    state().endIfSettled("active"); // its own arrival: now it is on screen
    await jest.advanceTimersByTimeAsync(DEFAULT_RESULT_WINDOW_MS - 1);
    expect(mockFinish).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, leaving: true });
  });

  it("a leave before the invocation's own Activity arrived finishes that arrival too", async () => {
    mockConfig.mockImplementation(async (key: string) => (key === "assist_speak" ? "false" : null));
    const { turn } = await invoke("set a 30 second timer", 23, false);
    await turn;
    // Any leave before the arrival (the result window itself no longer runs before it).
    state().close();
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state().leaving).toBe(true);

    // The late arrival belongs to an interaction that is over.
    state().endIfSettled("active");
    expect(mockFinish).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ active: false, leaving: true });
  });

  it("cold start before MainActivity's first resume: no backstop, and that resume is finished", async () => {
    // At hand-over the Activity has not resumed yet (AppState is only `active` from RN's
    // onHostResume, which is also when `currentActivity` is first set — so this first finish is a
    // native no-op). The leave must not reach for the back handler either: it is null until then.
    mockConfig.mockImplementation(async (key: string) => (key === "assist_speak" ? "false" : null));
    const { turn } = await invoke("set a 30 second timer", 26, false);
    await turn;
    state().close();
    expect(state().leaving).toBe(true);
    await jest.advanceTimersByTimeAsync(1500);
    expect(mockToBack).not.toHaveBeenCalled();

    // The first resume is this finished invocation's own: finished again, and nothing shown.
    state().endIfSettled("active");
    expect(mockFinish).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ active: false, leaving: true });
    // The finish landing keeps the bare background.
    state().endIfSettled("background");
    expect(state()).toMatchObject({ active: false, leaving: true });
  });

  it("Back finishes the Activity", async () => {
    const { turn } = await invoke("set a 30 second timer", 24, true);
    state().back();
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, leaving: true });
    await settle(turn);
  });

  it("Home during the completion sequence lets it finish; the card never comes back", async () => {
    const { turn } = await invoke("set a 30 second timer", 25, true);
    state().endIfSettled("background"); // Home
    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
    // The user later opens LODNARB: the app, with no assistant card.
    state().endIfSettled("active");
    expect(state()).toMatchObject({ active: false, leaving: false });
  });
});

describe("Home and Cancel are still the user leaving", () => {
  it("Home on a settled question ends it, and it does not reappear", async () => {
    question();
    const turn = state().handle("set an alarm at four", 30, { foreground: true });
    await flush();
    state().endIfSettled("background");
    expect(state().active).toBe(false);
    state().endIfSettled("active");
    expect(state().active).toBe(false);
    await settle(turn);
  });

  it("Home on a confirmation declines it: nothing is dispatched, and it does not reappear", async () => {
    mockScheduling.mockResolvedValueOnce({
      response: { type: "pending_tool_call", tool: "set_alarm", parameters: { time: "07:00" }, message: "Set an alarm for 07:00?", producer: PRODUCER },
      layer: "scheduling",
    } as never);
    const turn = state().handle("set an alarm for 7", 32, { foreground: true });
    await flush();
    expect(state().phase).toBe("confirm");

    state().endIfSettled("background"); // Home
    expect(state()).toMatchObject({ active: false, pending: null });
    // The user comes back: no card, and the declined action stays undone.
    state().endIfSettled("active");
    expect(state().active).toBe(false);
    await expect(state().confirm(true)).resolves.toBeUndefined();
    expect(mockExecute).not.toHaveBeenCalled();
    await settle(turn);
  });

  it("Cancel on a confirmation leaves like Done — it does not reveal the app", async () => {
    mockScheduling.mockResolvedValueOnce({
      response: { type: "pending_tool_call", tool: "set_alarm", parameters: { time: "07:00" }, message: "Set an alarm for 07:00?", producer: PRODUCER },
      layer: "scheduling",
    } as never);
    const turn = state().handle("set an alarm for 7", 31, { foreground: true });
    await flush();
    expect(state().phase).toBe("confirm");
    await state().confirm(false);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ active: false, leaving: true });
    await settle(turn);
  });
});

describe("Open chat opens exactly this invocation's conversation, with what it already did", () => {
  it("writes the original request, its receipt and producer, at the original times — and never re-runs it", async () => {
    jest.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    const invokedAt = Date.now();
    timer();
    const { turn } = await invoke("set a 30 second timer", 40, true);
    jest.setSystemTime(invokedAt + 5000); // the user reads the card, then taps Open chat

    const select = jest.fn(async () => {});
    const opened = await state().openChat(select);

    expect(opened).not.toBeNull();
    expect(opened).not.toBe(PREVIOUS_CHAT);
    expect(select).toHaveBeenCalledWith(opened, {});
    const [user, assistant] = savedMessages();
    expect(user).toMatchObject({ role: "user", content: "set a 30 second timer", conversationId: opened });
    expect(user.createdAt).toBe(invokedAt);
    expect(assistant).toMatchObject({ role: "assistant", content: "Timer set for 30 seconds", producer: PRODUCER });
    expect(assistant.createdAt).toBeLessThan(invokedAt + 5000);
    expect(JSON.parse(assistant.toolCall!)).toEqual({ tool: "set_timer", parameters: { seconds: 30 } });
    expect(JSON.parse(assistant.toolResult!)).toEqual({ success: true, message: "ok" });
    expect(assistant.producer?.router).toEqual({ invoked: false });
    expect(assistant.turnOrigin).toMatchObject({
      origin: "assist_overlay",
      invocationId: 40,
      invokedAt,
      continuedAt: invokedAt + 5000,
      alreadyProduced: true,
      producer: { kind: "tool", tool: "set_timer", success: true, parameters: { seconds: 30 } },
    });
    // Written down, not re-run: one parse, no second dispatch.
    expect(mockScheduling).toHaveBeenCalledTimes(1);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockProcess).not.toHaveBeenCalled();
    // Leaves the card for the app — not by finishing the Activity.
    expect(state()).toMatchObject({ active: false, leaving: false });
    expect(mockFinish).not.toHaveBeenCalled();
    await settle(turn);
  });

  it("a confirmed action is written with its one execution's receipt", async () => {
    mockScheduling.mockResolvedValueOnce({
      response: { type: "pending_tool_call", tool: "set_alarm", parameters: { time: "07:00" }, message: "Set an alarm for 07:00?", producer: { ...PRODUCER, action: { tool: "set_alarm", status: "awaiting_confirmation" }, visible: "confirmation_card" } },
      layer: "scheduling",
    } as never);
    mockExecute.mockResolvedValueOnce({ success: true, message: "Alarm set for 07:00" });
    const turn = state().handle("set an alarm for 7", 41, { foreground: true });
    await flush();
    const confirmed = state().confirm(true);
    await flush();
    expect(mockExecute).toHaveBeenCalledTimes(1);

    const opened = await state().openChat(async () => {});
    expect(opened).not.toBeNull();
    expect(mockExecute).toHaveBeenCalledTimes(1);
    const assistant = savedMessages()[1];
    expect(JSON.parse(assistant.toolCall!)).toEqual({ tool: "set_alarm", parameters: { time: "07:00" } });
    expect(JSON.parse(assistant.toolResult!)).toMatchObject({ success: true });
    expect(assistant.producer?.action).toEqual({ tool: "set_alarm", status: "awaiting_confirmation" });
    await settle(confirmed, turn);
  });

  it("a double tap writes one conversation", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 42, true);
    const select = jest.fn(async () => {});
    const [a, b] = await Promise.all([state().openChat(select), state().openChat(select)]);
    expect(a).toBe(b);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
    await settle(turn);
  });

  it("a deterministic turn that just ends writes nothing (Done and timeout)", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 43, true);
    await finishSpeaking();
    await turn;
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe("Open chat fails closed when ownership cannot be established", () => {
  beforeEach(() => timer());

  it("a conversation that cannot be shown keeps the card, with a notice — no other chat", async () => {
    const { turn } = await invoke("set a 30 second timer", 50, true);
    const opened = await state().openChat(async () => {
      throw new Error("could not load");
    });

    expect(opened).toBeNull();
    expect(state()).toMatchObject({ active: true, leaving: false, sessionId: 50, phase: "done" });
    expect(state().openChatError).toMatch(/Couldn't open/);

    // The completion sequence does not take the card away from under its notice.
    await finishSpeaking();
    await jest.advanceTimersByTimeAsync(5000);
    expect(mockFinish).not.toHaveBeenCalled();
    expect(state().active).toBe(true);

    // Trying again opens the SAME conversation; nothing is written twice.
    const retried = await state().openChat(async () => {});
    expect(retried).not.toBeNull();
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(state().active).toBe(false);
    await settle(turn);
  });

  // BUGS #113: navigation is independent of transfer. A write that fails opens a NEW empty
  // chat with an explanation — never some other conversation, and never a refusal to launch.
  it("a write that fails opens a new empty chat with an explanation", async () => {
    mockSave.mockRejectedValue(new Error("SQLITE_FULL"));
    const { turn } = await invoke("set a 30 second timer", 51, true);
    const select = jest.fn(async () => {});

    expect(await state().openChat(select)).toBe("");
    expect(select).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledWith(null, { notice: expect.stringMatching(/couldn't be moved here/) });
    expect(state()).toMatchObject({ active: false, sessionId: 0 });
    await settle(turn);
  });

  it("when even the empty chat cannot be shown, the card stays with a notice", async () => {
    mockSave.mockRejectedValue(new Error("SQLITE_FULL"));
    const { turn } = await invoke("set a 30 second timer", 52, true);
    const select = jest.fn(async () => {
      throw new Error("no chat screen");
    });

    expect(await state().openChat(select)).toBeNull();
    expect(state()).toMatchObject({ active: true, sessionId: 52 });
    expect(state().openChatError).toMatch(/Couldn't open/);
    await settle(turn);
  });

  it("with no live invocation there is nothing to open", async () => {
    const select = jest.fn(async () => {});
    expect(await state().openChat(select)).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe("rapid consecutive invocations", () => {
  it("an Open chat overtaken by a newer invocation opens nothing and leaves the new card alone", async () => {
    timer("Timer set for 30 seconds");
    const { turn: first } = await invoke("set a 30 second timer", 60, true);
    const selecting = deferred<void>();
    const select = jest.fn(() => selecting.promise);
    const opening = state().openChat(select);
    await flush();
    expect(select).toHaveBeenCalledTimes(1);

    timer("Timer set for 5 minutes");
    const { turn: second } = await invoke("set a 5 minute timer", 61, true);
    selecting.resolve();

    expect(await opening).toBeNull();
    expect(state()).toMatchObject({ active: true, sessionId: 61, message: "Timer set for 5 minutes", openChatError: null });
    // The second invocation's own Open chat writes its own conversation.
    const opened = await state().openChat(async () => {});
    const contents = savedMessages().map((m) => m.content);
    expect(contents).toContain("set a 5 minute timer");
    expect(savedMessages().find((m) => m.content === "set a 5 minute timer")?.conversationId).toBe(opened);
    await settle(first, second);
  });

  it("the first invocation's completion sequence cannot finish the second's card", async () => {
    timer("Timer set for 30 seconds");
    const { turn: first } = await invoke("set a 30 second timer", 62, true);
    const firstSpeech = speech.shift()!;
    timer("Timer set for 5 minutes");
    const { turn: second } = await invoke("set a 5 minute timer", 63, true);

    firstSpeech.resolve("done");
    await jest.advanceTimersByTimeAsync(500);
    await first;
    expect(mockFinish).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ active: true, sessionId: 63 });
    await finishSpeaking();
    await second;
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("an older invocation's expected arrival does not excuse a newer one", async () => {
    question();
    const first = state().handle("set an alarm at four", 64, { foreground: false });
    await flush();
    question("Which day?", "alarm on");
    const second = state().handle("set an alarm on", 65, { foreground: true });
    await flush();
    // The second was handed over in the foreground: an active event now is not its arrival,
    // whatever the first was still expecting.
    state().endIfSettled("active");
    expect(state().active).toBe(false);
    await settle(first, second);
  });

  it("the native invocation id is the conversation's recorded identity", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 66, true);
    await state().openChat(async () => {});
    expect(savedMessages()[1].turnOrigin).toMatchObject({ invocationId: 66 });
    await settle(turn);
  });
});
