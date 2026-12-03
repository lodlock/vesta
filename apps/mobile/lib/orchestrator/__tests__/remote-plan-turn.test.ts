// A ChatGPT-plan thread's turn branches to the remote lane BEFORE anything local:
//
//   - LODNARB's deterministic layers still answer first (a timer needs no model, local or remote);
//   - after them, the remote runner is called and its response is the turn's response;
//   - the local engine claim is never acquired, `prepareEngine` never runs, nothing is generated
//     or loaded locally, the router lane is never consulted, memories and knowledge are never
//     read, and no memory extraction is queued.

import { processMessage, type ProcessOptions } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import { acquireEngine, currentEngineOwner, __resetEngineOwnerForTests } from "../../llm/engine-owner";
import { getMemoriesForPrompt, queueMemoryExtraction } from "../memory-manager";
import { getKnowledgeForPrompt } from "../knowledge-manager";
import { routerHostPresent } from "../../router/route";
import type { Message, OrchestratorResponse } from "../types";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  stopRequestedBy: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => false),
  estimatePromptTokens: jest.fn(() => 0),
  getContextSize: jest.fn(() => 4096),
}));
jest.mock("../../llm/engine-owner", () => {
  const actual = jest.requireActual("../../llm/engine-owner");
  return { ...actual, acquireEngine: jest.fn(actual.acquireEngine) };
});
jest.mock("../tool-dispatcher", () => ({
  dispatchToolCall: jest.fn(async () => ({ success: true, message: "Done!" })),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => "user likes tea"),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => true),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({ getKnowledgeForPrompt: jest.fn(async () => "secret notes") }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => "true") }));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../router/route", () => ({
  routerHostPresent: jest.fn(() => true),
  routeRequest: jest.fn(async () => ({ outcome: "chat", call: null, reason: null, diagnostics: { backend: "test" } })),
}));

const history: Message[] = [
  { id: "u0", conversationId: "conv-P", role: "user", content: "hi", createdAt: 1 },
  { id: "a0", conversationId: "conv-P", role: "assistant", content: "hello", createdAt: 2 },
];

beforeEach(() => {
  jest.clearAllMocks();
  __resetEngineOwnerForTests();
});

function planTurn(text: string, remote: NonNullable<ProcessOptions["remotePlan"]>, onToken?: (t: string) => void) {
  const prepareEngine = jest.fn(async () => ({ ok: true as const, requestedBy: "selected" as const, threadTargetLabel: null }));
  const out = processMessage(text, history, "en", onToken, undefined, new Date(2026, 9, 30, 12), {
    conversationId: "conv-P",
    messageId: "u1",
    prepareEngine,
    remotePlan: remote,
  });
  return { out, prepareEngine };
}

it("calls the remote runner with the user's text and history; its response is the turn's", async () => {
  const answer: OrchestratorResponse = { type: "text", content: "remote answer" };
  const remote = jest.fn(async (t: { userText: string; history: Message[]; onToken?: (x: string) => void }) => {
    t.onToken?.("remote ");
    t.onToken?.("answer");
    return answer;
  });
  const tokens: string[] = [];
  const { out, prepareEngine } = planTurn("tell me a joke", remote, (t) => tokens.push(t));
  // The runner's own response, plus the producer record processMessage attaches to every
  // answer: a remote model, with the router never consulted (the remote branch precedes it).
  const r = await out;
  expect(r).toMatchObject(answer);
  expect(r.type !== "error" && r.producer).toMatchObject({
    kind: "remote_model",
    router: { invoked: false },
    visible: "model_prose",
  });
  expect(remote).toHaveBeenCalledWith(expect.objectContaining({ userText: "tell me a joke", history }));
  expect(tokens).toEqual(["remote ", "answer"]);

  // Nothing local.
  expect(prepareEngine).not.toHaveBeenCalled();
  expect(acquireEngine).not.toHaveBeenCalled();
  expect(currentEngineOwner()).toBeNull();
  expect(generate).not.toHaveBeenCalled();
  expect(routerHostPresent).not.toHaveBeenCalled();
  expect(getMemoriesForPrompt).not.toHaveBeenCalled();
  expect(getKnowledgeForPrompt).not.toHaveBeenCalled();
  expect(queueMemoryExtraction).not.toHaveBeenCalled();
});

it("a deterministic answer still comes first: no remote request for a timer", async () => {
  const remote = jest.fn(async () => ({ type: "text" as const, content: "should not run" }));
  const { out } = planTurn("set a timer for 5 minutes", remote);
  const r = await out;
  expect(remote).not.toHaveBeenCalled();
  expect(r.type).not.toBe("error");
  expect(generate).not.toHaveBeenCalled();
});

it("the remote branch does not hold the engine: another surface can still acquire it mid-turn", async () => {
  let acquiredDuring = false;
  const remote = jest.fn(async () => {
    const a = (jest.requireActual("../../llm/engine-owner") as typeof import("../../llm/engine-owner")).acquireEngine({ surface: "background" });
    acquiredDuring = a.acquired;
    return { type: "text" as const, content: "ok" };
  });
  await planTurn("hello", remote).out;
  expect(acquiredDuring).toBe(true);
});

it("a local thread (no remotePlan) still takes the engine claim and prepares its local model", async () => {
  // Stopped at preparation on purpose; the local generation path has its own suites.
  const prepareEngine = jest.fn(async () => ({ ok: false as const, error: "refused for the test" }));
  const r = await processMessage("tell me a joke", history, "en", undefined, undefined, new Date(), {
    conversationId: "conv-L",
    messageId: "u9",
    prepareEngine,
  });
  expect(acquireEngine).toHaveBeenCalledTimes(1);
  expect(prepareEngine).toHaveBeenCalledTimes(1);
  expect(r).toMatchObject({ type: "error", error: "refused for the test" });
});
