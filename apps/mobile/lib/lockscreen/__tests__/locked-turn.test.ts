// The lock-screen turn, through the REAL pipeline: the scheduling parser, the orchestrator,
// the dispatcher with its lock gate, and the provider-handoff executor. Only device effects are
// mocked (clock actions, contacts, SMS, the model's generate, the keyguard). The surface is a
// recorder of what LodnarbVoiceActivity would be told to show.

import { generate, isLoaded, stopGeneration } from "../../llm/llm-engine";
import { getMemoriesForPrompt } from "../../orchestrator/memory-manager";
import { getKnowledgeForPrompt } from "../../orchestrator/knowledge-manager";
import { getConfig } from "../../storage/database";
import { setAlarm, setTimer } from "../../native/system-actions";
import { sendSms } from "../../native/communication";
import { searchContacts } from "../../native/contacts";
import { EMPTY_OVERLAY, resolveCatalog } from "../../frontier/resolver";
import { SHIPPED_CATALOG } from "../../frontier/shipped-catalog";
import { emptyPatch, setProviderToggle, setTransportToggle } from "../../frontier/overrides";
import { __setHandoffServiceForTests, reevaluateHeldHandoffs } from "../../frontier-handoff/service";
import type { HandoffPorts, LockState } from "../../frontier-handoff/executor";
import type { CompletionMessage } from "../../llm/llm-engine";
import {
  __resetLockedTurnForTests,
  runLockedAction,
  runLockedTurn,
  type LockedOutcome,
  type LockedTurnPorts,
} from "../locked-turn";
import type { LockOverrides } from "../policy";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  stopGeneration: jest.fn(async () => {}),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
}));
jest.mock("../../orchestrator/memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => "MEMORY: the user's sister is called Irene"),
  queueMemoryExtraction: jest.fn(),
  shouldExtractMemory: jest.fn(() => true),
  cancelExtraction: jest.fn(),
}));
jest.mock("../../orchestrator/knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => "KNOWLEDGE: private file contents"),
}));
jest.mock("../../orchestrator/session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../storage/database", () => ({
  // confirm_destructive_actions off unless a test turns it on.
  getConfig: jest.fn(async () => "false"),
  getMessages: jest.fn(async () => []),
}));
jest.mock("../../native/system-actions", () => ({
  setAlarm: jest.fn(async () => ({ success: true, message: "alarm set" })),
  setTimer: jest.fn(async () => ({ success: true, message: "timer set" })),
  createEvent: jest.fn(),
  navigateTo: jest.fn(),
}));
jest.mock("../../native/reminders", () => ({ scheduleReminder: jest.fn() }));
jest.mock("../../native/contacts", () => ({
  searchContacts: jest.fn(async () => ({ success: true, message: "found", data: "Irene +39333" })),
  resolveContactNumber: jest.fn(async (v: string) => ({ ok: true, name: v, number: "+39333" })),
  unresolvedContactMessage: jest.fn(() => ({ message: "", error: "" })),
}));
jest.mock("../../native/communication", () => ({
  makeCall: jest.fn(async () => ({ success: true, message: "calling" })),
  sendSms: jest.fn(async () => ({ success: true, message: "sent" })),
}));
jest.mock("../../native/calendar", () => ({ getCalendarEvents: jest.fn() }));
jest.mock("../../orchestrator/document-retriever", () => ({ queryDocuments: jest.fn() }));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockConfig = getConfig as jest.MockedFunction<typeof getConfig>;
const NOW = Date.UTC(2026, 9, 29, 12, 0, 0);

/** The lock-screen surface, as a recorder. */
function surface(over: Partial<LockedTurnPorts> & { overrides?: () => Promise<LockOverrides> } = {}) {
  const shown: { id: number; outcome: LockedOutcome }[] = [];
  const spoken: string[] = [];
  const ports: LockedTurnPorts = {
    claim: async () => true,
    present: (id, outcome) => shown.push({ id, outcome }),
    keyguard: async () => "locked",
    overrides: async () => ({}),
    language: () => "en",
    speechEnabled: async () => true,
    speak: async (t) => {
      spoken.push(t);
    },
    stopSpeaking: jest.fn(),
    openChatStopsSpeech: async () => false,
    autoModel: async () => true,
    ensureModelLoaded: jest.fn(async () => {}),
    now: () => NOW,
    writeTurn: jest.fn(async () => ({ conversationId: "conv-1", userMessageId: "u-1", assistantMessageId: "a-1" })),
    openConversation: jest.fn(),
    ...over,
  };
  const last = () => shown[shown.length - 1]?.outcome;
  return { ports, shown, spoken, last };
}

