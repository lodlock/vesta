/**
 * A selected or thread primary that cannot run BEFORE any generation — the
 * build-1088 class: a QAIRT primary selected, the Qualcomm runtime absent from
 * the APK, CPU fallbacks installed and configured. The turn must reach the
 * first configured fallback that can run instead of ending before the
 * fallback executor.
 *
 * Two layers, both over fake ports: `prepareConversationTurn` decides the
 * primary cannot run and loads nothing; `runGenerationWithFallback` walks the
 * configured fallbacks (`configuredFallbackWalk`), skipping the ones that
 * cannot run either. Call counts are the assertions: nothing that could not
 * run was loaded, asked about or numbered.
 */

import {
  FALLBACK_ATTEMPT_LIMIT,
  runGenerationWithFallback,
  type FallbackConsentProposal,
  type FallbackExecutorPorts,
  type FallbackGenerationRequest,
} from "../fallback-executor";
import type { FallbackExecutionRecord } from "../fallback-attempt-log";
import type { LoadedSessionIdentity } from "../cleanup-receipt";
import type { PrimaryPreparationFailure } from "../candidate-chain";
import { prepareConversationTurn, type ThreadTargetPorts } from "../thread-target";
import type { CompletionResult } from "../llm-engine";
import {
  buildFallbackChoices,
  defaultFallbackProfile,
  fallbackSelection,
  type FallbackProfile,
} from "../../models/fallback-profile";
import type { PlannerInput } from "../../models/execution-planner";
import type { InstalledModel } from "../../models/types";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";
import {
  applyFailureInjection,
  armFallbackFailureInjection,
  fallbackFailureInjection,
  FALLBACK_INJECTION_CASES,
  isStallInjectionCase,
  lastConsumedFallbackInjection,
  __resetFallbackInjectionForTests,
} from "../fallback-failure-injection";
import { turnFailureFromExecution } from "../turn-failure";
import {
  fallbackHeadline,
  fallbackReportBlock,
  fallbackReportSummary,
} from "../../diagnostics/fallback-report";

// ── Fixtures ─────────────────────────────────────────────────────────────

const ROWS: InstalledModel[] = [
  model("qairt", { backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850",
    quant: "w4a16", isActive: true, displayName: "Qwen3-4B QAIRT" }),
  model("hifi", { backend: "geniex_llama_cpp", runtimeModelName: "local/hifi", displayName: "Qwen3-4B HiFi" }),
  model("cpu4b", { displayName: "Qwen3-4B CPU" }),
  model("cpu17", { displayName: "Qwen3-1.7B", minRamMb: 2048 }),
];
const row = (id: string) => ROWS.find((m) => m.id === id)!;

/** The device with the Qualcomm runtime present: how the profile was saved. */
function withRuntime(): PlannerInput {
  return {
    installed: ROWS.map((m) => ({ ...m, bundleFiles: [...m.bundleFiles] })),
    requestedModelId: "qairt",
    device: { totalRamMb: 16384 },
    npu: runtime().npu,
    llamaCpp: { available: true, reason: null },
    geniexCompute: [
      { modelId: "hifi", computeUnit: "npu", status: "available", reason: "t" },
      { modelId: "hifi", computeUnit: "gpu", status: "available", reason: "t" },
    ],
  };
}

/** Build 1088: an APK with no Qualcomm runtime in it. */
function runtimeAbsent(): PlannerInput {
  const input = withRuntime();
  input.npu = { ...input.npu, inBuild: false, probed: false, available: false,
    reason: "This build has no Qualcomm runtime." };
  return input;
}

/** QAIRT primary; HTP and GPU on GenieX HiFi 4B; CPU on `cpu`. Saved while the runtime worked. */
function profile(cpu: "cpu4b" | "cpu17", askBeforeFallback = false): FallbackProfile {
  const choices = buildFallbackChoices(withRuntime());
  const p = defaultFallbackProfile();
  p.mode = "custom";
  p.askBeforeFallback = askBeforeFallback;
  p.custom.htp = choices.options.htp.find((o) => o.selection.model.id === "hifi")!.selection;
  p.custom.gpu = choices.options.gpu.find((o) => o.selection.model.id === "hifi")!.selection;
  p.custom.cpu = choices.options.cpu.find((o) => o.selection.model.id === cpu)!.selection;
  return p;
}

