// `llm-engine.releaseAll()` as the place the swallowed error actually lived.
//
// The two GenieX branches were `await backend.unload().catch(() => {})`, so the
// native teardown result was discarded here even before the backends cleared
// their own `loadedRef` over it. Between the two, an allocation that never went
// away reached `model-store.releaseNativeSession()` as a clean slot. These
// tests drive the real engine with the native bridge mocked and assert the
// result the store now reads, plus that an ordinary load/unload/reload is
// unchanged.

const mockInitLlama = jest.fn(async () => mockLlamaContext);
const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => { mockConfig[key] = value; }),
}));
const mockRelease = jest.fn(async () => {});
const mockLlamaContext = {
  completion: jest.fn(async () => ({
    text: "Providence.", content: "Providence.", tokens_predicted: 3, tokens_evaluated: 42,
    timings: { prompt_ms: 100, predicted_ms: 400, predicted_per_second: 7.5, cache_n: 0 },
    stopped_limit: 0,
  })),
  release: () => mockRelease(),
  stopCompletion: jest.fn(async () => {}),
};
jest.mock("llama.rn", () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...(args as [])),
  loadLlamaModelInfo: jest.fn(),
}));

const mockNativeUnload = jest.fn();
const mockNpuResetSession = jest.fn(async () => {});
const mockNpuLoad = jest.fn(async () => ({
  version: "0.4.0", computeUnit: "npu", runtimeId: "qairt", soc: "SM8850",
  manifestRuntimeId: "qairt", bundleContextTokens: 4096,
}));
const mockNpuLoadLlamaCpp = jest.fn(async (config?: { computeUnit?: string }) => ({
  version: "0.4.0", computeUnit: config?.computeUnit ?? "hybrid", runtimeId: "llama_cpp",
  soc: "SM8850", manifestRuntimeId: "llama_cpp", contextSize: 4096,
  deviceSelection: { sawHtpDevice: true, scopedToThisLoad: true },
}));
jest.mock("../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuRuntimeInfo: jest.fn(() => ({ version: "0.4.0", computeUnit: "npu", soc: "SM8850" })),
  npuLoad: (...args: unknown[]) => mockNpuLoad(...(args as [])),
  npuLoadLlamaCpp: (...args: unknown[]) => mockNpuLoadLlamaCpp(...(args as [{ computeUnit?: string }])),
  npuGenerate: jest.fn(),
  npuUnload: () => mockNativeUnload(),
  npuResetSession: () => mockNpuResetSession(),
  npuCancel: jest.fn(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));
jest.mock("../../storage/compute-evidence-store", () => ({ saveComputeEvidence: jest.fn() }));
jest.mock("../../native/system-actions", () => ({
  getDeviceInfo: jest.fn(async () => ({ manufacturer: "OnePlus", model: "15" })),
}));

import {
  loadModel, unloadModel, isLoaded, loadedSession, lastCleanupReceipts, loadedBackendId,
  resetConversationSession,
  stopGeneration,
  stopRequestedBy,
  stopCauseFor,
  userStopRequested,
  generate,
} from "../llm-engine";
import {
  clearRuntimeBlock,
  markRuntimeBlocked,
  runtimeBlock,
  __resetRuntimeBlockForTests,
} from "../runtime-block";
import { isAttemptFailureError } from "../attempt-failure";
import {
  acquireEngine,
  releaseEngine,
  __resetEngineOwnerForTests,
} from "../engine-owner";
import { backendModelRef, setDeviceSoc } from "../backends/registry";
import { releasedTeardown, failedTeardown } from "./teardown-fixtures";
import { cleanupAuthorization } from "../cleanup-receipt";
import {
  genieXScopeSnapshot,
  noteGenieXScopeTurn,
  GENIEX_DIRTY_REASONS,
  __resetGenieXScopeForTests,
} from "../backends/geniex-session-scope";

const bundle = () =>
  backendModelRef({
    filePath: "/files/geniex/models/qwen3/model", artifact: "qairt_context",
    backend: "qualcomm_npu", displayName: "Qwen3 4B (NPU)", targetSoc: "SM8850",
    runtimeModelName: "ai-hub-models/Qwen3-4B", contextSize: 4096,
  } as never);
const cpuGguf = () =>
  backendModelRef({
    filePath: "/files/models/qwen3-1.7b.gguf", artifact: "gguf", backend: "llama_cpp",
    displayName: "Qwen3 1.7B", contextSize: 4096,
  } as never);
