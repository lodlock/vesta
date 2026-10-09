// Generation metadata is app-side only. It must never reach the model.
//
// The risk is not theoretical: the obvious way to show "Qwen3 4B · CPU · 49.4s"
// under a reply is to append it to the reply's text, and then it is in
// `Message.content`, and then the next turn replays it into the prompt as
// something the assistant said. It would cost context on every turn, teach the
// model that its own answers come with a metrics footer, and — because the
// history replay must be byte-identical for the KV cache to be reused — a
// timing string that differs per turn would also destroy the append
// invariant.
//
// So the guarantee is structural. `Message.generation` is a sibling of
// `content`; the only path from a Message to a prompt is the history replay in
// `processMessage`, which reads role, content, toolCall and toolResult; and the
// type at the engine boundary (`CompletionMessage`) has exactly `role` and
// `content`. These tests hold the orchestrator to that by capturing the literal
// message array handed to `generate` and comparing a history WITH metadata
// against the identical history WITHOUT it.
//
// The second half of the file covers the source-of-truth rule: a turn's
// metadata comes from the record its own generation returned, so it describes
// the generation the user is reading and is unaffected by anything that runs
// afterwards.

import { processMessage } from "../orchestrator";
import { generate } from "../../llm/llm-engine";
import type { CompletionMessage } from "../../llm/llm-engine";
import type { Message } from "../types";
import { generationMetadataFromRun } from "../../llm/generation-metadata";
import type { RunRecord } from "../../llm/run-record";
import { queueMemoryExtraction } from "../memory-manager";
import { dispatchToolCall } from "../tool-dispatcher";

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
  estimatePromptTokens: jest.fn(() => 0),
  getContextSize: jest.fn(() => 4096),
}));
jest.mock("../tool-dispatcher", () => ({
  dispatchToolCall: jest.fn(async () => ({ success: true, message: "Done!" })),
}));
jest.mock("../memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(async () => {}),
  shouldExtractMemory: jest.fn(() => true),
  cancelExtraction: jest.fn(),
}));
jest.mock("../knowledge-manager", () => ({
  getKnowledgeForPrompt: jest.fn(async () => null),
}));
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async () => "true"),
}));
jest.mock("../session-warmer", () => ({
  schedulePrefixPersist: jest.fn(),
}));

const mockGenerate = generate as jest.MockedFunction<typeof generate>;
const mockQueue = queueMemoryExtraction as jest.MockedFunction<
  typeof queueMemoryExtraction
>;
const mockDispatch = dispatchToolCall as jest.MockedFunction<typeof dispatchToolCall>;

const cpuRun: RunRecord = {
  purpose: "foreground",
  at: 1_700_000_000_000,
  backend: "llama_cpp",
  backendLabel: "llama.cpp",
  computeLabel: "CPU",
  modelName: "Qwen3 4B Instruct (2507)",
  modelId: "row-qwen",
  artifactLabel: "GGUF Q4_K_M",
  promptTokens: 1629,
  generatedTokens: 25,
  decodeTokensPerSecond: 9.2,
  totalMs: 49_400,
  stopReason: "eos",
};

const npuRun: RunRecord = {
  purpose: "foreground",
  at: 1_700_000_500_000,
  backend: "qualcomm_npu",
  backendLabel: "Qualcomm GenieX / QAIRT",
  computeLabel: "Hexagon HTP / NPU",
  modelName: "Gemma 3n E4B it",
  modelId: "row-gemma",
  artifactLabel: "w4a16 context bundle",
  ttftMs: 180,
  generatedTokens: 18,
  decodeTokensPerSecond: 13.9,
  totalMs: 3800,
};

function completion(text: string, run?: RunRecord) {
  return {
    run,
    text,
    content: "",
    reasoningContent: "",
    tokensPredicted: 10,
    tokensEvaluated: 100,
    timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 },
    stoppedByLimit: false,
    stoppedByUser: false,
  };
}

const T0 = new Date("2026-03-04T09:00:00Z").getTime();

function history(withMetadata: boolean): Message[] {
  const assistant: Message = {
    id: "a1",
    conversationId: "c1",
    role: "assistant",
    content: "Providence is the capital of Rhode Island.",
    createdAt: T0 + 1000,
  };
  return [
    {
      id: "u1",
      conversationId: "c1",
      role: "user",
      content: "What is the capital of Rhode Island?",
      createdAt: T0,
    },
    withMetadata
      ? { ...assistant, generation: generationMetadataFromRun(cpuRun) }
      : assistant,
  ];
}

