/**
 * The synthetic fallback-stall seam, end to end over the REAL machinery.
 *
 * What is real here: the fallback executor (its 180 s detector, the interval
 * loop, A/B/C/D, settlement, cleanup, the runtime block), the injection
 * decorator, `llm-engine` (lock, generation cursor, `stopGeneration` and its
 * authority rule, load/unload and their receipts), the engine owner, the
 * sticky fallback claim and the stall-recovery store the dialog draws from.
 *
 * What is faked: the native bridges (as in engine-cleanup.test.ts), and the
 * timer PORT — so the 180 s and 30 s waits fire when the test says rather than
 * after real minutes. The executor still asks for exactly
 * STALL_RECOVERY_INTERVAL_MS, which is asserted; the production constant is
 * not touched.
 */

const mockInitLlama = jest.fn(async () => mockLlamaContext);
const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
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
const mockNpuGenerate = jest.fn();
const mockNpuCancel = jest.fn();
jest.mock("../../native/npu", () => ({
  isNpuBuild: jest.fn(() => true),
  isNpuRuntimeAvailable: jest.fn(() => true),
  npuUnavailableReason: jest.fn(() => null),
  npuRuntimeInfo: jest.fn(() => ({ version: "0.4.0", computeUnit: "npu", soc: "SM8850" })),
  npuLoad: jest.fn(async () => ({
    version: "0.4.0", computeUnit: "npu", runtimeId: "qairt", soc: "SM8850",
    manifestRuntimeId: "qairt", bundleContextTokens: 4096,
  })),
  npuLoadLlamaCpp: jest.fn(async (config?: { computeUnit?: string }) => ({
    version: "0.4.0", computeUnit: config?.computeUnit ?? "hybrid", runtimeId: "llama_cpp",
    soc: "SM8850", manifestRuntimeId: "llama_cpp", contextSize: 4096,
    deviceSelection: { sawHtpDevice: true, scopedToThisLoad: true },
  })),
  npuGenerate: (...args: unknown[]) => mockNpuGenerate(...args),
  npuUnload: () => mockNativeUnload(),
  npuResetSession: jest.fn(async () => {}),
  npuCancel: () => mockNpuCancel(),
  onNpuToken: jest.fn(() => () => {}),
  DEFAULT_GENIEX_COMPUTE_UNIT: "hybrid",
}));
jest.mock("../../storage/compute-evidence-store", () => ({ saveComputeEvidence: jest.fn() }));
jest.mock("../../native/system-actions", () => ({
  getDeviceInfo: jest.fn(async () => ({ manufacturer: "OnePlus", model: "15" })),
}));

import {
  generate,
  loadModel,
  loadedSession,
  stopGeneration,
  stopRequestedBy,
  unloadModel,
} from "../llm-engine";
import { runGenerationWithFallback, type FallbackExecutorPorts } from "../fallback-executor";
import {
  applyFailureInjection,
  armFallbackFailureInjection,
  fallbackFailureInjection,
  lastConsumedFallbackInjection,
  __resetFallbackInjectionForTests,
  type FallbackInjectionCase,
} from "../fallback-failure-injection";
import {
  activeSyntheticLaneStall,
  primeSyntheticLaneStall,
  syntheticStallProvenance,
  takePrimedSyntheticLaneStall,
  __resetSyntheticLaneStallForTests,
} from "../synthetic-lane-stall";
import {
  currentGenerationProgress,
  describeGenerationProgress,
} from "../generation-progress";
import {
  __resetFallbackExecutionLogForTests,
  lastFallbackExecution,
  recordFallbackExecution,
} from "../fallback-attempt-log";
import {
  currentFallbackSession,
  markFallbackSession,
  markFallbackSessionStalled,
  releaseFallbackSessionClaim,
  __resetFallbackSessionForTests,
} from "../fallback-session";
import {
  acquireEngine,
  claimIsLive,
  releaseEngine,
  transitionEngineOwner,
  __resetEngineOwnerForTests,
  type EngineClaim,
} from "../engine-owner";
import {
  clearRuntimeBlock,
  markRuntimeBlocked,
  runtimeBlock,
  __resetRuntimeBlockForTests,
} from "../runtime-block";
import { STALL_CANCEL_SETTLE_GRACE_MS, STALL_RECOVERY_INTERVAL_MS } from "../stall-recovery";
import type { StallRecoveryChoice } from "../stall-recovery";
import { useStallRecoveryStore } from "../../store/stall-recovery-store";
import { requestStallRecovery, closeStallRecovery } from "../../store/stall-recovery-store";
import { backendModelRef, setDeviceSoc } from "../backends/registry";
import { releasedTeardown } from "./teardown-fixtures";
import {
  buildFallbackChoices,
  defaultFallbackProfile,
  fallbackSelection,
  type FallbackProfile,
} from "../../models/fallback-profile";
import type { PrimaryPreparationFailure } from "../candidate-chain";
import { fallbackReportBlock, fallbackReportSummary } from "../../diagnostics/fallback-report";
import { runFallbackInjectCommand } from "../fallback-inject-command";
import { describeTurnFailure } from "../turn-failure";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";
import type { PlannerInput } from "../../models/execution-planner";
import type { InstalledModel } from "../../models/types";

