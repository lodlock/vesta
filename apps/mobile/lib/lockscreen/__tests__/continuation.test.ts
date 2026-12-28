// Open chat from the lock-screen surface, through the REAL pipeline and the REAL writer: the
// lock-screen turn, the orchestrator and dispatcher with the lock gate, the provider-handoff
// executor and its ownership transfer, and the assistant-session writer. Only device effects
// are mocked (clock actions, the model's generate, the keyguard, SQLite as a recorder).
//
// What is under test is the rule that makes continuing safe: a turn that ALREADY RAN is written
// down, never re-run. No second model call, no second timer, no second provider request.

import { generate, isLoaded } from "../../llm/llm-engine";
import { getMemoriesForPrompt } from "../../orchestrator/memory-manager";
import { getKnowledgeForPrompt } from "../../orchestrator/knowledge-manager";
import { getConfig, saveMessage } from "../../storage/database";
import { setAlarm, setTimer } from "../../native/system-actions";
import { processMessage } from "../../orchestrator/orchestrator";
import { EMPTY_OVERLAY, resolveCatalog } from "../../frontier/resolver";
import { SHIPPED_CATALOG } from "../../frontier/shipped-catalog";
import { emptyPatch, setTransportToggle } from "../../frontier/overrides";
import {
  __setHandoffServiceForTests,
  confirmHandoff,
  openHandoffQuestionFor,
  reevaluateHeldHandoffs,
} from "../../frontier-handoff/service";
import type { HandoffPorts, LockState } from "../../frontier-handoff/executor";
import type { CompletionMessage } from "../../llm/llm-engine";
import type { Message } from "../../orchestrator/types";
import {
  __resetLockedTurnForTests,
  lockHandoffOwner,
  runLockedAction,
  runLockedTurn,
  type KeyguardState,
  type LockedOutcome,
  type LockedTurnPorts,
} from "../locked-turn";
import {
  openRequestedConversation,
  requestConversationOpen,
  takeConversationOpenRequest,
  writeLockedTurn,
  type ChatSurfaceNavigation,
} from "../continuation";
import type { LockOverrides } from "../policy";

let mockUuid = 0;
jest.mock("uuid", () => ({ v4: () => `id-${++mockUuid}` }));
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
const mockSaved: Message[] = [];
const mockConversations: string[] = [];
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  getConfig: jest.fn(async () => "false"),
  getMessages: jest.fn(async (id: string) => mockSaved.filter((m) => m.conversationId === id)),
  createConversation: jest.fn(async (id: string) => {
    mockConversations.push(id);
  }),
  updateConversationTitle: jest.fn(async () => {}),
  saveMessage: jest.fn(async (m: Message) => {
    mockSaved.push(m);
  }),
  touchConversation: jest.fn(async () => {}),
}));
jest.mock("../../native/system-actions", () => ({
  setAlarm: jest.fn(async () => ({ success: true, message: "alarm set" })),
  setTimer: jest.fn(async () => ({ success: true, message: "timer set" })),
  createEvent: jest.fn(),
  navigateTo: jest.fn(),
}));
jest.mock("../../native/reminders", () => ({ scheduleReminder: jest.fn() }));
jest.mock("../../native/contacts", () => ({
  searchContacts: jest.fn(),
  resolveContactNumber: jest.fn(),
  unresolvedContactMessage: jest.fn(() => ({ message: "", error: "" })),
}));
jest.mock("../../native/communication", () => ({ makeCall: jest.fn(), sendSms: jest.fn() }));
jest.mock("../../native/calendar", () => ({ getCalendarEvents: jest.fn() }));
jest.mock("../../orchestrator/document-retriever", () => ({ queryDocuments: jest.fn() }));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockConfig = getConfig as jest.MockedFunction<typeof getConfig>;
const T0 = Date.UTC(2026, 9, 29, 16, 0, 0);

