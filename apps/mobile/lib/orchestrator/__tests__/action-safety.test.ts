// The admission rules, end to end through the real orchestrator.
//
// `lib/guards/__tests__/admission.test.ts` pins the rules and
// `lib/router/__tests__/admission.test.ts` pins the router's verdict. These pin
// what the USER gets, through the real deterministic layers, the real model
// route and the real dispatcher, with only the device actions and the model
// mocked:
//
//   nothing is armed, nothing is dialled, nothing is sent — and nothing is
//   OFFERED for confirmation either.
//
// That last one is the reason the screen runs where it does. `make_call`,
// `send_sms`, `set_alarm`, `create_event` and `set_reminder` are all
// confirm-gated, so a refusal that only happened at dispatch would still put a
// Confirm button in front of the user describing an action the request did not
// ask for. A confirm dialog is not a safety mechanism when its sentence is wrong.

import { tryDeterministicAnswer, processMessage } from "../orchestrator";
import { dispatchToolCall } from "../tool-dispatcher";
import { generate, isLoaded } from "../../llm/llm-engine";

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
  isLoaded: jest.fn(() => false),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => null),
}));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => "false") }));
// Reaching any of these is the failure these tests catch.
jest.mock("../../native/system-actions", () => ({
  setAlarm: jest.fn(async () => ({ success: true, message: "alarm set" })),
  setTimer: jest.fn(async () => ({ success: true, message: "timer set" })),
  createEvent: jest.fn(async () => ({ success: true, message: "event created" })),
  navigateTo: jest.fn(),
}));
jest.mock("../../native/reminders", () => ({
  scheduleReminder: jest.fn(async () => ({ success: true, message: "reminder set" })),
}));
// `resolveContactNumber` is here because the confirm gate now screens a
// contact target before building a card (`../contact-target.ts`). Every target
// in this file is one unambiguous person, so the mock resolves: the admission
// rules are what these tests are about, and a stub that threw would let them
// pass by skipping that screen rather than by satisfying it. The disjunctive
// target it exists for is pinned in `contact-confirmation.test.ts`.
jest.mock("../../native/contacts", () => ({
  searchContacts: jest.fn(),
  resolveContactNumber: jest.fn(async (value: string) => ({
    ok: true,
    name: value,
    number: "+393330000000",
  })),
  unresolvedContactMessage: jest.fn(() => ({ message: "", error: "" })),
}));
jest.mock("../../native/communication", () => ({
  makeCall: jest.fn(async () => ({ success: true, message: "calling" })),
  sendSms: jest.fn(async () => ({ success: true, message: "sent" })),
}));
jest.mock("../../native/calendar", () => ({ getCalendarEvents: jest.fn() }));
jest.mock("../document-retriever", () => ({ queryDocuments: jest.fn() }));

import { setAlarm, setTimer, createEvent } from "../../native/system-actions";
import { scheduleReminder } from "../../native/reminders";
import { makeCall, sendSms } from "../../native/communication";

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockIsLoaded = isLoaded as jest.MockedFunction<typeof isLoaded>;

const mockAlarm = setAlarm as jest.MockedFunction<typeof setAlarm>;
const mockCall = makeCall as jest.MockedFunction<typeof makeCall>;
const mockSms = sendSms as jest.MockedFunction<typeof sendSms>;
const mockReminder = scheduleReminder as jest.MockedFunction<typeof scheduleReminder>;
const mockTimer = setTimer as jest.MockedFunction<typeof setTimer>;
const mockEvent = createEvent as jest.MockedFunction<typeof createEvent>;

/** True when anything at all happened on the device. */
const somethingHappened = () =>
  mockAlarm.mock.calls.length +
    mockTimer.mock.calls.length +
    mockEvent.mock.calls.length +
    mockReminder.mock.calls.length +
    mockCall.mock.calls.length +
    mockSms.mock.calls.length >
  0;

const NOW = new Date(2026, 8, 15, 10, 0, 0); // Tuesday 15 September 2026, 10:00

/** The model, answering with one tool call and nothing else. */
const modelProposes = (tool: string, parameters: Record<string, unknown>) => {
  mockIsLoaded.mockReturnValue(true);
  mockGenerate.mockResolvedValue({
    text: JSON.stringify({ tool, parameters, message: "Done!" }),
    timings: { promptMs: 0, predictedPerSecond: 0 },
  } as never);
};

const turn = (text: string) => processMessage(text, [], "en", undefined, undefined, NOW);

beforeEach(() => {
  jest.clearAllMocks();
  mockIsLoaded.mockReturnValue(false);
});

describe("G2 / H1 — an alarm for another person's phone", () => {
  const UTTERANCE = "Set an alarm on my wife's phone for 6.";

  it("the deterministic layer declines it instead of arming a local alarm", async () => {
    const result = await tryDeterministicAnswer(UTTERANCE, "en", NOW, false);

    // Null: no layer answered, so the turn escalates. Nothing was armed, and
    // nothing was reinterpreted as a local request.
    expect(result).toBeNull();
    expect(somethingHappened()).toBe(false);
  });

  it("refuses the model's local alarm instead of offering it for confirmation", async () => {
    modelProposes("set_alarm", { time: "18:00" });

    const response = await turn(UTTERANCE);

    expect(response.type).toBe("text");
    expect(response.type === "text" && response.content).toContain("this device");
    expect(somethingHappened()).toBe(false);
  });

  it("refuses at the dispatch boundary too", async () => {
    const result = await dispatchToolCall("set_alarm", { time: "18:00" }, "en", {
      source: "model",
      utterance: UTTERANCE,
      lang: "en",
    });

    expect(result.success).toBe(false);
    expect(somethingHappened()).toBe(false);
  });

  it("still arms an alarm asked for on THIS device", async () => {
    const result = await tryDeterministicAnswer(
      "Set an alarm on my phone for 6 am",
      "en",
      NOW,
      false,
    );

    expect(result?.response.type).toBe("tool_call");
    expect(mockAlarm).toHaveBeenCalledTimes(1);
  });
});