const genieXGguf = () =>
  backendModelRef({
    filePath: "/files/geniex/models/local/gemma/gemma.gguf", artifact: "gguf",
    backend: "geniex_llama_cpp", displayName: "gemma-4-E2B-it", contextSize: 4096,
    runtimeModelName: "local/gemma-4-e2b-it-q4_0",
  } as never);

beforeEach(async () => {
  jest.clearAllMocks();
  setDeviceSoc("SM8850");
  mockNativeUnload.mockResolvedValue(releasedTeardown());
  mockRelease.mockResolvedValue(undefined);
  // Leave the engine empty between tests without asserting on the teardown.
  await unloadModel();
});

describe("ordinary load / unload / reload does not regress", () => {
  it("releases a llama.rn session and reports it released", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    expect(isLoaded()).toBe(true);
    expect(loadedBackendId()).toBe("llama_cpp");
    const session = loadedSession()!;
    expect(session.backend).toBe("llama_cpp");
    expect(session.computeUnit).toBe("cpu");

    const result = await unloadModel();
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(result.released).toBe(true);
    expect(result.live).toBeNull();
    expect(isLoaded()).toBe(false);
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0].backend).toBe("llama_cpp");
    expect(result.receipts[0].outcome).toBe("released");
    // llama.rn has no ownership query, so its attestation is its own release
    // call resolving — labelled for what it is rather than borrowed from the
    // stronger lane.
    expect(result.receipts[0].native!.proof).toBe("runtime-release");
    // That receipt authorizes the next attempt for that exact session.
    expect(cleanupAuthorization(result.receipts[0], session, null).authorized).toBe(true);
  });

  it("reloads after a clean release, with a new serial", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    const first = loadedSession()!;
    await unloadModel();
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    const second = loadedSession()!;
    expect(isLoaded()).toBe(true);
    expect(second.serial).toBeGreaterThan(first.serial);
    expect(mockInitLlama).toHaveBeenCalledTimes(2);
  });

  it("releases a QAIRT session through the backend and reports it released", async () => {
    await loadModel("/files/geniex/models/qwen3/model", { backendModel: bundle() });
    expect(loadedBackendId()).toBe("qualcomm_npu");
    const result = await unloadModel();
    expect(result.released).toBe(true);
    expect(result.receipts.map((r) => r.backend)).toEqual(["qualcomm_npu"]);
    expect(isLoaded()).toBe(false);
    expect(loadedSession()).toBeNull();
  });

  it("returns no receipts and a clean result when nothing was loaded", async () => {
    const result = await unloadModel();
    // Vacuously released: `releaseAll` on an empty engine achieved everything
    // it was asked to, and there is no session to make a claim about. The
    // refusal for an empty slot lives in `cleanupAuthorization`, which needs a
    // session to match against — see the receipt-level `nothing-loaded`.
    expect(result.receipts).toEqual([]);
    expect(result.released).toBe(true);
    expect(result.live).toBeNull();
    expect(cleanupAuthorization(null, null, null).authorized).toBe(false);
  });
});