/** The surface + a clock. `kg` is the keyguard; Open chat is tapped after `kg = "unlocked"`. */
function surface(over: Partial<LockedTurnPorts> & { overrides?: () => Promise<LockOverrides> } = {}) {
  const shown: LockedOutcome[] = [];
  const spoken: string[] = [];
  const state = { kg: "locked" as KeyguardState, clock: T0 };
  const ports: LockedTurnPorts = {
    claim: async () => true,
    present: (_id, outcome) => shown.push(outcome),
    keyguard: async () => state.kg,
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
    now: () => state.clock,
    writeTurn: jest.fn(writeLockedTurn),
    openConversation: jest.fn(),
    ...over,
  };
  const last = () => shown[shown.length - 1];
  return { ports, shown, spoken, last, state };
}

function handoffDevice(state: { lock: LockState; foreground: boolean }, over: Partial<HandoffPorts> = {}) {
  let n = 0;
  const ports = {
    now: () => T0,
    newId: () => `p${++n}`,
    catalog: jest.fn(async () => resolveCatalog(SHIPPED_CATALOG, EMPTY_OVERLAY, T0)),
    launcherAvailable: () => true,
    launch: jest.fn(async () => ({ kind: "launched" as const, preflight: "resolvable" as const })),
    lockState: async () => state.lock,
    foregroundEligible: async () => state.foreground,
    // As on device: a chat request is tied to its persisted user message.
    originStillValid: async (o: { surface: string; conversationId: string | null; messageId: string | null }) =>
      o.surface === "assist" || mockSaved.some((m) => m.conversationId === o.conversationId && m.id === o.messageId),
    ...over,
  } as HandoffPorts & { launch: jest.Mock; catalog: jest.Mock };
  return { ports };
}
const voiceNoConfirm = () => resolveCatalog(SHIPPED_CATALOG, { ...EMPTY_OVERLAY,
  overrides: new Map([["chatgpt", { ok: true as const,
    patch: setTransportToggle(emptyPatch(), "app_voice", "requireConfirmation", "disabled"), updatedAt: 1 }]]) }, T0);

const modelSays = (text: string) =>
  mockGenerate.mockResolvedValue({ text, content: text, timings: { promptMs: 0, predictedPerSecond: 0 } } as never);

let restore: () => void = () => {};
beforeEach(() => {
  jest.clearAllMocks();
  __resetLockedTurnForTests();
  mockSaved.length = 0;
  mockConversations.length = 0;
  takeConversationOpenRequest();
  mockConfig.mockImplementation(async () => "false");
  (isLoaded as jest.Mock).mockReturnValue(true);
});
afterEach(() => {
  restore();
  restore = () => {};
});

const user = () => mockSaved.filter((m) => m.role === "user");
const assistant = () => mockSaved.filter((m) => m.role === "assistant");

// ---------------------------------------------------------------------------