function completion(text: string): CompletionResult {
  return { text, content: text, reasoningContent: "", tokensPredicted: 3, tokensEvaluated: 10,
    timings: { promptMs: 1, predictedMs: 2, predictedPerSecond: 3 }, stoppedByLimit: false, stoppedByUser: false };
}

function session(m: InstalledModel, computeUnit: LoadedSessionIdentity["computeUnit"], serial: number): LoadedSessionIdentity {
  return { serial, backend: m.backend, modelId: m.id, installationKey: null, filePath: m.filePath,
    computeUnit, loadFingerprint: null, loadedAt: 1 };
}

// ── Layer 1: the turn's preparation ──────────────────────────────────────

function threadPorts(input: PlannerInput) {
  const calls = { loadSelected: 0, loadPinned: 0, marked: 0 };
  const ports: ThreadTargetPorts = {
    selected: async () => row("qairt"),
    resident: () => false,
    live: () => null,
    fallbackClaim: () => null,
    threadSession: () => null,
    plannerInput: async () => input,
    // A default build: preparing the Qualcomm runtime is a no-op, not a throw.
    prepareRuntime: async () => {},
    payloadCheck: async () => ({ status: "pass", reason: "present" }),
    loadPinned: async () => { calls.loadPinned++; },
    loadSelected: async () => { calls.loadSelected++; throw new Error("backend unavailable"); },
    selectedComputeUnit: async (r) => (r.backend === "qualcomm_npu" ? "npu" : "cpu"),
    markThreadSession: () => { calls.marked++; },
    now: () => 1,
  };
  return { ports, calls };
}

async function preparedPrimary(input = runtimeAbsent()): Promise<PrimaryPreparationFailure> {
  const out = await prepareConversationTurn(
    { conversationId: "c1", routing: { kind: "default" } },
    threadPorts(input).ports,
  );
  if (!out.ok || !out.primaryUnavailable) throw new Error("expected primaryUnavailable");
  return out.primaryUnavailable;
}

// ── Layer 2: the executor ────────────────────────────────────────────────

function executor(opts: {
  profile: FallbackProfile;
  input: PlannerInput;
  primary: PrimaryPreparationFailure;
  consent?: (p: FallbackConsentProposal) => boolean;
  payloadRefused?: string[];
}) {
  let live: LoadedSessionIdentity | null = null;
  let serial = 100;
  let clock = 1_000;
  const records: FallbackExecutionRecord[] = [];
  const calls = {
    generate: 0, cleanup: 0, load: [] as string[], proposals: [] as FallbackConsentProposal[],
    threadChoices: 0,
  };
  const ports: FallbackExecutorPorts = {
    generate: async (_m, _o, onToken) => {
      calls.generate++;
      onToken?.("Hello");
      return completion("Hello");
    },
    loadedSession: () => live,
    cleanup: async () => { calls.cleanup++; throw new Error("nothing of this run's is loaded"); },
    profile: async () => opts.profile,
    plannerInput: async (id) => ({ ...opts.input, requestedModelId: id }),
    payloadCheck: async (m) =>
      opts.payloadRefused?.includes(m.id)
        ? { status: "refused", reason: `${m.displayName}'s file is gone` }
        : { status: "pass", reason: "present" },
    resourceCheck: () => ({ status: "unknown", reason: "not read in tests" }),
    consent: async (p) => { calls.proposals.push(p); return opts.consent ? opts.consent(p) : false; },
    noteThreadChoice: () => { calls.threadChoices++; },
    load: async (target, r) => {
      calls.load.push(`${r.id}/${target.selection.computeUnit}`);
      live = session(r, target.selection.computeUnit, ++serial);
    },
    thinkingMode: async () => undefined,
    stickySession: () => null,
    noteFallbackSession: () => {},
    cancelled: () => false,
    ownerStillLive: () => true,
    owner: { surface: "chat", turnId: "chat-turn-test", conversationId: "c1" },
    noteOwnerState: () => {},
    timer: () => ({ expired: new Promise<void>(() => {}), cancel: () => {} }),
    stallRecovery: async () => null,
    closeStallPrompt: () => {},
    noteSessionStalled: () => false,
    releaseStickyClaim: () => false,
    noteRuntimeBlocked: () => {},
    noteRuntimeUnblocked: () => {},
    generationProgress: () => "",
    cancelGeneration: async () => {},
    now: () => ++clock,
    newRunId: () => "run-1",
    record: (r) => { if (!records.includes(r)) records.push(r); },
  };
  const request: FallbackGenerationRequest = {
    messages: [{ role: "user", content: "hi" }],
    options: { purpose: "foreground", conversationId: "c1" },
    onToken: () => {},
    conversationId: "c1",
    userMessageId: "m1",
    suppressThinking: false,
    primaryUnavailable: opts.primary,
  };
  return { ports, request, calls, records };
}

