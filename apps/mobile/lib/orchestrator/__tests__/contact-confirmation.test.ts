// A contact-targeting action is never OFFERED for confirmation when its target
// does not name one person.
//
// `lib/native/__tests__/contact-resolution.test.ts` pins the resolution ladder
// and the launchers: nothing is ever dialled for an ambiguous value. These pin
// the sequencing, which was the part still wrong. "Call Irene or Tommaso" used
// to produce a Confirm/Cancel card for a target that could not be dialled at
// all, and the user learned the request had named two people only after tapping
// Confirm.
//
// So every case here runs with confirmation ON — that is the state the defect
// lives in — through the real orchestrator, the real guards and the REAL
// contact resolution over a mocked address book. Only the launchers are mocked,
// because reaching them at all is a different failure and
// contact-resolution.test.ts already owns it.

import * as Contacts from "expo-contacts/legacy";
import { processMessage } from "../orchestrator";
import { generate, isLoaded } from "../../llm/llm-engine";

jest.mock("expo-contacts/legacy", () => ({
  Fields: { Name: "name", PhoneNumbers: "phoneNumbers" },
  requestPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
  getContactsAsync: jest.fn(async () => ({ data: [] })),
  getContactByIdAsync: jest.fn(async () => null),
}));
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
// Confirmations ON for every case in this file.
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => "true") }));
// Reaching either of these is the failure these tests catch.
jest.mock("../../native/communication", () => ({
  makeCall: jest.fn(async () => ({ success: true, message: "calling" })),
  sendSms: jest.fn(async () => ({ success: true, message: "sent" })),
}));
// The rest of the dispatcher's native surface, stubbed only so requiring it
// does not pull expo-notifications and the model registry into this suite.
// `../../native/contacts` is deliberately NOT mocked — the real resolution
// ladder is what these tests exercise.
jest.mock("../../native/system-actions", () => ({
  setAlarm: jest.fn(),
  setTimer: jest.fn(),
  createEvent: jest.fn(),
  navigateTo: jest.fn(),
}));
jest.mock("../../native/reminders", () => ({ scheduleReminder: jest.fn() }));
jest.mock("../../native/calendar", () => ({ getCalendarEvents: jest.fn() }));
jest.mock("../document-retriever", () => ({ queryDocuments: jest.fn() }));

import { makeCall, sendSms } from "../../native/communication";

const mockGetContacts = Contacts.getContactsAsync as jest.MockedFunction<
  typeof Contacts.getContactsAsync
>;
const mockPermissions = Contacts.requestPermissionsAsync as jest.MockedFunction<
  typeof Contacts.requestPermissionsAsync
>;
const mockGetById = Contacts.getContactByIdAsync as jest.MockedFunction<
  typeof Contacts.getContactByIdAsync
>;
const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockIsLoaded = isLoaded as jest.MockedFunction<typeof isLoaded>;
const mockCall = makeCall as jest.MockedFunction<typeof makeCall>;
const mockSms = sendSms as jest.MockedFunction<typeof sendSms>;

/** One address-book row, in the shape expo-contacts hands back. */
const contact = (id: string, name: string, number: string) =>
  ({ id, name, phoneNumbers: [{ number }] }) as unknown as Contacts.Contact;

const book = (...rows: Contacts.Contact[]) => {
  mockGetContacts.mockResolvedValue({ data: rows } as never);
};

/** The model, answering with one tool call and nothing else. */
const modelProposes = (tool: string, parameters: Record<string, unknown>) => {
  mockGenerate.mockResolvedValue({
    text: JSON.stringify({ tool, parameters, message: "Done!" }),
    timings: { promptMs: 0, predictedPerSecond: 0 },
  } as never);
};

const NOW = new Date(2026, 8, 15, 10, 0, 0); // Tuesday 15 September 2026, 10:00

const turn = (text: string, lang: "en" | "it" = "en") =>
  processMessage(text, [], lang, undefined, undefined, NOW);

/** True when a dialer or messaging app was opened. */
const launched = () => mockCall.mock.calls.length + mockSms.mock.calls.length > 0;

beforeEach(() => {
  jest.clearAllMocks();
  mockIsLoaded.mockReturnValue(true);
  mockPermissions.mockResolvedValue({ status: "granted" } as never);
  mockGetById.mockResolvedValue(null as never);
  book();
});

