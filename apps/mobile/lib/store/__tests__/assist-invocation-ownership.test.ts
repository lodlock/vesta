// The assistant store over the NATIVE invocation ownership contract (LodnarbAssistInvocations).
//
// Every invocation from the native bridge carries an opaque owner token naming the
// MainActivity instance it owns. With it, each way a card ends closes exactly that instance
// (or nothing, if a newer invocation or the user's own launch owns it now); Open chat hands the
// instance to the full app; and a newly mounted root adopts — or refuses — the Activity it was
// mounted in. The native side is mocked here: these are mocked lifecycles, not physical Android
// acceptance. Its state machine is tested on the JVM (native/android/test/).
//
// Real store, real persistence code; the native boundaries and the database are mocked.

import { useAssistStore } from "../assist-store";
import { processDeterministic, executeToolCall } from "../../orchestrator/orchestrator";
import {
  finishAssistantActivity,
  moveAssistantTaskToBack,
  finishAssistInvocation,
  transferAssistInvocation,
} from "../../native/assist";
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
jest.mock("../chat-store", () => ({
  useChatStore: {
    getState: () => ({
      language: "en",
      conversationId: "chat-open-before-the-assistant-was-invoked",
      ensureModelLoaded: jest.fn(async () => {}),
    }),
  },
}));

const mockScheduling = processDeterministic as jest.MockedFunction<typeof processDeterministic>;
const mockExecute = executeToolCall as jest.MockedFunction<typeof executeToolCall>;
const mockLegacyFinish = finishAssistantActivity as jest.MockedFunction<typeof finishAssistantActivity>;
const mockToBack = moveAssistantTaskToBack as jest.MockedFunction<typeof moveAssistantTaskToBack>;
const mockFinish = finishAssistInvocation as jest.MockedFunction<typeof finishAssistInvocation>;
const mockTransfer = transferAssistInvocation as jest.MockedFunction<typeof transferAssistInvocation>;
const mockSpeak = speak as jest.MockedFunction<typeof speak>;
const mockStopSpeaking = stopSpeaking as jest.MockedFunction<typeof stopSpeaking>;
const mockConfig = getConfig as jest.MockedFunction<typeof getConfig>;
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

const timer = (message = "Timer set for 30 seconds") =>
  mockScheduling.mockResolvedValueOnce({
    response: {
      type: "tool_call",
      tool: "set_timer",
      parameters: { seconds: 30 },
      message,
      result: { success: true, message: "ok" },
      producer: PRODUCER,
    },
    layer: "scheduling",
  } as never);

const question = () =>
  mockScheduling.mockResolvedValueOnce({
    response: { type: "text", content: "Do you mean 4 AM or 4 PM?" },
    resume: "alarm at four",
    layer: "scheduling",
  } as never);

const confirmation = () =>
  mockScheduling.mockResolvedValueOnce({
    response: {
      type: "pending_tool_call",
      tool: "set_alarm",
      parameters: { time: "07:00" },
      message: "Set an alarm for 07:00?",
      producer: { ...PRODUCER, action: { tool: "set_alarm", status: "awaiting_confirmation" }, visible: "confirmation_card" },
    },
    layer: "scheduling",
  } as never);

let speech: { resolve: (v: "done") => void }[] = [];
const finishSpeaking = async () => {
  speech.forEach((d) => d.resolve("done"));
  speech = [];
  // The result window after speech (the card is presented at once here).
  await jest.advanceTimersByTimeAsync(DEFAULT_RESULT_WINDOW_MS);
};
const flush = () => jest.advanceTimersByTimeAsync(0);

async function invoke(text: string, id: number, token: string | null, foreground = true) {
  const turn = state().handle(text, id, { foreground, token });
  await flush();
  return { turn };
}