// ── Tests ────────────────────────────────────────────────────────────────

it("build 1088: QAIRT primary, no Qualcomm runtime → the first runnable configured fallback answers", async () => {
  const input = runtimeAbsent();
  const thread = threadPorts(input);
  const prepared = await prepareConversationTurn(
    { conversationId: "c1", routing: { kind: "default" } },
    thread.ports,
  );
  // The primary is skipped on the planner's own fact; nothing is loaded for it.
  expect(prepared).toMatchObject({ ok: true, loaded: false, requestedBy: "selected" });
  if (!prepared.ok) throw new Error("unreachable");
  expect(prepared.primaryUnavailable).toMatchObject({
    modelId: "qairt", attempted: false, stage: "runtime", code: "runtime-missing",
    target: { lane: "qairt" }, failure: { kind: "backend-unavailable" },
  });
  expect(thread.calls).toEqual({ loadSelected: 0, loadPinned: 0, marked: 0 });

  const saved = profile("cpu4b");
  const before = JSON.stringify(saved);
  const run = executor({ profile: saved, input, primary: prepared.primaryUnavailable! });
  const out = await runGenerationWithFallback(run.request, run.ports);

  expect(out.result.text).toBe("Hello");
  expect(out.fallback).toBeDefined();
  // HTP and GPU (GenieX, no runtime) were skipped; CPU 4B was the one load.
  expect(run.calls.load).toEqual(["cpu4b/cpu"]);
  expect(run.calls.generate).toBe(1);
  expect(run.calls.cleanup).toBe(0);
  const record = run.records[0];
  expect(record.skipped!.map((s) => [s.lane, s.stage, s.code])).toEqual([
    ["htp", "runtime", "runtime-missing"],
    ["gpu", "runtime", "runtime-missing"],
  ]);
  expect(record.stage).toBe("fallback-succeeded");
  // Global selection, thread choice and profile: untouched.
  expect(run.calls.threadChoices).toBe(0);
  expect(JSON.stringify(saved)).toBe(before);
  expect(record.requestedModelId).toBe("qairt");
});

it("unavailable candidates take no attempt number and spend none of the attempt limit", async () => {
  const input = runtimeAbsent();
  const run = executor({ profile: profile("cpu4b"), input, primary: await preparedPrimary(input) });
  await runGenerationWithFallback(run.request, run.ports);
  const record = run.records[0];
  // The primary holds the contract's slot 1 as the original request, recorded
  // as not attempted; the fallback is attempt 2 however many were skipped.
  expect(record.primary).toMatchObject({ number: 1, output: "none",
    preparation: { attempted: false, stage: "runtime", code: "runtime-missing" } });
  expect(record.fallback!.number).toBe(2);
  expect(record.attemptLimit).toBe(FALLBACK_ATTEMPT_LIMIT);
  expect(record.skipped).toHaveLength(2);
  expect(record.skipped!.every((s) => !("number" in s))).toBe(true);
});

it("first configured fallback unavailable → the next candidate runs", async () => {
  // Runtime present; the HTP candidate's payload is gone; GPU left empty.
  const input = withRuntime();
  const saved = profile("cpu17");
  saved.custom.gpu = null;
  const primary: PrimaryPreparationFailure = {
    target: { lane: "qairt", selection: fallbackSelection(row("qairt"), { computeUnit: "npu" }) },
    modelId: "qairt", modelName: "Qwen3-4B QAIRT", attempted: false, stage: "artifact",
    code: "not-ready", failure: { kind: "compatibility-refused", reason: "not ready" }, error: "QAIRT not ready",
  };
  const run = executor({ profile: saved, input, primary, payloadRefused: ["hifi"] });
  const out = await runGenerationWithFallback(run.request, run.ports);
  expect(out.result.text).toBe("Hello");
  expect(run.calls.load).toEqual(["cpu17/cpu"]);
  expect(run.records[0].skipped!.map((s) => [s.modelId, s.lane, s.stage, s.code])).toEqual([
    ["hifi", "htp", "artifact", "payload-refused"],
  ]);
});