describe("a native teardown failure is no longer swallowed", () => {
  it("surfaces the failed receipt and keeps the session live", async () => {
    await loadModel("/files/geniex/models/qwen3/model", { backendModel: bundle() });
    const session = loadedSession()!;
    mockNativeUnload.mockResolvedValue(failedTeardown("QairtLlm::destroy returned 14"));

    const result = await unloadModel();
    expect(result.released).toBe(false);
    expect(result.receipts[0].outcome).toBe("failed");
    expect(result.receipts[0].reasons.join(" ")).toContain("destroy returned 14");
    // The reads the store makes. Both were false before: the backend cleared
    // `loadedRef` in a `finally` and the engine discarded the error, so
    // `isLoaded()` said no over resident weights and no fault was raised.
    expect(isLoaded()).toBe(true);
    expect(result.live).not.toBeNull();
    expect(result.live!.serial).toBe(session.serial);
    expect(cleanupAuthorization(result.receipts[0], session, result.live).authorized).toBe(false);
  });

  it("surfaces a failed llama.rn release instead of resolving quietly", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    mockRelease.mockRejectedValue(new Error("native context release failed"));

    const result = await unloadModel();
    expect(result.released).toBe(false);
    expect(result.receipts[0].outcome).toBe("failed");
    expect(result.receipts[0].native!.errorCode).toBe("LLAMA_RN_RELEASE_FAILED");
    expect(result.receipts[0].native!.proof).toBe("none");
    expect(isLoaded()).toBe(true);
  });

  it("retries the teardown, and a later success produces the authoritative receipt", async () => {
    await loadModel("/files/geniex/models/qwen3/model", { backendModel: bundle() });
    const session = loadedSession()!;
    mockNativeUnload.mockResolvedValue(failedTeardown());
    expect((await unloadModel()).released).toBe(false);

    // A retried unload reaches the same wrapper, which is the only thing that
    // can still free it — which is why the backend keeps its state on failure
    // rather than dropping the reference.
    mockNativeUnload.mockResolvedValue(releasedTeardown());
    const retry = await unloadModel();
    expect(retry.released).toBe(true);
    expect(retry.receipts[0].session!.serial).toBe(session.serial);
    expect(isLoaded()).toBe(false);
    expect(cleanupAuthorization(retry.receipts[0], session, null).authorized).toBe(true);
  });

  it("keeps the ledger readable, newest first, without releasing anything", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    await unloadModel();
    await loadModel("/files/geniex/models/qwen3/model", { backendModel: bundle() });
    await unloadModel();

    const ledger = lastCleanupReceipts();
    expect(ledger[0].backend).toBe("qualcomm_npu");
    expect(ledger[1].backend).toBe("llama_cpp");
    // A read is a read: nothing was loaded or released by asking.
    expect(isLoaded()).toBe(false);
    expect(lastCleanupReceipts()).toBe(ledger);
  });
});

// A reset that reported nothing was how the structured-output bug stayed
// invisible. `resetConversationSession` used to be `Promise<void>` over two
// optional calls, so a stateful backend with no `resetSession` resolved exactly
// like a successful reset — and the GenieX llama.cpp lane was that backend.
describe("resetConversationSession says what it actually did", () => {
  it("distinguishes nothing-loaded from a successful reset", async () => {
    expect(isLoaded()).toBe(false);
    expect(await resetConversationSession()).toEqual({
      reset: false,
      reason: "nothing-loaded",
    });
  });

  it("calls a stateful lane's reset and says so", async () => {
    await loadModel("/files/geniex/models/qwen3/model", { backendModel: bundle() });
    expect(await resetConversationSession()).toEqual({
      reset: true,
      backend: "qualcomm_npu",
    });
  });

  it("resets the GenieX llama.cpp lane too — the lane that could not before", async () => {
    await loadModel("/files/geniex/models/local/gemma/gemma.gguf", {
      backendModel: genieXGguf(),
    });
    expect(loadedBackendId()).toBe("geniex_llama_cpp");
    expect(await resetConversationSession()).toEqual({
      reset: true,
      backend: "geniex_llama_cpp",
    });
  });

  it("names a stateless lane as stateless rather than as reset", async () => {
    // llama.rn retains no conversation: the prompt is sent in full every turn
    // and its cache is an optimization over those bytes. "Not reset" here is
    // correct and is a different answer from "could not reset".
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    expect(await resetConversationSession()).toEqual({
      reset: false,
      reason: "stateless-lane",
      backend: "llama_cpp",
    });
  });

  it("leaves the shared session DIRTY when the native reset does not confirm", async () => {
    // The session boundary calls this, having just drained a background
    // extraction pass into the KV precisely because this reset is going to
    // erase it. A reset that fails there must not leave the scope describing
    // the session it was asked to clear as a clean continuation — otherwise the
    // next foreground turn in the SAME conversation takes the incremental path
    // over the extraction prompt, which is the original defect.
    await loadModel("/files/geniex/models/qwen3/model", { backendModel: bundle() });
    __resetGenieXScopeForTests();
    noteGenieXScopeTurn("qualcomm_npu", null);
    mockNpuResetSession.mockRejectedValueOnce(
      Object.assign(new Error("Llm reset returned 3"), { code: "NPU_RESET_FAILED" }),
    );

    await expect(resetConversationSession()).rejects.toThrow(/reset returned 3/);

    expect(genieXScopeSnapshot()).toMatchObject({
      dirty: true,
      dirtyReason: GENIEX_DIRTY_REASONS.resetFailed,
      conversationId: null,
    });
  });

  it("clears the shared session on a reset that did confirm", async () => {
    await loadModel("/files/geniex/models/local/gemma/gemma.gguf", {
      backendModel: genieXGguf(),
    });
    noteGenieXScopeTurn("geniex_llama_cpp", "c1");

    expect(await resetConversationSession()).toEqual({
      reset: true,
      backend: "geniex_llama_cpp",
    });
    expect(genieXScopeSnapshot()).toMatchObject({
      lane: null,
      conversationId: undefined,
      dirty: false,
    });
  });
});