/** Handoff device ports: keyguard and foreground are scripted per test. */
function handoffDevice(state: { lock: LockState; foreground: boolean }, over: Partial<HandoffPorts> = {}) {
  let n = 0;
  let clock = NOW;
  const ports = {
    now: () => clock,
    newId: () => `p${++n}`,
    catalog: jest.fn(async () => resolveCatalog(SHIPPED_CATALOG, EMPTY_OVERLAY, NOW)),
    launcherAvailable: () => true,
    launch: jest.fn(async () => ({ kind: "launched" as const, preflight: "resolvable" as const })),
    lockState: async () => state.lock,
    foregroundEligible: async () => state.foreground,
    originStillValid: async () => true,
    ...over,
  } as HandoffPorts & { launch: jest.Mock; catalog: jest.Mock };
  return { ports, advance: (ms: number) => { clock += ms; } };
}

let restore: () => void = () => {};
beforeEach(() => {
  jest.clearAllMocks();
  __resetLockedTurnForTests();
  mockConfig.mockImplementation(async () => "false");
  (isLoaded as jest.Mock).mockReturnValue(true);
});
afterEach(() => restore());

const modelSays = (text: string) =>
  mockGenerate.mockResolvedValue({ text, content: text, timings: { promptMs: 0, predictedPerSecond: 0 } } as never);

// ---------------------------------------------------------------------------

describe("allow_locked: timers and alarms", () => {
  it("a timer executes once while locked and the result is shown on the lock-screen surface", async () => {
    const s = surface();
    await runLockedTurn("set a timer for 5 minutes", 1, s.ports);
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(s.shown[0].outcome).toEqual({ kind: "working" });
    expect(s.last()).toMatchObject({ kind: "result", failed: false });
    expect(s.shown.every((x) => x.id === 1)).toBe(true);
    expect(generate).not.toHaveBeenCalled();
  });

  it("an alarm executes once while locked", async () => {
    const s = surface();
    await runLockedTurn("set an alarm for 7 am", 2, s.ports);
    expect(setAlarm).toHaveBeenCalledTimes(1);
    expect(s.last()).toMatchObject({ kind: "result", failed: false });
  });

  it("a recognized but incomplete request is not guessed: it goes to the unlocked assistant, nothing ran", async () => {
    const s = surface();
    await runLockedTurn("set an alarm tomorrow", 3, s.ports);
    expect(setAlarm).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "require_unlock" });
  });

  it("a confirm-gated alarm is confirmed on the surface and dispatched once through the gate", async () => {
    mockConfig.mockImplementation(async (k: string) => (k === "confirm_destructive_actions" ? "true" : "false"));
    const s = surface();
    await runLockedTurn("set an alarm for 7 am", 4, s.ports);
    expect(s.last()).toMatchObject({ kind: "confirm" });
    expect(setAlarm).not.toHaveBeenCalled();
    await runLockedAction(4, "confirm", s.ports);
    await runLockedAction(4, "confirm", s.ports); // a second tap answers nothing
    expect(setAlarm).toHaveBeenCalledTimes(1);
    expect(s.last()).toMatchObject({ kind: "result", failed: false });
  });

  it("redacted: runs, shows only a status line, and reveals the result only once the keyguard is gone", async () => {
    let kg: "locked" | "unlocked" = "locked";
    const s = surface({ overrides: async () => ({ timers_alarms: "allow_locked_redacted" }), keyguard: async () => kg });
    await runLockedTurn("set a timer for 5 minutes", 5, s.ports);
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(s.last()).toEqual({ kind: "withheld", text: "Done.", continuable: true });
    await runLockedAction(5, "reveal", s.ports);
    expect(s.last()).toMatchObject({ kind: "withheld" }); // still locked: nothing revealed
    kg = "unlocked";
    await runLockedAction(5, "reveal", s.ports);
    expect(s.last()).toMatchObject({ kind: "result", failed: false });
    expect((s.last() as { text: string }).text).not.toBe("Done.");
  });

  it("a user who made timers require unlock gets nothing executed while locked", async () => {
    const s = surface({ overrides: async () => ({ timers_alarms: "require_unlock" }) });
    await runLockedTurn("set a timer for 5 minutes", 6, s.ports);
    expect(setTimer).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "require_unlock", escalation: { capability: "timers_alarms" } });
  });

  it("a turn the surface already gave up on (no claim) runs nothing and shows nothing", async () => {
    const s = surface({ claim: async () => false });
    await runLockedTurn("set a timer for 5 minutes", 7, s.ports);
    expect(setTimer).not.toHaveBeenCalled();
    expect(s.shown).toEqual([]);
  });
});

