// The GenieX llama.cpp lane's session discipline, which it did not have.
//
// This lane drives the SAME native `LlmWrapper` as QAIRT, whose chat template
// renders only the tail of the message array on any turn after the first. It
// read no `conversationId` and defined no `resetSession`, so nothing ever
// rewound that wrapper on this lane: not the per-generation check (there was
// none) and not `resetConversationSession()` at the session boundary, whose
// `backend.resetSession?.()` was an optional call on an undefined method.
//
// The consequence, observed on device: after a one-hop fallback moved the live
// session onto this lane, a background memory-extraction pass stayed in the KV
// and the model answered unrelated follow-ups with the extraction prompt's JSON
// array — the same object, repeatedly.
//
// What is asserted here is the lane's own behaviour: it asks the shared scope,
// it calls the native reset when the answer says to, it defines `resetSession`
// at all, and it still reuses the session within one conversation.

const mockLoadLlamaCpp = jest.fn(async (_input?: { computeUnit?: string }) => ({
  version: "0.4.0",
  computeUnit: "hybrid",
  runtimeId: "llama_cpp",
  manifestRuntimeId: "llama_cpp",
  soc: "SM8850",
  contextSize: 4096,
  deviceSelection: { lines: [], sawHtpDevice: true, scopedToThisLoad: true },
}));

const okResult = {
  text: "Providence.",
  generatedTokens: 3,
  promptTokens: 42,
  decodeSpeed: 21.5,
  prefillSpeed: 410,
  ttftMs: 260,
  stopReason: "eos",
  canceled: false,
};

const mockGenerate = jest.fn(async (..._a: unknown[]) => okResult);
const mockUnload = jest.fn(async () =>
  (require("../../__tests__/teardown-fixtures") as typeof import("../../__tests__/teardown-fixtures")).releasedTeardown());
const mockReset = jest.fn(async () => {});

jest.mock("../../../storage/compute-evidence-store", () => ({
  saveComputeEvidence: jest.fn(),
}));

jest.mock("../../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuLoadLlamaCpp: (...args: unknown[]) =>
    mockLoadLlamaCpp(...(args as [{ computeUnit?: string }])),
  npuGenerate: (...args: unknown[]) => mockGenerate(...(args as [])),
  npuUnload: () => mockUnload(),
  npuResetSession: () => mockReset(),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

import { GenieXLlamaCppBackend } from "../geniex-llamacpp-backend";
import { QualcommNpuBackend } from "../qnn-backend";
import { backendModelRef } from "../registry";
import { clearLastRun } from "../../run-record";
import {
  genieXScopeSnapshot,
  __resetGenieXScopeForTests,
} from "../geniex-session-scope";
import type { BackendMessage } from "../types";

const owned = () =>
  backendModelRef({
    filePath: "/files/geniex/models/local/gemma/gemma-4-E2B-it-q4_0.gguf",
    artifact: "gguf",
    backend: "geniex_llama_cpp",
    contextSize: 4096,
    displayName: "gemma-4-E2B-it-q4_0",
    quant: "Q4_0",
    runtimeModelName: "local/gemma-4-e2b-it-q4_0",
  });

const chat = (tag = "a"): BackendMessage[] => [
  { role: "system", content: "You are LODNARB." },
  { role: "user", content: `hello ${tag}` },
];

/** The standalone prompt memory extraction sends, with no conversation owner. */
const extractionPrompt = (): BackendMessage[] => [
  { role: "user", content: 'Reply with ONLY a valid JSON array. … If there are no new facts, reply []' },
];

async function loaded() {
  const backend = new GenieXLlamaCppBackend();
  await backend.load(owned());
  mockReset.mockClear();
  mockGenerate.mockClear();
  return backend;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockImplementation(async () => okResult);
  clearLastRun();
  __resetGenieXScopeForTests();
});

describe("the method whose absence was the defect", () => {
  it("defines resetSession, so the session boundary's reset is not a no-op", async () => {
    const backend = await loaded();
    // `resetConversationSession()` calls `backend.resetSession?.()`. Optional
    // chaining on an undefined method resolved silently, which is how the
    // boundary reported a reset it had never performed.
    expect(typeof backend.resetSession).toBe("function");

    await backend.resetSession!();
    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(genieXScopeSnapshot()).toMatchObject({ lane: null, conversationId: undefined });
  });
});