describe("a load refuses to build over a teardown nobody confirmed", () => {
  // docs/BUGS.md #48. `loadModel` called `releaseAll()` and discarded the
  // EngineCleanupResult it had just asked for. The two GenieX lanes are
  // covered one layer down (`releaseLlmOrReject` refuses while the previous
  // session still reports ownership), but llama.rn has no such guard: a
  // `release()` that rejects leaves `context` non-null, and the next statement
  // overwrote it — orphaning the context AND the only record of its serial, so
  // nothing could ever match a receipt to it afterwards.
  it("names the lane and leaves the old session's identity intact", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    const orphanCandidate = loadedSession()!;

    mockRelease.mockRejectedValue(new Error("JSI context busy"));
    await expect(
      loadModel("/files/models/qwen3-other.gguf", { backendModel: cpuGguf() }),
    ).rejects.toThrow(/was not confirmed released/);

    // The point of the refusal: the session that would have been orphaned is
    // still the one the engine reports, so a receipt can still be matched to
    // it and the store can still ask for another unload.
    expect(loadedSession()?.serial).toBe(orphanCandidate.serial);
    expect(isLoaded()).toBe(true);
  });

  it("classifies it as the load it refused, not as a generation failure", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    mockRelease.mockRejectedValue(new Error("JSI context busy"));
    const err = await loadModel("/files/models/qwen3-other.gguf", {
      backendModel: cpuGguf(),
    }).catch((e: unknown) => e);

    expect(isAttemptFailureError(err)).toBe(true);
    if (!isAttemptFailureError(err)) throw new Error("unreachable");
    expect(err.evidence?.operation).toBe("load");
    expect(err.evidence?.backend).toBe("llama_cpp");
    // An adapter refusal: the native release may well have succeeded and
    // simply failed to prove it, so there is no native code to read and the
    // rule being enforced is LODNARB's own.
    expect(err.evidence?.source).toBe("adapter-refusal");
    expect(err.kind).toBe("policy-guard-refused");
  });

  it("loads normally once a release is confirmed", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    mockRelease.mockRejectedValue(new Error("JSI context busy"));
    await expect(
      loadModel("/files/models/other.gguf", { backendModel: cpuGguf() }),
    ).rejects.toThrow();

    mockRelease.mockResolvedValue(undefined);
    await expect(
      loadModel("/files/models/other.gguf", { backendModel: cpuGguf() }),
    ).resolves.toBeUndefined();
    expect(isLoaded()).toBe(true);
  });
});

describe("a Stop reaches only the surface that asked for it", () => {
  // docs/BUGS.md #43. `stopGeneration()` took no argument and set a
  // process-global flag, so three callers that each meant "stop my own work"
  // all meant "stop whatever is running".
  beforeEach(async () => {
    __resetEngineOwnerForTests();
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    // The stop request is cleared at the top of every generation and nowhere
    // else — that is the documented behaviour, not an accident — so a
    // generation is how these cases start from a clear flag. A test-only
    // reset helper would be a second clearing path nothing ships.
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    (mockLlamaContext.stopCompletion as jest.Mock).mockClear();
  });

  it("signals the native layer for the surface that owns the engine", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");

    await stopGeneration({ surface: "chat", conversationId: "c1" });
    expect(mockLlamaContext.stopCompletion).toHaveBeenCalled();
    expect(stopRequestedBy(chat.claim)).toBe(true);
  });

  it("does NOT signal it for another surface's work", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");

    // The assist overlay's Back button, with a chat answer streaming.
    await stopGeneration({ surface: "assist" });
    expect(mockLlamaContext.stopCompletion).not.toHaveBeenCalled();
    expect(stopRequestedBy(chat.claim)).toBe(false);
    expect(userStopRequested()).toBe(false);
  });

  it("does not let a background timeout cancel the foreground turn it waited on", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    const background = acquireEngine({ surface: "background" });
    if (!background.acquired) throw new Error("unreachable");
    // The user sends a message, which pre-empts the drain.
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");

    // The extraction's 30 s timer fires, aimed at its own claim.
    await stopGeneration({ claim: background.claim });
    expect(mockLlamaContext.stopCompletion).not.toHaveBeenCalled();
    expect(stopRequestedBy(chat.claim)).toBe(false);
  });

  it("ignores a Stop that arrives after the turn released the engine", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");
    releaseEngine(chat.claim);

    await stopGeneration({ surface: "chat", conversationId: "c1" });
    // Nothing owns the engine, so there is nothing a Stop could have meant and
    // the flag is not left set for the NEXT turn to read as its own.
    expect(userStopRequested()).toBe(false);
    expect(mockLlamaContext.stopCompletion).not.toHaveBeenCalled();
  });

  it("ignores a Stop when no turn owns the engine at all", async () => {
    // Which means an UNOWNED generation cannot be stopped this way. The only
    // one left is the developer prefill benchmark, which offers no Stop — so
    // there is no caller to strand, and the alternative (setting a flag with
    // no turn attached) is read by the NEXT generation as its own cancellation.
    await stopGeneration({ surface: "system" });
    expect(mockLlamaContext.stopCompletion).not.toHaveBeenCalled();
    expect(userStopRequested()).toBe(false);
  });

  it("clears the request at the top of the next generation", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");
    await stopGeneration({ claim: chat.claim });
    expect(userStopRequested()).toBe(true);
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    expect(userStopRequested()).toBe(false);
    expect(stopRequestedBy(chat.claim)).toBe(false);
  });
});