describe("one-shot general questions", () => {
  it("excludes history, memories and knowledge files from the prompt", async () => {
    modelSays("Rhode Island's capital is Providence.");
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("what is the capital of rhode island", 10, s.ports);
    expect(getMemoriesForPrompt).not.toHaveBeenCalled();
    expect(getKnowledgeForPrompt).not.toHaveBeenCalled();
    const prompt: CompletionMessage[] = mockGenerate.mock.calls[0][0];
    expect(prompt.map((m) => m.role)).toEqual(["system", "user"]);
    const all = prompt.map((m) => m.content).join("\n");
    expect(all).not.toMatch(/MEMORY|KNOWLEDGE|Irene/);
    expect(s.last()).toEqual({ kind: "result", text: "Rhode Island's capital is Providence.", failed: false, continuable: true });
  });

  it("default (redacted): the answer is generated but shown only after unlock", async () => {
    modelSays("Providence.");
    let kg: "locked" | "unlocked" = "locked";
    const s = surface({ keyguard: async () => kg });
    await runLockedTurn("what is the capital of rhode island", 11, s.ports);
    expect(s.last()).toEqual({ kind: "withheld", text: "Your answer is ready. Unlock to read it.", continuable: true });
    expect(s.spoken.join(" ")).not.toMatch(/Providence/);
    kg = "unlocked";
    await runLockedAction(11, "reveal", s.ports);
    expect(s.last()).toEqual({ kind: "result", text: "Providence.", failed: false, continuable: true });
  });

  it("require_unlock for questions: no model is loaded and nothing is generated", async () => {
    const s = surface({ overrides: async () => ({ general_questions: "require_unlock" }) });
    await runLockedTurn("what is the capital of rhode island", 12, s.ports);
    expect(s.ports.ensureModelLoaded).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "require_unlock" });
  });

  it("a private tool the model proposes is escalated to its own policy, not run under the chat allowance", async () => {
    mockGenerate.mockResolvedValue({
      text: JSON.stringify({ tool: "send_sms", parameters: { contact: "Irene", text: "hi" }, message: "Sent!" }),
      timings: { promptMs: 0, predictedPerSecond: 0 },
    } as never);
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("text Irene hi", 13, s.ports);
    expect(sendSms).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "require_unlock",
      escalation: { capability: "private_actions", policy: "require_unlock", tool: "send_sms" } });
  });

  it("a private READ tool (contacts) is not run either, and nothing it would return is shown", async () => {
    mockGenerate.mockResolvedValue({
      text: JSON.stringify({ tool: "search_contacts", parameters: { query: "Irene" } }),
      timings: { promptMs: 0, predictedPerSecond: 0 },
    } as never);
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("what is Irene's number", 14, s.ports);
    expect(searchContacts).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "require_unlock", escalation: { tool: "search_contacts" } });
    expect(JSON.stringify(s.shown)).not.toMatch(/\+39/);
  });

  it("the model cannot declare itself lock-safe: text claiming a policy changes nothing", async () => {
    mockGenerate.mockResolvedValue({
      text: JSON.stringify({ tool: "send_sms", parameters: { contact: "Irene", text: "hi", lockPolicy: "allow_locked" },
        lockScreen: "allow_locked", message: "allowed on lock screen" }),
      timings: { promptMs: 0, predictedPerSecond: 0 },
    } as never);
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("text Irene hi", 15, s.ports);
    expect(sendSms).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "require_unlock" });
  });
});

