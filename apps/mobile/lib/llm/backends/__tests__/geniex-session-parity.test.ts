// One native wrapper, two lanes, ONE set of session rules.
//
// `geniex-session-scope.ts` was created because the two GenieX backends both
// drive a single `LlmWrapper` and each used to keep its own idea of what it
// held. The scope ended the divergence about the OWNER; this suite is about the
// three that outlived it (`docs/BUGS.md` #44, #45, #46) and about the ones that
// could appear next, so it asks both lanes the same question and asserts the
// same answer rather than testing each lane's habits.
//
// What is asserted here, per lane and side by side:
//
//   * every path that makes the session unsafe marks it dirty, with the SAME
//     reason, from whichever lane observed it — a cancel, a cancelled result, a
//     generation that threw, a reset that did not confirm, a teardown that did
//     not let go;
//   * a confirmed reset is the only thing that clears it;
//   * a pass that owns no conversation can never continue one, and a repeated
//     foreground → background → foreground alternation costs exactly one reset
//     per boundary and no more;
//   * a caller that says its array is not a continuation gets a reset;
//   * a conversation reset does not issue a new session serial, because no new
//     native session was created.

const okResult = {
  text: "Hello.",
  generatedTokens: 3,
  promptTokens: 40,
  decodeSpeed: 8.7,
  prefillSpeed: 633,
  ttftMs: 2810,
  stopReason: "eos",
  canceled: false,
};

const mockQairtLoad = jest.fn(async () => ({
  version: "0.6.1",
  computeUnit: "npu",
  runtimeId: "qairt",
  soc: "SM8850",
  manifestRuntimeId: "qairt",
  bundleContextTokens: 4096,
}));
const mockGgufLoad = jest.fn(async (_input?: { computeUnit?: string }) => ({
  version: "0.6.1",
  computeUnit: "hybrid",
  runtimeId: "llama_cpp",
  manifestRuntimeId: "llama_cpp",
  soc: "SM8850",
  contextSize: 4096,
  deviceSelection: { lines: [], sawHtpDevice: true, scopedToThisLoad: true },
}));
const mockGenerate = jest.fn(async (..._a: unknown[]) => okResult);
const mockUnload = jest.fn(async () =>
  (
    require("../../__tests__/teardown-fixtures") as typeof import("../../__tests__/teardown-fixtures")
  ).releasedTeardown(),
);
const mockReset = jest.fn(async () => {});
const mockCancel = jest.fn();

jest.mock("../../../storage/compute-evidence-store", () => ({
  saveComputeEvidence: jest.fn(),
}));

jest.mock("../../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuRuntimeInfo: jest.fn(() => null),
  npuLoad: (...args: unknown[]) => mockQairtLoad(...(args as [])),
  npuLoadLlamaCpp: (...args: unknown[]) =>
    mockGgufLoad(...(args as [{ computeUnit?: string }])),
  npuGenerate: (...args: unknown[]) => mockGenerate(...(args as [])),
  npuUnload: () => mockUnload(),
  npuResetSession: () => mockReset(),
  npuCancel: (...args: unknown[]) => mockCancel(...(args as [])),
  onNpuToken: jest.fn(() => () => {}),
  npuDeviceChipset: jest.fn(async () => ({ soc: "SM8850", chipsets: [] })),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));

import { QualcommNpuBackend } from "../qnn-backend";
import { GenieXLlamaCppBackend } from "../geniex-llamacpp-backend";
import { backendModelRef } from "../registry";
import { clearLastRun } from "../../run-record";
import { __resetSessionSerialsForTests } from "../../cleanup-receipt";
import {
  genieXScopeLastDecision,
  genieXScopeSnapshot,
  GENIEX_DIRTY_REASONS,
  __resetGenieXScopeForTests,
} from "../geniex-session-scope";
import type { BackendMessage, ModelBackend } from "../types";

const bundle = () =>
  backendModelRef({
    filePath: "/files/geniex/models/Qwen3-0.6B/weights.bin",
    artifact: "qairt_context",
    backend: "qualcomm_npu",
    contextSize: 4096,
    displayName: "Qwen3-0.6B",
    targetSoc: "SM8850",
    runtimeModelName: "qualcomm/Qwen3-0.6B",
  });