// Build 1094: Stop was pressed ~7 times during a thread-model load because the
// first press looked ignored. What the engine does with a Stop during a LOAD:
// the first accepted press latches for that turn; nothing interrupts the load
// (no lane has an abort, and the load holds the lock any teardown would need);
// a later press changes nothing; another conversation's press is not accepted.
describe("a Stop while the turn's model is still loading", () => {
  beforeEach(async () => {
    __resetEngineOwnerForTests();
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    // Start from a clear flag the documented way (see above).
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
  });

  it("latches on the first press, survives repeats, and the load still completes untouched", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1", state: "loading" });
    if (!chat.acquired) throw new Error("unreachable");
    let finishLoad!: () => void;
    mockInitLlama.mockImplementationOnce(
      () => new Promise((resolve) => { finishLoad = () => resolve(mockLlamaContext); }) as never,
    );
    const load = loadModel("/files/models/other.gguf", { backendModel: cpuGguf() });
    await Promise.resolve();

    // Another conversation's Stop is not accepted for this turn.
    await stopGeneration({ surface: "chat", conversationId: "c2" });
    expect(stopRequestedBy(chat.claim)).toBe(false);

    await stopGeneration({ surface: "chat", conversationId: "c1" });
    expect(stopRequestedBy(chat.claim)).toBe(true);
    expect(stopCauseFor(chat.claim)).toBe("user");
    for (let i = 0; i < 6; i++) await stopGeneration({ surface: "chat", conversationId: "c1" });
    expect(stopRequestedBy(chat.claim)).toBe(true);
    expect(stopCauseFor(chat.claim)).toBe("user");

    // Nothing was torn down or abandoned: the load returns on its own and the
    // session it built is the live one.
    finishLoad();
    await load;
    expect(isLoaded()).toBe(true);
    // Still latched after the load — which is what the orchestrator's and the
    // executor's post-load checks read before any generation.
    expect(stopRequestedBy(chat.claim)).toBe(true);
    releaseEngine(chat.claim);
  });
});

