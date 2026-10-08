// Who owns the QAIRT KV cache, and what happens when the answer changes.
//
// The bug this locks down: Gemma-4-E4B-it answered a 1779-token prompt, then
// later refused a 1761-token one as "input prompt too long". Not a capacity
// limit — the bundle exports one CL variant of 4096, confirmed on device. The
// check GenieX applies is `n_past + prompt > max_cl`, and `n_past` is retained
// across calls with no rollback and no prefix matching. Vesta never reset it,
// so it only ever grew: every foreground turn, every background extraction,
// every new chat, all appended into one cache.
//
// Two things follow, and both are tested here.
//
// First, the session needs an OWNER. GenieX's chat template renders only the
// messages after the last assistant one on any turn but its first, trusting the
// cache to hold the rest — so handing it a different conversation does not
// fail, it appends, and the model answers with someone else's chat still in
// attention. Nothing in the runtime checks this; the check has to be here.
//
// Second, reset alone is not a fix for a long chat. Reset makes the prompt the
// whole budget, but a history bigger than 4096 does not fit a fresh session
// either — so the retry trims, once, and says it did.

const mockLoad = jest.fn(async () => ({
  version: "0.6.1",
  computeUnit: "npu",
  runtimeId: "qairt",
  soc: "SM8850",
  manifestRuntimeId: "qairt",
  // What the loader read out of metadata.json's graph names.
  bundleContextTokens: 4096,
}));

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

const mockGenerate = jest.fn(async (..._a: unknown[]) => okResult);
// Resolves the native teardown report the module really returns: an
// `ownershipEmpty: true` slot answer. A bare `undefined` here would make
// every unload in this suite UNCONFIRMED, which is the correct reading of
// a layer that said nothing - see lib/llm/cleanup-receipt.ts.
const mockUnload = jest.fn(async () =>
  (require("../../__tests__/teardown-fixtures") as typeof import("../../__tests__/teardown-fixtures")).releasedTeardown());
const mockReset = jest.fn(async () => {});
const mockCancel = jest.fn();

jest.mock("../../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuRuntimeInfo: jest.fn(() => null),
  npuLoad: (...args: unknown[]) => mockLoad(...(args as [])),
  npuGenerate: (...args: unknown[]) => mockGenerate(...(args as [])),
  npuUnload: () => mockUnload(),
  npuResetSession: () => mockReset(),
  npuCancel: (...args: unknown[]) => mockCancel(...(args as [])),
  onNpuToken: jest.fn(() => () => {}),
  npuDeviceChipset: jest.fn(async () => ({ soc: "SM8850", chipsets: [] })),
}));

import { QualcommNpuBackend } from "../qnn-backend";
import { backendModelRef } from "../registry";
import { clearLastRun } from "../../run-record";
import type { BackendMessage } from "../types";

const bundle = () =>
  backendModelRef({
    filePath: "/files/geniex/models/Gemma-4-E4B-it/vision_encoder.bin",
    artifact: "qairt_context",
    backend: "qualcomm_npu",
    contextSize: 4096,
    displayName: "Gemma-4-E4B-it",
    targetSoc: "SM8850",
    runtimeModelName: "qualcomm/Gemma-4-E4B-it",
  });

/** A short chat: system prefix, one exchange, one new user message. */
const chat = (tag = "a"): BackendMessage[] => [
  { role: "system", content: "You are Vesta." },
  { role: "user", content: `first ${tag}` },
  { role: "assistant", content: `reply ${tag}` },
  { role: "user", content: `hello there ${tag}` },
];

const promptTooLong = () =>
  Object.assign(new Error("LLM generate failed: Input prompt too long"), {});

async function loaded() {
  // The chipset is normally fed in by device-caps before any load; without it
  // the backend refuses everything, which is its correct behaviour and not
  // what these tests are about.
  const backend = new QualcommNpuBackend("SM8850");
  await backend.load(bundle());
  mockReset.mockClear();
  mockGenerate.mockClear();
  return backend;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerate.mockImplementation(async () => okResult);
  clearLastRun();
});