describe("Open chat on a completed question", () => {
  it("writes the ORIGINAL utterance and the ALREADY-PRODUCED answer; the model is not asked again", async () => {
    modelSays("53 minus 6 is 47.");
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("What's 5 times 10 minus 3?", 1, s.ports);
    expect(s.last()).toEqual({ kind: "result", text: "53 minus 6 is 47.", failed: false, continuable: true });
    expect(mockGenerate).toHaveBeenCalledTimes(1);

    s.state.clock = T0 + 60_000; // the user opens the chat a minute later
    s.state.kg = "unlocked";
    await runLockedAction(1, "open_chat", s.ports);

    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(s.last()).toEqual({ kind: "opened" });
    expect(mockConversations).toHaveLength(1);
    const conv = mockConversations[0];
    expect(user().map((m) => m.content)).toEqual(["What's 5 times 10 minus 3?"]);
    expect(assistant().map((m) => m.content)).toEqual(["53 minus 6 is 47."]);
    expect(s.ports.openConversation).toHaveBeenCalledWith(conv);
  });

  // #141: the lock-screen path has its own Open chat, which the first fix missed.
  it.each([[false, 0], [true, 1]])("with 'stop speaking on Open chat' = %s, speech is stopped %i times", async (on, times) => {
    modelSays("53 minus 6 is 47.");
    const s = surface({
      overrides: async () => ({ general_questions: "allow_locked" }),
      openChatStopsSpeech: async () => on,
    });
    await runLockedTurn("What's 5 times 10 minus 3?", 1, s.ports);
    s.state.kg = "unlocked";
    (s.ports.stopSpeaking as jest.Mock).mockClear();
    await runLockedAction(1, "open_chat", s.ports);
    expect(s.last()).toEqual({ kind: "opened" });
    expect(s.ports.stopSpeaking).toHaveBeenCalledTimes(times);
  });

  it("the conversation records when and how the turn really ran, not when the chat was opened", async () => {
    modelSays("Fine, thanks.");
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("How are you doing today?", 2, s.ports);
    s.state.clock = T0 + 5 * 60_000;
    s.state.kg = "unlocked";
    await runLockedAction(2, "open_chat", s.ports);

    const [u] = user();
    const [a] = assistant();
    expect(u.createdAt).toBe(T0);
    expect(a.createdAt).toBeLessThan(T0 + 5 * 60_000);
    expect(a.turnOrigin).toMatchObject({
      origin: "lockscreen_assist",
      invocationId: 2,
      invokedAt: T0,
      continuedAt: T0 + 5 * 60_000,
      capability: "general_questions",
      lockPolicy: "allow_locked",
      executedWhileLocked: true,
      alreadyProduced: true,
      producer: { kind: "model" },
    });
    expect(u.turnOrigin).toBeUndefined();
  });

  it("redacted: Open chat after unlock writes the full answer, never the status line", async () => {
    modelSays("Providence.");
    const s = surface();
    await runLockedTurn("what is the capital of rhode island", 3, s.ports);
    expect(s.last()).toEqual({ kind: "withheld", text: "Your answer is ready. Unlock to read it.", continuable: true });
    s.state.kg = "unlocked";
    await runLockedAction(3, "open_chat", s.ports);
    expect(assistant().map((m) => m.content)).toEqual(["Providence."]);
    expect(assistant()[0].turnOrigin).toMatchObject({ lockPolicy: "allow_locked_redacted" });
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it("still locked: nothing is written, nothing opens, and the panel keeps its outcome", async () => {
    modelSays("Providence.");
    const s = surface();
    await runLockedTurn("what is the capital of rhode island", 4, s.ports);
    const before = s.last();
    await runLockedAction(4, "open_chat", s.ports);
    expect(mockSaved).toEqual([]);
    expect(s.ports.openConversation).not.toHaveBeenCalled();
    expect(s.last()).toEqual(before);
    expect(JSON.stringify(s.shown)).not.toMatch(/Providence/);
  });

  it("the written turn is history context only: its provenance never reaches the next prompt", async () => {
    modelSays("47.");
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("What's 5 times 10 minus 3?", 5, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(5, "open_chat", s.ports);
    modelSays("You're welcome.");
    await processMessage("thanks", [...mockSaved], "en");
    const prompt: CompletionMessage[] = mockGenerate.mock.calls[1][0];
    const all = JSON.stringify(prompt);
    expect(all).toMatch(/47\./);
    expect(all).not.toMatch(/lockscreen_assist|invocationId|alreadyProduced|continuedAt/);
  });
});

describe("Open chat on a completed action", () => {
  it("a timer that was set is written with its receipt and NOT set again", async () => {
    const s = surface();
    await runLockedTurn("set a timer for 2 minutes", 10, s.ports);
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(s.last()).toMatchObject({ kind: "result", failed: false, continuable: true });
    s.state.kg = "unlocked";
    await runLockedAction(10, "open_chat", s.ports);
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(user()[0].content).toBe("set a timer for 2 minutes");
    const a = assistant()[0];
    expect(a.toolCall).toBeUndefined(); // no replayable tool payload in history
    expect(a.turnOrigin).toMatchObject({
      capability: "timers_alarms",
      lockPolicy: "allow_locked",
      executedWhileLocked: true,
      producer: { kind: "tool", tool: "set_timer", success: true, executedAt: T0 },
    });
    // The receipt is the dispatched parameters themselves.
    const receipt = (a.turnOrigin!.producer as { parameters: Record<string, unknown> }).parameters;
    expect(Object.keys(receipt).length).toBeGreaterThan(0);
  });

  it("a second Open chat (or a stale one after Done) writes nothing more", async () => {
    const s = surface();
    await runLockedTurn("set a timer for 2 minutes", 11, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(11, "open_chat", s.ports);
    await runLockedAction(11, "open_chat", s.ports);
    expect(mockConversations).toHaveLength(1);

    await runLockedTurn("set a timer for 3 minutes", 12, s.ports);
    await runLockedAction(12, "dismiss", s.ports);
    await runLockedAction(12, "open_chat", s.ports);
    expect(mockConversations).toHaveLength(1);
    expect(setTimer).toHaveBeenCalledTimes(2);
  });

  it("nothing that did not finish is offered: an unlock-required request, a cancelled one, a tool confirm", async () => {
    const s = surface({ overrides: async () => ({ timers_alarms: "require_unlock" }) });
    await runLockedTurn("set a timer for 2 minutes", 13, s.ports);
    expect(s.last()).toMatchObject({ kind: "require_unlock" });
    expect(s.last()).not.toHaveProperty("continuable");

    mockConfig.mockImplementation(async (k: string) => (k === "confirm_destructive_actions" ? "true" : "false"));
    const c = surface();
    await runLockedTurn("set an alarm for 7 am", 14, c.ports);
    expect(c.last()).toMatchObject({ kind: "confirm" });
    expect(c.last()).not.toHaveProperty("continuable");
    await runLockedAction(14, "cancel", c.ports);
    expect(c.last()).toEqual({ kind: "result", text: "Cancelled.", failed: false });
  });

  it("a write that fails says so and opens nothing", async () => {
    const s = surface({ writeTurn: jest.fn(async () => null) });
    await runLockedTurn("set a timer for 2 minutes", 15, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(15, "open_chat", s.ports);
    expect(s.ports.openConversation).not.toHaveBeenCalled();
    expect(s.last()).toEqual({ kind: "result", text: "Couldn't open the chat.", failed: true });
    expect(setTimer).toHaveBeenCalledTimes(1);
  });
});

describe("Open chat with a provider request", () => {
  it("a HELD request moves to the conversation as the SAME request and still launches exactly once", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device, { catalog: jest.fn(async () => voiceNoConfirm()) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface();
    await runLockedTurn("Open ChatGPT Voice", 20, s.ports);
    expect(s.last()).toMatchObject({ kind: "deferred", continuable: true });

    s.state.kg = "unlocked";
    device.lock = "unlocked";
    await runLockedAction(20, "open_chat", s.ports);
    expect(s.last()).toEqual({ kind: "opened" });
    expect(h.ports.launch).not.toHaveBeenCalled(); // not from Open chat itself
    const conv = mockConversations[0];
    const a = assistant()[0];
    expect(a.turnOrigin).toMatchObject({
      capability: "provider_handoff", lockPolicy: "defer_until_unlock", executedWhileLocked: false,
      producer: { kind: "handoff", pendingId: "p1", status: "pending_unlock" },
    });

    // LODNARB comes to the front with the conversation: the held request is decided once.
    device.foreground = true;
    const first = await reevaluateHeldHandoffs("foreground", "en");
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).toHaveBeenCalledTimes(1);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ status: "launched", pendingId: "p1",
      origin: { surface: "chat", conversationId: conv, messageId: user()[0].id } });
  });

  it("a Done racing the write cannot cancel the request that is moving", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device, { catalog: jest.fn(async () => voiceNoConfirm()) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = surface({ writeTurn: jest.fn(async (rec, now) => { await gate; return writeLockedTurn(rec, now); }) });
    await runLockedTurn("Open ChatGPT Voice", 21, s.ports);
    s.state.kg = "unlocked";
    device.lock = "unlocked";
    const opening = runLockedAction(21, "open_chat", s.ports);
    await new Promise((r) => setTimeout(r, 0));
    await runLockedAction(21, "dismiss", s.ports);
    await runLockedAction(21, "cancel", s.ports); // stale: the turn is no longer the surface's
    release();
    await opening;
    device.foreground = true;
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).toHaveBeenCalledTimes(1);
  });

  it("an unanswered provider QUESTION moves with its confirmation state; only the chat can answer it", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device);
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface();
    await runLockedTurn("Ask ChatGPT explain this error", 22, s.ports);
    expect(s.last()).toMatchObject({ kind: "confirm", continuable: true });
    s.state.kg = "unlocked";
    device.lock = "unlocked";
    await runLockedAction(22, "open_chat", s.ports);
    const conv = mockConversations[0];
    const chat = { surface: "chat" as const, conversationId: conv };
    // The chat shows the SAME question again, on the assistant message that asks it.
    expect(openHandoffQuestionFor(chat)).toEqual({ pendingId: "p1", promptMessageId: assistant()[0].id });
    // Unlocking and coming to the front is never the confirmation.
    device.foreground = true;
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).not.toHaveBeenCalled();
    expect((await confirmHandoff("p1", lockHandoffOwner(22), "en")).status).toBe("not_owner");
    expect((await confirmHandoff("p1", chat, "en")).status).toBe("launched");
    expect((await confirmHandoff("p1", chat, "en")).status).toBe("not_pending");
    expect(h.ports.launch).toHaveBeenCalledTimes(1);
  });

  it("a question whose conversation could not be written is declined, not left without an owner", async () => {
    const device = { lock: "unlocked" as LockState, foreground: true };
    const h = handoffDevice(device);
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const s = surface({ writeTurn: jest.fn(async () => null) });
    s.state.kg = "unlocked";
    await runLockedTurn("Ask ChatGPT explain this error", 23, s.ports);
    await runLockedAction(23, "open_chat", s.ports);
    expect((await confirmHandoff("p1", lockHandoffOwner(23), "en")).status).toBe("not_pending");
    expect(h.ports.launch).not.toHaveBeenCalled();
  });
});