describe("whose decision a cancellation was", () => {
  // docs/BUGS.md #69. The engine has ONE stop flag, and the stall-recovery
  // sequence has to cancel a generation in order to RECOVER from it — to prove
  // the runtime is free before it tears a session down or loads another lane.
  // With no cause on the flag, the executor's own cancel came straight back to
  // it through `stopRequestedBy` as "your user cancelled this run", and option
  // C cancelled, settled, released the session and then refused to start the
  // lane the user had just authorized.
  beforeEach(async () => {
    __resetEngineOwnerForTests();
    __resetRuntimeBlockForTests();
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    (mockLlamaContext.stopCompletion as jest.Mock).mockClear();
  });

  it("stops the native call for a recovery cancel without cancelling the run", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");

    await stopGeneration({ claim: chat.claim }, "recovery");
    // The lane really is told to stop: that is what makes the abandoned call
    // end and what marks a GenieX session dirty.
    expect(mockLlamaContext.stopCompletion).toHaveBeenCalled();
    // And the run's own cancellation latch is NOT set by it.
    expect(stopRequestedBy(chat.claim)).toBe(false);
    expect(stopCauseFor(chat.claim)).toBe("recovery");
  });

  it("still reports a genuine Stop as a user cancellation", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");

    await stopGeneration({ claim: chat.claim }, "user");
    expect(stopRequestedBy(chat.claim)).toBe(true);
    expect(stopCauseFor(chat.claim)).toBe("user");
  });

  it("never lets a recovery cancel downgrade a Stop the user already pressed", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");

    // The order that matters: the user presses Stop, and the recovery sequence
    // then cancels the same generation for its own reasons. The user wins.
    await stopGeneration({ surface: "chat", conversationId: "c1" });
    await stopGeneration({ claim: chat.claim }, "recovery");
    expect(stopRequestedBy(chat.claim)).toBe(true);
    expect(stopCauseFor(chat.claim)).toBe("user");
  });

  it("lets a Stop that lands after a recovery cancel cancel the run", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");

    await stopGeneration({ claim: chat.claim }, "recovery");
    expect(stopRequestedBy(chat.claim)).toBe(false);
    await stopGeneration({ surface: "chat", conversationId: "c1" });
    expect(stopRequestedBy(chat.claim)).toBe(true);
  });

  it("attributes nothing when the authority matches no owner", async () => {
    const chat = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!chat.acquired) throw new Error("unreachable");
    await stopGeneration({ surface: "assist" }, "recovery");
    expect(stopCauseFor(chat.claim)).toBeNull();
  });
});

describe("a runtime nothing in this process can account for", () => {
  // docs/BUGS.md #72. When a stall-recovery cancellation never settles, an
  // abandoned native call still owns the engine's mutex. Every engine
  // operation is `withLock`ed, so the next message, load or unload QUEUED
  // behind it and never came back: the turn sat at `lock-wait` for the life of
  // the process. The refusal is the deflection.
  const block = () => ({
    at: Date.now(),
    runId: "fb-stalled",
    turnId: "chat-9-xyz",
    sessionSerial: 4,
    graceMs: 30_000,
    progress: "lane-dispatch for 210.0s",
    reason:
      "A generation on the HTP fallback session was cancelled and did not come back " +
      "within 30s, so a native call may still own the runtime. LODNARB will not generate, " +
      "load or unload until it returns; restarting the app clears it.",
  });

  beforeEach(() => {
    __resetEngineOwnerForTests();
    __resetRuntimeBlockForTests();
  });

  afterEach(() => {
    __resetRuntimeBlockForTests();
  });

  it("refuses a generation immediately instead of queueing it behind the call", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    (mockLlamaContext.completion as jest.Mock).mockClear();
    markRuntimeBlocked(block());

    const refused = generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    await expect(refused).rejects.toThrow(/did not come back/);
    await expect(refused).rejects.toMatchObject({ code: "ENGINE_RESTART_REQUIRED" });
    // Never dispatched: the point is that it did not wait.
    expect(mockLlamaContext.completion).not.toHaveBeenCalled();
  });

  it("refuses a load and an unload too, because both take the same lock", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    mockInitLlama.mockClear();
    mockRelease.mockClear();
    markRuntimeBlocked(block());

    await expect(
      loadModel("/files/models/other.gguf", { backendModel: cpuGguf() }),
    ).rejects.toThrow(/restarting the app/i);
    await expect(unloadModel()).rejects.toThrow(/restarting the app/i);
    expect(mockInitLlama).not.toHaveBeenCalled();
    expect(mockRelease).not.toHaveBeenCalled();
  });

  it("keeps the FIRST block's account of itself when a second operation refuses", () => {
    const first = block();
    markRuntimeBlocked(first);
    markRuntimeBlocked({ ...block(), runId: "fb-later", reason: "something else" });
    expect(runtimeBlock()).toMatchObject({ runId: "fb-stalled", at: first.at });
  });

  it("works again once the abandoned call comes back", async () => {
    await loadModel("/files/models/qwen3-1.7b.gguf", { backendModel: cpuGguf() });
    markRuntimeBlocked(block());
    await expect(
      generate([{ role: "user", content: "hi" }], { purpose: "foreground" }),
    ).rejects.toThrow();
    // Lifted on EVIDENCE — the executor's own late-settlement handler — and
    // never on a timer.
    clearRuntimeBlock();
    expect(runtimeBlock()).toBeNull();
    await expect(
      generate([{ role: "user", content: "hi" }], { purpose: "foreground" }),
    ).resolves.toMatchObject({ text: "Providence." });
  });
});
