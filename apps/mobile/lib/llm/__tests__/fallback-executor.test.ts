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
import { nextTurnRoute, stickyFallbackRefusal } from "../fallback-stickiness";
import { fallbackHeadline } from "../../diagnostics/fallback-report";
import { cleanupReceipt, type BackendCleanupReceipt, type LoadedSessionIdentity } from "../cleanup-receipt";
import { buildFallbackChoices, defaultFallbackProfile, type FallbackProfile } from "../../models/fallback-profile";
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
    /** How many times the first-output watchdog asked the lane to cancel. */
    cancelGeneration: number;
    /** Every sticky claim the run wrote, in order. */
    fallbackSessions: FallbackSessionClaim[];
    /** `record.stage` at every publish, in order — the cursor's own history. */
    stages: FallbackStage[];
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
  consent?: () => Promise<boolean>;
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
   * Trip the first-output deadline: `timer()` returns a promise that is already
   * resolving. Off by default, and the default timer NEVER expires, so no
   * existing case can be affected by the watchdog's existence.
   */
  stallFirstOutput?: boolean;
  /** What the watchdog's cancel does. Defaults to resolving. */
  cancelGeneration?: () => Promise<void>;
  /** The run's clock. Constant by default, as every existing case expects. */
  now?: () => number;
}