describe("session ownership", () => {
  it("does not reset between turns of the SAME conversation", async () => {
    const backend = await loaded();

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    // The incremental path is the whole point: within one conversation a turn
    // renders only its tail (~30-60ms) instead of the full prompt (~2.8s).
    expect(mockReset).not.toHaveBeenCalled();
  });

  it("resets when a different conversation asks for the session", async () => {
    const backend = await loaded();

    await backend.generate(chat("a"), { purpose: "foreground", conversationId: "c1" });
    await backend.generate(chat("b"), { purpose: "foreground", conversationId: "c2" });

    // Without this, c2's prompt is appended onto c1's cache: no error, and the
    // model answers with the previous chat still in attention.
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  it("resets for a background pass that belongs to no conversation", async () => {
    const backend = await loaded();

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    await backend.generate([{ role: "user", content: "extract" }], {
      purpose: "extraction",
      conversationId: null,
    });

    // The extraction prompt and its "[]" reply used to be written straight
    // into the live conversation's KV. Declaring no owner is what stops that.
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  it("resets on the first turn after a cancellation", async () => {
    const backend = await loaded();

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    backend.stop();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    // A cancelled turn leaves decoded tokens resident that no future message
    // array accounts for — Vesta persists no assistant message for it — so the
    // next incremental render would re-send a user message the cache already
    // holds, duplicated at the wrong positions.
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  it("resets when the runtime reports the turn was canceled", async () => {
    const backend = await loaded();
    mockGenerate.mockImplementationOnce(async () => ({
      ...okResult,
      canceled: true,
    }));

    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  it("treats a failed generation as having dirtied the session", async () => {
    const backend = await loaded();
    mockGenerate.mockImplementationOnce(async () => {
      throw new Error("LLM generate failed: Text generation failed");
    });

    await expect(
      backend.generate(chat(), { purpose: "foreground", conversationId: "c1" }),
    ).rejects.toThrow();
    await backend.generate(chat(), { purpose: "foreground", conversationId: "c1" });

    // It may have prefilled before failing; whether it did is not knowable
    // here, and guessing wrong leaves the cache silently desynced.
    expect(mockReset).toHaveBeenCalledTimes(1);
  });
});

describe("overflow recovery", () => {
  it("resets and retries ONCE when the prompt no longer fits", async () => {
    const backend = await loaded();
    mockGenerate.mockImplementationOnce(async () => {
      throw promptTooLong();
    });

    const result = await backend.generate(chat(), {
      purpose: "foreground",
      conversationId: "c1",
      maxTokens: 320,
    });

    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(result.text).toBe("Hello.");
  });

  it("does not loop: a second refusal propagates", async () => {
    const backend = await loaded();
    mockGenerate.mockImplementation(async () => {
      throw promptTooLong();
    });

    await expect(
      backend.generate(chat(), {
        purpose: "foreground",
        conversationId: "c1",
        maxTokens: 320,
      }),
    ).rejects.toThrow(/prompt too long/i);

    // Re-trimming a prompt already at its floor would just hammer the device.
    expect(mockGenerate).toHaveBeenCalledTimes(2);
  });

  it("trims the oldest turns on the retry, keeping the system prefix", async () => {
    const backend = await loaded();
    // A history far past 4096 so the retry has to drop something.
    const long: BackendMessage[] = [
      { role: "system", content: "S".repeat(3000) },
      { role: "user", content: "A".repeat(6000) },
      { role: "assistant", content: "B".repeat(6000) },
      { role: "user", content: "hello there" },
    ];
    mockGenerate.mockImplementationOnce(async () => {
      throw promptTooLong();
    });

    await backend.generate(long, {
      purpose: "foreground",
      conversationId: "c1",
      maxTokens: 320,
    });

    const retried = mockGenerate.mock.calls[1][0] as unknown as BackendMessage[];
    expect(retried[0].role).toBe("system");
    expect(retried[retried.length - 1].content).toBe("hello there");
    expect(retried.length).toBeLessThan(long.length);
  });

  it("reports the trim rather than hiding it", async () => {
    const backend = await loaded();
    const long: BackendMessage[] = [
      { role: "system", content: "S".repeat(3000) },
      { role: "user", content: "A".repeat(6000) },
      { role: "assistant", content: "B".repeat(6000) },
      { role: "user", content: "hello there" },
    ];
    mockGenerate.mockImplementationOnce(async () => {
      throw promptTooLong();
    });

    await backend.generate(long, {
      purpose: "foreground",
      conversationId: "c1",
      maxTokens: 320,
    });

    // Losing the start of a conversation is something the user is entitled to
    // know happened.
    expect(backend.getDiagnostics().details.lastTurnHistoryTrimmed).toBe(true);
  });
});

describe("context capacity", () => {
  it("prefers the bundle's own number over the row's declaration", async () => {
    const backend = await loaded();

    const details = backend.getDiagnostics().details;

    // The row's `contextSize` is a number a human typed; this one is what the
    // runtime enforces, and a disagreement has to be visible rather than fatal.
    expect(details.bundleContextTokens).toBe(4096);
    expect(details.usableContextTokens).toBe(4096);
  });

  it("falls back to the declared size when the bundle did not say", async () => {
    mockLoad.mockImplementationOnce(async () => ({
      version: "0.6.1",
      computeUnit: "npu",
      runtimeId: "qairt",
      soc: "SM8850",
      manifestRuntimeId: "qairt",
      // -1 is the loader's "could not read the bundle".
      bundleContextTokens: -1,
    }));
    const backend = new QualcommNpuBackend("SM8850");
    await backend.load(bundle());

    const details = backend.getDiagnostics().details;

    expect(details.bundleContextTokens).toBe(-1);
    expect(details.usableContextTokens).toBe(4096);
  });
});