it("a stale saved target stops the walk conservatively: nothing after it is tried", async () => {
  const input = runtimeAbsent();
  const saved = profile("cpu4b");
  // The HTP slot names a row that is no longer installed.
  saved.custom.htp = fallbackSelection(model("removed", { backend: "geniex_llama_cpp",
    runtimeModelName: "local/removed", displayName: "Removed 4B" }), { computeUnit: "npu" });
  const primary = await preparedPrimary(input);
  const run = executor({ profile: saved, input, primary });
  await expect(runGenerationWithFallback(run.request, run.ports)).rejects.toThrow(primary.error);
  expect(run.calls.load).toEqual([]);
  expect(run.calls.generate).toBe(0);
  expect(run.calls.proposals).toEqual([]);
  expect(run.records[0].terminal).toMatchObject({ reason: "exhausted" });
  expect(run.records[0].terminal!.detail).toMatch(/no longer matches an installed model/);
});

it("consent is asked ONCE, and only for the first runnable candidate", async () => {
  const input = runtimeAbsent();
  const run = executor({
    profile: profile("cpu4b", true), input, primary: await preparedPrimary(input),
    consent: () => true,
  });
  const out = await runGenerationWithFallback(run.request, run.ports);
  expect(out.result.text).toBe("Hello");
  expect(run.calls.proposals).toHaveLength(1);
  const [proposal] = run.calls.proposals;
  expect(proposal.primary).toMatchObject({ modelName: "Qwen3-4B QAIRT", lane: "qairt" });
  expect(proposal.fallback).toMatchObject({ modelName: "Qwen3-4B CPU", lane: "cpu" });
  expect(proposal.reason).toMatch(/could not run/);
  expect(proposal.reason).toMatch(/Skipped:.*HTP.*GPU/s);
  expect(run.calls.load).toEqual(["cpu4b/cpu"]);
});

it("with consent off, the walk follows the identical order automatically", async () => {
  const input = runtimeAbsent();
  const asked = executor({ profile: profile("cpu4b", true), input, primary: await preparedPrimary(input),
    consent: () => true });
  await runGenerationWithFallback(asked.request, asked.ports);
  const auto = executor({ profile: profile("cpu4b", false), input, primary: await preparedPrimary(input) });
  await runGenerationWithFallback(auto.request, auto.ports);
  expect(auto.calls.proposals).toEqual([]);
  expect(auto.calls.load).toEqual(asked.calls.load);
  expect(auto.records[0].skipped!.map((s) => s.lane)).toEqual(asked.records[0].skipped!.map((s) => s.lane));
});

it("no eligible candidate → one bounded failure with the primary's own sentence", async () => {
  const input = runtimeAbsent();
  input.llamaCpp = { available: false, reason: "llama.cpp missing" };
  const primary = await preparedPrimary(input);
  const run = executor({ profile: profile("cpu4b"), input, primary });
  await expect(runGenerationWithFallback(run.request, run.ports)).rejects.toThrow(primary.error);
  expect(run.calls.load).toEqual([]);
  expect(run.calls.generate).toBe(0);
  expect(run.calls.proposals).toEqual([]);
  expect(run.records).toHaveLength(1);
  const record = run.records[0];
  expect(record.terminal).toMatchObject({ reason: "exhausted" });
  expect(record.skipped!.map((s) => s.lane)).toEqual(["htp", "gpu", "cpu"]);
  expect(record.fallback).toBeNull();
});

it("a session the run did not create refuses rather than loading a fallback over it", async () => {
  const input = runtimeAbsent();
  const run = executor({ profile: profile("cpu4b"), input, primary: await preparedPrimary(input) });
  const other = session(row("cpu17"), "cpu", 7);
  run.ports.loadedSession = () => other;
  await expect(runGenerationWithFallback(run.request, run.ports)).rejects.toThrow();
  expect(run.calls.load).toEqual([]);
  expect(run.calls.cleanup).toBe(0);
  expect(run.records[0].terminal).toMatchObject({ reason: "cleanup-unconfirmed" });
});