describe("1 - a disjunctive target never reaches confirmation", () => {
  it("withholds the card for a call to Irene or Tommaso", async () => {
    book(
      contact("1", "Irene Bruni", "+39 333 1111111"),
      contact("2", "Tommaso Sala", "+39 333 2222222"),
    );
    // The whole alternation as the contact value. `contactAlternative` admits
    // this on purpose — the value may be a real entry's real name — so the
    // admission guard is not what catches it.
    modelProposes("make_call", { contact: "Irene or Tommaso" });

    const response = await turn("Call Irene or Tommaso");

    expect(response.type).not.toBe("pending_tool_call");
    expect(response.type).toBe("text");
    // It names both candidates rather than saying only that something is unclear.
    expect(response.type === "text" && response.content).toContain("Irene");
    expect(response.type === "text" && response.content).toContain("Tommaso");
    expect(launched()).toBe(false);
  });

  it("withholds it for an SMS too", async () => {
    modelProposes("send_sms", { contact: "Irene or Tommaso", text: "running late" });

    const response = await turn("Text Irene or Tommaso that I am running late");

    expect(response.type).not.toBe("pending_tool_call");
    expect(response.type).toBe("text");
    expect(launched()).toBe(false);
  });

  it("still refuses when the proposal picked one side - the admission guard's half", async () => {
    modelProposes("make_call", { contact: "Irene" });

    const response = await turn("Call Irene or Tommaso");

    expect(response.type).not.toBe("pending_tool_call");
    expect(response.type).toBe("text");
    expect(response.type === "text" && response.content).toContain("more than one person");
    expect(launched()).toBe(false);
  });
});

describe("2 - an exact whole-string contact still does", () => {
  it("offers the card for a real entry named Irene or Tommaso", async () => {
    book(contact("1", "Irene or Tommaso", "+39 333 9999999"));
    modelProposes("make_call", { contact: "Irene or Tommaso" });

    const response = await turn("Call Irene or Tommaso");

    expect(response.type).toBe("pending_tool_call");
    expect(response.type === "pending_tool_call" && response.parameters).toEqual({
      contact: "Irene or Tommaso",
    });
    // Gated, so nothing is launched until the user confirms.
    expect(launched()).toBe(false);
  });

  it("offers the card for Rock or Roll Pizzeria", async () => {
    book(contact("1", "Rock or Roll Pizzeria", "+39 055 1234567"));
    modelProposes("make_call", { contact: "Rock or Roll Pizzeria" });

    const response = await turn("Call Rock or Roll Pizzeria");

    expect(response.type).toBe("pending_tool_call");
  });
});

describe("3 - ordinary unique contacts still do", () => {
  it("offers the card for a single partial match", async () => {
    book(contact("1", "Anna Rossi", "+39 333 1111111"));
    modelProposes("make_call", { contact: "Anna" });

    const response = await turn("Call Anna");

    expect(response.type).toBe("pending_tool_call");
    expect(launched()).toBe(false);
  });

  it("offers the card for a raw number, without reading the address book", async () => {
    modelProposes("make_call", { contact: "+39 333 1234567" });

    const response = await turn("Call +39 333 1234567");

    expect(response.type).toBe("pending_tool_call");
    expect(mockGetContacts).not.toHaveBeenCalled();
  });

  it("offers the card when the lookup could not be made at all", async () => {
    // No permission is not an ambiguous request: it says nothing about who the
    // action is aimed at, so its timing is unchanged — the launch reports it.
    mockPermissions.mockResolvedValue({ status: "denied" } as never);
    modelProposes("make_call", { contact: "Anna" });

    const response = await turn("Call Anna");

    expect(response.type).toBe("pending_tool_call");
  });
});

describe("4 - duplicate-name ambiguity still fails before launch", () => {
  it("withholds the card when one name matches two rows", async () => {
    book(
      contact("1", "Anna Rossi", "+39 333 1111111"),
      contact("2", "Anna Bianchi", "+39 333 2222222"),
    );
    modelProposes("make_call", { contact: "Anna" });

    const response = await turn("Call Anna");

    expect(response.type).not.toBe("pending_tool_call");
    expect(response.type).toBe("text");
    expect(response.type === "text" && response.content).toContain("Anna Rossi");
    expect(response.type === "text" && response.content).toContain("Anna Bianchi");
    expect(launched()).toBe(false);
  });

  it("still settles on the one the user named exactly", async () => {
    book(
      contact("1", "Anna Rossi", "+39 333 1111111"),
      contact("2", "Anna Bianchi", "+39 333 2222222"),
    );
    modelProposes("make_call", { contact: "Anna Rossi" });

    const response = await turn("Call Anna Rossi");

    expect(response.type).toBe("pending_tool_call");
  });
});

describe("5 - the Italian either/or forms", () => {
  it.each([
    ["Chiama Irene o Tommaso", "Irene o Tommaso"],
    ["Chiama Irene oppure Tommaso", "Irene oppure Tommaso"],
  ])("withholds the card for %s", async (utterance, value) => {
    modelProposes("make_call", { contact: value });

    const response = await turn(utterance, "it");

    expect(response.type).not.toBe("pending_tool_call");
    expect(response.type).toBe("text");
    expect(response.type === "text" && response.content).toContain("Quale?");
    expect(launched()).toBe(false);
  });

  it("still offers the card for an exact Italian entry containing o", async () => {
    book(contact("1", "Bar o Caffè Centrale", "+39 055 7654321"));
    modelProposes("make_call", { contact: "Bar o Caffè Centrale" });

    const response = await turn("Chiama Bar o Caffè Centrale", "it");

    expect(response.type).toBe("pending_tool_call");
  });
});
