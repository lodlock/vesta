/**
 * The one-hop fallback executor, over fake ports.
 *
 * Fake ports rather than mocked modules on purpose: the executor's whole
 * contract with the device is the port interface, so a test that supplies it
 * directly is testing the sequencing and nothing else — and a port that is
 * NEVER CALLED is as much of an assertion as one that returns a value. Most of
 * the rules here ("no fallback when output was emitted", "no load after a
 * declined consent") are expressed as call counts for exactly that reason.
 */

import {
  FALLBACK_ATTEMPT_LIMIT,
  oneHopFallbackTarget,
  primaryExecutionTarget,
  runGenerationWithFallback,
  type FallbackConsentAnswer,
  type FallbackConsentProposal,
  type FallbackExecutorPorts,
  type FallbackGenerationRequest,
} from "../fallback-executor";
import { AttemptFailureError, classifyAttemptFailure } from "../attempt-failure";
import {
  applyFailureInjection,
  armFallbackFailureInjection,
  lastConsumedFallbackInjection,
  __resetFallbackInjectionForTests,
  type FallbackInjection,
} from "../fallback-failure-injection";
import {
  __resetFallbackExecutionLogForTests,
  lastFallbackExecution,
  recordFallbackExecution,
  type FallbackExecutionRecord,
  type FallbackStage,
} from "../fallback-attempt-log";
import { describeTurnFailure, turnFailureFromExecution } from "../turn-failure";
import type { FallbackSessionClaim } from "../fallback-session";
import {
  acquireEngine,
  claimIsLive,
  currentEngineOwner,
  releaseEngine,
  transitionEngineOwner,
  __resetEngineOwnerForTests,
  type EngineClaim,
  type EngineOwnerState,
} from "../engine-owner";
import {
  STALL_CANCEL_SETTLE_GRACE_MS,
  STALL_RECOVERY_INTERVAL_MS,
  stallRecoveryResponse,
  type StallRecoveryChoice,
  type StallRecoveryInvalidation,
  type StallRecoveryPrompt,
  type StallRecoveryResponse,
} from "../stall-recovery";
import { nextTurnRoute, stickyFallbackRefusal } from "../fallback-stickiness";
import { fallbackHeadline } from "../../diagnostics/fallback-report";
import { cleanupReceipt, type BackendCleanupReceipt, type LoadedSessionIdentity } from "../cleanup-receipt";
import {
  FALLBACK_LANE_LABELS,
  buildFallbackChoices,
  defaultFallbackProfile,
  plannerRelatedKeys,
  type FallbackProfile,
} from "../../models/fallback-profile";
import { installationIdentity } from "../../models/installation-identity";
import type { PlannerInput } from "../../models/execution-planner";
import type { CompletionResult } from "../llm-engine";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";

// ── Fixtures ─────────────────────────────────────────────────────────────

function plannerInput(): PlannerInput {
  return {
    installed: [
      model("qairt", {
        backend: "qualcomm_npu",
        artifact: "qairt_context",
        targetSoc: "SM8850",
        quant: "w4a16",
        isActive: true,
      }),
      model("hifi", {
        backend: "geniex_llama_cpp",
        runtimeModelName: "local/hifi",
        displayName: "Qwen3-4B HiFi",
      }),
      model("cpu", { displayName: "Qwen3-1.7B" }),
    ],
    requestedModelId: "qairt",
    device: { totalRamMb: 16384 },
    npu: runtime().npu,
    llamaCpp: { available: true, reason: null },
    geniexCompute: [
      { modelId: "hifi", computeUnit: "npu", status: "available", reason: "Exact pinned HTP0 test evidence" },
      { modelId: "hifi", computeUnit: "gpu", status: "available", reason: "Exact GPUOpenCL test evidence" },
    ],
  };
}

function primarySession(input: PlannerInput): LoadedSessionIdentity {
  const row = input.installed.find((m) => m.id === "qairt")!;
  return {
    serial: 1,
    backend: "qualcomm_npu",
    modelId: "qairt",
    installationKey: installationIdentity(row),
    filePath: row.filePath,
    computeUnit: "npu",
    loadFingerprint: null,
    loadedAt: 1_000,
  };
}

/** A receipt that authorises continuation for exactly this session. */
function releasedReceipt(session: LoadedSessionIdentity): BackendCleanupReceipt {
  return cleanupReceipt({
    backend: session.backend,
    session,
    requestedAt: 1,
    completedAt: 2,
    jsStateCleared: true,
    native: {
      attempted: true,
      proof: "native-ownership",
      ownershipEmpty: true,
      steps: [{ step: "test:destroy", ok: true, detail: null }],
      errorCode: null,
      errorMessage: null,
      details: {},
    },
  });
}

function htpProfile(input: PlannerInput): FallbackProfile {
  const profile = defaultFallbackProfile();
  profile.mode = "custom";
  profile.custom.htp = buildFallbackChoices(input).options.htp[0].selection;
  return profile;
}

function completion(text: string): CompletionResult {
  return {
    text,
    content: text,
    reasoningContent: "",
    tokensPredicted: 3,
    tokensEvaluated: 10,
    timings: { promptMs: 1, predictedMs: 2, predictedPerSecond: 3 },
    stoppedByLimit: false,
    stoppedByUser: false,
  };
}

interface Harness {
  ports: FallbackExecutorPorts;
  request: FallbackGenerationRequest;
  calls: {
    generate: { options: Record<string, unknown>; messages: unknown }[];
    cleanup: number;
    consent: number;
    load: { modelId: string; computeUnit: string; lane: string }[];
    thinkingMode: number;
    order: string[];
    ownerStates: string[];
    /** How many times a recovery action asked the lane to cancel. */
    cancelGeneration: number;
    /** Every stall-recovery prompt the run opened, in order. */
    stallPrompts: StallRecoveryPrompt[];
    /** Every prompt the run WITHDREW, with the reason it gave the store. */
    closedPrompts: { promptId: string; reason: StallRecoveryInvalidation }[];
    /** Every "this session was stopped at the threshold" mark it wrote. */
    sessionStalled: { sessionSerial: number; waitedMs: number; intervals: number }[];
    /** Every sticky claim it dropped on a confirmed release, by serial. */
    stickyReleases: { sessionSerial: number; dropped: boolean }[];
    /** Runtime-block writes and lifts, in order, as the engine would see them. */
    runtimeBlocks: { runId: string; sessionSerial: number | null; reason: string }[];
    runtimeUnblocks: number;
    /** Every timer the run armed: `ms` and which of the two waits it was. */
    timers: { ms: number; purpose: "stall-interval" | "cancel-settle" }[];
    /** How many timers were cancelled, so a leaked one is visible. */
    timersCancelled: number;
    /** Every sticky claim the run wrote, in order. */
    fallbackSessions: FallbackSessionClaim[];
    /** `record.stage` at every publish, in order — the cursor's own history. */
    stages: FallbackStage[];
    /** Every proposal the confirmation was shown. */
    proposals: FallbackConsentProposal[];
    /** Every thread choice persisted through `noteThreadChoice`. */
    threadChoices: Parameters<NonNullable<FallbackExecutorPorts["noteThreadChoice"]>>[0][];
  };
  /** The fresh planner input the next `plannerInput()` call returns. */
  setInput: (input: PlannerInput) => void;
  records: FallbackExecutionRecord[];
}

interface HarnessOptions {
  profile?: FallbackProfile;
  /** What each `generate` call does, in order. */
  generate?: ((n: number, onToken?: (t: string) => void) => Promise<CompletionResult>)[];
  receipt?: (session: LoadedSessionIdentity) => BackendCleanupReceipt | null;
  live?: () => LoadedSessionIdentity | null;
  consent?: (proposal: FallbackConsentProposal) => Promise<boolean | FallbackConsentAnswer>;
  cancelled?: (checkpoint: number) => boolean;
  /** Whether the turn that asked still owns the engine. Defaults to yes. */
  ownerStillLive?: () => boolean;
  /**
   * A sticky-fallback claim on the session this run would fall back FROM.
   *
   * Defaults to none, which is the ordinary case: the loaded session came from
   * the activation path and has a hop to spend.
   */
  stickySession?: () => FallbackSessionClaim | null;
  thinkingMode?: () => Promise<boolean | undefined>;
  load?: () => Promise<void>;
  onToken?: ((t: string) => void) | undefined;
  session?: LoadedSessionIdentity | null;
  suppressThinking?: boolean;
  userMessageId?: string | null;
  /**
   * Trip the zero-output deadline: the `stall-interval` timer returns a promise
   * that is already resolving. Off by default, and the default timer NEVER
   * expires, so no existing case can be affected by the watchdog's existence.
   *
   * The `cancel-settle` timer is unaffected by this flag and NEVER expires by
   * default, so a cancellation settles whenever the abandoned generation
   * itself settles. `cancelNeverSettles` is how a test says otherwise.
   */
  stallFirstOutput?: boolean;
  /**
   * Make the cancel-settle grace expire immediately, so no cancellation can be
   * proved to have settled. This is the shape the device showed: the cancel is
   * delivered and the native call never comes back.
   */
  cancelNeverSettles?: boolean;
  /**
   * What the user chooses at each stall-recovery prompt, in order. Defaults to
   * `stop` for every prompt, which is the pre-recovery behaviour.
   *
   * A function rather than an array of values so a case can answer a LATER
   * prompt with a response built for an EARLIER one, which is how the stale-tap
   * rule is expressed.
   */
  stallRecovery?: (
    prompt: StallRecoveryPrompt,
    n: number,
  ) => Promise<StallRecoveryResponse | null>;
  /** What a recovery action's cancel does. Defaults to resolving. */
  cancelGeneration?: () => Promise<void>;
  /**
   * Model the DEVICE's cancel wiring: `cancelGeneration` and `cancelled` are
   * the same flag there (`stopGeneration` writes what `stopRequestedBy`
   * reads), so a recovery cancel used to latch the run as user-cancelled.
   *
   * With this on, the harness's `cancelled()` answers true from the moment
   * `cancelGeneration` is called — unless `stopCause` says the engine
   * attributed that cancel to recovery, which is the repair. The default is
   * `"recovery"`, i.e. the fixed wiring.
   */
  deviceCancelWiring?: boolean;
  /** What the engine attributes `cancelGeneration` to, under that wiring. */
  stopCause?: "user" | "recovery";
  /**
   * Leave a prompt PARKED until something withdraws it, which is what the real
   * store does when nobody taps. Only used when `stallRecovery` is absent.
   */
  parkUntilClosed?: boolean;
  /** Whether the stalled-session mark was applied. Defaults to yes. */
  sessionStallMarked?: boolean;
  /**
   * A `stoppedAtStall` mark on the session this run's PRIMARY attempt is about
   * to generate on, which is what bounds the next turn after option A.
   */
  primaryStallMark?: { at: number; waitedMs: number; intervals: number; progress: string };
  /**
   * The engine claim the run belongs to. A fixed value by default.
   *
   * Overridden only by the ownership cases, which acquire a REAL claim from
   * `engine-owner` so that "the owner is released exactly once" is a statement
   * about that module rather than about a stub.
   */
  owner?: EngineClaim;
  /** Also called on every owner-state transition, for the real owner slot. */
  onOwnerState?: (state: EngineOwnerState) => void;
  /** The run's clock. Constant by default, as every existing case expects. */
  now?: () => number;
  /** Whose choice the primary is, as the orchestrator would declare it. */
  routing?: FallbackGenerationRequest["routing"];
  /** The planner input the run starts from. Defaults to `plannerInput()`. */
  input?: PlannerInput;
}

function harness(options: HarnessOptions = {}): Harness {
  let input = options.input ?? plannerInput();
  const session = options.session === undefined ? primarySession(input) : options.session;
  const profile = options.profile ?? htpProfile(input);
  const calls: Harness["calls"] = {
    generate: [], cleanup: 0, consent: 0, load: [], thinkingMode: 0, order: [],
    ownerStates: [], fallbackSessions: [], stages: [], cancelGeneration: 0,
    stallPrompts: [], timers: [], timersCancelled: 0, closedPrompts: [],
    sessionStalled: [], runtimeBlocks: [], runtimeUnblocks: 0, stickyReleases: [],
    proposals: [], threadChoices: [],
  };
  const records: FallbackExecutionRecord[] = [];
  // After cleanup has run, the engine reports nothing loaded — unless the test
  // says otherwise, which is how "a live session refuses" is expressed.
  let released = false;
  let checkpoint = 0;
  /**
   * What the engine reports once the FALLBACK target has been loaded.
   *
   * A different model on a different lane with a NEW serial, because that is
   * what a load is: the serial is minted per load and is the sticky claim's
   * whole identity. The harness used to report the primary's session again
   * after a load, which made "the fallback session" and "the session that just
   * failed" indistinguishable to anything reading the engine afterwards.
   */
  let loadedFallback: LoadedSessionIdentity | null = null;
  /** Prompts waiting for an answer or a withdrawal, by instance. */
  const parked = new Map<string, (r: StallRecoveryResponse | null) => void>();
  /** Whether a recovery cancel has been issued, for the device wiring above. */
  let cancelIssued = false;
  /** Whether the sticky claim has been dropped on a confirmed release. */
  let stickyDropped = false;
  // Serials are minted per LOAD and only ever increase, so a second
  // user-authorized hop cannot be handed the serial its predecessor used — the
  // claim's whole identity is that number.
  let nextSerial = (options.session === undefined ? 1 : (options.session?.serial ?? 0)) + 1;

  const generators = options.generate ?? [
    async () => {
      throw new AttemptFailureError(
        "generation-failed-before-output",
        "the runtime produced no tokens",
        "TEST_ZERO_OUTPUT",
      );
    },
    async () => completion("the fallback's answer"),
  ];

  const ports: FallbackExecutorPorts = {
    generate: async (messages, opts, onToken) => {
      calls.order.push("generate");
      calls.generate.push({ options: opts as unknown as Record<string, unknown>, messages });
      const n = calls.generate.length;
      const fn = generators[n - 1];
      if (!fn) throw new Error(`unexpected generate call #${n}`);
      return fn(n, onToken);
    },
    loadedSession: () => {
      if (options.live) return options.live();
      if (loadedFallback) return loadedFallback;
      return released ? null : session;
    },
    cleanup: async (required) => {
      calls.order.push("cleanup");
      calls.cleanup++;
      const receipt = options.receipt ? options.receipt(required) : releasedReceipt(required);
      released = !!receipt?.released;
      // A release that actually happened clears the engine's view of that
      // session. Without this the harness kept reporting a loaded fallback
      // after its own teardown, which made the fresh session check refuse
      // every user-authorized hop for a reason the device would not have.
      if (released && loadedFallback && loadedFallback.serial === required.serial) {
        loadedFallback = null;
      }
      return { receipt, live: options.live ? options.live() : released ? null : session };
    },
    profile: async () => profile,
    plannerInput: async (requestedModelId) => ({ ...input, requestedModelId }),
    payloadCheck: async () => ({ status: "pass", reason: "test payload present" }),
    resourceCheck: () => ({ status: "unknown", reason: "no live pressure reader in tests" }),
    consent: async (proposal) => {
      calls.order.push("consent");
      calls.consent++;
      calls.proposals.push(proposal);
      return options.consent ? options.consent(proposal) : true;
    },
    // Captured OUTSIDE `order`, which existing cases assert exactly.
    noteThreadChoice: (choice) => {
      calls.threadChoices.push(choice);
    },
    load: async (target) => {
      calls.order.push("load");
      calls.load.push({
        modelId: target.selection.model.id,
        computeUnit: target.selection.computeUnit,
        lane: target.lane,
      });
      if (options.load) await options.load();
      released = false;
      const row = input.installed.find((m) => m.id === target.selection.model.id)!;
      loadedFallback = {
        serial: nextSerial++,
        backend: target.selection.model.backend,
        modelId: row.id,
        installationKey: installationIdentity(row),
        filePath: row.filePath,
        computeUnit: target.selection.computeUnit,
        loadFingerprint: null,
        loadedAt: 2_000,
      };
    },
    thinkingMode: async () => {
      calls.order.push("thinkingMode");
      calls.thinkingMode++;
      return options.thinkingMode ? options.thinkingMode() : undefined;
    },
    stickySession: () => {
      if (options.stickySession) return options.stickySession();
      if (!options.primaryStallMark || !session) return null;
      // The device's own two rules, both modelled: the claim is dropped
      // outright by `releaseStickyClaim`, and it is keyed by the serial, so a
      // session that is no longer the loaded one has no claim either way.
      if (stickyDropped) return null;
      if ((ports.loadedSession()?.serial ?? null) !== session.serial) return null;
      // The claim a previous run left on the session this one is about to
      // generate on: a fallback session the user stopped at the threshold and
      // chose to keep loaded.
      return {
        sessionSerial: session.serial,
        openedAt: 1,
        runId: "fb-previous",
        primaryModelId: "qairt-row",
        primaryModelName: "QAIRT 4B",
        primaryLane: "qairt",
        failureClass: "generation-failed-before-output",
        reason: "no tokens were produced",
        fallbackModelId: session.modelId,
        fallbackModelName: null,
        fallbackBackend: session.backend,
        fallbackComputeUnit: "hybrid",
        generated: false,
        stoppedAtStall: options.primaryStallMark,
        originConversationId: "conv-1",
      } satisfies FallbackSessionClaim;
    },
    noteFallbackSession: (claim) => {
      calls.order.push("noteFallbackSession");
      calls.fallbackSessions.push(claim);
    },
    cancelled: () => {
      // The device's own wiring, when a case asks for it: the engine's stop
      // flag is ONE flag, so whether a recovery cancel latches the run depends
      // entirely on the cause it was issued with.
      if (
        options.deviceCancelWiring &&
        cancelIssued &&
        (options.stopCause ?? "recovery") === "user"
      ) {
        return true;
      }
      return options.cancelled ? options.cancelled(++checkpoint) : false;
    },
    ownerStillLive: () => (options.ownerStillLive ? options.ownerStillLive() : true),
    owner: options.owner ?? { surface: "chat", turnId: "chat-turn-test", conversationId: "c1" },
    noteOwnerState: (state) => {
      calls.ownerStates.push(state);
      options.onOwnerState?.(state);
    },
    timer: (ms, purpose) => {
      calls.timers.push({ ms, purpose });
      // Resolved or never: the executor only ever asks "has this deadline
      // passed", and a cancelled deadline is a promise that never settles.
      //
      // The two waits are driven separately, by the port's own label rather
      // than by matching a duration: a case that stalls the generation must
      // still be able to let the cancellation settle normally, which is the
      // ordinary device shape.
      const expires =
        purpose === "stall-interval" ? !!options.stallFirstOutput : !!options.cancelNeverSettles;
      // A deadline that expires does so on a MACROTASK, not as an
      // already-resolved promise. Everything the executor races it against is
      // a promise chain with no real I/O in it, so a generation that genuinely
      // answers settles entirely before this fires and wins — which is what
      // makes "an attempt that stalls" and "an attempt that answers at once"
      // distinguishable in a suite where every deadline is instant. An
      // already-resolved promise made the timer beat a resolved generation on
      // microtask ordering alone, which is a fact about the fake and not about
      // the executor.
      //
      // A cancelled deadline is a promise that never settles, which is what a
      // `Promise.race` needs from one.
      let handle: ReturnType<typeof setImmediate> | null = null;
      return {
        expired: expires
          ? new Promise<void>((resolve) => {
              handle = setImmediate(resolve);
            })
          : new Promise<void>(() => {}),
        cancel: () => {
          calls.timersCancelled++;
          if (handle) clearImmediate(handle);
        },
      };
    },
    stallRecovery: async (prompt) => {
      calls.order.push("stallRecovery");
      calls.stallPrompts.push(prompt);
      const n = calls.stallPrompts.length;
      if (options.stallRecovery) return options.stallRecovery(prompt, n);
      if (options.parkUntilClosed) {
        // Parked exactly as the store parks it: nothing resolves this but an
        // answer or a withdrawal.
        return new Promise<StallRecoveryResponse | null>((resolve) => {
          parked.set(prompt.promptId, resolve);
        });
      }
      return stallRecoveryResponse(prompt, "stop");
    },
    closeStallPrompt: (promptId, reason) => {
      calls.order.push("closeStallPrompt");
      calls.closedPrompts.push({ promptId, reason });
      // The store's own behaviour: the parked promise resolves with NOTHING,
      // which is not one of the four answers.
      const resolve = parked.get(promptId);
      if (resolve) {
        parked.delete(promptId);
        resolve(null);
      }
    },
    releaseStickyClaim: (sessionSerial) => {
      calls.order.push("releaseStickyClaim");
      // Serial-keyed and refused otherwise, exactly as `fallback-session.ts`
      // is: a clear aimed at a session that is not the claimed one answers
      // false and drops nothing.
      // A case that supplies its own `stickySession` OWNS that claim, and this
      // port cannot write to it — which is how "a claim nothing can drop" is
      // expressed, and the only way to prove the refusal is still asked.
      const dropped =
        !options.stickySession && !stickyDropped && !!session && session.serial === sessionSerial;
      if (dropped) stickyDropped = true;
      calls.stickyReleases.push({ sessionSerial, dropped });
      return dropped;
    },
    noteSessionStalled: (sessionSerial, stalled) => {
      calls.order.push("noteSessionStalled");
      calls.sessionStalled.push({
        sessionSerial,
        waitedMs: stalled.waitedMs,
        intervals: stalled.intervals,
      });
      return options.sessionStallMarked ?? true;
    },
    noteRuntimeBlocked: (block) => {
      calls.order.push("noteRuntimeBlocked");
      calls.runtimeBlocks.push({
        runId: block.runId,
        sessionSerial: block.sessionSerial,
        reason: block.reason,
      });
    },
    noteRuntimeUnblocked: () => {
      calls.order.push("noteRuntimeUnblocked");
      calls.runtimeUnblocks++;
    },
    generationProgress: () => "lane-dispatch for 180.0s (foreground #1, geniex_llama_cpp, no tokens observed)",
    cancelGeneration: async () => {
      calls.order.push("cancelGeneration");
      calls.cancelGeneration++;
      cancelIssued = true;
      if (options.cancelGeneration) await options.cancelGeneration();
    },
    now: options.now ?? (() => 1_700_000_000_000),
    newRunId: () => "run-test",
    record: (r) => {
      // The executor publishes the SAME record object as the run advances, so
      // this keeps one entry (every assertion on `records[0]` reads the live
      // object) and captures the cursor separately.
      calls.stages.push(r.stage);
      if (!records.includes(r)) records.push(r);
      __resetFallbackExecutionLogForTests();
    },
  };

  return {
    ports,
    records,
    calls,
    setInput: (next) => { input = next; },
    request: {
      messages: [
        { role: "system", content: "static prefix" },
        { role: "user", content: "the one user turn" },
      ],
      options: { purpose: "foreground", conversationId: "conv-1", temperature: 0.3, enableThinking: false },
      onToken: "onToken" in options ? options.onToken : () => {},
      conversationId: "conv-1",
      userMessageId: options.userMessageId === undefined ? "msg-1" : options.userMessageId,
      suppressThinking: options.suppressThinking ?? false,
      ...(options.routing ? { routing: options.routing } : {}),
    },
  };
}