function harness(options: HarnessOptions = {}): Harness {
  let input = plannerInput();
  const session = options.session === undefined ? primarySession(input) : options.session;
  const profile = options.profile ?? htpProfile(input);
  const calls: Harness["calls"] = {
    generate: [], cleanup: 0, consent: 0, load: [], thinkingMode: 0, order: [],
    ownerStates: [], fallbackSessions: [], stages: [], cancelGeneration: 0,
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
      return { receipt, live: options.live ? options.live() : released ? null : session };
    },
    profile: async () => profile,
    plannerInput: async (requestedModelId) => ({ ...input, requestedModelId }),
    payloadCheck: async () => ({ status: "pass", reason: "test payload present" }),
    resourceCheck: () => ({ status: "unknown", reason: "no live pressure reader in tests" }),
    consent: async () => {
      calls.order.push("consent");
      calls.consent++;
      return options.consent ? options.consent() : true;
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
        serial: (session?.serial ?? 0) + 1,
        backend: row.backend,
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
    stickySession: () => (options.stickySession ? options.stickySession() : null),
    noteFallbackSession: (claim) => {
      calls.order.push("noteFallbackSession");
      calls.fallbackSessions.push(claim);
    },
    cancelled: () => (options.cancelled ? options.cancelled(++checkpoint) : false),
    ownerStillLive: () => (options.ownerStillLive ? options.ownerStillLive() : true),
    owner: { surface: "chat", turnId: "chat-turn-test", conversationId: "c1" },
    noteOwnerState: (state) => {
      calls.ownerStates.push(state);
    },
    timer: () => ({
      // Resolved or never: the watchdog only ever asks "has the deadline
      // passed", and a cancelled deadline is a promise that never settles.
      expired: options.stallFirstOutput ? Promise.resolve() : new Promise<void>(() => {}),
      cancel: () => {},
    }),
    generationProgress: () => "lane-dispatch for 180.0s (foreground #1, geniex_llama_cpp, no tokens observed)",
    cancelGeneration: async () => {
      calls.order.push("cancelGeneration");
      calls.cancelGeneration++;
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
  expect(h.records[0].stage).toBe("fresh-checks");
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

it("attempts NO second fallback when the first one fails", async () => {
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

it("stops when the fallback target fails to LOAD, without trying another lane", async () => {
  const h = harness({ load: async () => { throw new Error("GenieX refused the bundle"); } });
  await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow("the runtime produced no tokens");
  expect(h.calls.load).toHaveLength(1);
  expect(h.calls.generate).toHaveLength(1);
  expect(h.records[0].stage).toBe("fallback-load");
});

it("bounds the budget at primary + one fallback", () => {
  expect(FALLBACK_ATTEMPT_LIMIT).toBe(2);
});

// ── Target selection is one hop down the profile's own order ─────────────

it("only ever proposes a lane BELOW the primary's, and never promotes", () => {
  const input = plannerInput();
  const choices = buildFallbackChoices(input);
  const profile = defaultFallbackProfile();
  profile.mode = "custom";
  profile.custom.qairt = choices.options.qairt[0].selection;
  profile.custom.htp = choices.options.htp[0].selection;

  expect(oneHopFallbackTarget("qairt", profile, choices)).toMatchObject({ target: { lane: "htp" } });
  // From HTP the only configured lane above is skipped, not chosen.
  expect(oneHopFallbackTarget("htp", profile, choices).target).toBeNull();
  // CPU is the floor: there is nothing below it.
  const fromCpu = oneHopFallbackTarget("cpu", profile, choices);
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
  expect(oneHopFallbackTarget("qairt", profile, choices)).toMatchObject({ target: { lane: "cpu" } });

  // A saved HTP choice that has drifted stops the search; the CPU slot below it
  // is NOT silently used instead.
  profile.custom.htp = {
    ...choices.options.htp[0].selection,
    model: { ...choices.options.htp[0].selection.model, filePath: "/gone.gguf" },
  };
  const drifted = oneHopFallbackTarget("qairt", profile, choices);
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
      nativeCode: "VESTA_INJECTED_FAILURE",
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
// defect badge on a session Vesta had built on purpose — while "Last fallback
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
 * The boundary build 1085 reproduced: the fallback target LOADED, the claim was
 * written, the cursor reached `fallback-generate` — and the generation never
 * came back and never threw. Every case here drives that exact shape: a
 * fallback `generate` that is a promise nobody resolves.
 */
describe("a fallback generation that never answers", () => {
  /** A fallback attempt that neither resolves nor rejects, ever. */
  const parkedForever = () => new Promise<CompletionResult>(() => {});
  const primaryFails = async () => {
    throw new AttemptFailureError(
      "generation-failed-before-output",
      "the runtime produced no tokens",
      "TEST_ZERO_OUTPUT",
    );
  };

  it("terminalizes instead of waiting forever when no token ever arrives", async () => {
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parkedForever],
    });
    // The PRIMARY failure is still what the caller hears — the stall is
    // recorded beside it, never substituted for it.
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow(
      /produced no tokens/,
    );
    const record = h.records[0];
    expect(record.stage).toBe("fallback-generate");
    expect(record.finishedAt).not.toBeNull();
    expect(record.terminal?.reason).toBe("exhausted");
    expect(record.terminal?.detail).toMatch(/produced no output within 180s/);
    // The engine's own cursor is quoted, which is what separates a JS-side
    // wait on the mutex from a native call that has not answered.
    expect(record.terminal?.detail).toMatch(/lane-dispatch/);
  });

  it("asks the lane to cancel before it gives up", async () => {
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parkedForever],
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.calls.cancelGeneration).toBe(1);
    // Cancelled first, THEN recorded: the native call must have been told to
    // stop before the run declares itself over, because the lane's own `stop`
    // is what marks a GenieX session dirty.
    expect(h.calls.order.filter((c) => c === "cancelGeneration" || c === "generate")).toEqual([
      "generate",
      "generate",
      "cancelGeneration",
    ]);
    expect(h.records[0].fallback?.stall?.cancelRequested).toBe(true);
    expect(h.records[0].fallback?.stall?.cancelError).toBeNull();
  });

  it("records the stall as the fallback attempt's own finding", async () => {
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parkedForever],
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    const fallback = h.records[0].fallback;
    expect(fallback?.result).toBe("failed");
    // Zero, by construction: a single token cancels the deadline.
    expect(fallback?.output).toBe("none");
    expect(fallback?.stall?.tokensObserved).toBe(0);
    expect(fallback?.endedAt).not.toBeNull();
    // Nothing was classified, because nothing failed — `unknown` is the honest
    // class and the reason says what actually happened.
    expect(fallback?.failure?.kind).toBe("unknown");
    expect(fallback?.failure?.reason).toMatch(/no output within/);
    // And the session it stalled on stays claimed, so Diagnostics does not
    // call a resident fallback session unexplained.
    expect(h.calls.fallbackSessions).toHaveLength(1);
    expect(h.calls.fallbackSessions[0].generated).toBe(false);
  });

  it("reports a cancel that itself failed rather than swallowing it", async () => {
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, parkedForever],
      cancelGeneration: async () => {
        throw new Error("the bridge refused the cancel");
      },
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.records[0].fallback?.stall?.cancelError).toBe("the bridge refused the cancel");
    expect(h.records[0].terminal?.detail).toMatch(/the cancel itself failed/);
  });

  it("notes a late settlement without changing the terminal it already recorded", async () => {
    let release!: (result: CompletionResult) => void;
    const parked = new Promise<CompletionResult>((resolve) => {
      release = resolve;
    });
    const h = harness({
      stallFirstOutput: true,
      generate: [primaryFails, () => parked],
    });
    await expect(runGenerationWithFallback(h.request, h.ports)).rejects.toThrow();
    expect(h.records[0].fallback?.stall?.lateSettlement).toBeNull();
    // The abandoned native call comes back long after the run gave up on it.
    release(completion("too late"));
    await new Promise((r) => setImmediate(r));
    const late = h.records[0].fallback?.stall?.lateSettlement;
    expect(late?.outcome).toBe("resolved");
    expect(late?.detail).toMatch(/was not shown/);
    // The terminal is untouched: the run ended where it ended.
    expect(h.records[0].terminal?.reason).toBe("exhausted");
    expect(h.records[0].stage).toBe("fallback-generate");
  });

  it("never fires once a token has arrived, however long the decode then takes", async () => {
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
          // the harness asserts the executor's own guard by checking that no
          // stall was recorded even with an already-resolved deadline.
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
    expect(h.records[0].terminal).toBeNull();
    expect(h.records[0].stage).toBe("fallback-succeeded");
    expect(h.calls.cancelGeneration).toBe(0);
  });
});
