// Which assistant-overlay turns reach the chat history, and what they carry when they do —
// over the real store, the real persistence code and a real SQLite engine.
//
// The policy: an EXECUTED ACTION is never written without Open chat, whoever chose it. A timer
// the model (or the router behind it) dispatched used to be written automatically, because the
// policy keyed on the outer `kind: "model"`; it now keys on whether the turn ran an action.
// An ordinary model ANSWER is still written at once, now with the run behind it (generation +
// producer + `assist_overlay` origin) instead of bare text stamped at write time.
//
// Open chat writes what already ran — receipt, producer, generation, the times it really ran —
// exactly once, and never runs the action again. A proposal is not an action: nothing is
// recorded for it until it is confirmed, and a cancelled or failed one is never a success.
//
// The countdown half: `resultDeadline` is the deadline the store's own auto-finish timer was
// armed with; the card only displays it.

import type React from "react";
import type renderer from "react-test-renderer";
import type { act, ReactTestInstance, ReactTestRenderer } from "react-test-renderer";
import { expoSqliteOver, tempSqliteFile } from "../../storage/__tests__/real-sqlite";
import type { MessageProducer } from "../../orchestrator/message-producer";
import type { GenerationMetadata } from "../../llm/generation-metadata";
import type { Message } from "../../orchestrator/types";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
let mockN = 0;
jest.mock("uuid", () => ({ v4: () => `id-${++mockN}` }));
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
  canSpeak: () => false, speak: jest.fn(async () => "done"),
  stopSpeaking: jest.fn(),
  setSpeechPowerButtonSilences: jest.fn(),
}));
jest.mock("../chat-store", () => ({
  useChatStore: {
    getState: () => ({ language: "en", ensureModelLoaded: async () => {} }),
  },
}));

/* eslint-disable @typescript-eslint/no-require-imports */
type Store = typeof import("../assist-store");
type Orchestrator = typeof import("../../orchestrator/orchestrator");
type Database = typeof import("../../storage/database");
type Speech = typeof import("../../native/speech");

let file: ReturnType<typeof tempSqliteFile>;
let store: Store["useAssistStore"];
let orch: jest.Mocked<Orchestrator>;
let db: Database;
let speech: jest.Mocked<Speech>;
let present: () => () => void;
let unpresent: () => void = () => {};

// One module graph for the file, rebuilt only to simulate a restart: re-requiring the store's
// graph per test is slow enough to time out under a loaded full-suite run.
function boot() {
  jest.resetModules();
  mockDb = expoSqliteOver(file.raw);
  store = (require("../assist-store") as Store).useAssistStore;
  orch = require("../../orchestrator/orchestrator");
  db = require("../../storage/database");
  speech = require("../../native/speech");
  present = (require("./assist-overlay-fixtures") as typeof import("./assist-overlay-fixtures")).presentResultCards;
}
/* eslint-enable @typescript-eslint/no-require-imports */

