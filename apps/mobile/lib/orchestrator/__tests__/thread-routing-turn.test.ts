// A thread chat turn prepares its OWN requested model under the engine claim.
//
// `ProcessOptions.prepareEngine` is how the conversation's thread routing
// override reaches a turn. These cases hold the orchestrator to the three
// things that make it safe and honest:
//
//   - it runs INSIDE the turn's engine claim, after the deterministic layers
//     (so a timer answered by the parser loads nothing) and before the first
//     generation;
//   - a refusal ends the turn with its own sentence — nothing else answers in
//     the thread model's place — and generates nothing;
//   - the routing it reports reaches the fallback request and the turn's
//     stored metadata, and an assist turn (no preparation) is unchanged.

import { processMessage, type ProcessOptions } from "../orchestrator";
import { generate, isLoaded, stopRequestedBy } from "../../llm/llm-engine";
import { currentEngineOwner, __resetEngineOwnerForTests } from "../../llm/engine-owner";
import type { RunRecord } from "../../llm/run-record";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  stopRequestedBy: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => true),
  estimatePromptTokens: jest.fn(() => 0),
  getContextSize: jest.fn(() => 4096),
}));
jest.mock("../tool-dispatcher", () => ({
  dispatchToolCall: jest.fn(async () => ({ success: true, message: "Done!" })),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({ getKnowledgeForPrompt: jest.fn(async () => null) }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => "true") }));
jest.mock("../session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockIsLoaded = isLoaded as jest.MockedFunction<typeof isLoaded>;
const mockStopRequestedBy = stopRequestedBy as jest.MockedFunction<typeof stopRequestedBy>;

const run: RunRecord = {
  purpose: "foreground",
  at: 1,
  backend: "geniex_llama_cpp",
  backendLabel: "Qualcomm GenieX / llama.cpp",
  computeLabel: "GPU",
  modelName: "Qwen3 4B HiFi",
  modelId: "hifi",
  artifactLabel: "GGUF",
};

beforeEach(() => {
  jest.clearAllMocks();
  __resetEngineOwnerForTests();
  mockIsLoaded.mockReturnValue(true);
  mockStopRequestedBy.mockReturnValue(false);
  mockGenerate.mockResolvedValue({
    run, text: "hello there", content: "", reasoningContent: "", tokensPredicted: 2, tokensEvaluated: 5,
    timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 }, stoppedByLimit: false, stoppedByUser: false,
  });
});

const turn = (prepareEngine: NonNullable<ProcessOptions["prepareEngine"]>) =>
  processMessage("tell me a joke", [], "en", undefined, undefined, new Date(), {
    conversationId: "conv-A",
    messageId: "m-1",
    prepareEngine,
  });

it("runs inside the turn's engine claim, before the generation", async () => {
  const seen: { owner: string | null; generated: number }[] = [];
  const out = await turn(async (owner) => {
    seen.push({ owner: currentEngineOwner()?.turnId ?? null, generated: mockGenerate.mock.calls.length });
    expect(owner.conversationId).toBe("conv-A");
    return { ok: true, requestedBy: "thread-override", threadTargetLabel: "Qwen3 4B HiFi · GPU" };
  });
  expect(seen).toHaveLength(1);
  expect(seen[0].owner).not.toBeNull();
  expect(seen[0].generated).toBe(0);
  expect(out.type).toBe("text");
  // The turn's metadata says which routing it ran under.
  if (out.type === "text") expect(out.generation?.threadRouting).toEqual({ targetLabel: "Qwen3 4B HiFi · GPU" });
});

it("a refusal ends the turn with its sentence and generates NOTHING", async () => {
  const out = await turn(async () => ({
    ok: false,
    error: "This conversation is set to use X, which is unavailable. Nothing was substituted.",
  }));
  expect(out).toEqual({ type: "error", error: expect.stringMatching(/Nothing was substituted/) });
  expect(mockGenerate).not.toHaveBeenCalled();
  // And the claim is released on that path too.
  expect(currentEngineOwner()).toBeNull();
});