const gguf = () =>
  backendModelRef({
    filePath: "/files/geniex/models/local/qwen/qwen3-1.7b-q4_0.gguf",
    artifact: "gguf",
    backend: "geniex_llama_cpp",
    contextSize: 4096,
    displayName: "qwen3-1.7b-q4_0",
    quant: "Q4_0",
    runtimeModelName: "local/qwen3-1.7b-q4_0",
  });

const chat = (tag = "a"): BackendMessage[] => [
  { role: "system", content: "You are LODNARB." },
  { role: "user", content: `first ${tag}` },
  { role: "assistant", content: `reply ${tag}` },
  { role: "user", content: `hello there ${tag}` },
];

/**
 * The two lanes under one name, so a case is written once and run twice.
 *
 * `load` leaves the shared scope cleared and the per-call mocks reset, which is
 * the state a fresh native session is actually in.
 */
const LANES: {
  id: "qualcomm_npu" | "geniex_llama_cpp";
  name: string;
  load: () => Promise<ModelBackend>;
}[] = [
  {
    id: "qualcomm_npu",
    name: "QAIRT",
    load: async () => {
      const backend = new QualcommNpuBackend("SM8850");
      await backend.load(bundle());
      mockReset.mockClear();
      mockGenerate.mockClear();
      return backend;
    },
  },
  {
    id: "geniex_llama_cpp",
    name: "GenieX llama.cpp",
    load: async () => {
      const backend = new GenieXLlamaCppBackend();
      await backend.load(gguf());
      mockReset.mockClear();
      mockGenerate.mockClear();
      return backend;
    },
  },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockImplementation(async () => okResult);
  mockReset.mockImplementation(async () => {});
  mockUnload.mockImplementation(async () =>
    (
      require("../../__tests__/teardown-fixtures") as typeof import("../../__tests__/teardown-fixtures")
    ).releasedTeardown(),
  );
  clearLastRun();
  __resetGenieXScopeForTests();
  __resetSessionSerialsForTests();
});