describe("lock-screen question policy, both modes", () => {
  it.each(["allow_locked", "allow_locked_redacted"] as const)(
    "%s: one-shot — no history, memories or knowledge files reach the prompt",
    async (policy) => {
      modelSays("Providence.");
      const s = surface({ overrides: async () => ({ general_questions: policy }) });
      await runLockedTurn("what is the capital of rhode island", 30, s.ports);
      expect(getMemoriesForPrompt).not.toHaveBeenCalled();
      expect(getKnowledgeForPrompt).not.toHaveBeenCalled();
      const prompt: CompletionMessage[] = mockGenerate.mock.calls[0][0];
      expect(prompt.map((m) => m.role)).toEqual(["system", "user"]);
      expect(prompt.map((m) => m.content).join("\n")).not.toMatch(/MEMORY|KNOWLEDGE|Irene/);
      // Shown while locked only under allow_locked.
      const visible = s.shown.some((o) => o.kind === "result" && o.text === "Providence.");
      expect(visible).toBe(policy === "allow_locked");
      expect(s.spoken.join(" ").includes("Providence")).toBe(policy === "allow_locked");
    },
  );

  it("require_unlock: the model is neither loaded nor asked before unlock, and nothing is continuable", async () => {
    const s = surface({ overrides: async () => ({ general_questions: "require_unlock" }) });
    await runLockedTurn("How are you doing today?", 31, s.ports);
    expect(s.ports.ensureModelLoaded).not.toHaveBeenCalled();
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(s.last()).toMatchObject({ kind: "require_unlock" });
    expect(saveMessage).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The app side of Open chat: the conversation must be on screen, not merely selected. Every
// screen in the app (settings, models, diagnostics, …) is pushed on one Stack above the chat, so
// one fake stack stands in for the navigator.

/** A Stack navigator: index first, whatever the user had open above it. */
function appStack(...above: string[]) {
  const routes = ["/", ...above];
  const nav: ChatSurfaceNavigation & { dismissTo: jest.Mock } = {
    canDismiss: () => routes.length > 1,
    dismissTo: jest.fn((href: string) => {
      routes.splice(routes.indexOf(href) + 1);
    }),
  };
  const chat = {
    selected: null as string | null,
    loadConversation: jest.fn(async (id: string) => {
      chat.selected = id;
    }),
    ensureModelLoaded: jest.fn(async () => {}),
  };
  const top = () => routes[routes.length - 1];
  return { nav, chat, routes, top };
}

/** The surface with the REAL hand-off to the app, as headless.ts wires it. */
const appSurface = (over: Parameters<typeof surface>[0] = {}) =>
  surface({ openConversation: jest.fn(requestConversationOpen), ...over });

describe("Open chat brings the chat to the front", () => {
  it("Settings visible → lock-screen Q&A → Open chat → unlock: the conversation is what is on screen", async () => {
    const app = appStack("/settings");
    modelSays("53 minus 6 is 47.");
    const s = appSurface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("What's 5 times 10 minus 3?", 40, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(40, "open_chat", s.ports);

    // The app comes back to the foreground.
    const conv = mockConversations[0];
    expect(openRequestedConversation(app.chat, app.nav)).toBe(conv);
    expect(app.chat.selected).toBe(conv);
    expect(app.top()).toBe("/");
    expect(app.nav.dismissTo).toHaveBeenCalledWith("/");
    expect(mockConversations).toHaveLength(1);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it("any screen stacked above the chat is popped, however deep (settings → diagnostics)", async () => {
    const app = appStack("/settings", "/diagnostics");
    const s = appSurface();
    await runLockedTurn("set a timer for 2 minutes", 41, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(41, "open_chat", s.ports);
    openRequestedConversation(app.chat, app.nav);
    expect(app.routes).toEqual(["/"]);
    expect(app.chat.selected).toBe(mockConversations[0]);
  });

  it("chat already visible: the conversation is selected and the navigator is left alone", async () => {
    const app = appStack();
    modelSays("Fine, thanks.");
    const s = appSurface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("How are you doing today?", 42, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(42, "open_chat", s.ports);
    openRequestedConversation(app.chat, app.nav);
    expect(app.chat.selected).toBe(mockConversations[0]);
    expect(app.nav.dismissTo).not.toHaveBeenCalled();
    expect(app.routes).toEqual(["/"]);
  });

  it("unlock cancelled: nothing is written, nothing is selected, Settings stays where it was", async () => {
    const app = appStack("/settings");
    modelSays("Providence.");
    const s = appSurface();
    await runLockedTurn("what is the capital of rhode island", 43, s.ports);
    await runLockedAction(43, "open_chat", s.ports); // keyguard still up
    // The user later unlocks normally and LODNARB resumes.
    expect(openRequestedConversation(app.chat, app.nav)).toBeNull();
    expect(mockSaved).toEqual([]);
    expect(app.chat.loadConversation).not.toHaveBeenCalled();
    expect(app.nav.dismissTo).not.toHaveBeenCalled();
    expect(app.top()).toBe("/settings");
  });

  it("taken once: a later ordinary resume on Settings does not navigate again", async () => {
    const s = appSurface();
    await runLockedTurn("set a timer for 2 minutes", 44, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(44, "open_chat", s.ports);
    openRequestedConversation(appStack("/settings").chat, appStack("/settings").nav);
    const later = appStack("/settings");
    expect(openRequestedConversation(later.chat, later.nav)).toBeNull();
    expect(later.top()).toBe("/settings");
  });

  it("completed timer: showing the conversation does not set the timer again", async () => {
    const app = appStack("/settings");
    const s = appSurface();
    await runLockedTurn("set a timer for 2 minutes", 45, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(45, "open_chat", s.ports);
    openRequestedConversation(app.chat, app.nav);
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(app.top()).toBe("/");
  });

  it("held provider request: the same pending id, launched once, with the chat on screen", async () => {
    const device = { lock: "locked" as LockState, foreground: false };
    const h = handoffDevice(device, { catalog: jest.fn(async () => voiceNoConfirm()) });
    restore = __setHandoffServiceForTests({ ports: h.ports });
    const app = appStack("/settings");
    const s = appSurface();
    await runLockedTurn("Open ChatGPT Voice", 46, s.ports);
    s.state.kg = "unlocked";
    device.lock = "unlocked";
    await runLockedAction(46, "open_chat", s.ports);
    openRequestedConversation(app.chat, app.nav);
    expect(app.top()).toBe("/");
    expect(h.ports.launch).not.toHaveBeenCalled();
    device.foreground = true;
    const first = await reevaluateHeldHandoffs("foreground", "en");
    await reevaluateHeldHandoffs("foreground", "en");
    expect(h.ports.launch).toHaveBeenCalledTimes(1);
    expect(first[0]).toMatchObject({ status: "launched", pendingId: "p1",
      origin: { surface: "chat", conversationId: app.chat.selected } });
  });

  it("cold start (navigator not mounted) or a navigator not ready: the conversation is still selected", async () => {
    const s = appSurface();
    await runLockedTurn("set a timer for 2 minutes", 47, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(47, "open_chat", s.ports);
    const cold = appStack();
    expect(openRequestedConversation(cold.chat, null)).toBe(mockConversations[0]);
    expect(cold.chat.selected).toBe(mockConversations[0]);

    await runLockedTurn("set a timer for 3 minutes", 48, s.ports);
    await runLockedAction(48, "open_chat", s.ports);
    const notReady = appStack("/settings");
    const nav = { canDismiss: () => { throw new Error("not ready"); }, dismissTo: jest.fn() };
    expect(() => openRequestedConversation(notReady.chat, nav)).not.toThrow();
    expect(notReady.chat.selected).toBe(mockConversations[1]);
  });
});

describe("the app wires Open chat to its navigator", () => {
  it("_layout shows the continuation through the real router on resume, never by selection alone", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.join(__dirname, "../../../app/_layout.tsx"), "utf8");
    const gate = fs.readFileSync(path.join(__dirname, "../../../components/shell/StartGate.tsx"), "utf8");
    expect(gate).toMatch(/import \{[^}]*\brouter\b[^}]*\} from "expo-router"/);
    expect(gate).toMatch(/showChat\(router\)/);
    // Through the shell's own chat request, which pops pushed screens AND selects the chat's tab
    // (lib/navigation/__tests__/shell-launch.test.tsx drives it on the real router).
    expect(src).toMatch(/openRequestedConversation\(useChatStore\.getState\(\), navMounted \? chatSurface : null\)/);
    expect(src).toMatch(/dismissTo: \(\) => useShellStore\.getState\(\)\.requestChat\(\)/);
    expect(src).toMatch(/if \(opened && !navMounted\) useShellStore\.getState\(\)\.requestChat\(\)/);
    expect(src).toMatch(/<StartGate>[\s\S]{0,300}<Stack\b/);
    expect(src).toMatch(/state === "active" && initDone\.current\) openContinuedConversation\(true\)/);
    expect(src).not.toMatch(/takeConversationOpenRequest/);
  });
});

// Build 1206 (physical): Open chat from the lock screen opened the conversation, but the answer
// had no generation details line. The lock-screen record kept `generation` but dropped the
// orchestrator's `producer` record, which is what the chat's details line reads for a
// deterministic answer and what adds the router/producer rows to a model one. The overlay's
// Open chat writes both (lib/store/assist-session.ts); the lock screen now writes the same.
describe("Open chat keeps the run's own diagnostics", () => {
  // The engine's own run record, as a GenieX/QAIRT lane files it (build 1206's Florida answer).
  const RUN = { purpose: "foreground_chat", at: T0, backend: "qualcomm_npu", backendLabel: "Qualcomm GenieX / QAIRT",
    computeLabel: "Hexagon HTP / NPU", modelName: "Qwen3 4B Instruct 2507", artifactLabel: "w4a16 context bundle",
    promptTokens: 1743, generatedTokens: 320, contextSize: 4096, stopReason: "length", ttftMs: 1100 };
  const modelRuns = (text: string) =>
    mockGenerate.mockResolvedValue({ text, content: text, timings: { promptMs: 0, predictedPerSecond: 0 }, run: RUN } as never);

  it("a model answer is written with the generation metadata and producer record the orchestrator returned", async () => {
    modelRuns("Providence.");
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("what is the capital of rhode island", 40, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(40, "open_chat", s.ports);
    const a = assistant()[0];
    expect(a.producer).toMatchObject({ kind: "local_model" });
    expect(a.generation).toMatchObject({ modelName: "Qwen3 4B Instruct 2507", backendLabel: "Qualcomm GenieX / QAIRT" });
    expect(a.turnOrigin).toMatchObject({ producer: { kind: "model", backendLabel: a.generation!.backendLabel } });
    // Exactly one generation: the metadata is the original run's, not a second one.
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it("a cut-off answer ends at a sentence, says how to go on, and is kept when the surface closes", async () => {
    modelRuns("The door opened. Nobody was there. Then the li");
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("tell me a story about a door", 41, s.ports);
    const shown = s.last() as { text: string };
    expect(shown.text).toBe("The door opened. Nobody was there.\n\nThis answer is longer. To continue it, unlock the phone and tap Open chat.");
    expect(assistant()).toHaveLength(0);
    await runLockedAction(41, "dismiss", s.ports);
    await new Promise((r) => setTimeout(r, 0));
    expect(assistant().map((m) => m.content)).toEqual(["The door opened. Nobody was there."]);
  });

  it("a cut-off answer opened in the chat is written once", async () => {
    modelRuns("The door opened. Nobody was there. Then the li");
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("tell me a story about a door", 42, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(42, "open_chat", s.ports);
    await runLockedAction(42, "dismiss", s.ports);
    expect(assistant()).toHaveLength(1);
  });

  it("matches what the unlocked path returns for the same request (same producer kind, same generation fields)", async () => {
    modelRuns("Providence.");
    const direct = await processMessage("what is the capital of rhode island", [], "en", undefined, undefined, undefined,
      { assistMode: true });
    const s = surface({ overrides: async () => ({ general_questions: "allow_locked" }) });
    await runLockedTurn("what is the capital of rhode island", 41, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(41, "open_chat", s.ports);
    const a = assistant()[0];
    expect(direct.type).toBe("text");
    const d = direct as { producer?: { kind: string }; generation?: Record<string, unknown> };
    expect(a.producer?.kind).toBe(d.producer?.kind);
    expect(d.generation).toBeDefined();
    expect(Object.keys(a.generation ?? {}).sort()).toEqual(Object.keys(d.generation ?? {}).sort());
  });

  it("a deterministic action keeps its producer record and invents no generation", async () => {
    const s = surface();
    await runLockedTurn("set a timer for 2 minutes", 42, s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(42, "open_chat", s.ports);
    const a = assistant()[0];
    expect(a.producer).toMatchObject({ kind: "deterministic" });
    expect(a.generation).toBeUndefined();
    expect(a.toolCall).toBeUndefined();
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("a confirmed proposal keeps the PROPOSAL's producer record, as the overlay does; nothing runs twice", async () => {
    mockConfig.mockImplementation(async (k: string) => (k === "confirm_destructive_actions" ? "true" : "false"));
    const s = surface();
    await runLockedTurn("set an alarm for 7 am", 43, s.ports);
    expect(s.last()).toMatchObject({ kind: "confirm" });
    await runLockedAction(43, "confirm", s.ports);
    s.state.kg = "unlocked";
    await runLockedAction(43, "open_chat", s.ports);
    const a = assistant()[0];
    expect(a.producer).toMatchObject({ kind: "deterministic" });
    expect(a.generation).toBeUndefined();
    expect(setAlarm).toHaveBeenCalledTimes(1);
  });

  it("an answer whose orchestrator result carried no producer is written without one, not with an invented one", async () => {
    const record = { prompt: "hi", response: "hello", origin: {
      v: 1 as const, origin: "lockscreen_assist" as const, invocationId: 44, invokedAt: T0, completedAt: T0 + 1,
      capability: "general_questions" as const, lockPolicy: "allow_locked" as const, executedWhileLocked: true,
      alreadyProduced: true as const, producer: { kind: "deterministic" as const } } };
    await writeLockedTurn(record, T0 + 2);
    const a = assistant()[0];
    expect(a).not.toHaveProperty("producer");
    expect(a).not.toHaveProperty("generation");
  });
});