beforeEach(() => {
  __resetFallbackExecutionLogForTests();
  __resetFallbackInjectionForTests();
});

// ── The success path ─────────────────────────────────────────────────────

it("falls back once after an eligible zero-output failure and returns only the fallback's answer", async () => {
  const h = harness();
  const out = await runGenerationWithFallback(h.request, h.ports);

  expect(out.result.text).toBe("the fallback's answer");
  expect(out.fallback).toEqual({
    primaryModelName: "Qwen3-4B-Instruct-2507",
    primaryLane: "qairt",
    failureClass: "generation-failed-before-output",
    reason: "the runtime produced no tokens",
    // The user was asked and accepted the proposal: both are recorded, so the
    // message says the profile proposed this target and the user kept it.
    profileProposed: { modelName: "Qwen3-4B HiFi", lane: "htp" },
    userChoice: "suggested",
  });
  // One primary, one fallback, nothing else — and in the contract's order:
  // cleanup, then consent, then the load, then the fallback's generation.
  // The claim is written TWICE and the first write is immediately after the
  // load, before anything else can go wrong with the session it describes.
  expect(h.calls.order).toEqual([
    "generate", "cleanup", "consent", "load", "noteFallbackSession",
    "thinkingMode", "generate", "noteFallbackSession",
  ]);
  expect(h.calls.load).toEqual([{ modelId: "hifi", computeUnit: "npu", lane: "htp" }]);

  const record = h.records[0];
  expect(record.stage).toBe("fallback-succeeded");
  expect(record.terminal).toBeNull();
  expect(record.primary).toMatchObject({
    number: 1, modelId: "qairt", backend: "qualcomm_npu", computeUnit: "npu",
    lane: "qairt", output: "none", result: "failed",
    failure: { kind: "generation-failed-before-output", nativeCode: "TEST_ZERO_OUTPUT" },
  });
  expect(record.fallback).toMatchObject({
    number: 2, modelId: "hifi", backend: "geniex_llama_cpp", computeUnit: "npu",
    lane: "htp", result: "success",
  });
  expect(record.finalModel).toMatchObject({ modelId: "hifi", attemptNumber: 2 });
  expect(record.attemptLimit).toBe(FALLBACK_ATTEMPT_LIMIT);
  // The cleanup receipt is identified by the serial of the session that failed.
  expect(record.cleanup).toMatchObject({
    status: "confirmed-clean", receiptSessionSerial: 1, receiptOutcome: "released", authorized: true,
  });
});

it("keeps ONE logical user turn: both attempts render the same messages, unmutated", async () => {
  const h = harness();
  const before = JSON.stringify(h.request.messages);
  await runGenerationWithFallback(h.request, h.ports);

  expect(h.calls.generate).toHaveLength(2);
  // The same array, by reference: the executor builds no prompt of its own and
  // appends no second copy of the user's message.
  expect(h.calls.generate[1].messages).toBe(h.calls.generate[0].messages);
  expect(h.calls.generate[0].messages).toBe(h.request.messages);
  expect(JSON.stringify(h.request.messages)).toBe(before);
  // And no port exists through which a failed attempt could have written an
  // assistant message: persistence is the caller's, and the caller only sees a
  // result when an attempt succeeded.
  expect(Object.keys(h.ports)).not.toContain("saveMessage");
});

it("acquires fresh checks twice when it waited for a confirmation, once when it did not", async () => {
  const asked = harness();
  await runGenerationWithFallback(asked.request, asked.ports);
  expect(asked.records[0].fresh.map((f) => f.round)).toEqual(["pre-consent", "final"]);
  expect(asked.records[0].fresh.every((f) => f.decision.allowed)).toBe(true);

  const input = plannerInput();
  const profile = htpProfile(input);
  profile.askBeforeFallback = false;
  const auto = harness({ profile });
  await runGenerationWithFallback(auto.request, auto.ports);
  expect(auto.records[0].fresh.map((f) => f.round)).toEqual(["pre-consent"]);
});

// ── Consent ──────────────────────────────────────────────────────────────

it("proceeds without a dialog when askBeforeFallback is off", async () => {
  const input = plannerInput();
  const profile = htpProfile(input);
  profile.askBeforeFallback = false;
  const h = harness({ profile });

  const out = await runGenerationWithFallback(h.request, h.ports);
  expect(out.result.text).toBe("the fallback's answer");
  expect(h.calls.consent).toBe(0);
  expect(h.records[0].consent).toMatchObject({ required: false, granted: null });
});

it("stops at the primary failure when the user declines, loading nothing", async () => {
  const h = harness({ consent: async () => false });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
    "the runtime produced no tokens",
  );
  expect(h.calls.load).toEqual([]);
  expect(h.calls.generate).toHaveLength(1);
  expect(h.records[0].stage).toBe("consent");
  expect(h.records[0].terminal).toMatchObject({ reason: "consent-declined" });
  expect(h.records[0].consent).toMatchObject({ required: true, granted: false });
});

it("declines rather than hanging on a surface that cannot ask", async () => {
  // What `requestFallbackConsent(proposal, false)` does for the assist surface.
  const h = harness({ consent: async () => false });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.records[0].terminal).toMatchObject({ reason: "consent-declined" });
});

// ── Output state ─────────────────────────────────────────────────────────