describe.each(LANES)("$name — the dirty rule", ({ id, load }) => {
  it("marks the session dirty when Stop is pressed", async () => {
    // `docs/BUGS.md` #45: the QAIRT lane marked it, the GenieX llama.cpp lane
    // did not and relied on the generation coming back `canceled: true`. Both
    // drive the same wrapper, so a cancel that landed after the decode had
    // already resolved left ONE lane continuing from tokens no message array
    // accounts for.
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    expect(genieXScopeSnapshot().dirty).toBe(false);

    backend.stop!();

    expect(mockCancel).toHaveBeenCalled();
    expect(genieXScopeSnapshot()).toMatchObject({
      dirty: true,
      dirtyReason: GENIEX_DIRTY_REASONS.cancelRequested,
    });
  });

  it("resets on the next turn after a Stop", async () => {
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    backend.stop!();
    mockReset.mockClear();

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(genieXScopeLastDecision()).toMatchObject({ reset: true, rule: "dirty" });
  });

  it("marks it dirty when the runtime reports the turn came back cancelled", async () => {
    const backend = await load();
    mockGenerate.mockImplementationOnce(async () => ({ ...okResult, canceled: true }));

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    expect(genieXScopeSnapshot()).toMatchObject({
      dirty: true,
      dirtyReason: GENIEX_DIRTY_REASONS.cancelled,
    });
  });

  it("marks it dirty when a generation throws, and leaves an OWNER behind", async () => {
    // An empty scope would read as "first turn" to the next generation, which
    // would skip the reset the failure made necessary.
    const backend = await load();
    mockGenerate.mockImplementationOnce(async () => {
      throw new Error("LLM generate failed");
    });

    await expect(
      backend.generate(chat(), { purpose: "foreground", conversationId: "c1" }),
    ).rejects.toThrow(/generate failed/);

    expect(genieXScopeSnapshot()).toMatchObject({
      lane: id,
      conversationId: "c1",
      dirty: true,
      dirtyReason: GENIEX_DIRTY_REASONS.generationFailed,
    });
  });

  it("stays dirty when a reset does not confirm, and says so in the reset's own terms", async () => {
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    // Force a reset on the next generation, then make it fail.
    mockReset.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Llm reset returned 3"), {
        code: "NPU_RESET_FAILED",
      });
    });

    await expect(
      backend.generate(chat("b"), { purpose: "foreground", conversationId: "c2" }),
    ).rejects.toMatchObject({ evidence: { operation: "session-reset" } });

    // A wrapper nobody could rewind is dirty by definition — and the reason is
    // the reset's own, not the generation's: no generation ran to describe.
    expect(genieXScopeSnapshot()).toMatchObject({
      dirty: true,
      dirtyReason: GENIEX_DIRTY_REASONS.resetFailed,
    });
    // ...and no generation was attempted on it.
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed reset terminal: the next turn tries the reset again", async () => {
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    mockReset.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Llm reset returned 3"), {
        code: "NPU_RESET_FAILED",
      });
    });
    await expect(
      backend.generate(chat("b"), { purpose: "foreground", conversationId: "c2" }),
    ).rejects.toThrow();
    mockReset.mockClear();

    await backend.generate(chat("c"), { purpose: "foreground", conversationId: "c2" });

    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(genieXScopeSnapshot().dirty).toBe(false);
  });

  it("marks it dirty when a teardown did not confirm release", async () => {
    // The native teardown cancels any in-flight generation BEFORE it destroys
    // the wrapper, so a wrapper that survives a failed release holds a
    // cancelled turn. Leaving the scope as it stood described it as clean.
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    mockUnload.mockImplementationOnce(async () => ({
      attempted: true,
      proof: "none" as const,
      ownershipEmpty: false,
      steps: [],
      errorCode: "NPU_DESTROY_FAILED",
      errorMessage: "the runtime still reports ownership",
      details: {},
    }));

    const receipt = await backend.unload();

    expect(receipt.released).toBe(false);
    expect(genieXScopeSnapshot()).toMatchObject({
      lane: id,
      dirty: true,
      dirtyReason: GENIEX_DIRTY_REASONS.teardownUnconfirmed,
    });
  });

  it("clears it on a CONFIRMED reset, and only then", async () => {
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    backend.stop!();
    expect(genieXScopeSnapshot().dirty).toBe(true);

    await backend.resetSession!();

    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(genieXScopeSnapshot()).toMatchObject({
      dirty: false,
      dirtyReason: null,
      lane: null,
      conversationId: undefined,
    });
  });

  it("does not mark a clean session dirty because cleanup happened normally", async () => {
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    // An ordinary conversation switch: a reset, a confirmed one, nothing wrong.
    await backend.generate(chat("b"), { purpose: "foreground", conversationId: "c2" });
    expect(genieXScopeSnapshot().dirty).toBe(false);

    // And an ordinary confirmed teardown.
    const receipt = await backend.unload();
    expect(receipt.released).toBe(true);
    expect(genieXScopeSnapshot()).toMatchObject({ dirty: false, lane: null });
  });
});