it("a thread override whose runtime is absent is skipped the same way; a stale one is still refused", async () => {
  const input = runtimeAbsent();
  const qairtTarget = buildFallbackChoices(withRuntime()).options.qairt[0];
  const target = { lane: "qairt" as const, selection: qairtTarget.selection };
  const routing = { kind: "override" as const,
    override: { version: 1 as const, target, setAt: 1, origin: { kind: "thread-picker" as const } } };
  const { ports, calls } = threadPorts(input);
  const out = await prepareConversationTurn({ conversationId: "c1", routing }, ports);
  expect(out).toMatchObject({ ok: true, loaded: false, requestedBy: "thread-override",
    primaryUnavailable: { attempted: false, code: "runtime-missing", target } });
  expect(calls.loadPinned).toBe(0);

  const gone = runtimeAbsent();
  gone.installed = gone.installed.filter((m) => m.id !== "qairt");
  const stale = await prepareConversationTurn({ conversationId: "c1", routing }, threadPorts(gone).ports);
  expect(stale.ok).toBe(false);
  if (!stale.ok) expect(stale.error).toMatch(/no longer matches an installed model/);
});

// ── The boundary: skipped before a load vs. a load that was issued ───────
//
// Only a primary the planner refuses BEFORE any load walks the fallbacks. A
// load that was issued and rejected is terminal in this milestone: a rejected
// promise is not proof the native runtime is empty, so nothing may be loaded
// over it until a cleanup/release proof exists for that path.

describe("planner-known unavailable vs. an actual load rejection", () => {
  it("planner-known unavailable before load → a configured fallback runs", async () => {
    const thread = threadPorts(runtimeAbsent());
    const prepared = await prepareConversationTurn(
      { conversationId: "c1", routing: { kind: "default" } },
      thread.ports,
    );
    expect(thread.calls.loadSelected).toBe(0);
    if (!prepared.ok || !prepared.primaryUnavailable) throw new Error("expected a skipped primary");
    expect(prepared.primaryUnavailable.attempted).toBe(false);
    const run = executor({ profile: profile("cpu4b"), input: runtimeAbsent(), primary: prepared.primaryUnavailable });
    await runGenerationWithFallback(run.request, run.ports);
    expect(run.calls.load).toEqual(["cpu4b/cpu"]);
    expect(run.calls.generate).toBe(1);
  });

  it("selected primary whose load is issued and rejects → terminal, nothing handed on", async () => {
    // Runtime present: the planner admits the QAIRT primary, so the load is
    // really issued — and the fake rejects it.
    const thread = threadPorts(withRuntime());
    const prepared = await prepareConversationTurn(
      { conversationId: "c1", routing: { kind: "default" } },
      thread.ports,
    );
    expect(thread.calls.loadSelected).toBe(1);
    expect(prepared.ok).toBe(false);
    if (prepared.ok) throw new Error("unreachable");
    expect(prepared.error).toMatch(/could not be loaded: backend unavailable/);
    expect(prepared).not.toHaveProperty("primaryUnavailable");
    // No other load of any kind was issued by preparation.
    expect(thread.calls.loadPinned).toBe(0);
    expect(thread.calls.marked).toBe(0);
  });

  it("thread primary whose pinned load is issued and rejects → terminal, nothing handed on", async () => {
    const input = withRuntime();
    const qairtTarget = buildFallbackChoices(input).options.qairt[0];
    const target = { lane: "qairt" as const, selection: qairtTarget.selection };
    const routing = { kind: "override" as const,
      override: { version: 1 as const, target, setAt: 1, origin: { kind: "thread-picker" as const } } };
    const thread = threadPorts(input);
    thread.ports.loadPinned = async () => { thread.calls.loadPinned++; throw new Error("NPU_CLEANUP_FAILED"); };
    const prepared = await prepareConversationTurn({ conversationId: "c1", routing }, thread.ports);
    expect(thread.calls.loadPinned).toBe(1);
    expect(thread.calls.loadSelected).toBe(0);
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) expect(prepared.error).toMatch(/failed to load: NPU_CLEANUP_FAILED/);
    expect(prepared).not.toHaveProperty("primaryUnavailable");
  });
});

// ── The failure-injection seam is execution-stage aware ──────────────────
//
// The seam fails the PRIMARY's generation. A primary skipped before execution
// has none, so the fallback's generation — the run's first `generate` — must
// not be taken for it. The executor's `notePrimarySkipped` notice is what says
// so, and the one-shot is spent as not applicable rather than fired or kept.