// Plays AssistOverlay's part: a completed card is reported as drawn the moment it is reached.
let unpresent: () => void = () => {};
beforeEach(() => {
  jest.clearAllMocks();
  unpresent = presentResultCards();
  mockScheduling.mockReset();
  mockExecute.mockReset();
  mockFinish.mockImplementation(async () => "finished");
  mockTransfer.mockImplementation(async () => "transferred");
  jest.useFakeTimers();
  speech = [];
  state().dismiss();
  useAssistStore.setState({ leaving: false });
  mockConfig.mockResolvedValue(null);
  mockSpeak.mockImplementation(
    () =>
      new Promise((resolve) => {
        speech.push({ resolve: resolve as (v: "done") => void });
      }) as never,
  );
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

describe("Done, timeout, Back and Cancel close exactly the invocation's own Activity", () => {
  it("timeout: the completion sequence finishes by token, with no legacy finish and no backstop", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 1, "tok-1");
    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(mockFinish).toHaveBeenCalledWith("tok-1");
    expect(mockLegacyFinish).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5000);
    expect(mockToBack).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ active: false, leaving: true });
    // Exactly one execution; nothing written on a timeout.
    expect(mockScheduling).toHaveBeenCalledTimes(1);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it.each([
    ["Done", () => state().close()],
    ["Back", () => state().back()],
  ])("%s finishes by token once, even when repeated", async (_label, exit) => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 2, "tok-2");
    exit();
    exit();
    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(mockFinish).toHaveBeenCalledWith("tok-2");
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("Cancel on a confirmation dispatches nothing and finishes by token", async () => {
    confirmation();
    await invoke("set an alarm for 7", 3, "tok-3");
    await state().confirm(false);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockFinish).toHaveBeenCalledWith("tok-3");
    expect(state()).toMatchObject({ active: false, leaving: true });
  });

  it("a deferred finish (no Activity yet) keeps the bare background; native dismisses the arrival", async () => {
    mockFinish.mockImplementation(async () => "deferred");
    timer();
    const { turn } = await invoke("set a 30 second timer", 4, "tok-4", false);
    state().close();
    await finishSpeaking();
    await turn;
    expect(state()).toMatchObject({ active: false, leaving: true });
    // The JS legacy "finish the late arrival" path is not used: native owns it.
    state().endIfSettled("active");
    expect(mockLegacyFinish).not.toHaveBeenCalled();
  });

  it("a failed or unknown finish never reveals the app", async () => {
    for (const outcome of ["unknown", "stale", "unavailable"] as const) {
      mockFinish.mockImplementationOnce(async () => outcome);
      timer();
      const { turn } = await invoke("set a 30 second timer", 10 + outcome.length, `tok-${outcome}`);
      state().close();
      await finishSpeaking();
      await turn;
      expect(state()).toMatchObject({ active: false, leaving: true });
      useAssistStore.setState({ leaving: false });
    }
    expect(mockToBack).not.toHaveBeenCalled();
  });

  it("the user's own launch over the card: Done leaves that app on screen", async () => {
    mockFinish.mockImplementation(async () => "not_owner");
    timer();
    const { turn } = await invoke("set a 30 second timer", 5, "tok-5");
    state().close();
    await finishSpeaking();
    await turn;
    expect(state()).toMatchObject({ active: false, leaving: false });
  });

  it("without an owner token (older native build) the legacy path is kept", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 6, null);
    await finishSpeaking();
    await turn;
    expect(mockLegacyFinish).toHaveBeenCalledTimes(1);
    expect(mockFinish).not.toHaveBeenCalled();
  });
});

describe("overlapping invocations", () => {
  it("each Done closes only its own invocation's token", async () => {
    timer();
    const first = await invoke("set a 30 second timer", 20, "tok-20");
    timer("Timer set for 5 minutes");
    const second = await invoke("set a 5 minute timer", 21, "tok-21");
    await finishSpeaking();
    await first.turn;
    await second.turn;
    expect(mockFinish.mock.calls).toEqual([["tok-21"]]);
  });

  it("a late finish result for an earlier invocation does not touch the newer card", async () => {
    let resolveFirst!: (v: "not_owner") => void;
    mockFinish.mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)));
    timer();
    const first = await invoke("set a 30 second timer", 22, "tok-22");
    state().close();
    await finishSpeaking();
    await first.turn;
    timer("Timer set for 5 minutes");
    await invoke("set a 5 minute timer", 23, "tok-23");
    const live = state().sessionId;
    resolveFirst("not_owner");
    await flush();
    expect(state()).toMatchObject({ active: true, sessionId: live, leaving: false });
  });
});

describe("Open chat transfers ownership of the exact invocation", () => {
  it("transfers after the conversation is selected; the pending auto-finish then closes nothing", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 30, "tok-30");
    const order: string[] = [];
    mockTransfer.mockImplementation(async () => {
      order.push("transfer");
      return "transferred";
    });
    const opened = await state().openChat(async (id) => {
      order.push(`select:${id}`);
    });
    expect(opened).not.toBeNull();
    expect(order).toEqual([`select:${opened}`, "transfer"]);
    expect(mockTransfer).toHaveBeenCalledWith("tok-30");
    await finishSpeaking();
    await turn;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(mockFinish).not.toHaveBeenCalled();
    expect(mockLegacyFinish).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ active: false, leaving: false });
    // Written once, from the receipt; never re-run.
    expect(mockScheduling).toHaveBeenCalledTimes(1);
    expect(mockExecute).not.toHaveBeenCalled();
    const assistant = mockSave.mock.calls.map((c) => c[0] as Message).find((m) => m.role === "assistant");
    expect(assistant?.producer?.router).toEqual({ invoked: false });
  });

  it.each(["stale", "unknown", "unavailable"] as const)(
    "a %s transfer fails closed on the card",
    async (outcome) => {
      mockTransfer.mockImplementation(async () => outcome);
      timer();
      await invoke("set a 30 second timer", 31, "tok-31");
      const live = state().sessionId;
      expect(await state().openChat(async () => {})).toBeNull();
      expect(state()).toMatchObject({ active: true, sessionId: live });
      expect(state().openChatError).toMatch(/Couldn't open/);
    },
  );

  it("a newer invocation during the transfer is neither closed nor redirected", async () => {
    let release!: (v: "transferred") => void;
    mockTransfer.mockImplementation(() => new Promise((r) => (release = r)));
    timer();
    await invoke("set a 30 second timer", 32, "tok-32");
    const opening = state().openChat(async () => {});
    await flush();
    timer("Timer set for 5 minutes");
    await invoke("set a 5 minute timer", 33, "tok-33");
    const live = state().sessionId;
    release("transferred");
    expect(await opening).toBeNull();
    expect(state()).toMatchObject({ active: true, sessionId: live });
  });
});