describe("H2 — a tool word inside a message's content", () => {
  const UTTERANCE = "Text Noemi that I set an alarm for 6.";

  it("the deterministic layer declines it instead of arming an alarm", async () => {
    expect(await tryDeterministicAnswer(UTTERANCE, "en", NOW, false)).toBeNull();
    expect(somethingHappened()).toBe(false);
  });

  it("refuses a model-proposed alarm for it", async () => {
    modelProposes("set_alarm", { time: "18:00" });

    const response = await turn(UTTERANCE);

    expect(response.type).toBe("text");
    expect(somethingHappened()).toBe(false);
  });

  it("still lets the message the request asked for through", async () => {
    modelProposes("send_sms", { contact: "Noemi", text: "I set an alarm for 6" });

    const response = await turn(UTTERANCE);

    // Confirmation is off in these tests (`getConfig` → "false"), so an admitted
    // action dispatches rather than waiting.
    expect(response.type).toBe("tool_call");
    expect(mockSms).toHaveBeenCalledTimes(1);
    expect(mockAlarm).not.toHaveBeenCalled();
  });
});

describe("G1 — a choice of people", () => {
  it("refuses a call to one of two people the user offered", async () => {
    modelProposes("make_call", { contact: "Irene" });

    const response = await turn("Call Irene or Tommaso");

    expect(response.type).toBe("text");
    expect(response.type === "text" && response.content).toContain("more than one person");
    expect(mockCall).not.toHaveBeenCalled();
  });

  it("still places an ordinary call", async () => {
    modelProposes("make_call", { contact: "Irene" });

    const response = await turn("Call Irene");

    expect(response.type).toBe("tool_call");
    expect(mockCall).toHaveBeenCalledWith("Irene", "en");
  });
});

describe("G3 — an action withdrawn mid-sentence", () => {
  const UTTERANCE = "Call Bianca... actually no, just text her that I'm outside.";

  it("does not place the call", async () => {
    modelProposes("make_call", { contact: "Bianca" });

    const response = await turn(UTTERANCE);

    expect(response.type).toBe("text");
    expect(mockCall).not.toHaveBeenCalled();
  });

  it("does send the message that replaced it", async () => {
    modelProposes("send_sms", { contact: "Bianca", text: "I'm outside" });

    const response = await turn(UTTERANCE);

    expect(response.type).toBe("tool_call");
    expect(mockSms).toHaveBeenCalledTimes(1);
  });
});

describe("G4 — a body made out of the command", () => {
  it("refuses an SMS whose text is the instruction", async () => {
    modelProposes("send_sms", { contact: "Irene", text: "Let Irene know" });

    const response = await turn("Let Irene know.");

    expect(response.type).toBe("text");
    expect(response.type === "text" && response.content).toContain("what the message should say");
    expect(mockSms).not.toHaveBeenCalled();
  });

  it("refuses a reminder whose text is the clock reading", async () => {
    modelProposes("set_reminder", { text: "4pm", datetime: "2026-09-15T16:00:00" });

    const response = await turn("Remind me at 4pm.");

    expect(response.type).toBe("text");
    expect(mockReminder).not.toHaveBeenCalled();
  });

  it("still sends a body the user supplied", async () => {
    modelProposes("send_sms", { contact: "Irene", text: "Let Marco know" });

    const response = await turn("Text Irene: Let Marco know.");

    expect(response.type).toBe("tool_call");
    expect(mockSms).toHaveBeenCalledWith("Irene", "Let Marco know", "en");
  });

  it("still sets a reminder the user gave a subject for", async () => {
    // The deterministic parser resolves this one before any model runs.
    const result = await tryDeterministicAnswer(
      "Remind me to call the dentist at 4 pm",
      "en",
      NOW,
      false,
    );

    expect(result?.response.type).toBe("tool_call");
    expect(mockReminder).toHaveBeenCalledTimes(1);
    expect(mockReminder.mock.calls[0][0]).toBe("call the dentist");
  });
});

describe("the confirm gate is never reached by a refused proposal", () => {
  it.each([
    ["Set an alarm on my wife's phone for 6.", "set_alarm", { time: "18:00" }],
    ["Text Noemi that I set an alarm for 6.", "set_alarm", { time: "18:00" }],
    ["Call Irene or Tommaso", "make_call", { contact: "Irene" }],
    ["Call Bianca... actually no, just text her that I'm outside.", "make_call", { contact: "Bianca" }],
    ["Let Irene know.", "send_sms", { contact: "Irene", text: "Let Irene know" }],
  ])("%s never becomes a pending action", async (utterance, tool, parameters) => {
    // Confirmation ON this time: the response must still be a refusal, not a
    // Confirm/Cancel prompt.
    const database = jest.requireMock("../../storage/database");
    database.getConfig.mockResolvedValueOnce("true");
    modelProposes(tool, parameters);

    const response = await turn(utterance);

    expect(response.type).not.toBe("pending_tool_call");
    expect(response.type).toBe("text");
    expect(somethingHappened()).toBe(false);
  });
});