it("an empty engine is not refused BEFORE preparation — the thread's model is loaded inside it", async () => {
  let loaded = false;
  mockIsLoaded.mockImplementation(() => loaded);
  const out = await turn(async () => {
    loaded = true; // what a thread target load does
    return { ok: true, requestedBy: "thread-override", threadTargetLabel: "Qwen3 4B HiFi · GPU" };
  });
  expect(out.type).toBe("text");
  expect(mockGenerate).toHaveBeenCalledTimes(1);
});

it("still says 'No model loaded' when preparation leaves nothing resident", async () => {
  mockIsLoaded.mockReturnValue(false);
  const out = await turn(async () => ({ ok: true, requestedBy: "selected", threadTargetLabel: null }));
  expect(out).toEqual({ type: "error", error: "No model loaded" });
  expect(mockGenerate).not.toHaveBeenCalled();
});

it("a deterministic answer prepares nothing — no load for a timer", async () => {
  const prepare = jest.fn();
  await processMessage("set a timer for 30 seconds", [], "en", undefined, undefined, new Date(), {
    conversationId: "conv-A",
    prepareEngine: prepare,
  });
  expect(prepare).not.toHaveBeenCalled();
});

it("a default-routed turn carries no thread routing in its metadata", async () => {
  const out = await turn(async () => ({ ok: true, requestedBy: "selected", threadTargetLabel: null }));
  expect(out.type).toBe("text");
  if (out.type === "text") expect(out.generation?.threadRouting).toBeUndefined();
});

// ── M2: a Stop during the in-turn load is honoured before generation ───────
//
// The engine clears its stop flag at the start of every `generate`, so a Stop
// that landed while the model was loading would otherwise be forgotten by the
// very call it was meant to prevent.

describe("Stop pressed while the turn's model is loading", () => {
  /** A stand-in for the engine's stop record: who was stopped, and why. */
  let stopped: { turnId: string; cause: "user" | "recovery" } | null = null;
  beforeEach(() => {
    stopped = null;
    mockStopRequestedBy.mockImplementation(
      (claim) => stopped !== null && stopped.turnId === claim.turnId && stopped.cause === "user",
    );
  });

  it("holds the load, takes the Stop, releases the load — and never starts a generation", async () => {
    let releaseLoad!: () => void;
    const loadHeld = new Promise<void>((r) => (releaseLoad = r));
    let loading = false;
    let loaded = false;
    mockIsLoaded.mockImplementation(() => loaded);

    const pending = turn(async () => {
      loading = true;
      await loadHeld; // the multi-gigabyte load, in flight
      loaded = true;
      return { ok: true, requestedBy: "selected", threadTargetLabel: null };
    });
    // Let the turn reach the held load.
    for (let i = 0; i < 20 && !loading; i++) await Promise.resolve();
    expect(loading).toBe(true);
    const owner = currentEngineOwner()!;
    expect(owner.conversationId).toBe("conv-A");
    // The user presses Stop on THIS turn while the load is still running.
    stopped = { turnId: owner.turnId, cause: "user" };
    releaseLoad();

    const out = await pending;
    expect(out).toEqual({
      type: "error",
      error: "Stopped while the model was loading. Nothing was generated.",
    });
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(currentEngineOwner()).toBeNull();
  });

  it("a Stop aimed at another turn, or a recovery cancellation, does not cancel this one", async () => {
    const otherTurn = await turn(async () => {
      stopped = { turnId: "someone-else", cause: "user" };
      return { ok: true, requestedBy: "selected", threadTargetLabel: null };
    });
    expect(otherTurn.type).toBe("text");
    const recovery = await turn(async (owner) => {
      stopped = { turnId: owner.turnId, cause: "recovery" };
      return { ok: true, requestedBy: "selected", threadTargetLabel: null };
    });
    expect(recovery.type).toBe("text");
    expect(mockGenerate).toHaveBeenCalledTimes(2);
  });
});