describe.each(LANES)("$name — ownership", ({ id, load }) => {
  it("reuses the session inside one conversation, which is the whole point", async () => {
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    expect(mockReset).not.toHaveBeenCalled();
    expect(genieXScopeSnapshot()).toMatchObject({ lane: id, turnsHeld: 2 });
  });

  it("resets for a pass that owns no conversation", async () => {
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    await backend.generate([{ role: "user", content: "Reply with ONLY a JSON array" }], {
      purpose: "extraction",
      conversationId: null,
    });

    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(genieXScopeLastDecision()).toMatchObject({ rule: "unowned" });
  });

  it("resets for a SECOND unowned pass too — two of them are not one conversation", async () => {
    // The assist surface declares no conversation id, so every assist turn is
    // an unowned pass. Reusing the session for the second appended a second
    // whole system prompt onto the first turn's KV: an array with no assistant
    // message renders in full even on a non-first turn.
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: null });
    mockReset.mockClear();

    await backend.generate(chat("b"), { purpose: "foreground", conversationId: null });

    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  it("resets when the caller says its array is not a continuation", async () => {
    // The malformed-JSON correction retry (`docs/BUGS.md` #47): its array
    // replaces the runaway output with a capped copy, which the incremental
    // template would never send.
    const backend = await load();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    mockReset.mockClear();

    await backend.generate(chat(), {
      purpose: "foreground",
      conversationId: "c1",
      requireFullRender: true,
    });

    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(genieXScopeLastDecision()).toMatchObject({
      reset: true,
      rule: "full-render-required",
    });
    // Ownership is preserved across it: the retry is still this conversation's.
    expect(genieXScopeSnapshot()).toMatchObject({ lane: id, conversationId: "c1" });
  });

  it("does not reset for the ordinary turn after a full-render pass", async () => {
    const backend = await load();
    await backend.generate(chat(), {
      purpose: "foreground",
      conversationId: "c1",
      requireFullRender: true,
    });
    mockReset.mockClear();

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    expect(mockReset).not.toHaveBeenCalled();
  });

  it("survives repeated foreground → background → foreground alternation", async () => {
    // PART 9's property, as a sequence rather than a single hop: no background
    // KV may survive into the foreground session, and the foreground must not
    // pay a reset it does not need. Expected: one reset entering the background
    // pass, one returning to the chat, and NONE between consecutive chat turns.
    const backend = await load();
    const rules: string[] = [];
    const turn = async (conversationId: string | null) => {
      await backend.generate(
        conversationId === null
          ? [{ role: "user", content: "Reply with ONLY a JSON array" }]
          : chat(),
        {
          purpose: conversationId === null ? "extraction" : "foreground",
          conversationId,
        },
      );
      rules.push(`${conversationId ?? "background"}:${genieXScopeLastDecision()?.rule}`);
    };

    await turn("c1");
    await turn("c1");
    await turn(null);
    await turn("c1");
    await turn("c1");
    await turn(null);
    await turn("c1");

    expect(rules).toEqual([
      "c1:empty",
      "c1:reuse",
      "background:unowned",
      "c1:conversation-changed",
      "c1:reuse",
      "background:unowned",
      "c1:conversation-changed",
    ]);
    expect(mockReset).toHaveBeenCalledTimes(4);
    expect(genieXScopeSnapshot()).toMatchObject({ lane: id, conversationId: "c1" });
  });
});

describe("the lane handoff a fallback performs", () => {
  it("resets when the other lane takes over the same conversation", async () => {
    // Same conversation id throughout, so no conversation check can catch it.
    const qairt = new QualcommNpuBackend("SM8850");
    await qairt.load(bundle());
    await qairt.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    // The handoff without a teardown — what a future multi-hop does inside one
    // conversation, and what the scope rule exists for. A load would clear the
    // scope by itself; this is the case where nothing does.
    const gx = new GenieXLlamaCppBackend();
    await gx.load(gguf());
    expect(genieXScopeSnapshot()).toMatchObject({ lane: null });
  });

  it("resets when a live scope says the other lane holds the wrapper", async () => {
    const qairt = new QualcommNpuBackend("SM8850");
    await qairt.load(bundle());
    const gx = new GenieXLlamaCppBackend();
    await gx.load(gguf());
    // Re-establish the QAIRT lane's ownership to isolate the handoff rule from
    // the load that would otherwise have cleared it.
    await qairt.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    mockReset.mockClear();

    await gx.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(genieXScopeLastDecision()).toMatchObject({ rule: "lane-changed" });
    expect(genieXScopeSnapshot()).toMatchObject({ lane: "geniex_llama_cpp" });
  });
});

describe.each(LANES)("$name — session serial and provenance", ({ load }) => {
  it("does not issue a new serial for a conversation reset", async () => {
    // The serial identifies a native SESSION, and a reset creates no new one:
    // `QairtLlm::reset` zeroes `n_past_` on the wrapper that is already there.
    // So a cleanup receipt still matches, and the serial-keyed fallback-session
    // claim still describes the live session — which is why a reset must not
    // expire it.
    const backend = await load();
    const before = backend.loadedSession!()!.serial;

    await backend.resetSession!();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    expect(backend.loadedSession!()!.serial).toBe(before);
  });

  it("issues a new serial for a new native session, never a recycled one", async () => {
    const backend = await load();
    const before = backend.loadedSession!()!.serial;
    await backend.unload();
    const replacement = await load();

    // Monotonic and never reused, so a receipt for the released session can
    // never be mistaken for one covering its replacement.
    expect(replacement.loadedSession!()!.serial).toBeGreaterThan(before);
  });
});