describe("per-generation session ownership", () => {
  it("does not reset between turns of the same conversation", async () => {
    const backend = await loaded();

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    // The incremental path is the point: resetting every turn would trade the
    // observed bug for a full re-prefill on every message.
    expect(mockReset).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(genieXScopeSnapshot()).toMatchObject({
      lane: "geniex_llama_cpp",
      conversationId: "c1",
      turnsHeld: 2,
    });
  });

  it("resets when a generation arrives for a different conversation", async () => {
    const backend = await loaded();

    await backend.generate(chat("a"), { purpose: "foreground", conversationId: "c1" });
    await backend.generate(chat("b"), { purpose: "foreground", conversationId: "c2" });

    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  it("resets for the background extraction pass, and again for the chat after it", async () => {
    // THE sequence. Without the second reset the extraction prompt is still in
    // the KV when the user's next ordinary message is appended to it.
    const backend = await loaded();

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    expect(mockReset).not.toHaveBeenCalled();

    await backend.generate(extractionPrompt(), {
      purpose: "extraction",
      conversationId: null,
    });
    expect(mockReset).toHaveBeenCalledTimes(1);

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    expect(mockReset).toHaveBeenCalledTimes(2);
  });

  it("does not reset again for a second unrelated follow-up in the same chat", async () => {
    // The two messages the device report names. Once the session is back on the
    // conversation, further turns are ordinary appends.
    const backend = await loaded();
    await backend.generate(extractionPrompt(), { purpose: "extraction", conversationId: null });
    mockReset.mockClear();

    await backend.generate(chat("follow-up"), { purpose: "foreground", conversationId: "c1" });
    await backend.generate(chat("how's it going"), { purpose: "foreground", conversationId: "c1" });

    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(mockGenerate).toHaveBeenCalledTimes(3);
  });

  it("resets when the other lane held the session — the fallback handoff", async () => {
    // One native wrapper, two lanes. A fallback swaps which lane generates
    // inside one conversation, so no conversation check can catch it.
    const qairt = new QualcommNpuBackend("SM8850");
    // The QAIRT lane records the scope through the same module; driving it via
    // the scope directly keeps this test about the llama.cpp lane's reaction.
    const { noteGenieXScopeTurn } = require("../geniex-session-scope") as typeof import("../geniex-session-scope");
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    expect(qairt).toBeDefined();

    const backend = new GenieXLlamaCppBackend();
    await backend.load(owned());
    // The load itself clears the scope: a new native session holds nothing.
    expect(genieXScopeSnapshot()).toMatchObject({ lane: null });

    // So re-establish the other lane's ownership to isolate the handoff rule.
    noteGenieXScopeTurn("qualcomm_npu", "c1");
    mockReset.mockClear();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(genieXScopeSnapshot()).toMatchObject({ lane: "geniex_llama_cpp" });
  });
});

describe("a session that may hold tokens nothing accounts for", () => {
  it("marks the scope dirty after a cancelled generation and resets on the next turn", async () => {
    const backend = await loaded();
    mockGenerate.mockImplementationOnce(async () => ({ ...okResult, canceled: true }));

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    expect(genieXScopeSnapshot().dirty).toBe(true);

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  it("marks the scope dirty when a generation throws", async () => {
    const backend = await loaded();
    mockGenerate.mockImplementationOnce(async () => {
      throw new Error("LLM generate failed");
    });

    await expect(
      backend.generate(chat(), { purpose: "foreground", conversationId: "c1" }),
    ).rejects.toThrow(/generate failed/);
    expect(genieXScopeSnapshot().dirty).toBe(true);
  });

  it("leaves an owner behind when a generation throws, not an empty scope", async () => {
    // An empty scope would read as "first turn" to the next generation, which
    // would then skip the reset the failure made necessary.
    const backend = await loaded();
    mockGenerate.mockImplementationOnce(async () => {
      throw new Error("LLM generate failed");
    });
    await expect(
      backend.generate(chat(), { purpose: "foreground", conversationId: "c1" }),
    ).rejects.toThrow();

    expect(genieXScopeSnapshot()).toMatchObject({
      lane: "geniex_llama_cpp",
      conversationId: "c1",
    });
  });
});

describe("load and unload", () => {
  it("clears the scope on load: a new native session holds nothing", async () => {
    const { noteGenieXScopeTurn } = require("../geniex-session-scope") as typeof import("../geniex-session-scope");
    noteGenieXScopeTurn("qualcomm_npu", "c1");

    const backend = new GenieXLlamaCppBackend();
    await backend.load(owned());

    expect(genieXScopeSnapshot()).toMatchObject({ lane: null, turnsHeld: 0 });
  });

  it("clears the scope on a CONFIRMED release only", async () => {
    const backend = await loaded();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    expect(genieXScopeSnapshot().lane).toBe("geniex_llama_cpp");

    await backend.unload();
    expect(genieXScopeSnapshot()).toMatchObject({ lane: null });
  });

  it("keeps the scope when a teardown did not confirm release", async () => {
    // A session that did not let go may still hold tokens; claiming an empty
    // scope there would let the next generation skip the reset it needs.
    const backend = await loaded();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    mockUnload.mockImplementationOnce(async () => ({
      attempted: true,
      proof: "none" as const,
      ownershipEmpty: false,
      steps: [],
      errorCode: "NPU_UNLOAD_FAILED",
      errorMessage: "the runtime still reports ownership",
      details: {},
    }));

    await backend.unload();
    expect(genieXScopeSnapshot().lane).toBe("geniex_llama_cpp");
  });
});