// ── Fixtures ─────────────────────────────────────────────────────────────

const ROWS: InstalledModel[] = [
  model("qairt", {
    backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850", quant: "w4a16",
    filePath: "/files/geniex/models/qwen3/model", runtimeModelName: "ai-hub-models/Qwen3-4B",
    displayName: "Qwen3 4B (NPU)", isActive: true,
  }),
  model("hifi", {
    backend: "geniex_llama_cpp", runtimeModelName: "local/hifi", displayName: "Qwen3-4B HiFi",
    filePath: "/files/geniex/models/local/hifi/hifi.gguf",
  }),
  model("cpu", { displayName: "Qwen3-1.7B", filePath: "/files/models/qwen3-1.7b.gguf" }),
];

function input(): PlannerInput {
  return {
    installed: ROWS,
    requestedModelId: "qairt",
    device: { totalRamMb: 16384 },
    npu: runtime().npu,
    llamaCpp: { available: true, reason: null },
    geniexCompute: [
      { modelId: "hifi", computeUnit: "npu", status: "available", reason: "test evidence" },
    ],
  };
}

/** HTP (the automatic fallback) and CPU (what C would try next). */
function profile(): FallbackProfile {
  const choices = buildFallbackChoices(input());
  const p = defaultFallbackProfile();
  p.mode = "custom";
  p.custom.htp = choices.options.htp.find((o) => o.selection.model.id === "hifi")!.selection;
  p.custom.cpu = choices.options.cpu.find((o) => o.selection.model.id === "cpu")!.selection;
  return p;
}

interface Timer {
  ms: number;
  purpose: "stall-interval" | "cancel-settle";
  fire: () => void;
  cancelled: boolean;
}