it("forbids a fallback once any output was emitted, and never asks for cleanup", async () => {
  const h = harness({
    generate: [
      async (_n, onToken) => {
        onToken?.("half ");
        throw new AttemptFailureError("generation-failed-before-output", "died mid-stream");
      },
    ],
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow("died mid-stream");
  expect(h.calls.cleanup).toBe(0);
  expect(h.calls.consent).toBe(0);
  expect(h.calls.load).toEqual([]);
  expect(h.records[0].primary?.output).toBe("partial");
  expect(h.records[0].terminal).toMatchObject({ reason: "partial-output" });
});

it("treats an unobservable output state as terminal, exactly like partial output", async () => {
  // No token callback: the assist surface. Nothing can say whether tokens were
  // produced, so nothing may be concluded from their absence.
  const h = harness({ onToken: undefined });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.cleanup).toBe(0);
  expect(h.records[0].primary?.output).toBe("unknown");
  expect(h.records[0].stage).toBe("ineligible");
});

it("treats an unclassified throw as unknown, which is terminal", async () => {
  const h = harness({
    generate: [async () => { throw new Error("some native string nobody typed"); }],
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
    "some native string nobody typed",
  );
  expect(h.calls.cleanup).toBe(0);
  expect(h.records[0].primary?.failure?.kind).toBe("unknown");
  expect(classifyAttemptFailure(new Error("x")).kind).toBe("unknown");
});

// ── Cleanup ──────────────────────────────────────────────────────────────

it("blocks a fallback when no receipt was produced for the failed session", async () => {
  const h = harness({ receipt: () => null, live: () => primarySession(plannerInput()) });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.load).toEqual([]);
  expect(h.records[0].stage).toBe("cleanup");
  expect(h.records[0].terminal).toMatchObject({ reason: "cleanup-unconfirmed" });
  expect(h.records[0].cleanup).toMatchObject({ authorized: false, receiptSessionSerial: null });
});

it("blocks a fallback on a STALE receipt — one about a different session serial", async () => {
  const h = harness({
    receipt: (required) => releasedReceipt({ ...required, serial: required.serial + 1 }),
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.load).toEqual([]);
  expect(h.records[0].terminal).toMatchObject({ reason: "cleanup-unconfirmed" });
  expect(h.records[0].cleanup?.reason).toMatch(/different session/i);
});

it("blocks a fallback when a FAILED teardown is reported", async () => {
  const h = harness({
    receipt: (session) =>
      cleanupReceipt({
        backend: session.backend, session, requestedAt: 1, completedAt: 2, jsStateCleared: false,
        native: {
          attempted: true, proof: "none", ownershipEmpty: false, steps: [],
          errorCode: "DESTROY_FAILED", errorMessage: "the wrapper did not let go", details: {},
        },
      }),
    live: () => primarySession(plannerInput()),
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.records[0].cleanup?.status).toBe("failed");
  expect(h.calls.load).toEqual([]);
});

it("blocks a fallback when a session is still live, whatever the receipt says", async () => {
  const stillThere = primarySession(plannerInput());
  const h = harness({ live: () => stillThere });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.records[0].cleanup?.authorized).toBe(false);
  expect(h.calls.load).toEqual([]);
});

it("blocks a fallback when the teardown itself throws", async () => {
  const h = harness();
  const ports = { ...h.ports, cleanup: async () => { throw new Error("binder died"); } };
  await expect(runGenerationWithFallback(h.request, ports)).rejects.toThrow(
    "the runtime produced no tokens",
  );
  expect(h.records[0].terminal?.detail).toMatch(/binder died/);
});

// ── One hop per SESSION ──────────────────────────────────────────────────

// The executor's bound is per RUN, and a run reads the LOADED session as its
// primary — so on the turn after a successful fallback the primary IS the
// fallback. Descending one lane again on each of two turns walks the session
// two lanes down with every run honestly reporting one hop, which is the
// multi-hop chain this project has deliberately not built.
it("refuses a second hop from a session a fallback itself opened", async () => {
  const live = primarySession(plannerInput());
  const h = harness({
    session: live,
    stickySession: () => ({
      sessionSerial: live.serial,
      openedAt: 1_700_000_000_000,
      runId: "fb-earlier",
      primaryModelId: "qairt-row",
      primaryModelName: "QAIRT 4B",
      primaryLane: "qairt",
      failureClass: "generation-failed-before-output",
      reason: "no tokens were produced",
      fallbackModelId: live.modelId,
      fallbackModelName: "GenieX GGUF 4B",
      fallbackBackend: live.backend,
      fallbackComputeUnit: "hybrid",
      generated: true,
      stoppedAtStall: null,
      originConversationId: "conv-a",
    }),
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
    "the runtime produced no tokens",
  );
  expect(h.records[0].stage).toBe("no-target");
  expect(h.records[0].terminal).toMatchObject({ reason: "exhausted" });
  expect(h.records[0].terminal?.detail).toMatch(/one hop per session/i);
  // The provenance a reader needs to find the run that made it sticky.
  expect(h.records[0].terminal?.detail).toMatch(/fb-earlier/);
  expect(h.calls.load).toEqual([]);
  // Refused BEFORE the teardown, deliberately: there is no point releasing a
  // session for a transition that is already refused, and leaving it loaded is
  // what keeps the claim live for `/fallback-retry-primary` to name.
  expect(h.calls.cleanup).toBe(0);
  expect(h.calls.consent).toBe(0);
});

it("still refuses after the eligibility screen, so the record says it was eligible", async () => {
  const live = primarySession(plannerInput());
  const h = harness({
    session: live,
    stickySession: () => ({
      sessionSerial: live.serial,
      openedAt: 1,
      runId: "fb-earlier",
      primaryModelId: "qairt-row",
      primaryModelName: "QAIRT 4B",
      primaryLane: "qairt",
      failureClass: "generation-failed-before-output",
      reason: "none",
      fallbackModelId: live.modelId,
      fallbackModelName: null,
      fallbackBackend: live.backend,
      fallbackComputeUnit: "hybrid",
      generated: true,
      stoppedAtStall: null,
      originConversationId: null,
    }),
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.records[0].primary?.eligibility?.allowed).toBe(true);
});

// A claim about an older session must not refuse a hop the loaded one is
// entitled to: the two reads reach the rule separately.
it("permits a hop when the claim describes another session", async () => {
  const live = primarySession(plannerInput());
  const h = harness({
    session: live,
    stickySession: () => ({
      sessionSerial: live.serial + 100,
      openedAt: 1,
      runId: "fb-older",
      primaryModelId: "qairt-row",
      primaryModelName: "QAIRT 4B",
      primaryLane: "qairt",
      failureClass: "generation-failed-before-output",
      reason: "none",
      fallbackModelId: null,
      fallbackModelName: null,
      fallbackBackend: "llama_cpp",
      fallbackComputeUnit: "cpu",
      generated: true,
      stoppedAtStall: null,
      originConversationId: null,
    }),
  });
  const outcome = await runGenerationWithFallback(h.request, h.ports);
  expect(outcome.fallback).toBeTruthy();
  expect(h.records[0].stage).toBe("fallback-succeeded");
});

// ── Cancellation ─────────────────────────────────────────────────────────

it("stops before cleanup when the run is already cancelled", async () => {
  const h = harness({ cancelled: () => true });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.cleanup).toBe(0);
  expect(h.records[0].terminal).toMatchObject({ reason: "cancelled" });
});

it("stops after cleanup when cancellation arrives during it, and does not ask for consent", async () => {
  // Clear at the first checkpoint (before eligibility), set from the second on.
  const h = harness({ cancelled: (n) => n > 1 });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.cleanup).toBe(1);
  expect(h.calls.consent).toBe(0);
  expect(h.records[0].stage).toBe("cleanup");
  expect(h.records[0].terminal).toMatchObject({ reason: "cancelled" });
});

it("keeps the cancellation latch once set, so a granted consent cannot revive the run", async () => {
  // Cancelled only ONCE, while the confirmation is on screen. A latch that read
  // the signal fresh at every checkpoint would see it clear again and proceed.
  let seen = 0;
  const h = harness({
    consent: async () => { seen = 1; return true; },
    cancelled: () => (seen === 1 ? ((seen = 2), true) : false),
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.load).toEqual([]);
  expect(h.records[0].terminal).toMatchObject({ reason: "cancelled" });
});


it("stops after the fallback target's LOAD when the Stop landed during it", async () => {
  // docs/BUGS.md #49. The load is the longest wait in the run and was the only
  // one with no latch after it, and the engine's own stop flag is cleared at
  // the top of every generation — so a Stop pressed during the load set a flag
  // that the generation it was meant to prevent then destroyed, and the
  // fallback answered a turn the user had cancelled.
  //
  // Cancelled only from the moment the load starts, so every checkpoint before
  // it is clear and the run genuinely reaches the load.
  let loading = false;
  const h = harness({
    load: async () => {
      loading = true;
    },
    cancelled: () => loading,
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
    "the runtime produced no tokens",
  );
  // The load happened; the generation did not.
  expect(h.calls.load).toHaveLength(1);
  expect(h.calls.generate).toHaveLength(1);
  expect(h.records[0].stage).toBe("fallback-load");
  expect(h.records[0].terminal).toMatchObject({ reason: "cancelled" });
  expect(h.records[0].terminal?.detail).toMatch(/while the fallback target was loading/);
  // And the record says no bytes were produced, rather than leaving it unknown.
  expect(h.records[0].fallback?.output).toBe("none");
});

// ── Awaiting consent: what the approval is good for ──────────────────────

it("refuses an approval once the turn that asked no longer owns the engine", async () => {
  // Not a cancellation: nobody pressed Stop. The turn ENDED — a teardown, the
  // app backgrounded, a superseding assist invocation — so there is nobody to
  // show an answer to and nobody whose approval this was.
  const h = harness({
    consent: async () => true,
    ownerStillLive: () => false,
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
    "the runtime produced no tokens",
  );
  expect(h.calls.consent).toBe(1);
  expect(h.calls.load).toEqual([]);
  expect(h.records[0].stage).toBe("consent");
  expect(h.records[0].terminal).toMatchObject({ reason: "fresh-check-refused" });
  expect(h.records[0].terminal?.detail).toMatch(/no longer owns the engine/);
  // The approval is recorded as given. It was — it is the state it was given
  // about that went away, and erasing the grant would misreport the user.
  expect(h.records[0].consent).toMatchObject({ required: true, granted: true });
});

it("refuses an approval when a session was created while the dialog was open", async () => {
  // A model activation from Manage Models is not a turn and takes no claim: it
  // waits on the engine lock, which is free while a promise is parked, and
  // builds a session. The target was chosen, and the user asked, about an
  // engine holding nothing.

  let asked = false;
  const intruder: LoadedSessionIdentity = {
    serial: 99,
    backend: "llama_cpp",
    modelId: "something-else",
    installationKey: null,
    filePath: "/files/models/intruder.gguf",
    computeUnit: "cpu",
    loadFingerprint: null,
    loadedAt: 1,
  };
  const h = harness({
    consent: async () => {
      asked = true;
      return true;
    },
  });
  // Delegating until the question has been answered, so the primary read and
  // the cleanup authorization see exactly what they normally would: the
  // intruder appears only in the window the dialog was open.
  const ports = {
    ...h.ports,
    loadedSession: () => (asked ? intruder : h.ports.loadedSession()),
  };
  await expect(runGenerationWithFallback(h.request, ports)).rejects.toThrow(
    "the runtime produced no tokens",
  );
  expect(h.calls.load).toEqual([]);
  expect(h.records[0].terminal).toMatchObject({ reason: "fresh-check-refused" });
  expect(h.records[0].terminal?.detail).toMatch(/created while the confirmation was open/);
});

it("records the owner state as awaiting-consent while the dialog is up", async () => {
  const h = harness({ consent: async () => true });
  await runGenerationWithFallback(h.request, h.ports);
  // Cleaning up, then parked on the question, then generating again. The
  // middle one is the state that cannot be derived from anything else: nothing
  // is decoding and the turn is still live.
  // Four states, and `loading` is the one the device needed: the executor used
  // to go straight back to `generating` when consent returned, so a turn
  // stranded in a multi-gigabyte load was indistinguishable from one producing
  // tokens.
  expect(h.calls.ownerStates).toEqual([
    "cleaning-up", "awaiting-consent", "loading", "generating",
  ]);
});

it("stamps the run with the surface and the logical turn that asked for it", async () => {
  const h = harness({ consent: async () => true });
  await runGenerationWithFallback(h.request, h.ports);
  expect(h.records[0]).toMatchObject({ surface: "chat", turnId: "chat-turn-test" });
});

// ── Target drift ─────────────────────────────────────────────────────────

it("refuses a target whose row has been removed since the plan", async () => {
  const h = harness();
  const gone = plannerInput();
  gone.installed = gone.installed.filter((m) => m.id !== "hifi");
  h.setInput(gone);
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.load).toEqual([]);
  expect(h.calls.consent).toBe(0);
  expect(h.records[0].stage).toBe("no-target");
});

it("refuses a target whose exact provenance changed since the plan", async () => {
  const h = harness();
  const replaced = plannerInput();
  replaced.installed.find((m) => m.id === "hifi")!.filePath = "/models/replacement.gguf";
  h.setInput(replaced);
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.load).toEqual([]);
  expect(h.records[0].stage).toBe("no-target");
});

it("refuses when a fresh check turns negative, without asking the user first", async () => {
  const h = harness();
  const ports = {
    ...h.ports,
    payloadCheck: async () => ({ status: "refused" as const, reason: "the bundle is gone" }),
  };
  await expect(runGenerationWithFallback(h.request, ports)).rejects.toThrow();
  expect(h.calls.consent).toBe(0);
  expect(h.calls.load).toEqual([]);
  expect(h.records[0].stage).toBe("no-target");
  expect(h.records[0].skipped).toMatchObject([{ lane: "htp", code: "payload-refused" }]);
  expect(h.records[0].fresh[0].decision.reason).toMatch(/the bundle is gone/);
});

it("refuses when no fresh planner input can be acquired", async () => {
  const h = harness();
  const ports = { ...h.ports, plannerInput: async () => null };
  await expect(runGenerationWithFallback(h.request, ports)).rejects.toThrow();
  expect(h.records[0].stage).toBe("fresh-checks");
});

// ── Compute lane ─────────────────────────────────────────────────────────

it("loads the exact compute lane the profile selected, not the one that was loaded before", async () => {
  const input = plannerInput();
  const profile = defaultFallbackProfile();
  profile.mode = "custom";
  // GPU, with the HTP slot left empty: the primary ran on the NPU and nothing
  // about that may reach the fallback's binding.
  profile.custom.gpu = buildFallbackChoices(input).options.gpu.find(
    (o) => o.selection.computeUnit === "gpu",
  )!.selection;
  const h = harness({ profile });
  await runGenerationWithFallback(h.request, h.ports);
  expect(h.calls.load).toEqual([{ modelId: "hifi", computeUnit: "gpu", lane: "gpu" }]);
});

// ── Thinking preference ──────────────────────────────────────────────────

it("uses the FALLBACK model's own thinking preference and drops the primary's", async () => {
  const h = harness({ thinkingMode: async () => true });
  await runGenerationWithFallback(h.request, h.ports);
  // The primary was asked with the value the caller computed for it.
  expect(h.calls.generate[0].options.enableThinking).toBe(false);
  // The fallback is asked with the value read AFTER its own session existed.
  expect(h.calls.generate[1].options.enableThinking).toBe(true);
  // And it is read after the load, never before: the preference belongs to the
  // loaded row, and `thinking-mode` reads the loaded session.
  expect(h.calls.order.indexOf("thinkingMode")).toBeGreaterThan(h.calls.order.indexOf("load"));
});

it("sends no thinking flag at all when the fallback model has no preference", async () => {
  const h = harness({ thinkingMode: async () => undefined });
  await runGenerationWithFallback(h.request, h.ports);
  expect("enableThinking" in h.calls.generate[1].options).toBe(false);
});

it("passes the surface's own suppression through to the fallback model's reading", async () => {
  const suppressed: boolean[] = [];
  const h = harness({ suppressThinking: true });
  const ports: FallbackExecutorPorts = {
    ...h.ports,
    thinkingMode: async (args) => { suppressed.push(args.suppressed); return false; },
  };
  await runGenerationWithFallback(h.request, ports);
  expect(suppressed).toEqual([true]);
  expect(h.calls.generate[1].options.enableThinking).toBe(false);
});

// ── The attempt limit ────────────────────────────────────────────────────

it("keeps the last step loaded and stops when nothing is left on the list", async () => {
  const h = harness({
    generate: [
      async () => { throw new AttemptFailureError("generation-failed-before-output", "primary died"); },
      async () => { throw new AttemptFailureError("generation-failed-before-output", "fallback died too"); },
    ],
  });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow("primary died");
  // Two generations, one load, one cleanup. Nothing repeats.
  expect(h.calls.generate).toHaveLength(2);
  expect(h.calls.load).toHaveLength(1);
  expect(h.calls.cleanup).toBe(1);
  expect(h.records[0].stage).toBe("fallback-generate");
  expect(h.records[0].terminal).toMatchObject({ reason: "exhausted" });
  expect(h.records[0].fallback).toMatchObject({ result: "failed", output: "none" });
  expect(h.records[0].fallback?.failure?.reason).toBe("fallback died too");
});

it("stops when a step fails to LOAD and nothing proves that it left nothing", async () => {
  const h = harness({ load: async () => { throw new Error("GenieX refused the bundle"); } });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow("the runtime produced no tokens");
  expect(h.calls.load).toHaveLength(1);
  expect(h.calls.generate).toHaveLength(1);
  expect(h.records[0].stage).toBe("fallback-load");
});

it("bounds the budget at the primary and two rounds of the list", () => {
  expect(FALLBACK_ATTEMPT_LIMIT).toBe(15);
});

// ── Target selection is one hop down the profile's own order ─────────────

it("only ever proposes a lane BELOW the primary's, and never promotes", () => {
  const input = plannerInput();
  const choices = buildFallbackChoices(input);
  const profile = defaultFallbackProfile();
  profile.mode = "custom";
  profile.custom.qairt = choices.options.qairt[0].selection;
  profile.custom.htp = choices.options.htp[0].selection;

  expect(oneHopFallbackTarget({ lane: "qairt" }, profile, choices)).toMatchObject({ target: { lane: "htp" } });
  // From HTP the only configured lane above is skipped, not chosen.
  expect(oneHopFallbackTarget({ lane: "htp" }, profile, choices).target).toBeNull();
  // CPU is the floor: there is nothing below it.
  const fromCpu = oneHopFallbackTarget({ lane: "cpu" }, profile, choices);
  expect(fromCpu.target).toBeNull();
  expect((fromCpu as { reason: string }).reason).toMatch(/last lane/);
});

it("skips a lane left as None and stops at a saved choice that no longer resolves", () => {
  const input = plannerInput();
  const choices = buildFallbackChoices(input);
  const profile = defaultFallbackProfile();
  profile.mode = "custom";
  profile.custom.cpu = choices.options.cpu[0].selection;
  // htp and gpu are None, so the search reaches cpu.
  expect(oneHopFallbackTarget({ lane: "qairt" }, profile, choices)).toMatchObject({ target: { lane: "cpu" } });

  // A saved HTP choice that has drifted stops the search; the CPU slot below it
  // is NOT silently used instead.
  profile.custom.htp = {
    ...choices.options.htp[0].selection,
    model: { ...choices.options.htp[0].selection.model, filePath: "/gone.gguf" },
  };
  const drifted = oneHopFallbackTarget({ lane: "qairt" }, profile, choices);
  expect(drifted.target).toBeNull();
  expect((drifted as { reason: string }).reason).toMatch(/no longer resolves/);
});

it("has no fallback at all when the profile selects nothing below the primary", async () => {
  // Custom mode with every slot left as None. Recommended mode is a different
  // case and is covered below, because the planner DOES recommend a CPU lane.
  const empty = defaultFallbackProfile();
  empty.mode = "custom";
  const h = harness({ profile: empty });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.consent).toBe(0);
  expect(h.calls.load).toEqual([]);
  expect(h.records[0].stage).toBe("no-target");
});

it("uses the planner's own recommendation in recommended mode, without inventing one", async () => {
  // The default profile. The planner recommends no HTP or GPU lane here (both
  // need positive compute evidence it is not willing to recommend on), so the
  // first lane below QAIRT with a recommendation is CPU.
  const input = plannerInput();
  const choices = buildFallbackChoices(input);
  expect(choices.recommended.htp).toBeNull();
  expect(choices.recommended.cpu).not.toBeNull();
  const h = harness({ profile: defaultFallbackProfile() });
  await runGenerationWithFallback(h.request, h.ports);
  expect(h.calls.load).toEqual([
    { modelId: choices.recommended.cpu!.model.id, computeUnit: "cpu", lane: "cpu" },
  ]);
});

// ── The primary's identity ───────────────────────────────────────────────

it("reads the primary target from the SESSION, and refuses what has no lane", () => {
  const input = plannerInput();
  const session = primarySession(input);
  expect(primaryExecutionTarget(session, input)).toMatchObject({ target: { lane: "qairt" } });
  expect(primaryExecutionTarget({ ...session, modelId: null }, input).target).toBeNull();
  expect(primaryExecutionTarget({ ...session, modelId: "vanished" }, input).target).toBeNull();
  // Hybrid is HTP *and* CPU; it is not a position in the lane order.
  const hybrid = primaryExecutionTarget(
    { ...session, modelId: "hifi", backend: "geniex_llama_cpp", computeUnit: "hybrid" },
    input,
  );
  expect(hybrid.target).toBeNull();
  expect((hybrid as { reason: string }).reason).toMatch(/hybrid/);
});

it("does not fall back for a turn with no conversation or message identity", async () => {
  const h = harness({ userMessageId: null });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
  expect(h.calls.cleanup).toBe(0);
  expect(h.records[0].stage).toBe("no-primary-identity");
});

// ── A successful primary ─────────────────────────────────────────────────

it("records a successful primary and touches nothing else", async () => {
  const h = harness({ generate: [async () => completion("answered first time")] });
  const out = await runGenerationWithFallback(h.request, h.ports);
  expect(out.result.text).toBe("answered first time");
  expect(out.fallback).toBeUndefined();
  expect(h.calls).toMatchObject({ cleanup: 0, consent: 0, load: [], thinkingMode: 0 });
  expect(h.records[0].stage).toBe("primary-succeeded");
  expect(h.records[0].primary).toBeNull();
  expect(h.records[0].terminal).toBeNull();
});

// ── The failure-injection seam ───────────────────────────────────────────

describe("failure injection", () => {
  const inject = (c: FallbackInjection["case"]) => (): FallbackInjection => ({ case: c, oneShot: true });

  it("is the identity function when nothing is armed", () => {
    const h = harness();
    expect(applyFailureInjection(h.ports, () => null)).toBe(h.ports);
  });

  it("drives the whole success path from a working primary", async () => {
    // ONE generator: the injected failure replaces the primary call before it
    // reaches the ports, so the first call the ports see is the fallback's.
    const h = harness({ generate: [async () => completion("fallback answer")] });
    const out = await runGenerationWithFallback(
      h.request,
      applyFailureInjection(h.ports, inject("fail-before-output")),
    );
    expect(out.result.text).toBe("fallback answer");
    expect(out.fallback?.failureClass).toBe("generation-failed-before-output");
    // The injected failure replaced the FIRST call, so the real generator for
    // the second attempt ran. One generate reached the ports.
    expect(h.calls.generate).toHaveLength(1);
  });

  it("produces a real partial stream for the after-output case", async () => {
    const streamed: string[] = [];
    const h = harness({ onToken: (t) => streamed.push(t) });
    await expect(
      runGenerationWithFallback(h.request, applyFailureInjection(h.ports, inject("fail-after-output"))),
    ).rejects.toThrow(/fail-after-output/);
    expect(streamed).toEqual(["…"]);
    expect(h.calls.cleanup).toBe(0);
  });

  it("skips the teardown for the cleanup-unconfirmed case, leaving the primary loaded", async () => {
    const h = harness();
    await expect(
      runGenerationWithFallback(h.request, applyFailureInjection(h.ports, inject("cleanup-unconfirmed"))),
    ).rejects.toThrow();
    // The real cleanup port was never reached, so nothing was released.
    expect(h.calls.cleanup).toBe(0);
    expect(h.ports.loadedSession()).not.toBeNull();
    expect(h.calls.load).toEqual([]);
  });

  // The device-side companion to the failure bubble this record now feeds: the
  // bubble says "nothing was generated, no fallback was loaded, cleanup was not
  // confirmed", and these are the assertions that make each clause true rather
  // than reassuring. Stated as call counts on purpose — a port that is never
  // reached is the strongest form of "it did not happen".
  it("cleanup-unconfirmed stops dead: no second generation, no consent, no fresh checks, no receipt", async () => {
    const streamed: string[] = [];
    const h = harness({ onToken: (t) => streamed.push(t) });
    await expect(
      runGenerationWithFallback(h.request, applyFailureInjection(h.ports, inject("cleanup-unconfirmed"))),
    ).rejects.toThrow();

    // Zero model output. Not one token reached the observer, and the real
    // generate port was never reached at all: the decorator stood in for the
    // primary, and no second attempt followed it.
    expect(streamed).toEqual([]);
    expect(h.calls.generate).toHaveLength(0);
    expect(h.calls.order).toEqual([]);
    // No fallback, no consent dialog, no fresh planner evidence acquired.
    expect(h.calls.load).toEqual([]);
    expect(h.calls.consent).toBe(0);
    expect(h.records[0].fresh).toEqual([]);
    expect(h.records[0].consent).toBeNull();
    expect(h.records[0].proposed).toBeNull();
    expect(h.records[0].fallback).toBeNull();
    expect(h.records[0].finalModel).toBeNull();
    // And no cleanup receipt was invented for a teardown that never ran.
    expect(h.records[0].cleanup).toMatchObject({
      status: "unknown",
      receiptSessionSerial: null,
      receiptOutcome: null,
      authorized: false,
    });
    expect(h.records[0].stage).toBe("cleanup");
    expect(h.records[0].terminal).toMatchObject({ reason: "cleanup-unconfirmed" });
    // The record is bound to the ONE user turn, which is what lets the chat
    // attribute the bubble to that message and refuse to attribute it to any
    // other. See lib/llm/turn-failure.ts.
    expect(h.records[0].userMessageId).toBe(h.request.userMessageId);
  });

  it("builds the chat's failure record from exactly that run, marked as injected", async () => {
    const h = harness();
    await expect(
      runGenerationWithFallback(h.request, applyFailureInjection(h.ports, inject("cleanup-unconfirmed"))),
    ).rejects.toThrow();

    const failure = turnFailureFromExecution({
      reason: "Injected cleanup-unconfirmed (test failure injection).",
      userMessageId: h.request.userMessageId,
      record: h.records[0],
      consumedInjection: lastConsumedFallbackInjection(),
    });
    expect(failure).toMatchObject({
      stage: "cleanup",
      terminal: "cleanup-unconfirmed",
      fallbackAttempted: false,
      cleanupConfirmed: false,
      injectedCase: "cleanup-unconfirmed",
    });
    const copy = describeTurnFailure(failure, "en");
    expect(copy.body).toMatch(/refused to continue/i);
    expect(copy.details).toContain("Fallback model: not loaded");
    expect(copy.testInjection).toMatch(/TEST INJECTION/);
  });

  it("latches cancellation for the cancel-before-fallback case", async () => {
    const h = harness();
    await expect(
      runGenerationWithFallback(h.request, applyFailureInjection(h.ports, inject("cancel-before-fallback"))),
    ).rejects.toThrow();
    expect(h.calls.cleanup).toBe(0);
    expect(h.calls.load).toEqual([]);
  });

  it("is one-shot: picking it up disarms it, and records what it consumed", () => {
    const h = harness();
    expect(armFallbackFailureInjection("fail-before-output", "user-typed-input")).toEqual({
      armed: "fail-before-output",
      refused: null,
    });
    applyFailureInjection(h.ports);
    // Armed state is consumed by the decorator, so the next turn is ordinary.
    expect(applyFailureInjection(h.ports)).toBe(h.ports);
    // ...but the fact that a run WAS injected outlives the disarm, which is
    // what lets diagnostics distinguish a synthetic failure from a real one
    // after the fact. See lib/diagnostics/fallback-report.ts.
    expect(lastConsumedFallbackInjection()?.case).toBe("fail-before-output");
  });

  // Diagnostics said both "THIS RUN'S PRIMARY FAILURE WAS INJECTED" and "no
  // fallback attempted — the primary answered" about one screen, because the
  // consumed record was process-wide and the execution record was per run. The
  // decorator stamps the run that minted an id, which is the run it is about.
  it("stamps the consumed record with the run that consumed it", async () => {
    const h = harness({ generate: [async () => completion("fallback answer")] });
    await runGenerationWithFallback(
      h.request,
      applyFailureInjection(h.ports, inject("fail-before-output")),
    );
    expect(lastConsumedFallbackInjection()).toMatchObject({
      case: "fail-before-output",
      runId: "run-test",
    });
    expect(h.records[0].runId).toBe("run-test");
  });

  it("leaves the run id null when the decorated run never minted one", () => {
    const h = harness();
    // Decorated and consumed, but no run started, so there is no id to carry.
    // Null rather than a guess: a wrong id would be worse than none.
    applyFailureInjection(h.ports, inject("fail-before-output"));
    expect(lastConsumedFallbackInjection()).toMatchObject({ runId: null });
  });

  // ── The native-evidence fixtures ───────────────────────────────────────
  //
  // A different kind of fixture from the four above: these synthesize the
  // VALUE a real backend throws and hand it to the production classifier, so
  // what the executor receives is decided by the table and not by the seam.
  // The assertions are therefore about the table's verdict reaching the
  // contract — which is the whole claim the on-device fixtures make.

  it("marks the four shape cases as synthetic, and names the loaded lane", async () => {
    const h = harness();
    await expect(
      runGenerationWithFallback(h.request, applyFailureInjection(h.ports, inject("fail-after-output"))),
    ).rejects.toThrow();
    expect(h.records[0].primary?.failure).toMatchObject({
      nativeCode: "LODNARB_INJECTED_FAILURE",
      evidence: { source: "injected", operation: "generate" },
    });
    // Read off the live session rather than assumed, so the provenance never
    // names a lane that is not loaded.
    expect(h.records[0].primary?.failure?.evidence?.backend).toBe(
      h.ports.loadedSession()?.backend,
    );
  });

  it("native-qairt-generate-failed reaches the fallback through the real classifier", async () => {
    const h = harness({ generate: [async () => completion("fallback answer")] });
    const out = await runGenerationWithFallback(
      h.request,
      applyFailureInjection(h.ports, inject("native-qairt-generate-failed")),
    );
    expect(out.result.text).toBe("fallback answer");
    expect(h.records[0].primary?.failure).toMatchObject({
      kind: "generation-failed-before-output",
      // The runtime's own sentence, undecorated: a fixture whose message was
      // marked would be read differently by the classifier than the real thing.
      reason: "LLM generate failed: Text generation failed",
      nativeCode: "NPU_GENERATE_FAILED",
      evidence: { source: "native-code", recognised: true, backend: "qualcomm_npu" },
    });
    expect(h.records[0].primary?.eligibility).toEqual({ allowed: true, reason: "" });
    // Still marked as injected, by the channel that is run-attributed.
    expect(lastConsumedFallbackInjection()).toMatchObject({
      case: "native-qairt-generate-failed",
      runId: "run-test",
    });
  });

  it.each([
    ["native-qairt-prompt-too-long", "request-invalid"],
    ["native-llama-context-full", "request-invalid"],
    ["native-unrecognised-code", "unknown"],
  ] as const)("%s is terminal: %s, with no teardown and no consent", async (injected, kind) => {
    const h = harness();
    await expect(
      runGenerationWithFallback(h.request, applyFailureInjection(h.ports, inject(injected))),
    ).rejects.toThrow();
    expect(h.records[0].primary?.failure?.kind).toBe(kind);
    expect(h.records[0].stage).toBe("ineligible");
    expect(h.records[0].terminal).toMatchObject({ reason: "ineligible-failure" });
    expect(h.records[0].primary?.eligibility?.allowed).toBe(false);
    // Nothing was released, nobody was asked, nothing was loaded.
    expect(h.calls).toMatchObject({ cleanup: 0, consent: 0, load: [] });
  });

  it("says whether an unknown was recognised, which is the whole point of two of them", async () => {
    const h = harness();
    await expect(
      runGenerationWithFallback(h.request, applyFailureInjection(h.ports, inject("native-unrecognised-code"))),
    ).rejects.toThrow();
    expect(h.records[0].primary?.failure?.evidence).toMatchObject({
      recognised: false,
      source: "unrecognised",
    });
  });
});

// ── The process log slot ─────────────────────────────────────────────────

it("writes exactly one record per run into the process slot", async () => {
  const input = plannerInput();
  const profile = htpProfile(input);
  profile.askBeforeFallback = false;
  const h = harness({ profile });
  // The real writer, rather than the harness's capture.
  const ports: FallbackExecutorPorts = {
    ...h.ports,
    record: (r) => { require("../fallback-attempt-log").recordFallbackExecution(r); },
  };
  expect(lastFallbackExecution()).toBeNull();
  await runGenerationWithFallback(h.request, ports);
  expect(lastFallbackExecution()).toMatchObject({ runId: "run-test", stage: "fallback-succeeded" });
});

// ── The post-load boundary ───────────────────────────────────────────────
//
// Physical validation found a fallback run that loaded its target and then
// produced nothing: no tokens, no turn completion, and a resident GenieX
// session that Diagnostics could only describe as `unexplained-session` — a
// defect badge on a session LODNARB had built on purpose — while "Last fallback
// execution" still showed an older, unrelated run.
//
// Three separate properties were missing, and each gets its own assertions
// below:
//
//   1. the loaded fallback session was not CLAIMED until a generation on it
//      resolved, so every path between the load and that resolution left it
//      unaccounted for — and left `stickyFallbackRefusal` with no claim, so
//      the next turn was free to descend a SECOND profile lane from it;
//   2. the execution record was published only by `finish`, so a run that was
//      still running, or that stopped without reaching a terminal path, was
//      not in the slot at all;
//   3. the owner state said `generating` from the moment consent returned, so
//      a multi-gigabyte load was indistinguishable from decoding.

/** The route the next turn would take, decided by the real policy. */
function routeFor(claim: FallbackSessionClaim | null, live: LoadedSessionIdentity | null) {
  return nextTurnRoute({
    selected: { modelId: "qairt", displayName: "Qwen3-4B-Instruct-2507" },
    resident: live !== null,
    live,
    claim,
  });
}

describe("a fallback session that loaded is accounted for, whatever happens next", () => {
  it("claims it at the load and refines the claim when a generation answers", async () => {
    const h = harness();
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(out.fallback).toBeDefined();

    // Two writes, same serial: the session is claimed before anything can go
    // wrong with it, and the second adds only what a generation can say.
    expect(h.calls.fallbackSessions).toHaveLength(2);
    const [opened, answered] = h.calls.fallbackSessions;
    expect(opened.sessionSerial).toBe(answered.sessionSerial);
    // The load minted a NEW serial — the claim is about the fallback's own
    // session, never the one that just failed.
    expect(opened.sessionSerial).not.toBe(1);
    expect(opened.generated).toBe(false);
    expect(answered.generated).toBe(true);
    expect(opened.runId).toBe(answered.runId);
    expect(answered.primaryModelId).toBe("qairt");
    expect(answered.fallbackModelId).toBe("hifi");
    expect(answered.fallbackBackend).toBe("geniex_llama_cpp");
    // `openedAt` keeps meaning when the SESSION was opened, not when the claim
    // was last written.
    expect(answered.openedAt).toBe(opened.openedAt);

    // What the next turn does about it, decided by the real policy.
    const route = routeFor(answered, h.ports.loadedSession());
    expect(route.basis).toBe("sticky-fallback");
    expect(route.attention).toBe(false);
    expect(route.load).toBe(false);
  });

  it("still claims it when the fallback's own generation FAILS", async () => {
    const h = harness({
      generate: [
        async () => {
          throw new AttemptFailureError(
            "generation-failed-before-output",
            "the runtime produced no tokens",
            "TEST_ZERO_OUTPUT",
          );
        },
        async () => {
          throw new AttemptFailureError(
            "generation-failed-before-output",
            "the fallback lane died too",
            "TEST_FALLBACK_DEAD",
          );
        },
      ],
    });
    // The PRIMARY failure is what the caller hears, unchanged.
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      "the runtime produced no tokens",
    );

    // One write, at the load, and it does not claim an answer that never came.
    expect(h.calls.fallbackSessions).toHaveLength(1);
    const claim = h.calls.fallbackSessions[0];
    expect(claim.generated).toBe(false);
    expect(claim.fallbackModelName).toBeNull();

    // The whole point: a resident fallback session is NOT a defect, and its
    // one hop is spent, so the next turn cannot walk a second lane from it.
    const live = h.ports.loadedSession();
    expect(routeFor(claim, live).basis).toBe("sticky-fallback");
    expect(routeFor(null, live).basis).toBe("unexplained-session");
    const refusal = stickyFallbackRefusal(claim, live!);
    expect(refusal).not.toBeNull();
    expect(refusal?.reason).toMatch(/one hop per session/i);
    expect(refusal?.reason).toMatch(/has not produced an answer on it/);

    // And the record names the exact stage it stopped at.
    expect(h.records[0].stage).toBe("fallback-generate");
    expect(h.records[0].terminal).toMatchObject({ reason: "exhausted" });
    expect(h.records[0].finishedAt).not.toBeNull();
  });

  it("still claims it when a Stop lands while the target is loading", async () => {
    // The latch reads true at the checkpoint AFTER the load, which is the one
    // the load's own duration makes reachable.
    let loaded = false;
    const h = harness({
      load: async () => {
        loaded = true;
      },
      cancelled: () => loaded,
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      "the runtime produced no tokens",
    );
    expect(h.calls.load).toHaveLength(1);
    // The target deliberately stays loaded — tearing it down would turn a Stop
    // into a second multi-gigabyte load — so it has to be accounted for.
    expect(h.calls.fallbackSessions).toHaveLength(1);
    expect(h.calls.fallbackSessions[0].generated).toBe(false);
    expect(routeFor(h.calls.fallbackSessions[0], h.ports.loadedSession()).basis).toBe(
      "sticky-fallback",
    );
    expect(h.records[0].stage).toBe("fallback-load");
    expect(h.records[0].terminal).toMatchObject({ reason: "cancelled" });
  });

  it("records a stage and a reason when a port throws after the load", async () => {
    const h = harness();
    const ports: FallbackExecutorPorts = {
      ...h.ports,
      noteFallbackSession: () => {
        throw new Error("a reader nobody wrapped blew up");
      },
    };
    // The contract is unchanged: the caller hears the PRIMARY failure, never
    // the unexpected one.
    await expect(runGenerationWithFallback(h.request, ports)).rejects.toThrow(
      "the runtime produced no tokens",
    );
    const record = h.records[0];
    // The cursor's own stage, which is the exact step that threw — and a
    // terminal, so the run is not left looking like one still in flight.
    expect(record.stage).toBe("fallback-load");
    expect(record.finishedAt).not.toBeNull();
    expect(record.terminal?.reason).toBe("not-attempted");
    expect(record.terminal?.detail).toMatch(/threw at stage/);
    expect(record.terminal?.detail).toMatch(/fallback-load/);
    expect(record.terminal?.detail).toMatch(/a reader nobody wrapped blew up/);
    expect(record.terminal?.detail).toMatch(/No fallback rule was relaxed/);
  });
});

describe("a run in flight is readable before it finishes", () => {
  it("publishes the record with its current stage while the fallback generates", async () => {
    // A fallback generation that never resolves: the exact shape physically
    // observed, where the turn stayed on the animated generating state and the
    // diagnostics export described an older run instead of this one.
    let release!: (result: CompletionResult) => void;
    const parked = new Promise<CompletionResult>((resolve) => {
      release = resolve;
    });
    const h = harness({
      generate: [
        async () => {
          throw new AttemptFailureError(
            "generation-failed-before-output",
            "the runtime produced no tokens",
            "TEST_ZERO_OUTPUT",
          );
        },
        () => parked,
      ],
    });
    // The real slot, so this asserts what Diagnostics would actually read.
    const ports: FallbackExecutorPorts = { ...h.ports, record: recordFallbackExecution };
    const run = runGenerationWithFallback(h.request, ports);
    // Let the run reach the parked generation.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const inFlight = lastFallbackExecution();
    expect(inFlight).not.toBeNull();
    expect(inFlight?.runId).toBe("run-test");
    expect(inFlight?.stage).toBe("fallback-generate");
    expect(inFlight?.finishedAt).toBeNull();
    expect(inFlight?.terminal).toBeNull();
    // The fallback session it is generating on is already claimed.
    expect(h.calls.fallbackSessions).toHaveLength(1);
    // And the collapsed headline says so, rather than describing a stage the
    // run has long left or an older run entirely.
    const headline = fallbackHeadline({
      record: inFlight,
      injected: null,
      consumedInjection: null,
    });
    expect(headline.summary).toMatch(/in flight/);
    expect(headline.summary).toMatch(/fallback-generate/);
    expect(headline.attention).toBe(false);

    release(completion("finally"));
    await run;
    expect(lastFallbackExecution()?.stage).toBe("fallback-succeeded");
    expect(lastFallbackExecution()?.finishedAt).not.toBeNull();
  });

  it("advances the cursor through every stage it passes", async () => {
    const h = harness();
    await runGenerationWithFallback(h.request, h.ports);
    // The first publish is the run's own beginning, before any attempt.
    expect(h.calls.stages[0]).toBe("primary-generating");
    // Deduplicated, because `finish` republishes the stage it stops on.
    const seen = h.calls.stages.filter((s, i) => s !== h.calls.stages[i - 1]);
    expect(seen).toEqual([
      "primary-generating",
      "cleanup",
      "fresh-checks",
      "consent",
      "fresh-checks",
      "transition-gate",
      "fallback-load",
      "fallback-generate",
      "fallback-succeeded",
    ]);
  });
});

/**
 * The boundary build 1085 reproduced, and what it now does about it: the
 * fallback target LOADED, the cursor reached `fallback-generate`, and the
 * generation never came back and never threw. Every case here drives that
 * exact shape — a fallback `generate` that is a promise nobody resolves — and
 * asserts that crossing the 180 s zero-output bound ASKS the user rather than
 * ending the turn by itself.
 *
 * Two device realities are modelled separately and must never be conflated:
 *
 *   the cancel REACHES the runtime, and the abandoned call comes back
 *     → `parkedUntilCancelled()`, whose promise settles when the lane is asked
 *       to stop. This is what permits a teardown or a further load.
 *   the cancel does NOT reach it, and the call is gone for the life of the
 *   process
 *     → `parkedForever` with `cancelNeverSettles: true`, which is build 1085's
 *       own shape and must REFUSE every unsafe step.
 *
 * A case that parks a generation forever without `cancelNeverSettles` would
 * wait on a settlement that never comes, which is deliberate: the grace window
 * is a port and a test has to say which reality it is in.
 */
describe("a fallback generation that produces nothing", () => {
  /** A fallback attempt that neither resolves nor rejects, ever. */
  const parkedForever = () => new Promise<CompletionResult>(() => {});
  const primaryFails = async () => {
    throw new AttemptFailureError(
      "generation-failed-before-output",
      "the runtime produced no tokens",
      "TEST_ZERO_OUTPUT",
    );
  };

  /**
   * A generation that answers nothing on its own and comes back only when the
   * lane is asked to cancel — the ordinary device shape for a working cancel.
   */
  function parkedUntilCancelled() {
    let settle: (() => void) | null = null;
    const promise = new Promise<CompletionResult>((_resolve, reject) => {
      settle = () =>
        reject(new AttemptFailureError("user-cancelled", "the user cancelled this run"));
    });
    return {
      generate: () => promise,
      cancelGeneration: async () => {
        settle?.();
      },
    };
  }

  /**
   * Several parked generations where a cancel reaches only the one in flight.
   *
   * `parkedUntilCancelled` creates its promise eagerly, so using two of them
   * for two hops lets the first cancel reject the SECOND hop's promise before
   * that hop has started — which would turn a stall into a failure and hide
   * the thing the case is about.
   */
  function parkedChain() {
    const settles: (() => void)[] = [];
    let live = -1;
    return {
      generate: () => {
        const promise = new Promise<CompletionResult>((_resolve, reject) => {
          settles.push(() =>
            reject(new AttemptFailureError("user-cancelled", "the user cancelled this run")),
          );
        });
        live = settles.length - 1;
        return promise;
      },
      cancelGeneration: async () => {
        if (live >= 0) settles[live]();
      },
    };
  }

  /** A clock a case can move, so an interval boundary is an observable fact. */
  function clock(start = 1_700_000_000_000) {
    let t = start;
    return { now: () => t, advance: (ms: number) => void (t += ms), at: () => t };
  }

  /** A profile with a saved choice for every lane below QAIRT that resolves. */
  function chainProfile(input: PlannerInput): FallbackProfile {
    const choices = buildFallbackChoices(input);
    const profile = defaultFallbackProfile();
    profile.mode = "custom";
    for (const lane of ["htp", "gpu", "cpu"] as const) {
      const first = choices.options[lane][0];
      if (first) profile.custom[lane] = first.selection;
    }
    return profile;
  }

  const choose =
    (...answers: StallRecoveryChoice[]) =>
    async (prompt: StallRecoveryPrompt, n: number) =>
      stallRecoveryResponse(prompt, answers[n - 1] ?? "stop");

  // ── The threshold asks; it does not act ────────────────────────────────

  it("opens a recovery prompt at the threshold and cancels NOTHING before the answer", async () => {
    const parked = parkedUntilCancelled();
    let cancelsWhenAsked = -1;
    let cleanupsWhenAsked = -1;
    let stageWhenAsked = "";
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: async (prompt) => {
        // Read INSIDE the wait: this is the whole claim. At the moment the user
        // is asked, nothing has been cancelled, nothing has been released and
        // the generation is still in flight.
        cancelsWhenAsked = h.calls.cancelGeneration;
        cleanupsWhenAsked = h.calls.cleanup;
        stageWhenAsked = h.records[0].stage;
        return stallRecoveryResponse(prompt, "stop");
      },
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /produced no tokens/,
    );
    expect(h.calls.stallPrompts).toHaveLength(1);
    expect(cancelsWhenAsked).toBe(0);
    // One: the PRIMARY's, before the fallback was loaded. Nothing was torn down
    // for the stall.
    expect(cleanupsWhenAsked).toBe(1);
    expect(stageWhenAsked).toBe("stall-recovery-prompt");
    // And the owner says what it is doing, which is neither generating nor idle.
    expect(h.calls.ownerStates).toContain("awaiting-stall-decision");
  });

  it("tells the prompt everything it can observe, and nothing it cannot", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    const prompt = h.calls.stallPrompts[0];
    expect(prompt).toMatchObject({
      runId: "run-test",
      turnId: "chat-turn-test",
      surface: "chat",
      conversationId: "conv-1",
      // The session the FALLBACK load opened, not the primary's.
      sessionSerial: 2,
      attemptNumber: 2,
      intervalNumber: 1,
      modelName: "Qwen3-4B HiFi",
      laneLabel: "llama / HTP NPU",
      primaryModelName: "Qwen3-4B-Instruct-2507",
      primaryLaneLabel: "QAIRT / NPU",
      // Zero by construction: a single token cancels the bound.
      tokensObserved: 0,
      waitCount: 0,
      explicitRecoveryHops: 0,
    });
    // The engine's own cursor, verbatim — the line that separates a JS-side
    // wait on the mutex from a native call that has not answered.
    expect(prompt.progress).toMatch(/lane-dispatch/);
    // Only one lane is saved below QAIRT in the default test profile, and it is
    // the one already running, so there is nothing further to offer.
    expect(prompt.nextCandidate).toBeNull();
    expect(prompt.nextCandidateRefusal).toMatch(/No lane below/);
  });

  it("never opens a prompt once a token has arrived, however long the decode then takes", async () => {
    let release!: (result: CompletionResult) => void;
    const parked = new Promise<CompletionResult>((resolve) => {
      release = resolve;
    });
    const h = harness({
      // The deadline is armed and would expire immediately...
      stallFirstOutput: true,
      generate: [
        primaryFails,
        (_n, onToken) => {
          // ...but the attempt emits one token first, which cancels it. The
          // real timer's `cancel()` leaves `expired` permanently unresolved;
          // the harness asserts the executor's OWN guard by checking that no
          // prompt was opened even with an already-resolved deadline.
          onToken?.("h");
          return parked;
        },
      ],
    });
    const run = runGenerationWithFallback(h.request, h.ports);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    release(completion("hello at last"));
    const outcome = await run;
    expect(outcome.result.text).toBe("hello at last");
    expect(h.calls.stallPrompts).toHaveLength(0);
    expect(h.calls.cancelGeneration).toBe(0);
    expect(h.records[0].stallRecovery).toEqual([]);
    expect(h.records[0].stage).toBe("fallback-succeeded");
  });

  it("takes no second lane on its own: without a Try next fallback choice there is one hop", async () => {
    const parked = parkedUntilCancelled();
    const input = plannerInput();
    const h = harness({
      // A profile that DOES name a further lane, so the only thing stopping a
      // second hop is that nobody authorized one.
      profile: chainProfile(input),
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.load).toHaveLength(1);
    expect(h.records[0].recoveryHops).toEqual([]);
    expect(h.records[0].explicitRecoveryHops).toBe(0);
    expect(h.records[0].attemptLimit).toBe(FALLBACK_ATTEMPT_LIMIT);
  });

  // ── A. Stop run ───────────────────────────────────────────────────────

  it("A: cancels, ends the turn and leaves the model loaded", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("stop"),
    });
    // The PRIMARY failure is still what the caller hears — the stall is
    // recorded beside it, never substituted for it.
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /produced no tokens/,
    );
    const record = h.records[0];
    expect(h.calls.cancelGeneration).toBe(1);
    // ONE cleanup in the whole run: the primary's. Option A tears nothing down.
    expect(h.calls.cleanup).toBe(1);
    expect(record.stage).toBe("stall-recovery-prompt");
    expect(record.terminal?.reason).toBe("cancelled");
    expect(record.terminal?.detail).toMatch(/model was left loaded/i);
    expect(record.terminal?.detail).toMatch(/the runtime let go/);
    expect(record.fallback?.stall).toMatchObject({
      tokensObserved: 0,
      intervals: 1,
      choice: "stop",
      cancelRequested: true,
      cancelSettled: true,
    });
    // And the session it stalled on stays claimed, so Diagnostics does not call
    // a resident fallback session unexplained.
    expect(h.calls.fallbackSessions).toHaveLength(1);
    expect(h.calls.fallbackSessions[0].generated).toBe(false);
    // The session it left loaded is MARKED, which is what bounds the next turn
    // on it. Resident and bounded, not resident and silent (`docs/BUGS.md` #70).
    expect(h.calls.sessionStalled).toEqual([
      { sessionSerial: 2, waitedMs: 0, intervals: 1 },
    ]);
    expect(record.terminal?.detail).toMatch(/marked as stopped at this threshold/);
    // Nothing was unloaded: A's contract is "Stop run".
    expect(h.calls.load).toHaveLength(1);
  });

  it("A: says so honestly when the cancellation cannot be proved to have settled", async () => {
    const h = harness({
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [primaryFails, parkedForever],
      stallRecovery: choose("stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    const record = h.records[0];
    expect(record.fallback?.stall?.cancelSettled).toBe(false);
    expect(record.terminal?.detail).toMatch(/did NOT come back/);
    expect(record.terminal?.detail).not.toMatch(/the runtime let go/);
    expect(record.stallRecovery[0].cancel).toMatchObject({ settled: false, settledAfterMs: null });
  });

  it("A: reports a cancel that itself failed rather than swallowing it", async () => {
    const h = harness({
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [primaryFails, parkedForever],
      cancelGeneration: async () => {
        throw new Error("the bridge refused the cancel");
      },
      stallRecovery: choose("stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.records[0].fallback?.stall?.cancelError).toBe("the bridge refused the cancel");
    expect(h.records[0].terminal?.detail).toMatch(/The cancel itself also failed/);
  });

  // ── B. Stop run + unload model ────────────────────────────────────────

  it("B: cancels first, then authoritatively releases the exact stalled session", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("stop-and-unload"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    // Cancel BEFORE teardown, never the other way round: an unload issued over
    // an unresolved native generation queues behind it forever.
    expect(
      h.calls.order.filter((c) => c === "cancelGeneration" || c === "cleanup"),
    ).toEqual(["cleanup", "cancelGeneration", "cleanup"]);
    const interval = h.records[0].stallRecovery[0];
    expect(interval.cancel?.settled).toBe(true);
    expect(interval.cleanup).toMatchObject({
      attempted: true,
      status: "confirmed-clean",
      authorized: true,
    });
    expect(h.records[0].stage).toBe("stall-recovery-cleanup");
    expect(h.records[0].terminal?.reason).toBe("cancelled");
    expect(h.records[0].terminal?.detail).toMatch(/the receipt confirms it/);
  });

  it("B: refuses to claim an unload when the teardown is not confirmed", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      // The PRIMARY's teardown is attested; the stalled fallback session's is
      // not, which is exactly the shape a lane that cannot prove a release has.
      receipt: (s) => (s.serial === 1 ? releasedReceipt(s) : null),
      stallRecovery: choose("stop-and-unload"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.records[0].stallRecovery[0].cleanup).toMatchObject({
      attempted: true,
      authorized: false,
    });
    expect(h.records[0].terminal?.detail).toMatch(/NOT confirmed/);
    expect(h.records[0].terminal?.detail).toMatch(/does not claim the model was unloaded/);
  });

  it("B: does not tear anything down when the cancellation did not settle", async () => {
    const h = harness({
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [primaryFails, parkedForever],
      stallRecovery: choose("stop-and-unload"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    // One cleanup: the primary's. The stalled session was NOT touched.
    expect(h.calls.cleanup).toBe(1);
    expect(h.records[0].stallRecovery[0].cleanup).toMatchObject({
      attempted: false,
      authorized: false,
    });
    expect(h.records[0].terminal?.detail).toMatch(/The session was NOT torn down/);
    expect(h.records[0].terminal?.detail).toMatch(/Restarting the app/);
  });

  // ── C. Try next fallback ──────────────────────────────────────────────

  it("C: cancels, proves the release, and only then loads the next lane", async () => {
    const parked = parkedUntilCancelled();
    const input = plannerInput();
    const h = harness({
      profile: chainProfile(input),
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate, async () => completion("the second lane's answer")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
    });
    const out = await runGenerationWithFallback(h.request, h.ports);

    expect(out.result.text).toBe("the second lane's answer");
    // The order IS the safety property: ask, cancel, release, and only then
    // load. Nothing may be loaded over an unresolved native generation.
    expect(
      h.calls.order.filter((c) =>
        ["stallRecovery", "cancelGeneration", "cleanup", "load", "generate"].includes(c),
      ),
    ).toEqual([
      "generate",
      "cleanup",
      "load",
      "generate",
      "stallRecovery",
      "cancelGeneration",
      "cleanup",
      "load",
      "generate",
    ]);
    const record = h.records[0];
    // The automatic budget is untouched; the hop is counted as the user's.
    expect(record.attemptLimit).toBe(FALLBACK_ATTEMPT_LIMIT);
    expect(record.explicitRecoveryHops).toBe(1);
    expect(record.recoveryHops).toHaveLength(1);
    expect(record.recoveryHops[0]).toMatchObject({ number: 3, result: "success" });
    expect(record.fallback).toMatchObject({ number: 2, result: "failed" });
    expect(record.finalModel).toMatchObject({ attemptNumber: 3 });
    expect(record.stage).toBe("fallback-succeeded");
    // The hop's own fresh round, acquired after the release and bound to
    // attempt 3 rather than to attempt 2's target.
    expect(record.fresh.map((f) => f.round)).toEqual(["pre-consent", "final", "recovery"]);
    expect(record.fresh[2].decision.allowed).toBe(true);
    const interval = record.stallRecovery[0];
    expect(interval.cleanup).toMatchObject({ attempted: true, authorized: true });
    expect(interval.nextCandidate?.lane).toBe("gpu");
    expect(interval.freshCheck?.allowed).toBe(true);
    expect(interval.outcome).toMatch(/outside the automatic budget/);
  });

  it("C never rewrites the thread's model — one recovery hop, not a change of the conversation's choice", async () => {
    const parked = parkedUntilCancelled();
    const input = plannerInput();
    const h = harness({
      profile: chainProfile(input),
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate, async () => completion("the second lane's answer")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
      // The failed primary was the conversation's own thread model.
      routing: { requestedBy: "thread-override" },
    });
    const out = await runGenerationWithFallback(h.request, h.ports);

    expect(out.result.text).toBe("the second lane's answer");
    expect(h.records[0].recoveryHops).toHaveLength(1);
    const hopLane = h.records[0].stallRecovery[0].nextCandidate?.lane;
    expect(hopLane).toBe("gpu");
    // The ONLY thread choice is the one the confirmation took for attempt 2;
    // the recovery hop's lane is never written as the conversation's model.
    expect(h.calls.threadChoices.length).toBeLessThanOrEqual(1);
    expect(h.calls.threadChoices.map((c) => c.target.lane)).not.toContain(hopLane);
    // The hop's claim says the PROFILE chose its target, so routing reads it as
    // a fallback of the thread's model and nothing more.
    expect(h.calls.fallbackSessions.at(-1)?.routing).toEqual({
      requestedBy: "thread-override",
      targetChosenBy: "profile",
    });
    // The stored message can say the thread is still set to its own model.
    expect(out.fallback).toMatchObject({ recoveryHop: true, requestedBy: "thread-override" });
    expect(out.fallback?.userChoice).toBeUndefined();
  });

  it("C: refuses to start another model when the cancellation does not settle", async () => {
    const input = plannerInput();
    const h = harness({
      profile: chainProfile(input),
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [primaryFails, parkedForever],
      stallRecovery: choose("next-fallback"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    // Nothing released, nothing loaded. The authorization is still recorded.
    expect(h.calls.cleanup).toBe(1);
    expect(h.calls.load).toHaveLength(1);
    expect(h.records[0].explicitRecoveryHops).toBe(0);
    expect(h.records[0].recoveryHops).toEqual([]);
    expect(h.records[0].terminal?.reason).toBe("cleanup-unconfirmed");
    expect(h.records[0].terminal?.detail).toMatch(
      /another model cannot be loaded over an unresolved native generation/,
    );
  });

  it("C: refuses to start another model when the release cannot be confirmed", async () => {
    const parked = parkedUntilCancelled();
    const input = plannerInput();
    const h = harness({
      profile: chainProfile(input),
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      receipt: (s) => (s.serial === 1 ? releasedReceipt(s) : null),
      stallRecovery: choose("next-fallback"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    // The teardown WAS attempted — the cancel had settled, so it was safe to
    // try — and it could not be proved, so no model was loaded.
    expect(h.calls.cleanup).toBe(2);
    expect(h.calls.load).toHaveLength(1);
    // The user asked for a hop, so the authorization is counted even though no
    // attempt ran: the gap between the two numbers is the set of refusals.
    expect(h.records[0].explicitRecoveryHops).toBe(1);
    expect(h.records[0].recoveryHops).toEqual([]);
    expect(h.records[0].terminal?.reason).toBe("cleanup-unconfirmed");
    expect(h.records[0].terminal?.detail).toMatch(/could not safely be released/);
  });

  it("C: terminalizes cleanly when no eligible candidate remains", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      // The default profile saves ONE lane below QAIRT, and the stalled attempt
      // is already on it.
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.load).toHaveLength(1);
    expect(h.records[0].terminal?.reason).toBe("exhausted");
    expect(h.records[0].stage).toBe("no-target");
    expect(h.records[0].terminal?.detail).toMatch(/no further lane to authorize/);
    // The session WAS released: the user asked for a hop, the runtime was freed,
    // and only then was there nothing to use it for.
    expect(h.calls.cleanup).toBe(2);
    expect(h.records[0].explicitRecoveryHops).toBe(1);
  });

  it("C: each further hop needs its own explicit choice, and each is recorded", async () => {
    // Several parked generations in a row, where a cancel reaches only the one
    // actually in flight — cancelling a later attempt's promise before that
    // attempt starts would make the hop look like a failure rather than a stall.
    const chain = parkedChain();
    const input = plannerInput();
    const h = harness({
      profile: chainProfile(input),
      stallFirstOutput: true,
      generate: [
        primaryFails,
        chain.generate,
        chain.generate,
        async () => completion("the third lane's answer"),
      ],
      cancelGeneration: chain.cancelGeneration,
      stallRecovery: choose("next-fallback", "next-fallback"),
    });
    const out = await runGenerationWithFallback(h.request, h.ports);

    expect(out.result.text).toBe("the third lane's answer");
    // TWO prompts for TWO hops: a single authorization never chains.
    expect(h.calls.stallPrompts).toHaveLength(2);
    expect(h.calls.stallPrompts[0].attemptNumber).toBe(2);
    expect(h.calls.stallPrompts[1].attemptNumber).toBe(3);
    // Monotonic across attempts, so two intervals can never share a prompt id.
    expect(h.calls.stallPrompts.map((p) => p.intervalNumber)).toEqual([1, 2]);
    expect(new Set(h.calls.stallPrompts.map((p) => p.promptId)).size).toBe(2);
    // The second prompt knows how many hops the user has already authorized.
    expect(h.calls.stallPrompts[1].explicitRecoveryHops).toBe(1);
    const record = h.records[0];
    expect(record.explicitRecoveryHops).toBe(2);
    expect(record.recoveryHops.map((a) => a.number)).toEqual([3, 4]);
    expect(record.recoveryHops.map((a) => a.lane)).toEqual(["gpu", "cpu"]);
    expect(record.finalModel).toMatchObject({ attemptNumber: 4 });
    expect(record.attemptLimit).toBe(FALLBACK_ATTEMPT_LIMIT);
  });

  // ── D. Wait another 180 seconds ───────────────────────────────────────

  it("D: changes nothing — the same generation, session, owner and native call", async () => {
    let release!: (result: CompletionResult) => void;
    const parked = new Promise<CompletionResult>((resolve) => {
      release = resolve;
    });
    const sessionAt: (number | null)[] = [];
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, () => parked],
      stallRecovery: async (prompt, n) => {
        sessionAt.push(prompt.sessionSerial);
        if (n === 1) return stallRecoveryResponse(prompt, "wait");
        // The second interval: let the generation finally answer.
        release(completion("it answered in the end"));
        return stallRecoveryResponse(prompt, "wait");
      },
    });
    const out = await runGenerationWithFallback(h.request, h.ports);

    expect(out.result.text).toBe("it answered in the end");
    // ONE fallback generation: the wait re-raced the same promise rather than
    // starting anything.
    expect(h.calls.generate).toHaveLength(2);
    expect(h.calls.load).toHaveLength(1);
    expect(h.calls.cancelGeneration).toBe(0);
    // One cleanup in the run: the primary's. A wait releases nothing.
    expect(h.calls.cleanup).toBe(1);
    // The same session throughout, by serial.
    expect(sessionAt).toEqual([2, 2]);
    // No stall record on the attempt: the attempt was not ended by a stall. The
    // intervals themselves are the record of what happened.
    expect(h.records[0].fallback?.stall).toBeUndefined();
    expect(h.records[0].fallback?.result).toBe("success");
    // The second prompt was WITHDRAWN rather than answered: the generation it
    // was asking about settled while it was on screen, so its `wait` tap had
    // nothing left to be about. The answer survives either way, which is the
    // point — and the row says which of the two happened.
    expect(h.records[0].stallRecovery.map((i) => i.choice)).toEqual(["wait", "invalidated"]);
    expect(h.records[0].stallRecovery[1].invalidation).toMatchObject({
      reason: "settled-resolved",
    });
  });

  it("D: re-arms another full interval from the moment the user chose", async () => {
    const parked = parkedUntilCancelled();
    const c = clock();
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      now: c.now,
      stallRecovery: async (prompt, n) => {
        // The user takes ten seconds to answer the first prompt.
        if (n === 1) {
          c.advance(10_000);
          return stallRecoveryResponse(prompt, "wait");
        }
        return stallRecoveryResponse(prompt, "stop");
      },
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    const [first, second] = h.records[0].stallRecovery;
    // The new interval begins when the choice was made, not when the old one
    // expired — which is the whole of "another 180 seconds from Wait".
    expect(first.choice).toBe("wait");
    expect(first.nextIntervalStartedAt).toBe(first.choiceAt);
    expect(second.intervalStartedAt).toBe(first.nextIntervalStartedAt);
    expect(second.intervalStartedAt).toBe(first.thresholdCrossedAt + 10_000);
    // And it is the SAME bound, re-armed: every stall timer this run asked for
    // was for the full interval.
    expect(
      h.calls.timers.filter((t) => t.purpose === "stall-interval").map((t) => t.ms),
      // The primary's own bound first (it failed at once), then the two intervals.
    ).toEqual([
      STALL_RECOVERY_INTERVAL_MS,
      STALL_RECOVERY_INTERVAL_MS,
      STALL_RECOVERY_INTERVAL_MS,
    ]);
    expect(
      h.calls.timers.filter((t) => t.purpose === "cancel-settle").map((t) => t.ms),
    ).toEqual([STALL_CANCEL_SETTLE_GRACE_MS]);
  });

  it("D: a token during the extended wait prevents the next prompt", async () => {
    let emit!: (token: string) => void;
    let release!: (result: CompletionResult) => void;
    const h = harness({
      stallFirstOutput: true,
      generate: [
        primaryFails,
        (_n, onToken) => {
          emit = (token) => onToken?.(token);
          return new Promise<CompletionResult>((resolve) => {
            release = resolve;
          });
        },
      ],
      stallRecovery: async (prompt) => {
        // The decode comes to life while the prompt is on screen.
        emit("f");
        release(completion("finally"));
        return stallRecoveryResponse(prompt, "wait");
      },
    });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(out.result.text).toBe("finally");
    // Exactly one prompt: the re-armed interval saw a token and the zero-output
    // guard refused to open another.
    expect(h.calls.stallPrompts).toHaveLength(1);
    expect(h.calls.cancelGeneration).toBe(0);
    expect(h.records[0].fallback?.output).toBe("complete");
  });

  it("D: a second silent interval opens the prompt again", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("wait", "stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.stallPrompts).toHaveLength(2);
    expect(h.calls.stallPrompts[1].waitCount).toBe(1);
    expect(h.calls.stallPrompts[1].intervalNumber).toBe(2);
    expect(h.records[0].stallRecovery.map((i) => i.choice)).toEqual(["wait", "stop"]);
    expect(h.records[0].fallback?.stall?.intervals).toBe(2);
  });

  it("D: repeated waits stack no timers and open no duplicate prompts", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("wait", "wait", "wait", "stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    // Four intervals, four prompts, four stall timers — one per interval, never
    // two in flight — plus the primary's own, which its failure cancelled, and a
    // cancel-settle timer for the single cancellation.
    expect(h.calls.stallPrompts).toHaveLength(4);
    expect(h.calls.stallPrompts.map((p) => p.waitCount)).toEqual([0, 1, 2, 3]);
    expect(h.calls.timers.filter((t) => t.purpose === "stall-interval")).toHaveLength(5);
    // Every timer this run armed was cancelled exactly once, which is what
    // stops a repeated wait leaking one.
    expect(h.calls.timersCancelled).toBe(h.calls.timers.length);
    expect(h.records[0].stallRecovery).toHaveLength(4);
    expect(h.records[0].fallback?.stall?.intervals).toBe(4);
    // No arbitrary retry limit: the loop ended because the user ended it.
    expect(h.records[0].stallRecovery[3].choice).toBe("stop");
  });

  // ── Stale answers ─────────────────────────────────────────────────────

  it("ignores a response built for an EARLIER prompt instance", async () => {
    const parked = parkedUntilCancelled();
    let firstPrompt: StallRecoveryPrompt | null = null;
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: async (prompt, n) => {
        if (n === 1) {
          firstPrompt = prompt;
          return stallRecoveryResponse(prompt, "wait");
        }
        // A tap that was aimed at the FIRST interval, arriving at the second.
        // It names a real choice and a real run, and it answers a question that
        // is no longer being asked.
        return stallRecoveryResponse(firstPrompt!, "next-fallback");
      },
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    const second = h.records[0].stallRecovery[1];
    expect(second.choice).toBe("unanswered");
    expect(second.choiceAt).toBeNull();
    // Read as `stop`, which is the safe reading of "nobody answered this" — and
    // emphatically NOT as the `next-fallback` the stale value named.
    expect(h.calls.load).toHaveLength(1);
    expect(h.records[0].recoveryHops).toEqual([]);
    expect(h.records[0].terminal?.reason).toBe("cancelled");
    expect(second.outcome).toMatch(/No answer matched this prompt instance/);
    expect(h.records[0].fallback?.stall?.choice).toBeNull();
  });

  it("refuses a choice once the turn that opened the prompt has lost the engine", async () => {
    const parked = parkedUntilCancelled();
    let live = true;
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      ownerStillLive: () => live,
      stallRecovery: async (prompt) => {
        // The turn ends while the prompt is on screen — a teardown, a
        // superseding invocation, the app being backgrounded.
        live = false;
        return stallRecoveryResponse(prompt, "next-fallback");
      },
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.load).toHaveLength(1);
    expect(h.records[0].explicitRecoveryHops).toBe(0);
    expect(h.records[0].stallRecovery[0].outcome).toMatch(/no longer owns the engine/);
    expect(h.records[0].terminal?.reason).toBe("cancelled");
  });

  it("refuses a late Wait once the run has been cancelled", async () => {
    const parked = parkedUntilCancelled();
    let stopped = false;
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      cancelled: () => stopped,
      stallRecovery: async (prompt) => {
        stopped = true;
        return stallRecoveryResponse(prompt, "wait");
      },
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    // Not re-armed: a cancelled turn is not kept alive by a late Wait.
    expect(h.calls.stallPrompts).toHaveLength(1);
    expect(h.records[0].stallRecovery[0].outcome).toMatch(/cancelled while the prompt was open/);
    expect(h.records[0].terminal?.reason).toBe("cancelled");
  });

  // ── Late settlement ───────────────────────────────────────────────────

  it("notes a late settlement without changing the terminal it already recorded", async () => {
    let release!: (result: CompletionResult) => void;
    const parked = new Promise<CompletionResult>((resolve) => {
      release = resolve;
    });
    const h = harness({
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [primaryFails, () => parked],
      stallRecovery: choose("stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    const before = h.records[0].terminal;
    expect(h.records[0].fallback?.stall?.lateSettlement).toBeNull();
    expect(h.records[0].fallback?.stall?.cancelSettled).toBe(false);
    // The abandoned native call comes back long after the run gave up on it.
    release(completion("too late"));
    await new Promise((r) => setImmediate(r));
    const late = h.records[0].fallback?.stall?.lateSettlement;
    expect(late?.outcome).toBe("resolved");
    expect(late?.detail).toMatch(/was not shown/);
    // Diagnostic only: the terminal, the stage and the finish time are
    // untouched, and no result reached the caller.
    expect(h.records[0].terminal).toEqual(before);
    expect(h.records[0].stage).toBe("stall-recovery-prompt");
    expect(h.records[0].finalModel).toBeNull();
  });

  // ── Ownership ─────────────────────────────────────────────────────────

  it("records the owner's states in order, naming the decision wait as its own", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("wait", "stop-and-unload"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.ownerStates).toEqual([
      "cleaning-up",
      "awaiting-consent",
      "loading",
      "generating",
      // First interval: asked, then put straight back to generating by Wait.
      "awaiting-stall-decision",
      "generating",
      // Second interval: asked, then the teardown the user chose.
      "awaiting-stall-decision",
      "cleaning-up",
    ]);
  });
});

/**
 * Engine ownership across a recovery decision, over the REAL owner slot.
 *
 * The executor never releases the engine — the orchestrator does, once, in a
 * `finally` — so what these cases assert is the pair: the executor settles
 * exactly once on every recovery path, and the one release that follows finds
 * its own turn. The whole point of the state machine is that a decision wait
 * does not look idle, so the owner is read DURING the wait as well as after it.
 */
describe("engine ownership across a recovery decision", () => {
  const primaryFails = async () => {
    throw new AttemptFailureError(
      "generation-failed-before-output",
      "the runtime produced no tokens",
      "TEST_ZERO_OUTPUT",
    );
  };
  const parkedForever = () => new Promise<CompletionResult>(() => {});

  function parkedUntilCancelled() {
    let settle: (() => void) | null = null;
    const promise = new Promise<CompletionResult>((_resolve, reject) => {
      settle = () =>
        reject(new AttemptFailureError("user-cancelled", "the user cancelled this run"));
    });
    return {
      generate: () => promise,
      cancelGeneration: async () => {
        settle?.();
      },
    };
  }

  function chainProfile(input: PlannerInput): FallbackProfile {
    const profile = defaultFallbackProfile();
    const choices = buildFallbackChoices(input);
    profile.mode = "custom";
    for (const lane of ["htp", "gpu", "cpu"] as const) {
      const first = choices.options[lane][0];
      if (first) profile.custom[lane] = first.selection;
    }
    return profile;
  }

  /**
   * Acquire a real claim, run the executor on it the way the orchestrator
   * does, and release once in a `finally`.
   */
  async function ownedRun(options: Parameters<typeof harness>[0]) {
    const acquisition = acquireEngine({ surface: "chat", conversationId: "conv-1" });
    if (!acquisition.acquired) throw new Error("the engine was already held");
    const claim = acquisition.claim;
    const h = harness({
      ...options,
      owner: claim,
      ownerStillLive: () => claimIsLive(claim),
      onOwnerState: (state) => {
        transitionEngineOwner(claim, state);
      },
    });
    let threw = false;
    let releases = 0;
    try {
      await runGenerationWithFallback(h.request, h.ports);
    } catch {
      threw = true;
    } finally {
      // Exactly as `processMessage` does it: one release, in a `finally`, on
      // every terminal path.
      if (releaseEngine(claim)) releases++;
    }
    return { h, claim, threw, releases };
  }

  beforeEach(() => {
    __resetEngineOwnerForTests();
  });

  for (const choice of ["stop", "stop-and-unload", "next-fallback"] as const) {
    it(`releases the owner exactly once after the "${choice}" choice`, async () => {
      const parked = parkedUntilCancelled();
      const input = plannerInput();
      const { claim, threw, releases } = await ownedRun({
        // A profile that names a further lane, so the three paths differ only
        // in the choice the user made.
        profile: chainProfile(input),
        stallFirstOutput: true,
        generate: [
          primaryFails,
          parked.generate,
          // Reached only by the hop, and it answers — so that path ends in a
          // success rather than a terminal, and the release must still be one.
          async () => completion("the next lane answered"),
        ],
        cancelGeneration: parked.cancelGeneration,
        stallRecovery: async (prompt) => stallRecoveryResponse(prompt, choice),
      });
      expect(releases).toBe(1);
      expect(threw).toBe(choice !== "next-fallback");
      // The slot is clear, and a second release cannot clear it again — which
      // is what stops a late continuation handing the engine away from
      // whoever legitimately holds it next.
      expect(currentEngineOwner()).toBeNull();
      expect(releaseEngine(claim)).toBe(false);
    });
  }

  it("releases the owner exactly once when a refused recovery terminalizes", async () => {
    const input = plannerInput();
    const { claim, threw, releases } = await ownedRun({
      profile: chainProfile(input),
      stallFirstOutput: true,
      // Build 1085's own shape: the cancel never settles, so the hop is
      // refused and nothing is released or loaded.
      cancelNeverSettles: true,
      generate: [primaryFails, parkedForever],
      stallRecovery: async (prompt) => stallRecoveryResponse(prompt, "next-fallback"),
    });
    expect(releases).toBe(1);
    expect(threw).toBe(true);
    expect(currentEngineOwner()).toBeNull();
    expect(releaseEngine(claim)).toBe(false);
  });

  it("names the decision wait as its own state, and the engine is NOT free during it", async () => {
    const parked = parkedUntilCancelled();
    let duringWait: { turnId: string; state: string; conversationId: string | null } | null =
      null;
    const { h } = await ownedRun({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: async (prompt) => {
        const owner = currentEngineOwner();
        duringWait = owner
          ? { turnId: owner.turnId, state: owner.state, conversationId: owner.conversationId }
          : null;
        // And nothing else may take it while the question is open.
        expect(acquireEngine({ surface: "assist" }).acquired).toBe(false);
        return stallRecoveryResponse(prompt, "stop");
      },
    });
    expect(duringWait).toMatchObject({
      state: "awaiting-stall-decision",
      conversationId: "conv-1",
    });
    expect(duringWait!.turnId).toBe(h.ports.owner.turnId);
  });

  it("D changes nothing about ownership or the session it is running on", async () => {
    let release!: (result: CompletionResult) => void;
    const parked = new Promise<CompletionResult>((resolve) => {
      release = resolve;
    });
    const seen: { state: string; turnId: string; serial: number | null }[] = [];
    const acquisition = acquireEngine({ surface: "chat", conversationId: "conv-1" });
    if (!acquisition.acquired) throw new Error("the engine was already held");
    const claim = acquisition.claim;
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, () => parked],
      owner: claim,
      ownerStillLive: () => claimIsLive(claim),
      onOwnerState: (state) => {
        transitionEngineOwner(claim, state);
      },
      stallRecovery: async (prompt, n) => {
        const owner = currentEngineOwner()!;
        seen.push({ state: owner.state, turnId: owner.turnId, serial: prompt.sessionSerial });
        if (n === 2) release(completion("it answered in the end"));
        return stallRecoveryResponse(prompt, "wait");
      },
    });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(out.result.text).toBe("it answered in the end");
    // The same turn and the same session at both intervals, and the owner was
    // never released between them: a Wait is not a new turn.
    expect(seen).toEqual([
      { state: "awaiting-stall-decision", turnId: claim.turnId, serial: 2 },
      { state: "awaiting-stall-decision", turnId: claim.turnId, serial: 2 },
    ]);
    expect(claimIsLive(claim)).toBe(true);
    expect(currentEngineOwner()?.turnId).toBe(claim.turnId);
    // Back to generating after each wait, never left describing a decision
    // nobody is waiting on.
    expect(currentEngineOwner()?.state).toBe("generating");
    // Nothing was cancelled, released or reloaded.
    expect(h.calls.cancelGeneration).toBe(0);
    expect(h.calls.cleanup).toBe(1);
    expect(h.calls.load).toHaveLength(1);
    expect(h.calls.generate).toHaveLength(2);
    expect(releaseEngine(claim)).toBe(true);
  });
});

/**
 * The repairs the adversarial audit of the stall-recovery milestone asked for.
 *
 * Two of them are races the old implementation could not see, and both are
 * about the same thing: the difference between what the executor BELIEVES is
 * happening and what the engine and the lane are actually doing.
 *
 *   #69  the executor's own recovery cancellation set the engine's single stop
 *        flag, which its own run latch read back as a user cancellation — so
 *        "Try next fallback" cancelled, settled, released the session and then
 *        refused to start the lane the user had just authorized
 *   #70  option A left the silent lane resident and sticky, and the next turn
 *        on it was an ordinary primary attempt with no bound at all
 *   #71  a Stop pressed in another conversation answered a hidden prompt
 *   #72  a cancellation that never settled left every later engine operation
 *        queued behind a native call nobody could account for
 *
 * The third is the open prompt: it asks about ONE state, and that state can end
 * while the dialog is on screen.
 */
describe("the stall-recovery state machine, repaired", () => {
  const primaryFails = async () => {
    throw new AttemptFailureError(
      "generation-failed-before-output",
      "the runtime produced no tokens",
      "TEST_ZERO_OUTPUT",
    );
  };
  const parkedForever = () => new Promise<CompletionResult>(() => {});

  function parkedUntilCancelled() {
    let settle: (() => void) | null = null;
    const promise = new Promise<CompletionResult>((_resolve, reject) => {
      settle = () =>
        reject(new AttemptFailureError("user-cancelled", "the user cancelled this run"));
    });
    return {
      generate: () => promise,
      cancelGeneration: async () => {
        settle?.();
      },
    };
  }

  function parkedChain() {
    const settles: (() => void)[] = [];
    let live = -1;
    return {
      generate: () => {
        const promise = new Promise<CompletionResult>((_resolve, reject) => {
          settles.push(() =>
            reject(new AttemptFailureError("user-cancelled", "the user cancelled this run")),
          );
        });
        live = settles.length - 1;
        return promise;
      },
      cancelGeneration: async () => {
        if (live >= 0) settles[live]();
      },
    };
  }

  function chainProfile(input: PlannerInput): FallbackProfile {
    const choices = buildFallbackChoices(input);
    const profile = defaultFallbackProfile();
    profile.mode = "custom";
    for (const lane of ["htp", "gpu", "cpu"] as const) {
      const first = choices.options[lane][0];
      if (first) profile.custom[lane] = first.selection;
    }
    return profile;
  }

  const choose =
    (...answers: StallRecoveryChoice[]) =>
    async (prompt: StallRecoveryPrompt, n: number) =>
      stallRecoveryResponse(prompt, answers[n - 1] ?? "stop");

  /** Let every queued microtask and macrotask settle. */
  const flush = async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  };

  /** A clock a case can move, so an interval boundary is an observable fact. */
  function clock(start = 1_700_000_000_000) {
    let t = start;
    return { now: () => t, advance: (ms: number) => void (t += ms), at: () => t };
  }

  // ── #69. The executor's own cancel is not its user's ──────────────────

  it("C advances under the device's own cancel wiring", async () => {
    const chain = parkedChain();
    const input = plannerInput();
    const h = harness({
      profile: chainProfile(input),
      stallFirstOutput: true,
      generate: [primaryFails, chain.generate, async () => completion("the next lane answered")],
      cancelGeneration: chain.cancelGeneration,
      // The shape that broke it: `cancelGeneration` and `cancelled` are ONE
      // flag on the device. With the cause attributed to recovery, the run is
      // not cancelled by its own recovery step.
      deviceCancelWiring: true,
      stallRecovery: choose("next-fallback"),
    });
    const out = await runGenerationWithFallback(h.request, h.ports);

    expect(out.result.text).toBe("the next lane answered");
    expect(h.calls.cancelGeneration).toBe(1);
    // The hop really happened: a second load, a third generation, and the
    // accounting that says a human authorized it.
    expect(h.calls.load).toHaveLength(2);
    expect(h.records[0].recoveryHops).toHaveLength(1);
    expect(h.records[0].explicitRecoveryHops).toBe(1);
    expect(h.records[0].stage).toBe("fallback-succeeded");
    expect(h.records[0].terminal).toBeNull();
    // And not as a cancellation, which is what it used to be recorded as.
    expect(h.records[0].stallRecovery[0].outcome).not.toMatch(/cancelled/i);
  });

  it("B still unloads authoritatively under the same wiring", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parked.generate],
      cancelGeneration: parked.cancelGeneration,
      deviceCancelWiring: true,
      stallRecovery: choose("stop-and-unload"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    // The fallback session's own teardown, after the primary's: a recovery
    // cancel does not make the run look cancelled before it gets there.
    expect(h.calls.cleanup).toBe(2);
    expect(h.records[0].stallRecovery[0].cleanup).toMatchObject({
      attempted: true,
      authorized: true,
    });
    expect(h.records[0].terminal?.detail).toMatch(/receipt confirms it/);
  });

  it("a GENUINE Stop still wins, and C refuses on it", async () => {
    const chain = parkedChain();
    const input = plannerInput();
    const h = harness({
      profile: chainProfile(input),
      stallFirstOutput: true,
      generate: [primaryFails, chain.generate, async () => completion("must never run")],
      cancelGeneration: chain.cancelGeneration,
      // The user's Stop is what set the flag, so the engine attributes it to
      // them and the run IS cancelled — even though the choice says otherwise.
      deviceCancelWiring: true,
      stopCause: "user",
      stallRecovery: choose("next-fallback"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.load).toHaveLength(1);
    expect(h.calls.generate).toHaveLength(2);
    expect(h.records[0].terminal?.reason).toBe("cancelled");
    expect(h.records[0].stallRecovery[0].outcome).toMatch(/cancelled/i);
  });

  // ── The open prompt asks about a state that can end ───────────────────

  it("invalidates an open prompt on the first token and lets the generation run", async () => {
    let emit!: (token: string) => void;
    let release!: (result: CompletionResult) => void;
    const seen: string[] = [];
    const h = harness({
      stallFirstOutput: true,
      onToken: (t) => seen.push(t),
      generate: [
        primaryFails,
        (_n, onToken) => {
          emit = (token) => onToken?.(token);
          return new Promise<CompletionResult>((resolve) => {
            release = resolve;
          });
        },
      ],
      // Nobody taps: the prompt is parked, exactly as the store parks it.
      parkUntilClosed: true,
    });
    const run = runGenerationWithFallback(h.request, h.ports);
    await flush();
    expect(h.calls.stallPrompts).toHaveLength(1);

    // The lane was slow, not stuck.
    emit("f");
    await flush();
    // Withdrawn, with the reason, in the same step as the token.
    expect(h.calls.closedPrompts).toEqual([
      { promptId: h.calls.stallPrompts[0].promptId, reason: "first-output" },
    ]);
    // And nothing was cancelled, released or reloaded for it.
    expect(h.calls.cancelGeneration).toBe(0);
    expect(h.calls.cleanup).toBe(1);
    expect(h.calls.load).toHaveLength(1);

    release(completion("it finished after all"));
    const out = await run;
    expect(out.result.text).toBe("it finished after all");
    expect(seen).toEqual(["f"]);
    expect(h.records[0].fallback?.result).toBe("success");
    expect(h.records[0].fallback?.output).toBe("complete");
    expect(h.records[0].fallback?.stall).toBeUndefined();
    expect(h.records[0].stallRecovery[0]).toMatchObject({
      choice: "invalidated",
      invalidation: { reason: "first-output" },
    });
  });

  it("keeps a result that arrives while the prompt is open", async () => {
    let release!: (result: CompletionResult) => void;
    const h = harness({
      stallFirstOutput: true,
      generate: [
        primaryFails,
        () =>
          new Promise<CompletionResult>((resolve) => {
            release = resolve;
          }),
      ],
      parkUntilClosed: true,
    });
    const run = runGenerationWithFallback(h.request, h.ports);
    await flush();
    release(completion("the answer nobody waited for"));

    const out = await run;
    expect(out.result.text).toBe("the answer nobody waited for");
    expect(h.calls.cancelGeneration).toBe(0);
    expect(h.calls.closedPrompts[0].reason).toBe("settled-resolved");
    expect(h.records[0].terminal).toBeNull();
  });

  it("keeps the REAL failure when the generation rejects while the prompt is open", async () => {
    let fail!: (err: unknown) => void;
    const h = harness({
      stallFirstOutput: true,
      generate: [
        primaryFails,
        () =>
          new Promise<CompletionResult>((_resolve, reject) => {
            fail = reject;
          }),
      ],
      parkUntilClosed: true,
    });
    const run = runGenerationWithFallback(h.request, h.ports);
    await flush();
    fail(
      new AttemptFailureError(
        "resource-exhausted",
        "the HTP allocator refused 2.1GB",
        "GENIEX_ERROR_OOM",
      ),
    );

    // The PRIMARY failure is still what the caller hears, as on every terminal
    // path.
    await expect(run).rejects.toThrow(/produced no tokens/);
    expect(h.calls.closedPrompts[0].reason).toBe("settled-rejected");
    // The attempt's own failure is its real one — not `unknown`, and not a
    // stall that never happened.
    expect(h.records[0].fallback?.failure).toMatchObject({
      kind: "resource-exhausted",
      nativeCode: "GENIEX_ERROR_OOM",
    });
    expect(h.records[0].fallback?.stall).toBeUndefined();
    expect(h.records[0].terminal?.detail).toMatch(/resource-exhausted/);
  });

  // ── A stale answer cannot act ─────────────────────────────────────────

  for (const stale of ["stop", "stop-and-unload", "next-fallback", "wait"] as const) {
    it(`refuses a stale "${stale}" that arrives after the generation recovered`, async () => {
      let release!: (result: CompletionResult) => void;
      const input = plannerInput();
      const h = harness({
        profile: chainProfile(input),
        stallFirstOutput: true,
        generate: [
          primaryFails,
          () =>
            new Promise<CompletionResult>((resolve) => {
              release = resolve;
            }),
          async () => completion("must never run"),
        ],
        // The tap was already on its way: the generation settles, and the
        // answer is then handed to the executor anyway.
        stallRecovery: async (prompt) => {
          release(completion("recovered"));
          await flush();
          return stallRecoveryResponse(prompt, stale);
        },
      });
      const out = await runGenerationWithFallback(h.request, h.ports);

      // The recovered answer is the turn's answer, whatever the tap said.
      expect(out.result.text).toBe("recovered");
      expect(h.calls.cancelGeneration).toBe(0);
      expect(h.calls.cleanup).toBe(1);
      expect(h.calls.load).toHaveLength(1);
      expect(h.calls.generate).toHaveLength(2);
      expect(h.records[0].explicitRecoveryHops).toBe(0);
      expect(h.records[0].stallRecovery[0].choice).toBe("invalidated");
      // Recorded as a refusal rather than silently dropped.
      expect(h.records[0].stallRecovery[0].outcome).toMatch(/REFUSED/);
    });
  }

  // ── #70. The next turn on a session stopped at the threshold ──────────

  /** The mark a previous run's option A left on the loaded session. */
  const stoppedOnce = {
    at: 1_000,
    waitedMs: 360_000,
    intervals: 2,
    progress: "lane-dispatch for 360.0s",
  };

  it("bounds the next turn on a session the user stopped at the threshold", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [parked.generate],
      cancelGeneration: parked.cancelGeneration,
    });
    // Bounded, and the sentence names the escapes rather than leaving the user
    // with a spinner. The harness answers every prompt `stop` by default.
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /fallback-retry-primary/,
    );
    expect(h.calls.cancelGeneration).toBe(1);
    // The turn gets the SAME recovery surface the fallback attempt gets: the
    // whole point of the mark is that this one is not silent.
    expect(h.calls.stallPrompts).toHaveLength(1);
    expect(h.calls.stallPrompts[0]).toMatchObject({
      attemptNumber: 1,
      intervalNumber: 1,
      sessionSerial: 1,
      tokensObserved: 0,
    });
    // And the SAME choices, including C: there is a real lane below this
    // session's own, so the candidate is named and the dialog draws that
    // button enabled. Sticky provenance does not refuse a decision the user
    // has not been offered yet.
    expect(h.calls.stallPrompts[0].nextCandidate).toEqual({
      modelName: "Qwen3-4B HiFi",
      laneLabel: FALLBACK_LANE_LABELS.htp,
    });
    expect(h.calls.stallPrompts[0].nextCandidateRefusal).toBeNull();
    // This case answered `stop`, so nothing was loaded and no hop was spent.
    expect(h.records[0].explicitRecoveryHops).toBe(0);
    expect(h.calls.stickyReleases).toEqual([]);
    expect(h.calls.generate).toHaveLength(1);
    expect(h.calls.load).toEqual([]);
    // Nothing was unloaded for a plain Stop, and nothing claims it was.
    expect(h.calls.cleanup).toBe(0);
    expect(h.records[0].stallRecovery[0]).toMatchObject({
      attemptNumber: 1,
      choice: "stop",
      runtimeBlocked: false,
      cleanup: null,
    });
    expect(h.records[0].primary?.failure?.kind).toBe("unknown");
    expect(h.records[0].terminal?.reason).toBe("ineligible-failure");
  });

  it("lets Wait re-arm the bound on a marked session, and the answer still lands", async () => {
    let release!: (result: CompletionResult) => void;
    const c = clock();
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      now: c.now,
      generate: [
        () =>
          new Promise<CompletionResult>((resolve) => {
            release = resolve;
          }),
      ],
      stallRecovery: async (prompt, n) => {
        if (n === 1) {
          c.advance(5_000);
          return stallRecoveryResponse(prompt, "wait");
        }
        release(completion("it came back on the second interval"));
        return stallRecoveryResponse(prompt, "wait");
      },
    });
    const out = await runGenerationWithFallback(h.request, h.ports);

    expect(out.result.text).toBe("it came back on the second interval");
    // Nothing was cancelled, released or reloaded by a wait — on this path
    // either.
    expect(h.calls.cancelGeneration).toBe(0);
    expect(h.calls.cleanup).toBe(0);
    expect(h.calls.generate).toHaveLength(1);
    // The second interval began when the USER chose, not when the threshold
    // was crossed, and the interval numbers are the run's own.
    expect(h.calls.stallPrompts.map((p) => p.intervalNumber)).toEqual([1, 2]);
    expect(h.calls.stallPrompts[1].waitCount).toBe(1);
    expect(h.records[0].stallRecovery[0].nextIntervalStartedAt).toBe(c.at());
    expect(h.records[0].stage).toBe("primary-succeeded");
  });

  it("honours Stop + unload on a marked session, with the receipt", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("stop-and-unload"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /receipt confirms it/,
    );
    // The resident session really is released, and only because the receipt
    // says so. This is the half antigravity left unwired: the button was
    // offered and nothing happened.
    expect(h.calls.cleanup).toBe(1);
    expect(h.records[0].stallRecovery[0].cleanup).toMatchObject({
      attempted: true,
      status: "confirmed-clean",
      authorized: true,
    });
  });

  it("refuses an unload it cannot attest on a marked session", async () => {
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [parkedForever],
      stallRecovery: choose("stop-and-unload"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /unload was REFUSED/,
    );
    // Nothing torn down behind a call nobody can account for, and the runtime
    // is blocked rather than left to strand the turn after this one.
    expect(h.calls.cleanup).toBe(0);
    expect(h.calls.runtimeBlocks).toHaveLength(1);
    expect(h.records[0].stallRecovery[0]).toMatchObject({
      runtimeBlocked: true,
      cleanup: { attempted: false, authorized: false },
    });
  });

  // ── #73. C off a sticky session, once the user authorizes it ─────────
  //
  // A later turn that stalls again is a NEW stall event. The automatic one-hop
  // bound still refuses what LODNARB would do unasked; it does not refuse what
  // the user chose, once the stalled session has actually been let go of.

  /** A claim that NEVER goes away, for the one case that needs a live one. */
  function stubbornClaim(serial: number): FallbackSessionClaim {
    return {
      sessionSerial: serial,
      openedAt: 1,
      runId: "fb-previous",
      primaryModelId: "qairt-row",
      primaryModelName: "QAIRT 4B",
      primaryLane: "qairt",
      failureClass: "generation-failed-before-output",
      reason: "no tokens were produced",
      fallbackModelId: "qairt",
      fallbackModelName: null,
      fallbackBackend: "qualcomm_npu",
      fallbackComputeUnit: "npu",
      generated: false,
      stoppedAtStall: stoppedOnce,
      originConversationId: "conv-1",
    };
  }

  it("advances to the next eligible candidate when the user authorizes C", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [parked.generate, async () => completion("the recovery lane's answer")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
    });
    const out = await runGenerationWithFallback(h.request, h.ports);

    // The hop happened, on the first lane below the resident session's own —
    // one candidate, never several skipped.
    expect(out.result.text).toBe("the recovery lane's answer");
    expect(h.calls.load).toEqual([{ modelId: "hifi", computeUnit: "npu", lane: "htp" }]);
    expect(h.calls.generate).toHaveLength(2);
    // In this order, and every step earned: cancel, the exact session released,
    // its claim dropped on that confirmation, then the load.
    expect(
      h.calls.order.filter((c) =>
        ["cancelGeneration", "cleanup", "releaseStickyClaim", "load", "generate"].includes(c),
      ),
    ).toEqual([
      "generate",
      "cancelGeneration",
      "cleanup",
      "releaseStickyClaim",
      "load",
      "generate",
    ]);
    expect(h.calls.stickyReleases).toEqual([{ sessionSerial: 1, dropped: true }]);
    // No consent dialog: the tap on a button that named this lane IS the
    // consent, and the record says so rather than leaving it blank.
    expect(h.calls.consent).toBe(0);
    const r = h.records[0];
    expect(r.consent?.reason).toMatch(/zero-output prompt/);
    expect(r.cleanup).toMatchObject({ authorized: true, receiptSessionSerial: 1 });
    expect(r.stage).toBe("fallback-succeeded");
    expect(r.terminal).toBeNull();
    // The interval row is where the whole decision is readable.
    expect(r.stallRecovery[0]).toMatchObject({
      attemptNumber: 1,
      choice: "next-fallback",
      cleanup: { attempted: true, status: "confirmed-clean", authorized: true },
      nextCandidate: { modelId: "hifi", lane: "htp" },
      freshCheck: { allowed: true },
    });
    expect(r.stallRecovery[0].outcome).toMatch(/sticky fallback claim was dropped/);
    expect(r.stallRecovery[0].outcome).toMatch(/outside the automatic budget/);
  });

  it("counts a bounded-primary C as explicit recovery, never as automatic fallback", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [parked.generate, async () => completion("the recovery lane's answer")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
    });
    await runGenerationWithFallback(h.request, h.ports);
    const r = h.records[0];
    // The two slots, and the whole of the distinction: LODNARB descended no lane
    // by itself on this run, so the automatic slot stays empty however many
    // attempts there were.
    expect(r.fallback).toBeNull();
    expect(r.recoveryHops.map((a) => a.number)).toEqual([2]);
    expect(r.recoveryHops[0]).toMatchObject({ lane: "htp", result: "success" });
    expect(r.explicitRecoveryHops).toBe(1);
    // The automatic budget is untouched by any of this.
    expect(r.attemptLimit).toBe(FALLBACK_ATTEMPT_LIMIT);
    expect(r.finalModel).toMatchObject({ modelId: "hifi", attemptNumber: 2 });
    // The stages name the recovery, not a fallback LODNARB chose.
    expect(h.calls.stages).toContain("recovery-load");
    expect(h.calls.stages).toContain("recovery-generate");
    expect(h.calls.stages).not.toContain("fallback-load");
  });

  it("advances one candidate per C choice, and no further", async () => {
    const chain = parkedChain();
    const input = plannerInput();
    const h = harness({
      profile: chainProfile(input),
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [chain.generate, chain.generate, async () => completion("the third lane")],
      cancelGeneration: chain.cancelGeneration,
      stallRecovery: choose("next-fallback", "next-fallback"),
    });
    const out = await runGenerationWithFallback(h.request, h.ports);

    expect(out.result.text).toBe("the third lane");
    // One lane per authorization, in the profile's own order, and each one
    // needed its own tap: nothing chained itself.
    expect(h.calls.load.map((l) => l.lane)).toEqual(["htp", "gpu"]);
    expect(h.calls.stallPrompts).toHaveLength(2);
    expect(h.records[0].explicitRecoveryHops).toBe(2);
    expect(h.records[0].recoveryHops.map((a) => a.number)).toEqual([2, 3]);
    expect(h.records[0].fallback).toBeNull();
  });

  it("cancels with recovery attribution, so C does not cancel its own run", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [parked.generate, async () => completion("the recovery lane's answer")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
      // The device's single stop flag, with the engine attributing this cancel
      // to recovery — which is the repair #69 made. Without it the run latched
      // itself as user-cancelled between the release and the load.
      deviceCancelWiring: true,
    });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(out.result.text).toBe("the recovery lane's answer");
    expect(h.records[0].terminal).toBeNull();
  });

  it("stops the hop when that same cancel IS the user's", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [parked.generate, async () => completion("must never run")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
      deviceCancelWiring: true,
      stopCause: "user",
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /run was then cancelled/,
    );
    // The session was released — that happened before the latch was read — and
    // nothing was loaded over it.
    expect(h.calls.cleanup).toBe(1);
    expect(h.calls.load).toEqual([]);
    expect(h.records[0].terminal?.reason).toBe("cancelled");
  });

  it("refuses C until the abandoned generation has actually settled", async () => {
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [parkedForever, async () => completion("must never run")],
      stallRecovery: choose("next-fallback"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /cannot be loaded over an unresolved native generation/,
    );
    // Nothing torn down, no claim dropped, no model loaded — and the runtime is
    // blocked rather than left to queue the next message behind that call.
    expect(h.calls.cleanup).toBe(0);
    expect(h.calls.stickyReleases).toEqual([]);
    expect(h.calls.load).toEqual([]);
    expect(h.calls.runtimeBlocks).toHaveLength(1);
    expect(h.records[0].explicitRecoveryHops).toBe(0);
    expect(h.records[0].stallRecovery[0]).toMatchObject({
      runtimeBlocked: true,
      cleanup: { attempted: false, authorized: false },
    });
  });

  it("refuses C when the release cannot be attested", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      // A teardown with no receipt: attempted, and unprovable.
      receipt: () => null,
      generate: [parked.generate, async () => completion("must never run")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /release could not be confirmed/,
    );
    // The teardown was attempted; the claim was NOT dropped, because dropping
    // it is justified by the confirmation and by nothing else.
    expect(h.calls.cleanup).toBe(1);
    expect(h.calls.stickyReleases).toEqual([]);
    expect(h.calls.load).toEqual([]);
    // The authorization is still counted: the user did ask.
    expect(h.records[0].explicitRecoveryHops).toBe(1);
    expect(h.records[0].stallRecovery[0].cleanup).toMatchObject({
      attempted: true,
      authorized: false,
    });
  });

  it("still asks the sticky refusal, and refuses a hop off a claim that is still live", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      // A claim nothing can drop: `releaseStickyClaim` is called and answers
      // false. The point is that the refusal is still ASKED after the release —
      // the transition is what makes a legal hop legal, not a bypass.
      stickySession: () => stubbornClaim(1),
      stallFirstOutput: true,
      generate: [parked.generate, async () => completion("must never run")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /Try next fallback/,
    );
    expect(h.calls.stickyReleases).toEqual([{ sessionSerial: 1, dropped: false }]);
    expect(h.calls.load).toEqual([]);
    expect(h.records[0].terminal?.reason).toBe("exhausted");
    expect(h.records[0].terminal?.detail).toMatch(/one hop per session/i);
    expect(h.records[0].stallRecovery[0].outcome).toMatch(/A further lane was then REFUSED/);
  });

  it("disables C when no candidate remains, and says why", async () => {
    const parked = parkedUntilCancelled();
    // Custom mode with nothing saved for any lane: there is no eligible
    // candidate below QAIRT at all.
    const bare = defaultFallbackProfile();
    bare.mode = "custom";
    const h = harness({
      profile: bare,
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.stallPrompts[0].nextCandidate).toBeNull();
    expect(h.calls.stallPrompts[0].nextCandidateRefusal).toMatch(
      /No lane below .* has a selected fallback choice/,
    );
    // The reason is honest about each lane it skipped, rather than one word.
    expect(h.calls.stallPrompts[0].nextCandidateRefusal).toMatch(/no saved choice/);
  });

  it("refuses a stale C on a bounded primary, and loads nothing", async () => {
    const parked = parkedUntilCancelled();
    let first!: StallRecoveryPrompt;
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [parked.generate, async () => completion("must never run")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: async (prompt, n) => {
        if (n === 1) {
          first = prompt;
          return stallRecoveryResponse(prompt, "wait");
        }
        // The FIRST prompt's identity, answered at the second one: a tap that
        // was already on its way when the interval turned over.
        return stallRecoveryResponse(first, "next-fallback");
      },
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /No answer matched this prompt instance/,
    );
    expect(h.calls.load).toEqual([]);
    expect(h.calls.cleanup).toBe(0);
    expect(h.calls.stickyReleases).toEqual([]);
    expect(h.records[0].explicitRecoveryHops).toBe(0);
    expect(h.records[0].stallRecovery[1]).toMatchObject({
      choice: "unanswered",
      choiceAt: null,
    });
  });

  it("gives the bounded primary and the fallback attempt distinct prompt ids", async () => {
    // One run can open a prompt on the primary (because the session was
    // marked) and then another on the fallback attempt. A prompt id is what a
    // tap is matched by, so the two must never collide — which a local
    // interval counter in the fallback loop made them do.
    const parked = parkedUntilCancelled();
    const h = harness({
      primaryStallMark: stoppedOnce,
      stallFirstOutput: true,
      generate: [parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    const ids = h.calls.stallPrompts.map((p) => p.promptId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(["run-test-stall-1"]);
  });

  // ── Every observable primary attempt is bounded, not only a marked one ──

  it("leaves an ordinary answer alone and cancels its one timer", async () => {
    const h = harness({
      stallFirstOutput: true,
      generate: [async () => completion("an ordinary answer")],
    });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(out.result.text).toBe("an ordinary answer");
    expect(h.calls.timers).toEqual([
      { ms: STALL_RECOVERY_INTERVAL_MS, purpose: "stall-interval" },
    ]);
    expect(h.calls.timersCancelled).toBe(1);
    expect(h.calls.stallPrompts).toEqual([]);
  });

  it("asks about a silent ordinary primary, and Stop ends the run on it", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [parked.generate],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("stop"),
    });
    const err = await runGenerationWithFallback(h.request, h.ports).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/produced no output/);
    // It has no earlier stall and no claim, so the sentence invents neither.
    expect(err?.message).not.toMatch(/already been stopped|fallback-retry-primary/);
    expect(h.calls.stallPrompts).toHaveLength(1);
    expect(h.calls.stallPrompts[0]).toMatchObject({ attemptNumber: 1, tokensObserved: 0 });
    expect(h.calls.cancelGeneration).toBe(1);
    expect(h.calls.load).toEqual([]);
    expect(h.calls.cleanup).toBe(0);
  });

  it("does not cancel a slow ordinary primary: Wait lets the same answer arrive", async () => {
    let release!: (result: CompletionResult) => void;
    const h = harness({
      stallFirstOutput: true,
      generate: [
        () =>
          new Promise<CompletionResult>((resolve) => {
            release = resolve;
          }),
      ],
      stallRecovery: async (prompt) => {
        release(completion("slow but fine"));
        return stallRecoveryResponse(prompt, "wait");
      },
    });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(out.result.text).toBe("slow but fine");
    expect(h.calls.cancelGeneration).toBe(0);
    expect(h.calls.generate).toHaveLength(1);
  });

  it("moves a silent ordinary primary to the next lane when the user asks", async () => {
    const parked = parkedUntilCancelled();
    const h = harness({
      stallFirstOutput: true,
      generate: [parked.generate, async () => completion("from the next lane")],
      cancelGeneration: parked.cancelGeneration,
      stallRecovery: choose("next-fallback"),
    });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(out.result.text).toBe("from the next lane");
    expect(h.calls.load).toHaveLength(1);
    expect(h.records[0].fallback).toBeNull();
    expect(h.records[0].explicitRecoveryHops).toBe(1);
  });

  it("does not bound a primary whose tokens nobody observes", async () => {
    const h = harness({
      stallFirstOutput: true,
      generate: [async () => completion("a silent correction pass")],
    });
    const { onToken: _unused, ...silent } = h.request;
    const out = await runGenerationWithFallback(silent, h.ports);
    expect(out.result.text).toBe("a silent correction pass");
    expect(h.calls.timers).toEqual([]);
  });

  it("lets a marked session answer when it is merely slow", async () => {
    let emit!: (token: string) => void;
    let release!: (result: CompletionResult) => void;
    const h = harness({
      primaryStallMark: {
        at: 1_000,
        waitedMs: 200_000,
        intervals: 1,
        progress: "lane-dispatch for 200.0s",
      },
      stallFirstOutput: true,
      generate: [
        (_n, onToken) => {
          emit = (token) => onToken?.(token);
          return new Promise<CompletionResult>((resolve) => {
            release = resolve;
          });
        },
      ],
    });
    const run = runGenerationWithFallback(h.request, h.ports);
    // Awaited only as far as the generation being dispatched: the harness's
    // deadline fires on a macrotask, so draining the queue first would be the
    // stall case rather than this one.
    await Promise.resolve();
    await Promise.resolve();
    // The first token cancels the bound, exactly as it does in the interval
    // loop: a marked session that produces output is not a stalled one.
    emit("a");
    release(completion("slow but alive"));
    const out = await run;
    expect(out.result.text).toBe("slow but alive");
    expect(h.calls.cancelGeneration).toBe(0);
    expect(h.records[0].stage).toBe("primary-succeeded");
  });

  // ── #4. The interval row exists while the prompt is open ──────────────

  it("publishes the interval row when the threshold is crossed, not when it is answered", async () => {
    let release!: (result: CompletionResult) => void;
    const h = harness({
      stallFirstOutput: true,
      generate: [
        primaryFails,
        () =>
          new Promise<CompletionResult>((resolve) => {
            release = resolve;
          }),
      ],
      parkUntilClosed: true,
    });
    const run = runGenerationWithFallback(h.request, h.ports);
    await flush();

    // Mid-flight: the run is parked on a question, and the record says so.
    const live = h.records[0];
    expect(live.stage).toBe("stall-recovery-prompt");
    expect(live.finishedAt).toBeNull();
    expect(live.stallRecovery).toHaveLength(1);
    expect(live.stallRecovery[0]).toMatchObject({
      intervalNumber: 1,
      attemptIntervalNumber: 1,
      choice: null,
      choiceAt: null,
      invalidation: null,
      runtimeBlocked: false,
      tokensObserved: 0,
    });
    expect(live.stallRecovery[0].promptOpenedAt).toBeGreaterThan(0);

    release(completion("done"));
    await run;
    // The SAME row, filled in. Never a second entry for one interval.
    expect(h.records[0].stallRecovery).toHaveLength(1);
    expect(h.records[0].stallRecovery[0].choice).toBe("invalidated");
  });

  // ── #72. A cancellation that never settled blocks the runtime ─────────

  it("marks the runtime blocked when the cancellation cannot be proved to settle", async () => {
    const h = harness({
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [primaryFails, parkedForever],
      stallRecovery: choose("stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();

    expect(h.calls.runtimeBlocks).toHaveLength(1);
    expect(h.calls.runtimeBlocks[0]).toMatchObject({ runId: "run-test", sessionSerial: 2 });
    expect(h.calls.runtimeBlocks[0].reason).toMatch(/restarting the app clears it/);
    expect(h.calls.runtimeUnblocks).toBe(0);
    // Said in the record and in the terminal, and never as a clean runtime.
    expect(h.records[0].stallRecovery[0].runtimeBlocked).toBe(true);
    expect(h.records[0].terminal?.detail).toMatch(/refused until it returns/);
    expect(h.records[0].fallback?.stall?.cancelSettled).toBe(false);
    // Nothing was torn down — and nothing CLAIMS it was. Option A attempts no
    // teardown at all, so the interval records none rather than a refused one.
    expect(h.calls.cleanup).toBe(1);
    expect(h.records[0].stallRecovery[0].cleanup).toBeNull();
    // The session is still marked: if the abandoned call ever returns and the
    // block lifts, the mark is what bounds the turn after it.
    expect(h.calls.sessionStalled).toHaveLength(1);
  });

  it("lifts the block if the abandoned call ever comes back, without rewriting the turn", async () => {
    let fail!: () => void;
    const h = harness({
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [
        primaryFails,
        () =>
          new Promise<CompletionResult>((_resolve, reject) => {
            fail = () => reject(new Error("the native call finally returned"));
          }),
      ],
      stallRecovery: choose("stop"),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.runtimeBlocks).toHaveLength(1);
    const terminal = h.records[0].terminal;

    // Minutes later.
    fail();
    await flush();
    expect(h.calls.runtimeUnblocks).toBe(1);
    // Diagnostic only: the terminal, the stage and the result are untouched.
    expect(h.records[0].terminal).toEqual(terminal);
    expect(h.records[0].fallback?.stall?.lateSettlement).toMatchObject({
      outcome: "rejected",
    });
  });

  it("blocks the runtime from the bounded primary path too", async () => {
    const h = harness({
      primaryStallMark: {
        at: 1_000,
        waitedMs: 360_000,
        intervals: 2,
        progress: "lane-dispatch for 360.0s",
      },
      stallFirstOutput: true,
      cancelNeverSettles: true,
      generate: [parkedForever],
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /did NOT come back/,
    );
    expect(h.calls.runtimeBlocks).toHaveLength(1);
  });

  // ── #12. One release, one cleanup, one settlement ─────────────────────

  it("settles a prompt once and tears down once, however the race lands", async () => {
    let release!: (result: CompletionResult) => void;
    const h = harness({
      stallFirstOutput: true,
      generate: [
        primaryFails,
        () =>
          new Promise<CompletionResult>((resolve) => {
            release = resolve;
          }),
      ],
      stallRecovery: async (prompt) => {
        // Everything at once: the generation settles, the prompt is withdrawn
        // by the executor, and a tap arrives for the same instance.
        release(completion("recovered"));
        return stallRecoveryResponse(prompt, "stop-and-unload");
      },
    });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(out.result.text).toBe("recovered");
    // Exactly one prompt, one withdrawal, one cleanup (the primary's), no
    // cancel and no second load.
    expect(h.calls.stallPrompts).toHaveLength(1);
    expect(h.calls.closedPrompts).toHaveLength(1);
    expect(h.calls.cleanup).toBe(1);
    expect(h.calls.cancelGeneration).toBe(0);
    expect(h.calls.load).toHaveLength(1);
    expect(h.records[0].stallRecovery).toHaveLength(1);
  });
});

// ── Thread routing at the confirmation ───────────────────────────────────
//
// The confirmation offers three ways to say yes, and each is the user's choice
// for the CONVERSATION going forward: the profile's proposal, another eligible
// fallback, or another runnable model. What the profile proposed is recorded
// as such and never rewritten; what the user chose is recorded beside it.

describe("the confirmation's thread choices", () => {
  /** The default fixture plus one model no fallback relation covers. */
  function withUnrelatedModel(): PlannerInput {
    const input = plannerInput();
    return { ...input, installed: [...input.installed, model("gemma", { displayName: "Gemma-2B" })] };
  }
  const key = (id: string, backend: string, unit: string) => `${id}/${backend}/${unit}`;

  it("offers only screened targets, never the failed pair or the proposal itself", async () => {
    const h = harness({ input: withUnrelatedModel() });
    await runGenerationWithFallback(h.request, h.ports);

    const proposal = h.calls.proposals[0];
    const offered = [...proposal.alternates!, ...proposal.otherModels!].map((c) => c.key);
    expect(offered).not.toContain(key("qairt", "qualcomm_npu", "npu"));
    expect(offered).not.toContain(key("hifi", "geniex_llama_cpp", "npu"));
    // Screened by the fresh gate: the GenieX CPU lane has no compute evidence
    // (EXPERIMENTAL), so the gate would refuse it and it is not offered.
    expect(offered).not.toContain(key("hifi", "geniex_llama_cpp", "cpu"));
    // The smaller family member is an eligible FALLBACK; models the planner
    // does not relate to the failed one are "another model for this thread".
    expect(proposal.alternates!.map((c) => c.key)).toContain(key("cpu", "llama_cpp", "cpu"));
    expect(proposal.otherModels!.map((c) => c.key)).toEqual(
      expect.arrayContaining([key("gemma", "llama_cpp", "cpu"), key("hifi", "geniex_llama_cpp", "gpu")]),
    );
  });

  // Build 1094: QAIRT 4B primary failed before output; the profile named the
  // HiFi 4B GGUF on HTP (suggested) AND on GPU, the GPU lane had a successful
  // generation on record, and "Choose another fallback" still did not list
  // GPU. Cause: alternates were only what the planner RELATES to the failed
  // row, and the HiFi row's name gives it no proof of being the same logical
  // model, so it is `unclassified` and every lane of it was "another model".
  it("a lane the fallback profile names is offered as another fallback, distinctly per lane, first", async () => {
    const input = plannerInput();
    input.geniexCompute = [
      ...input.geniexCompute!,
      { modelId: "hifi", computeUnit: "cpu", status: "available", reason: "Exact CPU test evidence" },
    ];
    const choices = buildFallbackChoices(input);
    const pick = (lane: "htp" | "gpu" | "cpu", id: string) =>
      choices.options[lane].find((o) => o.selection.model.id === id)!.selection;
    const profile = defaultFallbackProfile();
    profile.mode = "custom";
    profile.custom.htp = pick("htp", "hifi");
    profile.custom.gpu = pick("gpu", "hifi");
    profile.custom.cpu = pick("cpu", "cpu");
    // The precondition that made it disappear: not a planner relation.
    expect(plannerRelatedKeys(input).has(key("hifi", "geniex_llama_cpp", "gpu"))).toBe(false);

    let gpuKey = "";
    const h = harness({
      input,
      profile,
      consent: async (proposal) => {
        gpuKey = proposal.alternates!.find((c) => c.lane === "gpu" && c.key.startsWith("hifi/"))!.key;
        return { granted: true, choice: "alternate", key: gpuKey };
      },
    });
    await runGenerationWithFallback(h.request, h.ports);

    const proposal = h.calls.proposals[0];
    expect(proposal.fallback).toMatchObject({ modelName: "Qwen3-4B HiFi", lane: "htp" });
    const alternates = proposal.alternates!.map((c) => c.key);
    // Profile-configured targets first, in lane order; the suggested HTP lane
    // is the proposal itself and not repeated.
    expect(alternates.slice(0, 2)).toEqual([
      key("hifi", "geniex_llama_cpp", "gpu"),
      key("cpu", "llama_cpp", "cpu"),
    ]);
    expect(proposal.alternates!.slice(0, 2).every((c) => c.inProfile)).toBe(true);
    // One row, three lanes, three identities: HTP (proposed), GPU (alternate)
    // and CPU (offered, not collapsed into either).
    const everything = [...alternates, ...proposal.otherModels!.map((c) => c.key)];
    expect(everything).toContain(key("hifi", "geniex_llama_cpp", "cpu"));
    expect(new Set(everything).size).toBe(everything.length);
    expect(proposal.otherModels!.map((c) => c.key)).not.toContain(key("hifi", "geniex_llama_cpp", "gpu"));
    // And choosing it from there runs exactly that lane.
    expect(gpuKey).toBe(key("hifi", "geniex_llama_cpp", "gpu"));
    expect(h.calls.load).toEqual([{ modelId: "hifi", computeUnit: "gpu", lane: "gpu" }]);
    expect(h.records[0].userChoice).toMatchObject({ choice: "alternate", modelId: "hifi", lane: "gpu" });
    expect(h.records[0].proposed).toMatchObject({ modelId: "hifi", lane: "htp" });
  });

  it("no list is capped: every screened target is offered in one of the two lists", async () => {
    const input = plannerInput();
    const extra = Array.from({ length: 8 }, (_, i) => model(`m${i}`, { displayName: `Model-${i}` }));
    input.installed = [...input.installed, ...extra];
    const h = harness({ input });
    await runGenerationWithFallback(h.request, h.ports);
    const proposal = h.calls.proposals[0];
    const offered = [...proposal.alternates!, ...proposal.otherModels!].map((c) => c.key);
    for (const m of extra) expect(offered).toContain(key(m.id, "llama_cpp", "cpu"));
  });

  it("Use suggested for this thread: keeps the profile's target and makes it the thread's choice", async () => {
    const h = harness();
    const out = await runGenerationWithFallback(h.request, h.ports);

    expect(h.calls.load).toEqual([{ modelId: "hifi", computeUnit: "npu", lane: "htp" }]);
    expect(h.calls.threadChoices).toHaveLength(1);
    const choice = h.calls.threadChoices[0];
    expect(choice.conversationId).toBe("conv-1");
    expect(choice.target.selection.model.id).toBe("hifi");
    expect(choice.origin).toMatchObject({
      kind: "fallback-consent",
      choice: "suggested",
      runId: "run-test",
      failed: { lane: "qairt", failureClass: "generation-failed-before-output" },
      proposed: { modelName: "Qwen3-4B HiFi", lane: "htp" },
    });
    expect(h.records[0].userChoice).toMatchObject({ choice: "suggested", modelId: "hifi" });
    // The profile chose this target, so the sticky claim stays the profile's
    // and an ordinary conversation may keep inheriting it.
    expect(h.calls.fallbackSessions.every((c) => c.routing === undefined)).toBe(true);
    expect(out.fallback?.userChoice).toBe("suggested");
  });

  it("Choose another fallback: runs the user's target, and the record still names the profile's", async () => {
    const h = harness({
      consent: async (proposal) => ({
        granted: true,
        choice: "alternate",
        key: proposal.alternates!.find((c) => c.key === key("cpu", "llama_cpp", "cpu"))!.key,
      }),
    });
    const out = await runGenerationWithFallback(h.request, h.ports);

    expect(out.result.text).toBe("the fallback's answer");
    expect(h.calls.load).toEqual([{ modelId: "cpu", computeUnit: "cpu", lane: "cpu" }]);
    const record = h.records[0];
    // History is not rewritten: the profile proposed HiFi on HTP.
    expect(record.proposed).toMatchObject({ modelId: "hifi", lane: "htp" });
    expect(record.userChoice).toMatchObject({ choice: "alternate", modelId: "cpu", lane: "cpu" });
    expect(record.finalModel).toMatchObject({ modelId: "cpu", computeUnit: "cpu" });
    expect(h.calls.threadChoices[0].target.selection.model.id).toBe("cpu");
    expect(h.calls.threadChoices[0].origin).toMatchObject({ choice: "alternate", proposed: { lane: "htp" } });
    // The session belongs to this thread's choice, not to the profile's policy.
    expect(h.calls.fallbackSessions.at(-1)?.routing).toEqual({
      requestedBy: "selected",
      targetChosenBy: "user-thread-choice",
    });
    expect(out.fallback).toMatchObject({
      primaryLane: "qairt",
      profileProposed: { modelName: "Qwen3-4B HiFi", lane: "htp" },
      userChoice: "alternate",
    });
  });

  it("Pick another model for this thread: may run a model no fallback relation covers", async () => {
    const h = harness({
      input: withUnrelatedModel(),
      consent: async () => ({ granted: true, choice: "other-model", key: key("gemma", "llama_cpp", "cpu") }),
    });
    await runGenerationWithFallback(h.request, h.ports);

    expect(h.calls.load).toEqual([{ modelId: "gemma", computeUnit: "cpu", lane: "cpu" }]);
    expect(h.records[0].proposed?.modelId).toBe("hifi");
    expect(h.records[0].userChoice?.choice).toBe("other-model");
    expect(h.calls.threadChoices[0].origin).toMatchObject({ kind: "fallback-consent", choice: "other-model" });
  });

  it("refuses a key the confirmation did not offer, and substitutes nothing", async () => {
    const h = harness({
      consent: async () => ({ granted: true, choice: "alternate", key: "nope/llama_cpp/cpu" }),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow("the runtime produced no tokens");
    expect(h.calls.load).toEqual([]);
    expect(h.calls.threadChoices).toEqual([]);
    expect(h.records[0].terminal?.detail).toMatch(/not one this confirmation offered/);
  });

  it("a choice offered as another model cannot be redeemed as an alternate fallback", async () => {
    const h = harness({
      input: withUnrelatedModel(),
      consent: async () => ({ granted: true, choice: "alternate", key: key("gemma", "llama_cpp", "cpu") }),
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.load).toEqual([]);
  });

  it("a declined confirmation persists no thread choice", async () => {
    const h = harness({ consent: async () => false });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.threadChoices).toEqual([]);
    expect(h.records[0].userChoice).toBeUndefined();
  });

  // The intentional asymmetry: a durable thread choice needs an explicit user
  // choice. askBeforeFallback ON + any granted button persists that exact
  // target; OFF runs the fallback automatically and persists NOTHING — the
  // existing process/session stickiness is the whole of its effect.
  it("askBeforeFallback OFF, in an overridden thread: the fallback runs, the thread's choice is not rewritten", async () => {
    const profile = htpProfile(plannerInput());
    profile.askBeforeFallback = false;
    const h = harness({ profile, routing: { requestedBy: "thread-override" } });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(h.calls.consent).toBe(0);
    expect(h.calls.threadChoices).toEqual([]);
    expect(h.records[0].userChoice).toBeUndefined();
    expect(out.fallback?.userChoice).toBeUndefined();
    // Only session-scoped stickiness: the claim names the profile as chooser.
    expect(h.calls.fallbackSessions.at(-1)?.routing).toEqual({
      requestedBy: "thread-override",
      targetChosenBy: "profile",
    });
  });

  it("an automatic fallback (askBeforeFallback off) asks nothing and chooses nothing for the thread", async () => {
    const profile = htpProfile(plannerInput());
    profile.askBeforeFallback = false;
    const h = harness({ profile });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(h.calls.consent).toBe(0);
    expect(h.calls.threadChoices).toEqual([]);
    expect(out.fallback?.userChoice).toBeUndefined();
  });

  it("records that the failed primary was the conversation's own model choice", async () => {
    const h = harness({ routing: { requestedBy: "thread-override" } });
    const out = await runGenerationWithFallback(h.request, h.ports);
    expect(h.records[0].requestedBy).toBe("thread-override");
    expect(h.calls.fallbackSessions.at(-1)?.routing).toEqual({
      requestedBy: "thread-override",
      targetChosenBy: "profile",
    });
    expect(out.fallback?.requestedBy).toBe("thread-override");
  });

  it("an ordinary run's record and claims keep exactly their old shape", async () => {
    const h = harness();
    await runGenerationWithFallback(h.request, h.ports);
    expect(h.records[0]).not.toHaveProperty("requestedBy");
    expect(h.calls.fallbackSessions.every((c) => !("routing" in c))).toBe(true);
  });
});

// ── The whole list, one step after another ───────────────────────────────

describe("the list of fallbacks on the app's own engines", () => {
  const WAYS = [["bigmoe", "npu"], ["bigmoe", "hybrid"], ["llama_cpp", "gpu"], ["llama_cpp", "hybrid"], ["llama_cpp", "cpu"]] as const;
  const ways = (refused: (backend: string, unit: string) => string | null = () => null) => ({
    expert: false, now: { backend: "bigmoe" as const, computeUnit: "npu" as const },
    ways: WAYS.map(([backend, computeUnit]) => ({ backend, computeUnit, reason: refused(backend, computeUnit) })),
  });
  const own = (refused?: (backend: string, unit: string) => string | null): PlannerInput => ({
    installed: [model("big", { backend: "bigmoe", isActive: true }), model("small", { displayName: "Qwen3-1.7B" })],
    requestedModelId: "big", device: { totalRamMb: 16384 }, npu: runtime().npu, llamaCpp: { available: true, reason: null },
    gguf: { big: ways(refused), small: ways(refused) },
  });
  const onNpu = (input: PlannerInput, computeUnit: "npu" | "hybrid" = "npu"): LoadedSessionIdentity => ({
    ...primarySession(plannerInput()), backend: "bigmoe", modelId: "big", computeUnit,
    installationKey: installationIdentity(input.installed[0]), filePath: input.installed[0].filePath,
  });
  const noOutput = async () => { throw new AttemptFailureError("generation-failed-before-output", "nothing came"); };
  const automatic = (over: Partial<FallbackProfile> = {}): FallbackProfile =>
    ({ ...defaultFallbackProfile(), askBeforeFallback: false, ...over });
  const steps = (h: Harness) => h.calls.load.map((l) => `${l.modelId} ${l.lane}`);
  const ALL = ["big npu_cpu", "big gpu", "big cpu", "small npu", "small npu_cpu", "small gpu", "small cpu"];
  const run = (over: HarnessOptions = {}, ports: Partial<FallbackExecutorPorts> = {}) => {
    const input = over.input ?? own();
    const h = harness({ input, session: onNpu(input), profile: automatic(), ...over });
    return { h, done: runGenerationWithFallback(h.request, { ...h.ports, holdsNothing: async () => true, ...ports }) };
  };

  it("goes through every step in order when each one generates nothing", async () => {
    const { h, done } = run({ generate: [...ALL.map(() => noOutput), async () => completion("the last one's answer")] });
    expect((await done).result.text).toBe("the last one's answer");
    expect(steps(h)).toEqual(ALL);
    const record = h.records[0];
    expect(record.further).toHaveLength(6);
    expect(record.finalModel).toMatchObject({ modelId: "small", backend: "llama_cpp", computeUnit: "cpu", attemptNumber: 8 });
    // Each engine is let go of before the next one is loaded.
    const order = h.calls.order.filter((o) => o === "load" || o === "cleanup");
    expect(order).toEqual(ALL.flatMap(() => ["cleanup", "load"]));
    expect(h.calls.consent).toBe(0);
  });

  it("goes through every step when each one fails to load, and ends after the last", async () => {
    const load = async () => { throw new AttemptFailureError("native-load-failed", "refused"); };
    const { h, done } = run({ generate: [noOutput], load });
    await expect(done).rejects.toThrow("nothing came");
    expect(steps(h)).toEqual(ALL);
    expect(h.records[0].terminal?.reason).toBe("exhausted");
  });

  it("a failed load that may have left something behind ends the run", async () => {
    const load = async () => { throw new AttemptFailureError("native-load-failed", "refused"); };
    const { h, done } = run({ generate: [noOutput], load }, { holdsNothing: async () => false });
    await expect(done).rejects.toThrow("nothing came");
    expect(steps(h)).toEqual(["big npu_cpu"]);
  });

  it("never goes on over text that is already there", async () => {
    const { h, done } = run({ onToken: () => undefined, generate: [noOutput, async (_n, onToken) => {
      onToken?.("Half an ans");
      throw new AttemptFailureError("generation-failed-before-output", "ended");
    }] });
    await expect(done).rejects.toThrow();
    expect(steps(h)).toEqual(["big npu_cpu"]);
  });

  it("does not go on after Stop", async () => {
    let stopped = false;
    const { h, done } = run({ cancelled: () => stopped, generate: [noOutput, async () => { stopped = true; return noOutput(); }] });
    await expect(done).rejects.toThrow();
    expect(steps(h)).toEqual(["big npu_cpu"]);
  });

  it("without an NPU, or without a graphics chip, uses what is left", async () => {
    const answer = async () => completion("ok");
    const noNpu = own((backend) => (backend === "bigmoe" ? "No NPU engine here." : null));
    const gpu = { ...onNpu(noNpu), backend: "llama_cpp" as const, computeUnit: "gpu" as const };
    const a = run({ input: noNpu, session: gpu, generate: [noOutput, noOutput, noOutput, answer] });
    await a.done;
    expect(steps(a.h)).toEqual(["big cpu", "small gpu", "small cpu"]);
    const b = run({ input: own((_b, unit) => (unit === "gpu" ? "No GPU here." : null)), generate: [noOutput, noOutput, answer] });
    await b.done;
    expect(steps(b.h)).toEqual(["big npu_cpu", "big cpu"]);
  });

  it("tries the NPU alone after NPU + CPU, and no way twice", async () => {
    const input = own();
    const { h, done } = run({ session: onNpu(input, "hybrid"), input, generate: [noOutput, noOutput, async () => completion("ok")] });
    await done;
    expect(steps(h)).toEqual(["big npu", "big gpu"]);
  });

  it("follows a list the user shortened, and does nothing when it is off", async () => {
    const options = buildFallbackChoices(own()).options;
    const profile = automatic({ mode: "custom" });
    profile.custom.gpu = options.gpu.find((o) => o.selection.model.id === "big")!.selection;
    const a = run({ profile, generate: [noOutput, noOutput] });
    await expect(a.done).rejects.toThrow();
    expect(steps(a.h)).toEqual(["big gpu"]);
    const b = run({ profile: automatic({ mode: "off" }), generate: [noOutput] });
    await expect(b.done).rejects.toThrow();
    expect(steps(b.h)).toEqual([]);
  });

  it("asks before every step where the list says so, and a no ends it", async () => {
    let asked = 0;
    const { h, done } = run({ profile: automatic({ askBeforeFallback: true }), generate: [noOutput, noOutput],
      consent: async () => ++asked === 1 });
    await expect(done).rejects.toThrow();
    expect(steps(h)).toEqual(["big npu_cpu"]);
    expect(h.calls.proposals.map((p) => p.fallback.lane)).toEqual(["npu_cpu", "gpu"]);
    expect(h.calls.proposals[1].primary.lane).toBe("npu_cpu");
  });

  it("starts from a primary whose load failed and left nothing", async () => {
    const input = own();
    const selection = buildFallbackChoices(input).options.npu.find((o) => o.selection.model.id === "big")!.selection;
    const h = harness({ input, session: null, live: undefined, profile: automatic(), generate: [async () => completion("ok")] });
    const out = await runGenerationWithFallback({ ...h.request, primaryUnavailable: {
      target: { lane: "npu", selection }, modelId: "big", modelName: "Big", attempted: true, stage: "load",
      code: "compute-unavailable", failure: { kind: "compute-unavailable", reason: "the NPU refused" }, error: "no" } }, h.ports);
    expect(out.result.text).toBe("ok");
    expect(steps(h)).toEqual(["big npu_cpu"]);
    expect(h.records[0].primary?.preparation).toEqual({ attempted: true, stage: "load", code: "compute-unavailable" });
  });
});