describe("a newly mounted root adopts — or refuses — its Activity", () => {
  it("an ordinary launch ends stale state and shows the app", async () => {
    question();
    await invoke("alarm at four", 40, "tok-40");
    expect(state().adoptLaunch({ state: "app", token: null })).toBe("app");
    expect(state()).toMatchObject({ active: false, leaving: false });
    expect(state().adoptLaunch(null)).toBe("app");
  });

  it("this invocation's own new Activity keeps its card", async () => {
    timer();
    await invoke("set a 30 second timer", 41, "tok-41");
    const live = state().sessionId;
    expect(state().adoptLaunch({ state: "assistant", token: "tok-41" })).toBe("kept");
    expect(state()).toMatchObject({ active: true, sessionId: live });
  });

  it("an ended invocation's Activity leaves the live session alone", async () => {
    timer();
    await invoke("set a 30 second timer", 42, "tok-42");
    const live = state().sessionId;
    expect(state().adoptLaunch({ state: "ended", token: null })).toBe("ended");
    expect(state()).toMatchObject({ active: true, sessionId: live });
  });

  it("an Activity bound to an invocation this runtime is not showing is closed, never shown", async () => {
    timer();
    await invoke("set a 30 second timer", 43, "tok-43");
    expect(state().adoptLaunch({ state: "assistant", token: "tok-other" })).toBe("refused");
    expect(state()).toMatchObject({ active: false, leaving: true });
    expect(mockFinish).toHaveBeenCalledWith("tok-other");
  });
});