/** The literal message array the last `generate` call was handed. */
function lastPrompt(): CompletionMessage[] {
  return mockGenerate.mock.calls[mockGenerate.mock.calls.length - 1][0];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockResolvedValue(completion("Sure.", cpuRun));
  mockDispatch.mockResolvedValue({ success: true, message: "Done!" });
});

describe("metadata never enters the prompt", () => {
  it("a history WITH metadata produces byte-identical messages to one without", async () => {
    const sentAt = new Date(T0 + 60_000);

    await processMessage("And Vermont?", history(false), "en", undefined, undefined, sentAt, {
      conversationId: "c1",
      messageId: "u2",
    });
    const without = lastPrompt();

    jest.clearAllMocks();
    mockGenerate.mockResolvedValue(completion("Sure.", cpuRun));

    await processMessage("And Vermont?", history(true), "en", undefined, undefined, sentAt, {
      conversationId: "c1",
      messageId: "u2",
    });
    const withMeta = lastPrompt();

    // Not "equivalent" — identical, because the KV cache compares tokens.
    expect(withMeta).toEqual(without);
    expect(JSON.stringify(withMeta)).toBe(JSON.stringify(without));
  });

  it("no message sent to the model carries anything but role and content", async () => {
    await processMessage("And Vermont?", history(true), "en", undefined, undefined, new Date(T0 + 60_000), {
      conversationId: "c1",
      messageId: "u2",
    });

    for (const message of lastPrompt()) {
      expect(Object.keys(message).sort()).toEqual(["content", "role"]);
    }
  });

  it("no backend label, model name or timing string appears anywhere in the prompt", async () => {
    await processMessage("And Vermont?", history(true), "en", undefined, undefined, new Date(T0 + 60_000), {
      conversationId: "c1",
      messageId: "u2",
    });

    const text = lastPrompt().map((m) => m.content).join("\n");
    for (const leak of [
      "llama.cpp",
      "Qwen3 4B Instruct",
      "row-qwen",
      "tok/s",
      "49.4s",
      "49400",
      "GGUF Q4_K_M",
      "decodeTokensPerSecond",
      "generatedAt",
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it("survives a history whose turns ran on three different runtimes", async () => {
    // The mixed conversation the feature exists for. Each assistant turn
    // carries different metadata; the prompt must not notice.
    const mixed: Message[] = [
      { id: "u1", conversationId: "c1", role: "user", content: "one", createdAt: T0 },
      {
        id: "a1",
        conversationId: "c1",
        role: "assistant",
        content: "first",
        createdAt: T0 + 1,
        generation: generationMetadataFromRun(cpuRun),
      },
      { id: "u2", conversationId: "c1", role: "user", content: "two", createdAt: T0 + 2 },
      {
        id: "a2",
        conversationId: "c1",
        role: "assistant",
        content: "second",
        createdAt: T0 + 3,
        generation: generationMetadataFromRun(npuRun),
      },
    ];
    const plain = mixed.map(({ generation, ...rest }) => rest);

    await processMessage("three", mixed, "en", undefined, undefined, new Date(T0 + 4), {
      conversationId: "c1",
      messageId: "u3",
    });
    const withMeta = lastPrompt();

    jest.clearAllMocks();
    mockGenerate.mockResolvedValue(completion("Sure.", cpuRun));
    await processMessage("three", plain, "en", undefined, undefined, new Date(T0 + 4), {
      conversationId: "c1",
      messageId: "u3",
    });

    expect(withMeta).toEqual(lastPrompt());
  });

  it("memory extraction is queued from the user's own text, never from metadata", async () => {
    await processMessage("I love capybaras", history(true), "en", undefined, undefined, new Date(T0 + 60_000), {
      conversationId: "c1",
      messageId: "u2",
    });

    expect(mockQueue).toHaveBeenCalledTimes(1);
    const queued = mockQueue.mock.calls[0][0];
    expect(queued.userText).toBe("I love capybaras");
    // The queue row is (conversationId, messageId, userText, lang) and nothing
    // else — there is no field a metrics record could ride in on, and the
    // extraction prompt is built from `userText` alone.
    expect(Object.keys(queued).sort()).toEqual([
      "conversationId",
      "lang",
      "messageId",
      "userText",
    ]);
    expect(JSON.stringify(queued)).not.toContain("llama.cpp");
  });
});

describe("a turn is described by its OWN generation", () => {
  it("attaches the record that generation returned", async () => {
    mockGenerate.mockResolvedValue(completion("Sure.", npuRun));

    const response = await processMessage("hi", [], "en", undefined, undefined, new Date(T0), {
      conversationId: "c1",
      messageId: "u1",
    });

    expect(response.type).toBe("text");
    const meta = (response as { generation?: { backend: string; modelName?: string } })
      .generation;
    expect(meta?.backend).toBe("qualcomm_npu");
    expect(meta?.modelName).toBe("Gemma 3n E4B it");
  });

  it("two turns in a row each keep their own record", async () => {
    mockGenerate.mockResolvedValueOnce(completion("first", cpuRun));
    const first = await processMessage("one", [], "en", undefined, undefined, new Date(T0), {
      conversationId: "c1",
      messageId: "u1",
    });

    mockGenerate.mockResolvedValueOnce(completion("second", npuRun));
    const second = await processMessage("two", [], "en", undefined, undefined, new Date(T0 + 1), {
      conversationId: "c1",
      messageId: "u2",
    });

    type WithMeta = { generation?: { backend: string } };
    expect((first as WithMeta).generation?.backend).toBe("llama_cpp");
    expect((second as WithMeta).generation?.backend).toBe("qualcomm_npu");
  });

  it("a deterministic answer carries no metadata, because no model ran", async () => {
    // A timer is resolved by the parser; `generate` is never called.
    const response = await processMessage(
      "set a timer for 5 minutes",
      [],
      "en",
      undefined,
      undefined,
      new Date(T0),
      { conversationId: "c1", messageId: "u1" },
    );

    expect(mockGenerate).not.toHaveBeenCalled();
    expect((response as { generation?: unknown }).generation).toBeUndefined();
  });

  it("a failed generation yields an error response with no metadata to persist", async () => {
    mockGenerate.mockRejectedValue(new Error("input prompt too long"));

    const response = await processMessage("hi", [], "en", undefined, undefined, new Date(T0), {
      conversationId: "c1",
      messageId: "u1",
    });

    expect(response.type).toBe("error");
    expect((response as { generation?: unknown }).generation).toBeUndefined();
  });

  it("a stopped turn keeps the real, measured numbers of the run that was stopped", async () => {
    // Cancel is not failure: the runtime produced tokens and reported on them,
    // and the partial reply IS persisted. Its metadata describes that run —
    // including the stop reason, when the runtime named one.
    const stopped: RunRecord = { ...cpuRun, stopReason: "cancelled", generatedTokens: 4 };
    mockGenerate.mockResolvedValue({
      ...completion("Provide", stopped),
      stoppedByUser: true,
    });

    const response = await processMessage("hi", [], "en", undefined, undefined, new Date(T0), {
      conversationId: "c1",
      messageId: "u1",
    });

    const meta = (response as { generation?: { stopReason?: string; generatedTokens?: number } })
      .generation;
    expect(meta?.stopReason).toBe("cancelled");
    expect(meta?.generatedTokens).toBe(4);
  });

  it("a two-generation turn is described by the pass the user actually reads", async () => {
    // The malformed-JSON retry: the first pass emits broken tool JSON nobody
    // sees, the retry produces the prose. Describing the turn by the first
    // pass would report a generation that was discarded.
    const firstPass: RunRecord = { ...cpuRun, generatedTokens: 3, modelName: "first pass" };
    const retryPass: RunRecord = { ...npuRun, generatedTokens: 40, modelName: "retry pass" };
    mockGenerate
      .mockResolvedValueOnce(completion('{"tool": "set_alarm", "parameters":', firstPass))
      .mockResolvedValueOnce(completion("I could not set that alarm.", retryPass));

    const response = await processMessage(
      "what should I do about the roof",
      [],
      "en",
      undefined,
      undefined,
      new Date(T0),
      { conversationId: "c1", messageId: "u1" },
    );

    expect(mockGenerate).toHaveBeenCalledTimes(2);
    const meta = (response as { generation?: { modelName?: string; generations?: number } })
      .generation;
    expect(meta?.modelName).toBe("retry pass");
    // And it says so, because the total time here is not the turn's total.
    expect(meta?.generations).toBe(2);
  });
});