/** The engine-backed ports: everything real except the bridges and the clock. */
function enginePorts(owner: EngineClaim, timers: Timer[]): FallbackExecutorPorts {
  return {
    generate: (messages, options, onToken) => generate(messages, options, onToken),
    loadedSession,
    cleanup: async (required) => {
      const result = await unloadModel();
      return {
        receipt: result.receipts.find((r) => r.session?.serial === required.serial) ?? null,
        live: result.live,
      };
    },
    profile: async () => profile(),
    plannerInput: async (requestedModelId) => ({ ...input(), requestedModelId }),
    payloadCheck: async () => ({ status: "pass", reason: "test payload present" }),
    resourceCheck: () => ({ status: "unknown", reason: "no live pressure reader in tests" }),
    consent: async () => true,
    load: async (target, row) => {
      await loadModel(row.filePath, {
        contextSize: row.contextSize,
        gpuLayers: 0,
        computeUnit: target.selection.computeUnit,
        backendModel: backendModelRef(row),
      });
    },
    thinkingMode: async () => undefined,
    stickySession: currentFallbackSession,
    noteFallbackSession: markFallbackSession,
    cancelled: () => stopRequestedBy(owner),
    ownerStillLive: () => claimIsLive(owner),
    owner,
    noteOwnerState: (state) => {
      transitionEngineOwner(owner, state);
    },
    timer: (ms, purpose) => {
      let fire: () => void = () => {};
      const expired = new Promise<void>((resolve) => {
        fire = resolve;
      });
      const timer: Timer = { ms, purpose, fire: () => fire(), cancelled: false };
      timers.push(timer);
      return {
        expired,
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    generationProgress: () => describeGenerationProgress(currentGenerationProgress()),
    cancelGeneration: () => stopGeneration({ claim: owner }, "recovery"),
    stallRecovery: (prompt) => requestStallRecovery(prompt, true),
    closeStallPrompt: closeStallRecovery,
    noteSessionStalled: markFallbackSessionStalled,
    releaseStickyClaim: releaseFallbackSessionClaim,
    noteRuntimeBlocked: (block) => markRuntimeBlocked({ at: Date.now(), ...block }),
    noteRuntimeUnblocked: clearRuntimeBlock,
    now: Date.now,
    newRunId: () => `fb-test-${Math.random().toString(36).slice(2, 8)}`,
    record: recordFallbackExecution,
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(what: string, predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`timed out waiting for: ${what}`);
}

const liveTimer = (timers: Timer[], purpose: Timer["purpose"]) =>
  [...timers].reverse().find((t) => t.purpose === purpose && !t.cancelled) ?? null;

/** Everything a case needs: a running turn, its timers, and its claim. */
async function startStalledRun(injected: FallbackInjectionCase = "stall-fallback-before-output") {
  await loadModel(ROWS[0].filePath, { backendModel: backendModelRef(ROWS[0]) });
  const primary = loadedSession()!;
  const acquired = acquireEngine({ surface: "chat", conversationId: "c1" });
  if (!acquired.acquired) throw new Error("expected the engine");
  const owner = acquired.claim;
  expect(armFallbackFailureInjection(injected, "user-typed-input").refused).toBeNull();
  const timers: Timer[] = [];
  const tokens: string[] = [];
  const run = runGenerationWithFallback(
    {
      messages: [{ role: "user", content: "hello" }],
      options: { purpose: "foreground", conversationId: "c1" },
      onToken: (t) => tokens.push(t),
      conversationId: "c1",
      userMessageId: "u1",
      suppressThinking: false,
    },
    applyFailureInjection(enginePorts(owner, timers)),
  );
  // Never left unhandled: each case awaits it and asserts what it settles to.
  const outcome = run.then(
    (result) => ({ ok: true as const, result }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  await until("the fallback attempt's zero-output deadline", () => {
    const t = liveTimer(timers, "stall-interval");
    return t !== null && activeSyntheticLaneStall() !== null;
  });
  return { owner, timers, tokens, outcome, primary };
}

/** Cross the 180 s bound, and wait for the real store to hold the prompt. */
async function crossThreshold(timers: Timer[], intervalNumber: number) {
  const deadline = liveTimer(timers, "stall-interval")!;
  expect(deadline.ms).toBe(STALL_RECOVERY_INTERVAL_MS);
  expect(STALL_RECOVERY_INTERVAL_MS).toBe(180_000);
  deadline.fire();
  await until(`stall prompt ${intervalNumber}`, () =>
    useStallRecoveryStore.getState().pending?.intervalNumber === intervalNumber,
  );
  return useStallRecoveryStore.getState().pending!;
}

function choose(choice: StallRecoveryChoice) {
  const pending = useStallRecoveryStore.getState().pending!;
  useStallRecoveryStore.getState().respond(choice, pending.promptId);
}

beforeEach(async () => {
  jest.clearAllMocks();
  setDeviceSoc("SM8850");
  mockNativeUnload.mockResolvedValue(releasedTeardown());
  mockRelease.mockResolvedValue(undefined);
  __resetFallbackInjectionForTests();
  __resetSyntheticLaneStallForTests();
  __resetFallbackExecutionLogForTests();
  __resetFallbackSessionForTests();
  __resetEngineOwnerForTests();
  __resetRuntimeBlockForTests();
  useStallRecoveryStore.setState({ pending: null, lastInvalidation: null });
  await unloadModel();
});

// ── The seam itself ──────────────────────────────────────────────────────

describe("the synthetic stall reaches the real detector", () => {
  it("stalls the FALLBACK attempt, not the primary, and the real prompt opens", async () => {
    const { timers, tokens, outcome } = await startStalledRun();

    // The primary was failed by the decorator and never reached a lane; the
    // fallback was loaded for real and its generation is the synthetic call.
    const record = lastFallbackExecution()!;
    expect(record.primary?.failure?.kind).toBe("generation-failed-before-output");
    expect(record.primary?.failure?.evidence?.source).toBe("injected");
    expect(record.stage).toBe("fallback-generate");
    expect(loadedSession()?.backend).toBe("geniex_llama_cpp");
    expect(loadedSession()?.modelId).toBe("hifi");
    const stall = activeSyntheticLaneStall()!;
    expect(stall.attemptNumber).toBe(2);
    expect(stall.dispatches).toBe(1);
    expect(mockNpuGenerate).not.toHaveBeenCalled();

    // The cursor sits where a native zero-output stall leaves it, and says why.
    const progress = currentGenerationProgress()!;
    expect(progress.phase).toBe("lane-dispatch");
    expect(progress.backend).toBe("geniex_llama_cpp");
    expect(progress.tokens).toBe(0);
    expect(progress.synthetic).toBe("stall-fallback-before-output");
    expect(describeGenerationProgress(progress)).toMatch(/SYNTHETIC zero-output call/);

    const prompt = await crossThreshold(timers, 1);
    expect(prompt.attemptNumber).toBe(2);
    expect(prompt.tokensObserved).toBe(0);
    expect(prompt.conversationId).toBe("c1");
    expect(prompt.progress).toMatch(/^lane-dispatch .*SYNTHETIC/);
    expect(prompt.nextCandidate?.laneLabel).toBe("CPU");
    expect(tokens).toEqual([]);

    choose("stop");
    await outcome;
  });

  it("D: Wait re-arms the SAME outstanding call, with the existing interval counter", async () => {
    const { timers, outcome } = await startStalledRun();
    const stall = activeSyntheticLaneStall()!;
    const first = await crossThreshold(timers, 1);
    choose("wait");
    await until("the re-armed bound", () => liveTimer(timers, "stall-interval") !== null);
    // Nothing was cancelled and nothing reached the synthetic call.
    expect(stall.stops).toEqual([]);
    expect(activeSyntheticLaneStall()).toBe(stall);

    const second = await crossThreshold(timers, 2);
    expect(second.promptId).not.toBe(first.promptId);
    expect(second.attemptNumber).toBe(2);
    expect(second.generationStartedAt).toBe(first.generationStartedAt);
    expect(second.waitCount).toBe(1);
    expect(stall.dispatches).toBe(1);
    expect(activeSyntheticLaneStall()).toBe(stall);
    expect(currentGenerationProgress()!.phase).toBe("lane-dispatch");

    choose("stop");
    const settled = await outcome;
    expect(settled.ok).toBe(false);
    const record = lastFallbackExecution()!;
    expect(record.stallRecovery.map((i) => i.choice)).toEqual(["wait", "stop"]);
    expect(stall.dispatches).toBe(1);
    const report = fallbackReportBlock({
      record, injected: null, consumedInjection: lastConsumedFallbackInjection(),
    });
    expect(report).toMatch(/Wait \(D\) continued the original call: yes — 1 wait\(s\), one synthetic call across 2 interval\(s\)/);
  });

  it("A: settles on the recovery cancel, ends the turn, leaves the model resident and marked", async () => {
    const { timers, outcome, owner } = await startStalledRun();
    const stall = activeSyntheticLaneStall()!;
    const htp = loadedSession()!;
    await crossThreshold(timers, 1);
    choose("stop");
    const settled = await outcome;
    expect(settled.ok).toBe(false);

    expect(stall.stops).toEqual([{ at: expect.any(Number), cause: "recovery" }]);
    expect(stall.settledBy).toBe("recovery");
    expect(stall.settledAt).not.toBeNull();
    expect(activeSyntheticLaneStall()).toBeNull();
    // The recovery cancel is not the user's: the run latch never read it as one.
    expect(stopRequestedBy(owner)).toBe(false);

    const record = lastFallbackExecution()!;
    expect(record.terminal?.reason).toBe("cancelled");
    expect(record.stallRecovery[0].cancel?.settled).toBe(true);
    expect(record.stallRecovery[0].runtimeBlocked).toBe(false);
    expect(runtimeBlock()).toBeNull();
    // Resident, and the session is marked so the next turn is bounded.
    expect(loadedSession()?.serial).toBe(htp.serial);
    expect(currentFallbackSession()?.stoppedAtStall).toBeTruthy();
    await until("the late-settlement note", () => !!record.fallback?.stall?.lateSettlement);
    expect(record.fallback?.stall?.lateSettlement?.outcome).toBe("resolved");

    const report = fallbackReportBlock({
      record, injected: null, consumedInjection: lastConsumedFallbackInjection(),
    });
    expect(report).toMatch(/SYNTHETIC FALLBACK STALL — test seam stall-fallback-before-output/);
    expect(report).toMatch(/Settled: yes, at .*, by a recovery cancellation/);
    expect(report).toMatch(/Runtime blocked: no/);
    expect(fallbackReportSummary({
      record, injected: null, consumedInjection: lastConsumedFallbackInjection(),
    })).toMatch(/SYNTHETIC fallback stall \(stall-fallback-before-output\): settles on cancel yes · dispatched 1 · stops 1 \(last: recovery\) · settled yes \(recovery\)/);
  });

  it("B: settles, then releases and unloads the exact session with a receipt", async () => {
    const { timers, outcome } = await startStalledRun();
    const stall = activeSyntheticLaneStall()!;
    await crossThreshold(timers, 1);
    const unloadsBefore = mockNativeUnload.mock.calls.length;
    choose("stop-and-unload");
    const settled = await outcome;
    expect(settled.ok).toBe(false);
    expect(stall.settledBy).toBe("recovery");
    expect(mockNativeUnload.mock.calls.length).toBe(unloadsBefore + 1);
    expect(loadedSession()).toBeNull();
    const interval = lastFallbackExecution()!.stallRecovery[0];
    expect(interval.cleanup?.attempted).toBe(true);
    expect(interval.cleanup?.authorized).toBe(true);
    expect(fallbackReportBlock({
      record: lastFallbackExecution(), injected: null,
      consumedInjection: lastConsumedFallbackInjection(),
    })).toMatch(/Cleanup after it: attempted — confirmed-clean, authorized: yes/);
  });

  it("C: settles, releases, drops the claim, and tries exactly one next candidate for real", async () => {
    const { timers, outcome } = await startStalledRun();
    const stall = activeSyntheticLaneStall()!;
    const htp = loadedSession()!;
    expect(currentFallbackSession()?.sessionSerial).toBe(htp.serial);
    await crossThreshold(timers, 1);
    choose("next-fallback");
    const settled = await outcome;
    expect(settled.ok).toBe(true);
    if (settled.ok) expect(settled.result.result.text).toBe("Providence.");

    expect(stall.settledBy).toBe("recovery");
    expect(stall.dispatches).toBe(1);
    // Exactly one further candidate, on a real lane, and the synthetic call
    // was never asked to stand in for it.
    expect(mockInitLlama).toHaveBeenCalledTimes(1);
    expect(mockLlamaContext.completion).toHaveBeenCalledTimes(1);
    expect(loadedSession()?.modelId).toBe("cpu");
    const record = lastFallbackExecution()!;
    expect(record.explicitRecoveryHops).toBe(1);
    expect(record.recoveryHops).toHaveLength(1);
    expect(record.recoveryHops[0].lane).toBe("cpu");
    expect(record.fallback?.lane).toBe("htp");
    expect(record.stallRecovery[0].cleanup?.authorized).toBe(true);
    // The released HTP session's claim is gone: whatever is claimed now is not it.
    expect(currentFallbackSession()?.sessionSerial ?? null).not.toBe(htp.serial);
    expect(fallbackReportBlock({
      record, injected: null, consumedInjection: lastConsumedFallbackInjection(),
    })).toMatch(/User-authorized recovery hop \(C\): yes — 1 attempt\(s\) ran on a real lane/);
  });
});

describe("prompt authority is unchanged by the seam", () => {
  it("a Stop from another conversation neither answers the prompt nor reaches the call", async () => {
    const { timers, outcome, owner } = await startStalledRun();
    const stall = activeSyntheticLaneStall()!;
    const prompt = await crossThreshold(timers, 1);

    // What chat-store.stopGenerating does, pressed in conversation c2.
    await stopGeneration({ surface: "chat", conversationId: "c2" });
    useStallRecoveryStore.getState().stop({ conversationId: "c2" });
    await tick();
    expect(useStallRecoveryStore.getState().pending?.promptId).toBe(prompt.promptId);
    expect(stall.stops).toEqual([]);
    expect(stopRequestedBy(owner)).toBe(false);

    // The same gesture in c1 is option A, and its native half is a USER stop.
    await stopGeneration({ surface: "chat", conversationId: "c1" });
    useStallRecoveryStore.getState().stop({ conversationId: "c1" });
    const settled = await outcome;
    expect(settled.ok).toBe(false);
    expect(stall.stops[0].cause).toBe("user");
    expect(stall.settledBy).toBe("user");
    expect(lastFallbackExecution()!.stallRecovery[0].choice).toBe("stop");
  });
});

describe("the decorator primes exactly one generation", () => {
  const fakePorts = (seen: (ReturnType<typeof takePrimedSyntheticLaneStall>)[]) =>
    ({
      generate: async () => {
        // What the engine does at entry, synchronously.
        seen.push(takePrimedSyntheticLaneStall());
        return {
          text: "ok", content: "ok", reasoningContent: "", tokensPredicted: 1,
          tokensEvaluated: 1, timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 },
          stoppedByLimit: false, stoppedByUser: false,
        };
      },
      loadedSession: () => null,
      newRunId: () => "fb-x",
    }) as unknown as FallbackExecutorPorts;

  it("stall case: primary fails, the fallback attempt alone is primed, nothing leaks", async () => {
    armFallbackFailureInjection("stall-fallback-before-output", "user-typed-input");
    const seen: (ReturnType<typeof takePrimedSyntheticLaneStall>)[] = [];
    const ports = applyFailureInjection(fakePorts(seen));
    ports.newRunId();
    await expect(ports.generate([], { purpose: "foreground" })).rejects.toThrow(
      /Injected stall-fallback-before-output: the primary failed before output/,
    );
    await ports.generate([], { purpose: "foreground" });
    await ports.generate([], { purpose: "foreground" });
    expect(seen[0]?.case).toBe("stall-fallback-before-output");
    expect(seen[1]).toBeNull();
    // Cleared after the call, so nothing else can take it.
    expect(takePrimedSyntheticLaneStall()).toBeNull();
    const consumed = lastConsumedFallbackInjection()!;
    expect(consumed.runId).toBe("fb-x");
    expect(consumed.syntheticStall?.mode).toBe("settle-on-cancel");
  });

  it("fail-before-output is unchanged: no prime, no synthetic record", async () => {
    armFallbackFailureInjection("fail-before-output", "user-typed-input");
    const seen: (ReturnType<typeof takePrimedSyntheticLaneStall>)[] = [];
    const ports = applyFailureInjection(fakePorts(seen));
    await expect(ports.generate([], { purpose: "foreground" })).rejects.toMatchObject({
      message: "Injected fail-before-output (test failure injection; no real backend error occurred).",
    });
    await ports.generate([], { purpose: "foreground" });
    expect(seen).toEqual([null]);
    expect(lastConsumedFallbackInjection()!.syntheticStall).toBeNull();
  });

  it("nothing armed: the ports are returned untouched", () => {
    const ports = enginePorts({ surface: "chat", turnId: "t", conversationId: "c1" }, []);
    expect(applyFailureInjection(ports)).toBe(ports);
  });
});

describe("arming and labelling", () => {
  it("is armed only by the typed command, and says what it will do", () => {
    const armed = runFallbackInjectCommand(
      "/Fallback-inject stall-fallback-before-output",
      "user-typed-input",
    )!;
    expect(armed.status).toBe("armed");
    expect(armed.message).toMatch(/fallback attempt is then held with zero output/);
    expect(armed.message).toMatch(/cleared by restarting the app/);
    const never = runFallbackInjectCommand(
      "/fallback-inject stall-fallback-never-settles",
      "user-typed-input",
    )!;
    expect(never.message).toMatch(/IGNORES cancellation/);
    // Not from replayed content, and not from ordinary text that mentions it.
    __resetFallbackInjectionForTests();
    expect(
      runFallbackInjectCommand("/fallback-inject stall-fallback-before-output", "replayed-content")!
        .status,
    ).toBe("refused");
    expect(runFallbackInjectCommand("please stall-fallback-before-output", "user-typed-input"))
      .toBeNull();
    expect(lastConsumedFallbackInjection()).toBeNull();
  });

  it("the failure bubble says the fallback's silence was synthetic too", () => {
    const copy = describeTurnFailure(
      {
        version: 1, userMessageId: "u1", stage: "stall-recovery-prompt", terminal: "cancelled",
        failureClass: "generation-failed-before-output", reason: "x", detail: null,
        fallbackAttempted: true, cleanupConfirmed: true,
        injectedCase: "stall-fallback-before-output",
      },
      "en",
    );
    expect(copy.testInjection).toMatch(/silence was synthetic too/);
    const plain = describeTurnFailure(
      {
        version: 1, userMessageId: "u1", stage: "consent", terminal: "consent-declined",
        failureClass: "generation-failed-before-output", reason: "x", detail: null,
        fallbackAttempted: false, cleanupConfirmed: true, injectedCase: "fail-before-output",
      },
      "en",
    );
    expect(plain.testInjection).not.toMatch(/synthetic too/);
  });
});

describe("ordinary generation is unchanged when nothing is primed", () => {
  it("dispatches to the lane, records no synthetic marker", async () => {
    await loadModel(ROWS[2].filePath, { backendModel: backendModelRef(ROWS[2]) });
    const acquired = acquireEngine({ surface: "chat", conversationId: "c1" });
    if (!acquired.acquired) throw new Error("expected the engine");
    const result = await generate([{ role: "user", content: "hi" }], { purpose: "foreground" });
    expect(result.text).toBe("Providence.");
    expect(mockLlamaContext.completion).toHaveBeenCalledTimes(1);
    expect(currentGenerationProgress()!.synthetic).toBeNull();
    expect(describeGenerationProgress(currentGenerationProgress())).not.toMatch(/SYNTHETIC/);
    releaseEngine(acquired.claim);
  });

  it("a refused (blocked) generation never takes a prime", async () => {
    markRuntimeBlocked({
      at: 1, runId: "r", turnId: "t", sessionSerial: null, graceMs: 30_000,
      progress: "p", reason: "blocked for the test",
    });
    const provenance = syntheticStallProvenance("stall-fallback-before-output", "settle-on-cancel");
    primeSyntheticLaneStall(provenance);
    await expect(generate([], { purpose: "foreground" })).rejects.toMatchObject({
      code: "ENGINE_RESTART_REQUIRED",
    });
    expect(provenance.dispatches).toBe(0);
    expect(takePrimedSyntheticLaneStall()).toBe(provenance);
  });
});

// The primary is skipped before execution (`primaryUnavailable`): nothing is
// loaded for it and it never generates. The fallback's generation is then the
// run's first `generate`, and the seam must not read it as the primary's —
// so no primary failure is manufactured and no fallback stall is primed.
describe("a stall injection when the primary is skipped before execution", () => {
  const skippedPrimary = (): PrimaryPreparationFailure => ({
    target: { lane: "qairt", selection: fallbackSelection(ROWS[0], { computeUnit: "npu" }) },
    modelId: "qairt", modelName: "Qwen3 4B (NPU)", attempted: false, stage: "runtime",
    code: "runtime-missing", failure: { kind: "backend-unavailable", reason: "no runtime" },
    error: "Qwen3 4B (NPU) cannot run: this build has no Qualcomm runtime.",
  });

  it.each(["stall-fallback-before-output", "stall-fallback-never-settles"] as const)(
    "%s: the fallback answers for real, nothing is stalled, the one-shot is spent",
    async (injected) => {
      expect(loadedSession()).toBeNull();
      const acquired = acquireEngine({ surface: "chat", conversationId: "c1" });
      if (!acquired.acquired) throw new Error("expected the engine");
      const timers: Timer[] = [];
      const ports = enginePorts(acquired.claim, timers);
      // HTP's payload is gone, so the walk reaches the CPU lane: a real llama.rn
      // generation whose answer the test can see.
      ports.payloadCheck = async (m) =>
        m.id === "hifi"
          ? { status: "refused", reason: "payload gone" }
          : { status: "pass", reason: "test payload present" };
      expect(armFallbackFailureInjection(injected, "user-typed-input").refused).toBeNull();

      const out = await runGenerationWithFallback(
        {
          messages: [{ role: "user", content: "hello" }],
          options: { purpose: "foreground", conversationId: "c1" },
          onToken: () => {},
          conversationId: "c1",
          userMessageId: "u1",
          suppressThinking: false,
          primaryUnavailable: skippedPrimary(),
        },
        applyFailureInjection(ports),
      );
      releaseEngine(acquired.claim);

      // Real fallback output, on a real lane, through no synthetic call.
      expect(out.result.text).toBe("Providence.");
      expect(mockLlamaContext.completion).toHaveBeenCalledTimes(1);
      expect(loadedSession()?.modelId).toBe("cpu");
      expect(activeSyntheticLaneStall()).toBeNull();
      expect(takePrimedSyntheticLaneStall()).toBeNull();
      expect(currentGenerationProgress()!.synthetic).toBeNull();
      // No zero-output prompt, no block: the deadline was cancelled by output.
      expect(useStallRecoveryStore.getState().pending).toBeNull();
      expect(runtimeBlock()).toBeNull();
      const record = lastFallbackExecution()!;
      expect(record.stage).toBe("fallback-succeeded");
      expect(record.stallRecovery).toEqual([]);
      expect(record.primary?.failure?.evidence?.source).not.toBe("injected");

      // Spent as not applicable, attributed to this run, nothing left armed.
      const consumed = lastConsumedFallbackInjection()!;
      expect(consumed).toMatchObject({
        case: injected,
        runId: record.runId,
        syntheticStall: null,
        notApplicable: { reason: "primary-skipped-before-execution" },
      });
      expect(fallbackFailureInjection()).toBeNull();
      const plain = enginePorts(acquired.claim, []);
      expect(applyFailureInjection(plain)).toBe(plain);

      const report = fallbackReportBlock({ record, injected: null, consumedInjection: consumed });
      expect(report).toContain(
        `TEST FAILURE INJECTION\ncase: ${injected}\nresult: NOT APPLICABLE\n` +
          "reason: primary was skipped before execution",
      );
      expect(report).not.toMatch(/SYNTHETIC FALLBACK STALL|WAS INJECTED/);
      expect(fallbackReportSummary({ record, injected: null, consumedInjection: consumed }))
        .not.toMatch(/SYNTHETIC fallback stall/);
    },
  );

  it("the decorator alone: after the skip notice the first generate is neither failed nor primed", async () => {
    armFallbackFailureInjection("stall-fallback-before-output", "user-typed-input");
    const seen: (ReturnType<typeof takePrimedSyntheticLaneStall>)[] = [];
    const ports = applyFailureInjection({
      generate: async () => {
        seen.push(takePrimedSyntheticLaneStall());
        return { text: "ok" } as never;
      },
      loadedSession: () => null,
      newRunId: () => "fb-skip",
    } as unknown as FallbackExecutorPorts);
    ports.newRunId();
    ports.notePrimarySkipped!(skippedPrimary());
    await expect(ports.generate([], { purpose: "foreground" })).resolves.toEqual({ text: "ok" });
    await ports.generate([], { purpose: "foreground" });
    expect(seen).toEqual([null, null]);
    expect(lastConsumedFallbackInjection()).toMatchObject({
      runId: "fb-skip", syntheticStall: null,
      notApplicable: { reason: "primary-skipped-before-execution" },
    });
  });
});

// LAST in this file, on purpose: a never-settling call holds the engine lock
// for the rest of the process, exactly as the native call it imitates would.
describe("never-settle: the 30 s grace, the runtime block and restart-required", () => {
  it("records the cancel, never settles, blocks the runtime, and says so", async () => {
    const { timers, outcome } = await startStalledRun("stall-fallback-never-settles");
    const stall = activeSyntheticLaneStall()!;
    expect(stall.mode).toBe("never-settle");
    await crossThreshold(timers, 1);
    choose("next-fallback");
    await until("the cancel-settle grace", () => liveTimer(timers, "cancel-settle") !== null);
    expect(liveTimer(timers, "cancel-settle")!.ms).toBe(STALL_CANCEL_SETTLE_GRACE_MS);
    expect(stall.stops).toEqual([{ at: expect.any(Number), cause: "recovery" }]);
    liveTimer(timers, "cancel-settle")!.fire();
    const settled = await outcome;
    expect(settled.ok).toBe(false);

    expect(stall.settledAt).toBeNull();
    expect(activeSyntheticLaneStall()).toBe(stall);
    expect(runtimeBlock()).not.toBeNull();
    const record = lastFallbackExecution()!;
    expect(record.stallRecovery[0].cancel?.settled).toBe(false);
    expect(record.stallRecovery[0].runtimeBlocked).toBe(true);
    // C was refused: nothing was torn down and nothing else was loaded.
    expect(record.recoveryHops).toHaveLength(0);
    expect(mockInitLlama).not.toHaveBeenCalled();
    expect(loadedSession()?.modelId).toBe("hifi");
    // And the next engine operation is refused outright rather than queued.
    await expect(generate([], { purpose: "foreground" })).rejects.toMatchObject({
      code: "ENGINE_RESTART_REQUIRED",
    });
    const report = fallbackReportBlock({
      record, injected: null, consumedInjection: lastConsumedFallbackInjection(),
    });
    expect(report).toMatch(/Settles on cancellation: NO — never-settle mode/);
    expect(report).toMatch(/Settled: NO — held for the life of the process/);
    expect(report).toMatch(/Runtime blocked: YES/);
  });
});