const state = () => store.getState();
const flush = () => jest.advanceTimersByTimeAsync(0);
const advance = (ms: number) => jest.advanceTimersByTimeAsync(ms);
const count = (table: "messages" | "conversations") =>
  (file.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

let lastId = 5000;
const nextId = () => ++lastId;

beforeAll(() => {
  file = tempSqliteFile();
  boot();
});

afterAll(() => file.dispose());

beforeEach(async () => {
  // Every test starts from an empty history and the default window.
  await db.getDatabase();
  file.raw.exec("DELETE FROM messages; DELETE FROM conversations; DELETE FROM config WHERE key = 'assist_result_dismiss_seconds';");
  jest.useFakeTimers();
  jest.setSystemTime(1_800_000_000_000);
  select.mockClear();
  orch.processMessage.mockReset();
  orch.processDeterministic.mockReset();
  orch.executeToolCall.mockReset();
  speech.speak.mockReset().mockImplementation(async () => "done");
  unpresent = present();
});

afterEach(() => {
  unpresent();
  state().dismiss();
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
});

// ── Fixtures ────────────────────────────────────────────────────────────────

const GENERATION: GenerationMetadata = {
  v: 1,
  generatedAt: 1_799_999_999_000,
  modelId: "qwen3-4b",
  modelName: "Qwen3 4B",
  backend: "llama_cpp",
  backendLabel: "llama.cpp",
  computeLabel: "CPU",
  artifactLabel: "GGUF Q4_K_M",
  totalMs: 3_210,
  promptTokens: 412,
  generatedTokens: 18,
  decodeTokensPerSecond: 9.4,
};

const modelProducer = (status?: "executed" | "awaiting_confirmation" | "failed"): MessageProducer => ({
  v: 1,
  kind: "local_model",
  router: { invoked: false },
  ...(status ? { action: { tool: "set_timer", status } } : {}),
  visible: status === "awaiting_confirmation" ? "confirmation_card" : status ? "tool_receipt" : "model_prose",
  startedAt: 1_799_999_998_000,
  finishedAt: 1_799_999_999_500,
});

const ROUTER_PRODUCER: MessageProducer = {
  v: 1,
  kind: "router",
  router: { invoked: true, backend: "functiongemma", backendLabel: "FunctionGemma", outcome: "act", proposedTool: "set_timer", admitted: true, durationMs: 140 },
  action: { tool: "set_timer", status: "executed" },
  visible: "tool_receipt",
  startedAt: 1_799_999_998_000,
  finishedAt: 1_799_999_998_140,
};

const DETERMINISTIC_PRODUCER: MessageProducer = {
  v: 1,
  kind: "deterministic",
  layer: "scheduling",
  router: { invoked: false },
  action: { tool: "set_timer", status: "executed" },
  visible: "tool_receipt",
  startedAt: 1_000,
  finishedAt: 1_004,
};

const OK = { success: true, message: "ok" };

/** The parser sets the timer itself. */
const parserTimer = () =>
  orch.processDeterministic.mockResolvedValueOnce({
    response: {
      type: "tool_call", tool: "set_timer", parameters: { seconds: 30 },
      message: "Timer set for 30 seconds.", result: OK, producer: DETERMINISTIC_PRODUCER,
    },
    layer: "scheduling",
  } as never);

/** The parser declines; processMessage returns an action the model (or router) already ran. */
const modelTimer = (opts: { producer?: MessageProducer; generation?: GenerationMetadata | null; success?: boolean } = {}) => {
  orch.processDeterministic.mockResolvedValueOnce(null);
  const success = opts.success ?? true;
  orch.processMessage.mockResolvedValueOnce({
    type: "tool_call", tool: "set_timer", parameters: { seconds: 45 },
    message: success ? "Timer set for 45 seconds." : "Couldn't set the timer.",
    result: success ? OK : { success: false, message: "Action failed", error: "no clock app" },
    ...(opts.generation === null ? {} : { generation: opts.generation ?? GENERATION }),
    producer: opts.producer ?? modelProducer(success ? "executed" : "failed"),
  } as never);
};

/** The parser declines; the model proposes an action that needs the user's yes. */
const modelProposal = () => {
  orch.processDeterministic.mockResolvedValueOnce(null);
  orch.processMessage.mockResolvedValueOnce({
    type: "pending_tool_call", tool: "set_timer", parameters: { seconds: 45 },
    message: "Set a timer for 45 seconds?", generation: GENERATION, producer: modelProducer("awaiting_confirmation"),
  } as never);
};

/** A model proposal that carries LODNARB's lifecycle wording, as the orchestrator now returns it. */
const WORDING = {
  pending: "Set a timer for 45 seconds?",
  completed: "Timer set for 45 seconds",
  failed: "The timer for 45 seconds was not set.",
  cancelled: "Cancelled: no timer was set.",
  successState: "completed" as const,
};
const wordedProposal = () => {
  orch.processDeterministic.mockResolvedValueOnce(null);
  orch.processMessage.mockResolvedValueOnce({
    type: "pending_tool_call", tool: "set_timer", parameters: { seconds: 45 },
    message: WORDING.pending, wording: WORDING, generation: GENERATION, producer: modelProducer("awaiting_confirmation"),
  } as never);
};

/** The parser declines; the model answers in prose. */
const modelAnswer = (content = "It is quarter past four.", extra: object = { generation: GENERATION, producer: modelProducer() }) => {
  orch.processDeterministic.mockResolvedValueOnce(null);
  orch.processMessage.mockResolvedValueOnce({ type: "text", content, ...extra } as never);
};

async function invoke(text: string): Promise<number> {
  const id = nextId();
  await state().handle(text, id, { foreground: true });
  await flush();
  return id;
}

/** Runs the card's whole result window out, as an untouched card would. */
const windowOut = () => advance(10_000);

const select = jest.fn(async () => {});

// The writer keeps the reply strictly after the request, so it always reads back in order; with
// the test clock frozen the two can coincide.
const answerAt = (invokedAt: number, completedAt: number) => Math.max(completedAt, invokedAt + 1);

function renderBubble(message: Message, visibility: "compact" | "detailed"): string {
  // From the module registry `boot()` reset, so ChatBubble and the renderer share one React.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const R = require("react") as typeof React;
  const TR = require("react-test-renderer") as typeof renderer & { act: typeof act };
  const { Text: RText } = require("react-native") as typeof import("react-native");
  const { ChatBubble } = require("../../../components/ChatBubble") as typeof import("../../../components/ChatBubble");
  /* eslint-enable @typescript-eslint/no-require-imports */
  let tree!: ReactTestRenderer;
  TR.act(() => {
    tree = TR.create(R.createElement(ChatBubble, { message, metadataVisibility: visibility }));
  });
  const collect = (c: unknown): string[] =>
    typeof c === "string" ? [c] : Array.isArray(c) ? c.flatMap(collect) : [];
  const text = tree.root.findAllByType(RText).flatMap((t: ReactTestInstance) => collect(t.props.children)).join(" ");
  TR.act(() => tree.unmount());
  return text;
}

// ── Action persistence ──────────────────────────────────────────────────────

describe("executed actions are not written without Open chat", () => {
  it("several deterministic timers create no conversation", async () => {
    for (let i = 0; i < 3; i++) {
      parserTimer();
      await invoke("set a 30 second timer");
      expect(state()).toMatchObject({ phase: "done", failed: false });
      await windowOut();
      expect(state().active).toBe(false);
    }
    expect(count("conversations")).toBe(0);
    expect(count("messages")).toBe(0);
  });

  it("several MODEL-selected timers create no conversation (the defect)", async () => {
    modelTimer();
    modelTimer({ producer: ROUTER_PRODUCER, generation: null });
    modelTimer();
    for (let i = 0; i < 3; i++) {
      await invoke("give me forty-five seconds on the clock");
      expect(state()).toMatchObject({ phase: "done", failed: false });
      expect(state().session).toMatchObject({ kind: "model", complete: true, persistedChatId: null });
      await windowOut();
      expect(state().active).toBe(false);
    }
    expect(orch.processMessage).toHaveBeenCalledTimes(3);
    expect(count("conversations")).toBe(0);
    expect(count("messages")).toBe(0);
  });

  it("a timer the model set and the user then dismissed with Done is not written either", async () => {
    modelTimer();
    await invoke("give me forty-five seconds on the clock");
    state().close();
    await flush();
    expect(count("messages")).toBe(0);
  });
});

describe("Open chat writes a completed model-selected action once, as it ran", () => {
  it("receipt, producer, generation, origin and real times — and no second dispatch", async () => {
    const invokedAt = Date.now();
    modelTimer();
    const id = await invoke("give me forty-five seconds on the clock");
    const completedAt = state().session.evidence!.completedAt;
    await advance(4_000); // part of the window passes before the tap
    const chatId = await state().openChat(select, id);

    expect(chatId).not.toBeNull();
    expect(select).toHaveBeenCalledWith(chatId, {});
    // Nothing ran again: one generation, no dispatch from the store.
    expect(orch.processMessage).toHaveBeenCalledTimes(1);
    expect(orch.executeToolCall).not.toHaveBeenCalled();
    expect(count("conversations")).toBe(1);

    const [user, assistant] = await db.getMessages(chatId!);
    expect(user).toMatchObject({ role: "user", content: "give me forty-five seconds on the clock", createdAt: invokedAt });
    expect(assistant).toMatchObject({ role: "assistant", content: "Timer set for 45 seconds.", createdAt: answerAt(invokedAt, completedAt) });
    expect(JSON.parse(assistant.toolCall!)).toEqual({ tool: "set_timer", parameters: { seconds: 45 } });
    expect(JSON.parse(assistant.toolResult!)).toEqual(OK);
    expect(assistant.generation).toEqual(GENERATION);
    expect(assistant.producer).toEqual(modelProducer("executed"));
    expect(assistant.turnOrigin).toEqual({
      v: 1, origin: "assist_overlay", invocationId: id, invokedAt, completedAt,
      continuedAt: completedAt + 4_000, alreadyProduced: true,
      producer: { kind: "tool", tool: "set_timer", success: true, executedAt: completedAt, parameters: { seconds: 45 } },
    });
  });

  it("a router-handled action keeps the router's record (invoked, backend, admitted)", async () => {
    modelTimer({ producer: ROUTER_PRODUCER, generation: null });
    const id = await invoke("timer forty-five seconds");
    const chatId = await state().openChat(select, id);
    const [, assistant] = await db.getMessages(chatId!);
    expect(assistant.producer).toEqual(ROUTER_PRODUCER);
    // No model generation was reported, so none is stored.
    expect(assistant).not.toHaveProperty("generation");
    expect(renderBubble(assistant, "compact")).toContain("Router · FunctionGemma");
  });

  it("repeated taps — concurrent and after — write one conversation", async () => {
    modelTimer();
    const id = await invoke("give me forty-five seconds on the clock");
    const [a, b] = await Promise.all([state().openChat(select, id), state().openChat(select, id)]);
    const c = await state().openChat(select, id);
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(c).toBeNull(); // the surface is gone: nothing more to open or write
    expect(count("conversations")).toBe(1);
    expect(count("messages")).toBe(2);
  });

  it("the same holds for a deterministic timer", async () => {
    parserTimer();
    const id = await invoke("set a 30 second timer");
    await Promise.all([state().openChat(select, id), state().openChat(select, id)]);
    expect(count("messages")).toBe(2);
    expect(orch.executeToolCall).not.toHaveBeenCalled();
  });
});

describe("only an explicit tap on THIS card is Open chat", () => {
  it("a tap made on an earlier card opens nothing and writes nothing", async () => {
    modelTimer();
    const first = await invoke("give me forty-five seconds on the clock");
    modelTimer();
    const second = await invoke("and another forty-five");
    expect(second).not.toBe(first);
    expect(await state().openChat(select, first)).toBeNull();
    expect(count("messages")).toBe(0);
    expect(state()).toMatchObject({ active: true, sessionId: second, openChatError: null });
  });

  it("a tap after the card was dismissed (Done, Back, the window) opens nothing", async () => {
    for (const end of ["close", "back", "window"] as const) {
      parserTimer();
      const id = await invoke("set a 30 second timer");
      if (end === "window") await windowOut();
      else state()[end]();
      expect(await state().openChat(select, id)).toBeNull();
    }
    expect(count("messages")).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });
});

describe("proposals, confirmations, cancellations and failures stay truthful", () => {
  // D-A2: Open chat on a confirm card invalidates the card's confirmation and carries the
  // proposal into the chat as NOT RUN, armed for a fresh confirmation there.
  it("a pending model proposal is not an action: Open chat carries it unexecuted, for a fresh confirmation", async () => {
    modelProposal();
    const id = await invoke("set a timer for forty-five seconds");
    expect(state().phase).toBe("confirm");
    expect(state().session).toMatchObject({ kind: "model", complete: false, prompt: "set a timer for forty-five seconds" });
    expect(state().session.evidence).toBeUndefined();
    const chatId = await state().openChat(select, id);
    expect(chatId).toBeTruthy();
    expect(orch.executeToolCall).not.toHaveBeenCalled();
    // The card can no longer confirm it.
    expect(state().pending).toBeNull();
    await state().confirm(true);
    expect(orch.executeToolCall).not.toHaveBeenCalled();
    const [user, assistant] = await db.getMessages(chatId!);
    expect(user.content).toBe("set a timer for forty-five seconds");
    expect(JSON.parse(assistant.toolCall!)).toMatchObject({ tool: "set_timer" });
    // No result: it did not run.
    expect(assistant.toolResult ?? null).toBeNull();
    expect(select).toHaveBeenCalledWith(chatId, expect.objectContaining({
      proposal: expect.objectContaining({ messageId: assistant.id, tool: "set_timer", grounding: expect.objectContaining({ source: "model" }) }),
      notice: expect.stringMatching(/Not done yet/),
    }));
  });

  it("a confirmed model proposal is executed once, not auto-written, and Open chat stores its real result", async () => {
    modelProposal();
    orch.executeToolCall.mockResolvedValueOnce({ success: true, message: "Timer set for 45 seconds." });
    const id = await invoke("set a timer for forty-five seconds");
    await state().confirm(true);
    await flush();
    expect(orch.executeToolCall).toHaveBeenCalledTimes(1);
    // Model grounding carried through to the dispatcher unchanged.
    expect(orch.executeToolCall.mock.calls[0][3]).toMatchObject({ source: "model" });
    expect(state()).toMatchObject({ phase: "done", failed: false });
    expect(count("messages")).toBe(0);

    const chatId = await state().openChat(select, id);
    expect(orch.executeToolCall).toHaveBeenCalledTimes(1);
    const [, assistant] = await db.getMessages(chatId!);
    expect(JSON.parse(assistant.toolResult!)).toEqual({ success: true, message: "Timer set for 45 seconds." });
    expect(assistant.generation).toEqual(GENERATION);
    // The proposal's frozen record — not rewritten into "executed" — and the result says the rest.
    expect(assistant.producer!.action).toEqual({ tool: "set_timer", status: "awaiting_confirmation" });
    const detailed = renderBubble(assistant, "detailed");
    // One lifecycle vocabulary (BUGS #123): the frozen state, then what became of it.
    expect(detailed).toContain("Action status awaiting confirmation");
    expect(detailed).toContain("After confirmation completed");
  });

  it("a cancelled proposal is never recorded as executed", async () => {
    modelProposal();
    const id = await invoke("set a timer for forty-five seconds");
    await state().confirm(false);
    await flush();
    expect(orch.executeToolCall).not.toHaveBeenCalled();
    expect(state().active).toBe(false);
    expect(await state().openChat(select, id)).toBeNull();
    expect(count("messages")).toBe(0);
  });

  it("a confirmed proposal that FAILED is not recorded as a success", async () => {
    modelProposal();
    orch.executeToolCall.mockResolvedValueOnce({ success: false, message: "Action failed", error: "no clock app" });
    const id = await invoke("set a timer for forty-five seconds");
    await state().confirm(true);
    await flush();
    expect(state()).toMatchObject({ phase: "done", failed: true });
    expect(state().session.complete).toBe(false);
    expect(state().session.evidence).toBeUndefined();
    // Open chat writes the failure truthfully: the request, the failure as shown, and the
    // attempted action's own failed receipt. Never a success, never a second dispatch.
    const chatId = await state().openChat(select, id);
    expect(chatId).toBeTruthy();
    expect(orch.executeToolCall).toHaveBeenCalledTimes(1);
    const [user, assistant] = await db.getMessages(chatId!);
    expect(user.content).toBe("set a timer for forty-five seconds");
    expect(assistant.content).toBe("Action failed");
    expect(JSON.parse(assistant.toolResult!)).toMatchObject({ success: false, error: "no clock app" });
  });

  // BUGS #123: the card's words follow the action's actual state.
  it("worded proposal: declined says nothing was done; confirmed failure says not set, with its reason", async () => {
    wordedProposal();
    await invoke("set a timer for forty-five seconds");
    expect(state().message).toBe("Set a timer for 45 seconds?");
    // The card leaves right after a decline, so the words it showed are captured as they pass.
    const shown: string[] = [];
    const unsubscribe = store.subscribe((s) => shown.push(s.message));
    await state().confirm(false);
    await flush();
    unsubscribe();
    expect(shown).toContain("Cancelled: no timer was set.");
    expect(shown.some((m) => /Timer set/.test(m))).toBe(false);

    wordedProposal();
    orch.executeToolCall.mockResolvedValueOnce({ success: false, message: "No clock app", error: "x" });
    const id = await invoke("set a timer for forty-five seconds");
    await state().confirm(true);
    await flush();
    expect(state()).toMatchObject({ phase: "done", failed: true, message: "The timer for 45 seconds was not set. No clock app" });
    const chatId = await state().openChat(select, id);
    const [, assistant] = await db.getMessages(chatId!);
    expect(assistant.content).toBe("The timer for 45 seconds was not set. No clock app");
    expect(JSON.parse(assistant.toolCall!).wording).toEqual(WORDING);
  });

  it("worded proposal: completed only after a successful dispatch", async () => {
    wordedProposal();
    orch.executeToolCall.mockResolvedValueOnce({ success: true, message: "ok" });
    await invoke("set a timer for forty-five seconds");
    expect(state().message).not.toMatch(/Timer set/);
    await state().confirm(true);
    await flush();
    expect(state()).toMatchObject({ phase: "done", failed: false, message: "Timer set for 45 seconds" });
  });

  it("worded proposal carried to Open chat keeps its wording for the chat's own confirmation", async () => {
    wordedProposal();
    const id = await invoke("set a timer for forty-five seconds");
    const chatId = await state().openChat(select, id);
    const [, assistant] = await db.getMessages(chatId!);
    expect(assistant.content).toBe("Set a timer for 45 seconds?");
    expect(JSON.parse(assistant.toolCall!)).toMatchObject({ tool: "set_timer", wording: WORDING });
    expect(assistant.toolResult ?? null).toBeNull();
  });

  it("a model-selected action that failed is not auto-written; Open chat writes the failure as it was", async () => {
    modelTimer({ success: false });
    const id = await invoke("give me forty-five seconds on the clock");
    expect(state()).toMatchObject({ phase: "done", failed: true });
    expect(state().session.complete).toBe(false);
    expect(count("messages")).toBe(0);
    const chatId = await state().openChat(select, id);
    const [, assistant] = await db.getMessages(chatId!);
    expect(JSON.parse(assistant.toolResult!)).toMatchObject({ success: false });
    expect(orch.executeToolCall).not.toHaveBeenCalled();
  });
});

// ── Model answers: still auto-written, now with their provenance ────────────

describe("an ordinary model answer is written at once, with the run behind it", () => {
  it("exact generation and producer, real times, an assist_overlay model origin — and it survives a restart", async () => {
    const invokedAt = Date.now();
    modelAnswer();
    const id = await invoke("what's the time in Tokyo, roughly");
    // Written before the window ran out, without any tap.
    expect(count("conversations")).toBe(1);
    const chatId = state().session.persistedChatId!;
    const completedAt = state().session.evidence!.completedAt;
    await windowOut();
    expect(state().active).toBe(false);

    unpresent();
    file.reopen();
    boot();
    unpresent = present();
    const [user, assistant] = await db.getMessages(chatId);
    expect(user).toMatchObject({ content: "what's the time in Tokyo, roughly", createdAt: invokedAt });
    expect(assistant).toMatchObject({ content: "It is quarter past four.", createdAt: answerAt(invokedAt, completedAt) });
    expect(assistant.generation).toEqual(GENERATION);
    expect(assistant.producer).toEqual(modelProducer());
    expect(assistant.toolCall ?? null).toBeNull();
    expect(assistant.turnOrigin).toMatchObject({
      origin: "assist_overlay", invocationId: id, invokedAt, completedAt,
      producer: { kind: "model", modelName: "Qwen3 4B", backendLabel: "llama.cpp" },
    });

    // The reopened conversation draws its debug line from the stored record.
    const compact = renderBubble(assistant, "compact");
    expect(compact).toContain("Qwen3 4B");
    expect(compact).toContain("18 tok");
  });

  it("Open chat on an already-written answer opens it, writing nothing more", async () => {
    modelAnswer();
    const id = await invoke("what's the time in Tokyo, roughly");
    const written = state().session.persistedChatId;
    expect(await state().openChat(select, id)).toBe(written);
    expect(count("conversations")).toBe(1);
    expect(count("messages")).toBe(2);
    expect(orch.processMessage).toHaveBeenCalledTimes(1);
  });

  it("what the runtime did not report stays absent — nothing is invented", async () => {
    // No generation record; a model producer only.
    modelAnswer("Probably Providence.", { producer: modelProducer() });
    await invoke("where was Lovecraft born");
    const [, assistant] = await db.getMessages(state().session.persistedChatId!);
    expect(assistant).not.toHaveProperty("generation");
    expect(assistant.producer).toEqual(modelProducer());
    expect(assistant.turnOrigin!.producer).toEqual({ kind: "model" });
    // A model message with no generation has nothing to summarize, and no line is invented.
    const compact = renderBubble(assistant, "compact");
    expect(compact).not.toMatch(/tok|Local model|0ms/);
  });

  it("a response with no provenance at all is still written, with none fabricated", async () => {
    modelAnswer("Probably Providence.", {});
    await invoke("where was Lovecraft born");
    const [, assistant] = await db.getMessages(state().session.persistedChatId!);
    expect(assistant).not.toHaveProperty("generation");
    expect(assistant).not.toHaveProperty("producer");
    // The session kind says a model was asked, but nothing says one ran: no origin is claimed.
    expect(assistant).not.toHaveProperty("turnOrigin");
  });
});

// ── The countdown's authority ───────────────────────────────────────────────

describe("resultDeadline is the auto-finish timer's own deadline", () => {
  it("is absent during speech, published once speech ends, and agrees with the real dismissal", async () => {
    let endSpeech: (o: "done") => void = () => {};
    speech.speak.mockImplementationOnce(() => new Promise((resolve) => (endSpeech = resolve)));
    parserTimer();
    const id = nextId();
    const turn = state().handle("set a 30 second timer", id, { foreground: true });
    await flush();
    expect(state()).toMatchObject({ phase: "done", resultDeadline: null });
    await advance(3_000);
    expect(state().resultDeadline).toBeNull();
    endSpeech("done");
    await turn;
    await flush();
    const armed = state().resultDeadline!;
    expect(armed).toEqual({ sessionId: id, deadline: Date.now() + 10_000, ms: 10_000, kind: "result" });
    await advance(armed.deadline - Date.now() - 1);
    expect(state().active).toBe(true);
    await advance(1);
    expect(state().active).toBe(false);
    expect(state().resultDeadline).toBeNull();
  });

  it("is not published before the card is drawn", async () => {
    unpresent();
    parserTimer();
    const id = await invoke("set a 30 second timer");
    expect(state().resultDeadline).toBeNull();
    state().resultPresented(id);
    expect(state().resultDeadline).toMatchObject({ sessionId: id, ms: 10_000 });
  });

  it("reflects the configured window", async () => {
    await db.setConfig("assist_result_dismiss_seconds", "30");
    modelAnswer();
    await invoke("what's the time in Tokyo, roughly");
    expect(state().resultDeadline).toMatchObject({ ms: 30_000, deadline: Date.now() + 30_000 });
  });

  it("restarts when a short answer is scrolled", async () => {
    modelAnswer();
    const id = await invoke("what's the time in Tokyo, roughly");
    await advance(6_000);
    state().keepAlive();
    expect(state().resultDeadline).toEqual({ sessionId: id, deadline: Date.now() + 10_000, ms: 10_000, kind: "result" });
    await advance(9_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(state().active).toBe(false);
  });

  it("is cleared by Done, Open chat and a newer invocation", async () => {
    parserTimer();
    await invoke("set a 30 second timer");
    expect(state().resultDeadline).not.toBeNull();
    state().close();
    expect(state().resultDeadline).toBeNull();

    parserTimer();
    const id = await invoke("set a 30 second timer");
    expect(state().resultDeadline).not.toBeNull();
    const opening = state().openChat(select, id);
    expect(state().resultDeadline).toBeNull();
    await opening;

    parserTimer();
    const older = await invoke("set a 30 second timer");
    expect(state().resultDeadline!.sessionId).toBe(older);
    let endSpeech: (o: "done") => void = () => {};
    speech.speak.mockImplementationOnce(() => new Promise((resolve) => (endSpeech = resolve)));
    parserTimer();
    const turn = state().handle("set another one", nextId(), { foreground: true });
    await flush();
    // The newer card is speaking: no deadline at all, and certainly not the older card's.
    expect(state().resultDeadline).toBeNull();
    endSpeech("done");
    await turn;
  });

  // Build 1206: the long answer's 120 s window had no countdown, because it was a separate timer
  // that published no deadline. It is now armed by the same timer, with its own window.
  it("a long answer publishes its own inactivity window (default 120 s), the timer's real deadline", async () => {
    await db.setConfig("assist_long_answer_dismiss_seconds", ""); // unset: the default
    modelAnswer("A long answer. ".repeat(60));
    const id = await invoke("tell me about the hearth");
    expect(state().resultDeadline).toEqual({ sessionId: id, deadline: Date.now() + 120_000, ms: 120_000, kind: "long_answer" });
    await advance(119_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(state().active).toBe(false);
    expect(state().resultDeadline).toBeNull();
  });

  it("a long answer uses the configured long-answer window, not the result window; scrolling restarts it", async () => {
    await db.setConfig("assist_result_dismiss_seconds", "5");
    await db.setConfig("assist_long_answer_dismiss_seconds", "30");
    modelAnswer("A long answer. ".repeat(60));
    const id = await invoke("tell me about the hearth");
    expect(state().resultDeadline).toMatchObject({ sessionId: id, ms: 30_000, kind: "long_answer" });
    await advance(20_000);
    state().keepAlive();
    expect(state().resultDeadline).toEqual({ sessionId: id, deadline: Date.now() + 30_000, ms: 30_000, kind: "long_answer" });
    await advance(29_999);
    expect(state().active).toBe(true);
    await advance(1);
    expect(state().active).toBe(false);
  });

  it("a long answer is not on any timer while it is still being spoken, or before its card is drawn", async () => {
    let endSpeech: (o: "done") => void = () => {};
    speech.speak.mockImplementationOnce(() => new Promise((resolve) => (endSpeech = resolve)));
    modelAnswer("A long answer. ".repeat(60));
    const id = nextId();
    const turn = state().handle("tell me about the hearth", id, { foreground: true });
    await flush();
    expect(state().phase).toBe("answer");
    // Past the whole 120 s window, inside the speech backstop (20 s + 120 ms/char ≈ 128 s for
    // this text): still speaking, so nothing is armed and scrolling arms nothing.
    await advance(125_000);
    state().keepAlive();
    expect(state()).toMatchObject({ active: true, autoFinishPending: false, resultDeadline: null });
    endSpeech("done");
    await turn;
    await flush();
    expect(state().resultDeadline).toMatchObject({ sessionId: id, deadline: Date.now() + state().resultDeadline!.ms, kind: "long_answer" });
  });

  it("a long answer's deadline is cleared by Done and by a newer invocation (stale-timer protection)", async () => {
    modelAnswer("A long answer. ".repeat(60));
    await invoke("tell me about the hearth");
    expect(state().resultDeadline).not.toBeNull();
    state().close();
    expect(state().resultDeadline).toBeNull();

    modelAnswer("A long answer. ".repeat(60));
    const older = await invoke("tell me about the hearth");
    parserTimer();
    const newer = await invoke("set a 30 second timer");
    expect(state().resultDeadline).toMatchObject({ sessionId: newer, kind: "result" });
    expect(newer).not.toBe(older);
  });

  it("is never published for a confirm step or a failure", async () => {
    modelProposal();
    await invoke("set a timer for forty-five seconds");
    expect(state().phase).toBe("confirm");
    expect(state().resultDeadline).toBeNull();

    modelTimer({ success: false });
    await invoke("give me forty-five seconds on the clock");
    expect(state().resultDeadline).toBeNull();
  });
});