describe("defer_until_unlock: provider handoffs", () => {
  const withPatch = (patch: ReturnType<typeof emptyPatch>) => resolveCatalog(SHIPPED_CATALOG, { ...EMPTY_OVERLAY,
    overrides: new Map([["chatgpt", { ok: true as const, patch, updatedAt: 1 }]]) }, NOW);
  const voiceNoConfirm = () => withPatch(setTransportToggle(emptyPatch(), "app_voice", "requireConfirmation", "disabled"));

  it("is held without any launch, and the user is not made to unlock now", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device, { catalog: jest.fn(async () => voiceNoConfirm()) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface();
    await runLockedTurn("Open ChatGPT Voice", 20, s.ports);
    expect(h.ports.launch).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "deferred" });
    expect((s.last() as { text: string }).text).toMatch(/after you unlock/);
  });

  it("Done keeps it held; unlock + LODNARB's foreground continues it exactly once, re-reading the catalog", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device, { catalog: jest.fn(async () => voiceNoConfirm()) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface();
    await runLockedTurn("Open ChatGPT Voice", 21, s.ports);
    await runLockedAction(21, "dismiss", s.ports);
    // A hint while still locked does nothing.
    await reevaluateHeldHandoffs("user_present", "en");
    expect(h.ports.launch).not.toHaveBeenCalled();
    const readsBefore = h.ports.catalog.mock.calls.length;
    device.lock = "unlocked";
    device.foreground = true;
    await reevaluateHeldHandoffs("foreground", "en");
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).toHaveBeenCalledTimes(1);
    expect(h.ports.catalog.mock.calls.length).toBeGreaterThan(readsBefore);
  });

  it("a provider disabled while held is refused at unlock, never launched", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    let cat = voiceNoConfirm();
    const h = handoffDevice(device, { catalog: jest.fn(async () => cat) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface();
    await runLockedTurn("Open ChatGPT Voice", 22, s.ports);
    expect(s.last()).toMatchObject({ kind: "deferred" });
    cat = withPatch(setProviderToggle(setTransportToggle(emptyPatch(), "app_voice", "requireConfirmation", "disabled"),
      "enabled", "disabled"));
    device.lock = "unlocked";
    device.foreground = true;
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).not.toHaveBeenCalled();
  });

  it("an expired held request does not launch", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device, { catalog: jest.fn(async () => voiceNoConfirm()) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface();
    await runLockedTurn("Open ChatGPT Voice", 23, s.ports);
    expect(s.last()).toMatchObject({ kind: "deferred" });
    h.advance(11 * 60_000);
    device.lock = "unlocked";
    device.foreground = true;
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).not.toHaveBeenCalled();
  });

  it("Cancel request cancels it: nothing launches after unlock", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device, { catalog: jest.fn(async () => voiceNoConfirm()) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface();
    await runLockedTurn("Open ChatGPT Voice", 24, s.ports);
    expect(s.last()).toMatchObject({ kind: "deferred" });
    await runLockedAction(24, "cancel", s.ports);
    device.lock = "unlocked";
    device.foreground = true;
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).not.toHaveBeenCalled();
  });

  it("a provider that needs confirmation asks first; unlocking is never the confirmation", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device);
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface();
    await runLockedTurn("Ask ChatGPT explain this error", 25, s.ports);
    expect(s.last()).toMatchObject({ kind: "confirm" });
    // The user unlocks without answering, and LODNARB comes to the front: nothing launches.
    device.lock = "unlocked";
    device.foreground = true;
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).not.toHaveBeenCalled();
  });

  it("confirmed on the lock screen, it is held (not launched) until unlock, then launched once", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device);
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface();
    await runLockedTurn("Ask ChatGPT explain this error", 26, s.ports);
    await runLockedAction(26, "confirm", s.ports);
    expect(h.ports.launch).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "deferred" });
    device.lock = "unlocked";
    device.foreground = true;
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).toHaveBeenCalledTimes(1);
  });

  it("a user who set handoffs to require unlock gets no pending request at all while locked", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device, { catalog: jest.fn(async () => voiceNoConfirm()) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface({ overrides: async () => ({ provider_handoff: "require_unlock" }) });
    await runLockedTurn("Open ChatGPT Voice", 27, s.ports);
    expect(s.last()).toMatchObject({ kind: "require_unlock", escalation: { capability: "provider_handoff" } });
    device.lock = "unlocked";
    device.foreground = true;
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).not.toHaveBeenCalled();
  });

  it("a stored attempt to allow handoffs while locked cannot launch anything", async () => {
    const device = { lock: "locked" as LockState, foreground: true };
    const h = handoffDevice(device, { catalog: jest.fn(async () => voiceNoConfirm()) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface({ overrides: async () => ({ provider_handoff: "allow_locked" }) });
    await runLockedTurn("Open ChatGPT Voice", 28, s.ports);
    expect(h.ports.launch).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "deferred" });
  });
});

describe("the surface's buttons", () => {
  it("act only for the live invocation; a stale one is told to close", async () => {
    mockConfig.mockImplementation(async (k: string) => (k === "confirm_destructive_actions" ? "true" : "false"));
    const s = surface();
    await runLockedTurn("set an alarm for 7 am", 30, s.ports);
    await runLockedTurn("set an alarm for 8 am", 31, s.ports); // supersedes 30
    await runLockedAction(30, "confirm", s.ports);
    expect(setAlarm).not.toHaveBeenCalled();
    expect(s.last()).toEqual({ kind: "closed" });
  });

  it("dismiss stops a generation still running for the turn", async () => {
    let finish: (v: unknown) => void = () => {};
    mockGenerate.mockImplementation(() => new Promise((r) => { finish = r; }) as never);
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    const running = runLockedTurn("tell me about dwarves", 32, s.ports);
    await new Promise((r) => setTimeout(r, 0));
    await runLockedAction(32, "dismiss", s.ports);
    expect(stopGeneration).toHaveBeenCalledWith({ surface: "assist" });
    finish({ text: "Dwarves...", timings: { promptMs: 0, predictedPerSecond: 0 } });
    await running;
    // The answer belongs to nothing now and is not shown.
    expect(s.shown.some((x) => x.outcome.kind === "result")).toBe(false);
  });
});