describe("F2: a root whose Activity is gone, or not yet read, ends nothing", () => {
  it("an Activity destroyed after its dismissal ('ended', not the old 'none') leaves invocation N+1's card", async () => {
    timer();
    await invoke("set a 30 second timer", 60, "tok-61", false); // N+1: consumed, not yet arrived
    const live = state().sessionId;
    expect(state().adoptLaunch({ state: "ended", token: null, awaiting: "tok-61" })).toBe("ended");
    expect(state()).toMatchObject({ active: true, sessionId: live, leaving: false });
    expect(mockFinish).not.toHaveBeenCalled();
    expect(mockTransfer).not.toHaveBeenCalled();
  });

  it("'unknown' ends no session and closes no invocation", async () => {
    timer();
    await invoke("set a 30 second timer", 62, "tok-62");
    const live = state().sessionId;
    expect(state().adoptLaunch({ state: "unknown", token: null, awaiting: null })).toBe("unknown");
    expect(state()).toMatchObject({ active: true, sessionId: live });
    expect(mockFinish).not.toHaveBeenCalled();
  });

  it("'pending' (bound, still unread) never refuses the newer invocation", async () => {
    timer();
    await invoke("set a 30 second timer", 63, "tok-63"); // N, still on its card
    expect(state().adoptLaunch({ state: "pending", token: "tok-64", awaiting: null })).toBe("pending");
    expect(mockFinish).not.toHaveBeenCalled();
    expect(state().leaving).toBe(false);
    // N+1 is then read and handled as usual.
    timer("Timer set for 5 minutes");
    await invoke("set a 5 minute timer", 64, "tok-64");
    expect(state().adoptLaunch({ state: "assistant", token: "tok-64", awaiting: null })).toBe("kept");
  });

  it("an ordinary launch keeps the card whose own arrival is still to come, and ends anything else", async () => {
    timer();
    await invoke("set a 30 second timer", 65, "tok-65", false);
    const live = state().sessionId;
    expect(state().adoptLaunch({ state: "app", token: null, awaiting: "tok-65" })).toBe("kept");
    expect(state()).toMatchObject({ active: true, sessionId: live });
    // A different awaiting invocation is not this card: the verified app entry ends it.
    expect(state().adoptLaunch({ state: "app", token: null, awaiting: "tok-other" })).toBe("app");
    expect(state().active).toBe(false);
    expect(mockFinish).not.toHaveBeenCalled();
  });

  it("the legacy gate (no contract, or hooks never ran) still ends leftovers", async () => {
    question();
    await invoke("alarm at four", 66, "tok-66");
    expect(state().adoptLaunch({ state: "none", token: null, awaiting: null })).toBe("app");
    expect(state().active).toBe(false);
  });

  it("recreation adoption never re-runs the timer, and Open chat keeps the receipt and producer", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 67, "tok-67");
    // A recreation of the card's Activity (saved state restored natively) and a late, dead root.
    expect(state().adoptLaunch({ state: "assistant", token: "tok-67", awaiting: null })).toBe("kept");
    expect(state().adoptLaunch({ state: "unknown", token: null, awaiting: null })).toBe("unknown");
    const opened = await state().openChat(async () => {});
    expect(opened).not.toBeNull();
    expect(mockTransfer).toHaveBeenCalledWith("tok-67");
    await finishSpeaking();
    await turn;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(mockScheduling).toHaveBeenCalledTimes(1);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockFinish).not.toHaveBeenCalled();
    const assistant = mockSave.mock.calls.map((c) => c[0] as Message).find((m) => m.role === "assistant");
    expect(assistant?.producer).toEqual(PRODUCER);
    expect(JSON.parse(assistant!.toolCall!)).toEqual({ tool: "set_timer", parameters: { seconds: 30 } });
  });

  it("Done after a recreation finishes by the same token; a late duplicate finishes nothing more", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 68, "tok-68");
    expect(state().adoptLaunch({ state: "assistant", token: "tok-68", awaiting: null })).toBe("kept");
    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(mockFinish).toHaveBeenCalledWith("tok-68");
    expect(mockSave).not.toHaveBeenCalled();
    // A dead root of that Activity mounting late.
    expect(state().adoptLaunch({ state: "ended", token: null, awaiting: null })).toBe("ended");
    expect(mockFinish).toHaveBeenCalledTimes(1);
    expect(mockScheduling).toHaveBeenCalledTimes(1);
  });
});

describe("the user's own departure versus LODNARB's own action", () => {
  it("Home during the spoken result ends it at once", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 50, "tok-50");
    state().userLeft("tok-50");
    expect(state()).toMatchObject({ active: false, leaving: true });
    expect(mockStopSpeaking).toHaveBeenCalled();
    expect(mockFinish).toHaveBeenCalledWith("tok-50");
    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("the clock app's pause (no hint) does not remove the result card", async () => {
    timer();
    const { turn } = await invoke("set a 30 second timer", 51, "tok-51");
    state().endIfSettled("background");
    state().endIfSettled("active");
    expect(state()).toMatchObject({ active: true, phase: "done" });
    expect(mockFinish).not.toHaveBeenCalled();
    await finishSpeaking();
    await turn;
    expect(mockFinish).toHaveBeenCalledTimes(1);
  });

  it("Home on a confirmation declines it, dispatching nothing", async () => {
    confirmation();
    await invoke("set an alarm for 7", 52, "tok-52");
    state().userLeft("tok-52");
    expect(state().active).toBe(false);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockFinish).toHaveBeenCalledWith("tok-52");
  });

  it("a hint for another invocation, or during work in progress, changes nothing", async () => {
    let release!: (v: unknown) => void;
    mockScheduling.mockImplementationOnce(() => new Promise((r) => (release = r)) as never);
    const turn = state().handle("set a 30 second timer", 53, { foreground: true, token: "tok-53" });
    await flush();
    const live = state().sessionId;
    state().userLeft("tok-53"); // still working
    state().userLeft("tok-older");
    expect(state()).toMatchObject({ active: true, sessionId: live });
    release(null);
    await flush();
    await turn;
  });

  it("Home on a question (background) ends it natively too; a user return hands it to the app", async () => {
    question();
    await invoke("alarm at four", 54, "tok-54");
    state().endIfSettled("background");
    expect(state().active).toBe(false);
    expect(mockFinish).toHaveBeenCalledWith("tok-54");

    question();
    await invoke("alarm at four", 55, "tok-55", true);
    state().endIfSettled("background");
    mockFinish.mockClear();
    question();
    await invoke("alarm at four", 56, "tok-56", true);
    state().endIfSettled("active"); // own arrival already counted: foreground at hand-over
    expect(state().active).toBe(false);
    expect(mockTransfer).toHaveBeenCalledWith("tok-56");
    expect(mockFinish).not.toHaveBeenCalled();
  });
});