describe("an armed injection when the primary is skipped before execution", () => {
  beforeEach(() => __resetFallbackInjectionForTests());

  it.each(
    FALLBACK_INJECTION_CASES.filter((c) => !isStallInjectionCase(c)),
  )("%s: the fallback runs normally and the one-shot is spent as not applicable", async (injected) => {
    const input = runtimeAbsent();
    const run = executor({ profile: profile("cpu4b"), input, primary: await preparedPrimary(input) });
    expect(armFallbackFailureInjection(injected, "user-typed-input").refused).toBeNull();

    const out = await runGenerationWithFallback(run.request, applyFailureInjection(run.ports));

    // Exactly the uninjected walk: one load, one real generation, its answer.
    expect(out.result.text).toBe("Hello");
    expect(run.calls.load).toEqual(["cpu4b/cpu"]);
    expect(run.calls.generate).toBe(1);
    expect(run.calls.cleanup).toBe(0);
    const record = run.records[0];
    expect(record.stage).toBe("fallback-succeeded");
    expect(record.terminal).toBeNull();
    expect(record.primary?.failure?.evidence?.source).not.toBe("injected");
    expect(record.primary?.preparation).toMatchObject({ attempted: false, code: "runtime-missing" });

    // Consumed, attributed to this run, and marked as not applied.
    const consumed = lastConsumedFallbackInjection()!;
    expect(consumed).toMatchObject({
      case: injected,
      runId: "run-1",
      syntheticStall: null,
      notApplicable: { reason: "primary-skipped-before-execution" },
    });
    // Nothing remains armed: the next turn's ports are the ports given.
    expect(fallbackFailureInjection()).toBeNull();
    const next = executor({ profile: profile("cpu4b"), input, primary: await preparedPrimary(input) });
    expect(applyFailureInjection(next.ports)).toBe(next.ports);

    const snapshot = { record, injected: null, consumedInjection: consumed };
    const block = fallbackReportBlock(snapshot);
    expect(block).toContain(
      [
        "TEST FAILURE INJECTION",
        `case: ${injected}`,
        "result: NOT APPLICABLE",
        "reason: primary was skipped before execution",
      ].join("\n"),
    );
    expect(block).not.toMatch(/WAS INJECTED|SYNTHETIC FALLBACK STALL/);
    expect(fallbackHeadline(snapshot).summary).toMatch(/injection NOT APPLICABLE/);
    expect(fallbackHeadline(snapshot).summary).not.toMatch(/failure was injected/);
    expect(fallbackReportSummary(snapshot)).toMatch(/NOT APPLICABLE \(primary was skipped before execution\)/);
  });

  it("a skipped primary whose walk is exhausted fails for real: the failure is not labelled injected", async () => {
    const input = runtimeAbsent();
    input.llamaCpp = { available: false, reason: "llama.cpp missing" };
    const primary = await preparedPrimary(input);
    const run = executor({ profile: profile("cpu4b"), input, primary });
    armFallbackFailureInjection("fail-before-output", "user-typed-input");
    await expect(
      runGenerationWithFallback(run.request, applyFailureInjection(run.ports)),
    ).rejects.toThrow(primary.error);
    expect(run.calls.generate).toBe(0);
    const consumed = lastConsumedFallbackInjection()!;
    expect(consumed.notApplicable?.reason).toBe("primary-skipped-before-execution");
    const failure = turnFailureFromExecution({
      reason: primary.error, userMessageId: "m1", record: run.records[0], consumedInjection: consumed,
    });
    expect(failure.terminal).toBe("exhausted");
    expect(failure.injectedCase).toBeNull();
  });

  it("a primary that really generates still consumes the injection as before", async () => {
    // The ordinary path, for contrast: no preparation failure, so no notice.
    const input = withRuntime();
    const run = executor({ profile: profile("cpu4b"), input, primary: await preparedPrimary() });
    delete run.request.primaryUnavailable;
    const live = session(row("qairt"), "npu", 1);
    run.ports.loadedSession = () => live;
    armFallbackFailureInjection("fail-before-output", "user-typed-input");
    // How the run ends is the executor tests' business; only who consumed what matters here.
    await runGenerationWithFallback(run.request, applyFailureInjection(run.ports)).catch(() => {});
    const consumed = lastConsumedFallbackInjection()!;
    expect(consumed.notApplicable).toBeNull();
    expect(run.records[0].primary?.failure?.evidence?.source).toBe("injected");
    expect(run.calls.generate).toBe(0);
  });
});
