// The "Last fallback execution" section.
//
// What matters here is the three answers it must never conflate — nothing
// recorded, the primary succeeded, and a fallback was blocked — and that a
// blocked or failed outcome is flagged for `attention` from the STAGE, so a
// collapsed section still shows a refusal.

import {
  consumedInjectionRelation,
  fallbackHeadline,
  fallbackReportBlock,
  fallbackReportSummary,
  type FallbackReportSnapshot,
} from "../fallback-report";
import type { ConsumedFallbackInjection } from "../../llm/fallback-failure-injection";
import { SECTION_SUMMARY_MAX_BYTES } from "../report";
import { utf8ByteLength } from "../clipboard-safe";
import type { FallbackExecutionRecord } from "../../llm/fallback-attempt-log";

function record(over: Partial<FallbackExecutionRecord> = {}): FallbackExecutionRecord {
  return {
    version: 1,
    runId: "run-1",
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_001_000,
    surface: "chat",
    turnId: "chat-turn-1-abc",
    conversationId: "conv-1",
    userMessageId: "msg-1",
    stallRecovery: [],
    recoveryHops: [],
    explicitRecoveryHops: 0,
    requestedModelId: "qairt",
    requestedModelName: "Qwen3 4B (NPU)",
    primary: {
      number: 1,
      modelId: "qairt",
      modelName: "Qwen3 4B (NPU)",
      backend: "qualcomm_npu",
      computeUnit: "npu",
      lane: "qairt",
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_000_500,
      output: "none",
      result: "failed",
      failure: { kind: "generation-failed-before-output", reason: "no tokens", nativeCode: "E1" },
    },
    cleanup: {
      status: "confirmed-clean",
      reason: "Native teardown reported release of that exact session.",
      receiptSessionSerial: 7,
      receiptOutcome: "released",
      authorized: true,
    },
    consent: { required: true, granted: true, reason: "The user approved this exact run and target." },
    fresh: [
      {
        checkedAt: "2026-10-08T00:00:00.000Z",
        round: "pre-consent",
        payload: { status: "pass", reason: "payload present" },
        session: { status: "pass", reason: "slot empty" },
        resources: { status: "unknown", reason: "no reader" },
        cancelled: false,
        decision: { allowed: true, reason: "Every fresh check this build can make passed." },
      },
    ],
    proposed: {
      modelId: "hifi",
      modelName: "Qwen3-4B HiFi",
      lane: "htp",
      backend: "geniex_llama_cpp",
      computeUnit: "npu",
      capability: "CONFIRMED",
    },
    fallback: {
      number: 2,
      modelId: "hifi",
      modelName: "Qwen3-4B HiFi",
      backend: "geniex_llama_cpp",
      computeUnit: "npu",
      lane: "htp",
      startedAt: 1_700_000_000_600,
      endedAt: 1_700_000_001_000,
      output: "complete",
      result: "success",
    },
    stage: "fallback-succeeded",
    terminal: null,
    finalModel: {
      modelId: "hifi",
      modelName: "Qwen3-4B HiFi",
      backend: "geniex_llama_cpp",
      computeUnit: "npu",
      attemptNumber: 2,
    },
    attemptLimit: 2,
    ...over,
  };
}

/**
 * A consumed injection, attributed to a run BY ID.
 *
 * `run-1` is `record()`'s own run id, so the default is the correctly
 * correlated case; a test that wants the mismatch passes another id, which is
 * the device state that produced the contradictory report.
 */
const consumed = (
  over: Partial<ConsumedFallbackInjection> = {},
): ConsumedFallbackInjection => ({
  case: "fail-before-output",
  at: 1_700_000_000_000,
  runId: "run-1",
  syntheticStall: null,
  notApplicable: null,
  ...over,
});

const snapshot = (over: Partial<FallbackReportSnapshot> = {}): FallbackReportSnapshot => ({
  record: record(),
  injected: null,
  consumedInjection: null,
  ...over,
});

it("distinguishes nothing-recorded from no-fallback-attempted", () => {
  const empty = fallbackHeadline({ record: null, injected: null, consumedInjection: null });
  expect(empty.summary).toMatch(/no generation has run through the fallback executor/);
  expect(empty.attention).toBe(false);
  expect(fallbackReportBlock({ record: null, injected: null, consumedInjection: null })).toMatch(
    /not the same as 'no fallback was attempted'/,
  );

  const primary = fallbackHeadline(snapshot({ record: record({ stage: "primary-succeeded" }) }));
  expect(primary.summary).toMatch(/no fallback attempted — the primary answered/);
  expect(primary.attention).toBe(false);
});

it("names the lanes a successful fallback crossed", () => {
  const headline = fallbackHeadline(snapshot());
  expect(headline.summary).toBe(
    "fallback succeeded: QAIRT / NPU → llama / HTP NPU (Qwen3-4B HiFi)",
  );
  expect(headline.attention).toBe(false);
});

it.each([
  ["cleanup", /cleanup unconfirmed/],
  ["consent", /declined by the user/],
  ["fresh-checks", /a fresh check refused it/],
  ["transition-gate", /a fresh check refused it/],
  ["no-target", /no eligible target/],
  ["fallback-load", /failed to load/],
  ["fallback-generate", /attempted and failed/],
  ["ineligible", /no fallback/],
] as const)("flags %s for attention", (stage, pattern) => {
  const headline = fallbackHeadline(
    snapshot({
      record: record({
        stage,
        consent: { required: true, granted: false, reason: "declined" },
      }),
    }),
  );
  expect(headline.summary).toMatch(pattern);
  expect(headline.attention).toBe(true);
});

it("prints every provenance field the contract asks a reader to be able to answer", () => {
  const block = fallbackReportBlock(snapshot());
  for (const expected of [
    "Originally requested model: Qwen3 4B (NPU) (qairt)",
    "Primary (attempt 1): Qwen3 4B (NPU)",
    "Exact identity: qairt · qualcomm_npu · npu · QAIRT / NPU",
    "Emitted output: none",
    "Failure class: generation-failed-before-output",
    "Native code: E1",
    "Receipt session serial: 7",
    "Receipt outcome: released",
    "Authorized to continue: yes",
    "Consent required: yes",
    "Consent granted: yes",
    "Fresh checks (pre-consent)",
    "payload: pass",
    "resources: unknown",
    "cancellation latch: clear",
    "Fallback (attempt 2): Qwen3-4B HiFi",
    "Final model: Qwen3-4B HiFi (hifi)",
    "Terminal reason: none",
    "Automatic attempt budget in force: 2",
    // The two facts that keep the automatic budget from being read as the
    // total: an ordinary run crossed no threshold and authorized no hop.
    "Zero-output recovery: no threshold was crossed in this run.",
    "User-authorized recovery hops: none.",
  ]) {
    expect(block).toContain(expected);
  }
});

it("says plainly when a failure injection is armed", () => {
  const armed = snapshot({ injected: "fail-before-output" });
  expect(fallbackHeadline(armed).summary).toMatch(/injection armed: fail-before-output/);
  expect(fallbackReportBlock(armed)).toMatch(/TEST FAILURE INJECTION IS ARMED/);
  expect(fallbackReportSummary(armed)).toMatch(/injection armed/i);
});

// The seam is one-shot and works in release builds, so the run on screen is
// routinely one whose arm has already been consumed. If only `injected` were
// reported, that run would read exactly like a real backend fault.
it("marks a run whose failure was injected, after the one-shot has disarmed", () => {
  const injected = snapshot({ injected: null, consumedInjection: consumed() });
  expect(consumedInjectionRelation(injected)).toBe("this-run");
  expect(fallbackHeadline(injected).summary).toMatch(
    /failure was injected: fail-before-output/,
  );
  expect(fallbackReportBlock(injected)).toMatch(
    /THIS RUN'S PRIMARY FAILURE WAS INJECTED: fail-before-output/,
  );
  expect(fallbackReportBlock(injected)).not.toMatch(/IS ARMED/);
  expect(fallbackReportSummary(injected)).toMatch(/failure was INJECTED/);
});

// The device contradiction this correlation exists to remove: Diagnostics said
// both "THIS RUN'S PRIMARY FAILURE WAS INJECTED: fail-before-output" and
// "Outcome: no fallback attempted — the primary answered / Stage reached:
// primary-succeeded". Those cannot describe one run, and they did not: the
// consumed record was the earlier fallback run's and the execution record was
// a later ordinary turn's.
it("does not claim the run on screen was injected when an EARLIER run consumed it", () => {
  const later = snapshot({
    record: record({ runId: "run-9", stage: "primary-succeeded" }),
    consumedInjection: consumed({ runId: "run-1" }),
  });
  expect(consumedInjectionRelation(later)).toBe("earlier-run");

  const headline = fallbackHeadline(later).summary;
  expect(headline).toMatch(/no fallback attempted — the primary answered/);
  expect(headline).toMatch(/an EARLIER run consumed an injected fail-before-output/);
  expect(headline).not.toMatch(/ \u00b7 failure was injected/);

  const block = fallbackReportBlock(later);
  // The fact is still reported — a tester needs to know a synthetic failure
  // happened in this process — but never as a claim about the run below.
  expect(block).not.toMatch(/THIS RUN'S PRIMARY FAILURE WAS INJECTED/);
  expect(block).toMatch(/AN EARLIER RUN IN THIS PROCESS CONSUMED AN INJECTED FAILURE/);
  expect(block).toMatch(/run run-1/);
  expect(block).toMatch(/THE RUN DESCRIBED BELOW IS NOT THAT RUN/);
  expect(fallbackReportSummary(later)).toMatch(/An EARLIER run \(run-1\)/);
});

it("says so, rather than guessing, when the consuming run filed no id", () => {
  const unattributed = snapshot({ consumedInjection: consumed({ runId: null }) });
  expect(consumedInjectionRelation(unattributed)).toBe("unattributed");
  const block = fallbackReportBlock(unattributed);
  expect(block).not.toMatch(/THIS RUN'S PRIMARY FAILURE WAS INJECTED/);
  expect(block).not.toMatch(/AN EARLIER RUN/);
  expect(block).toMatch(/by a run that filed/);
  expect(block).toMatch(/not\n *guessed at in either direction/);
});

it("treats a consumed injection with no execution record as an earlier run", () => {
  // Nothing has been recorded, so there is no run to be "this" one. The
  // injection still happened and is still reported.
  const none = snapshot({ record: null, consumedInjection: consumed() });
  expect(consumedInjectionRelation(none)).toBe("earlier-run");
  expect(fallbackReportBlock(none)).toMatch(/AN EARLIER RUN IN THIS PROCESS/);
});

it("reports nothing about injection when nothing was consumed", () => {
  expect(consumedInjectionRelation(snapshot())).toBe("none");
  expect(fallbackReportBlock(snapshot())).not.toMatch(/INJECTED/);
});

it("reports both when a second case was armed after the first fired", () => {
  const both = snapshot({
    injected: "cleanup-unconfirmed",
    consumedInjection: consumed(),
  });
  const headline = fallbackHeadline(both).summary;
  expect(headline).toMatch(/injection armed: cleanup-unconfirmed/);
  expect(headline).toMatch(/failure was injected: fail-before-output/);
  const block = fallbackReportBlock(both);
  expect(block).toMatch(/THIS RUN'S PRIMARY FAILURE WAS INJECTED: fail-before-output/);
  expect(block).toMatch(/TEST FAILURE INJECTION IS ARMED: cleanup-unconfirmed/);
});

it("keeps the compact form small and bounded by what happened, not by how much", () => {
  // The summary must not grow with the number of fresh-check rounds: a summary
  // section that scales with a run's detail is how one section came to consume
  // the whole clipboard budget. See report.ts.
  const many = record({
    fresh: Array.from({ length: 40 }, () => record().fresh[0]),
  });
  const compact = fallbackReportSummary(snapshot({ record: many }));
  expect(utf8ByteLength(compact)).toBeLessThan(SECTION_SUMMARY_MAX_BYTES);
  expect(compact).not.toContain("payload: pass");
  // And the full form keeps all of it.
  expect(fallbackReportBlock(snapshot({ record: many })).match(/Fresh checks/g)).toHaveLength(40);
});

it("reports a run that never reached cleanup, consent or checks without inventing values", () => {
  const block = fallbackReportBlock(
    snapshot({
      record: record({
        stage: "ineligible",
        cleanup: null,
        consent: null,
        fresh: [],
        proposed: null,
        fallback: null,
        finalModel: null,
        terminal: { reason: "partial-output", detail: "Output already emitted." },
      }),
    }),
  );
  expect(block).toContain("Cleanup: not reached");
  expect(block).toContain("Consent: not reached");
  expect(block).toContain("Fresh checks: not reached");
  expect(block).toContain("Proposed fallback: none");
  expect(block).toContain("Fallback: not recorded");
  expect(block).toContain("Final model: none — this run produced no answer");
  expect(block).toContain("Terminal reason: partial-output");
});

it("says a lane was not resolved rather than naming one nobody established", () => {
  // A run that stops before the fresh planner read never acquires a lane: it
  // needs the row's `backend`, and a session alone does not carry one.
  const unresolved = snapshot({
    record: record({
      stage: "ineligible",
      primary: { ...record().primary!, lane: null, modelName: "" },
      cleanup: null,
      consent: null,
      fresh: [],
      proposed: null,
      fallback: null,
      finalModel: null,
      terminal: { reason: "ineligible-failure", detail: "unknown class" },
    }),
  });
  const block = fallbackReportBlock(unresolved);
  expect(block).toContain("qualcomm_npu · npu · lane not resolved");
  // The model id stands in for a name that was never read, rather than a blank.
  expect(block).toContain("Primary (attempt 1): qairt");
  expect(fallbackReportSummary(unresolved)).toContain("lane not resolved");
});

// ── Failure evidence ─────────────────────────────────────────────────────
//
// `kind: "unknown"` has two completely different meanings after real-failure
// classification — a code that was recognised and deliberately left terminal,
// and a failure nothing in the build recognised — and this section is where
// the two have to stop looking alike.

it("prints where a class came from, and whether anything matched", () => {
  const classified = snapshot({
    record: record({
      primary: {
        ...record().primary!,
        failure: {
          kind: "generation-failed-before-output",
          reason: "LLM generate failed: Text generation failed",
          nativeCode: "NPU_GENERATE_FAILED",
          evidence: {
            backend: "qualcomm_npu",
            operation: "generate",
            source: "native-code",
            recognised: true,
            rationale: "The runtime's generation stream reported an error.",
          },
        },
        eligibility: { allowed: true, reason: "" },
      },
    }),
  });
  const block = fallbackReportBlock(classified);
  expect(block).toContain("Native code: NPU_GENERATE_FAILED");
  expect(block).toContain("Observed by: qualcomm_npu during generate");
  expect(block).toContain("Evidence: native-code (a table row matched)");
  expect(block).toContain("Why this class: The runtime's generation stream reported an error.");
  expect(block).toContain("Fallback eligible: yes");
  expect(fallbackReportSummary(classified)).toContain(
    "Failure evidence: native-code · NPU_GENERATE_FAILED",
  );
});

it("distinguishes a recognised-and-terminal unknown from an unrecognised one", () => {
  const terminalButKnown = snapshot({
    record: record({
      stage: "ineligible",
      primary: {
        ...record().primary!,
        failure: {
          kind: "unknown",
          reason: "Llm reset returned -1",
          nativeCode: "NPU_RESET_FAILED",
          evidence: {
            backend: "geniex_llama_cpp",
            operation: "session-reset",
            source: "native-code",
            recognised: true,
            rationale: "The shared GenieX session's retained state could not be dropped.",
          },
        },
        eligibility: { allowed: false, reason: "Terminal failure class: unknown." },
      },
    }),
  });
  expect(fallbackReportBlock(terminalButKnown)).toContain("(a table row matched)");
  expect(fallbackReportBlock(terminalButKnown)).toContain(
    "Fallback eligible: no — Terminal failure class: unknown.",
  );

  const unrecognised = snapshot({
    record: record({
      stage: "ineligible",
      primary: {
        ...record().primary!,
        failure: {
          kind: "unknown",
          reason: "a code with no table row",
          nativeCode: "NPU_SOMETHING_NEW",
          evidence: {
            backend: "qualcomm_npu",
            operation: "generate",
            source: "unrecognised",
            recognised: false,
            rationale: "Nothing in the qualcomm_npu failure table matches this.",
          },
        },
      },
    }),
  });
  expect(fallbackReportBlock(unrecognised)).toContain(
    "(NOTHING matched: unrecognised by this build)",
  );
  expect(fallbackReportSummary(unrecognised)).toContain("unrecognised");
});

it("says a lane declared no class at all, rather than printing nothing", () => {
  // The pre-classification state, and still reachable: a lane that throws a
  // value carrying no class. The report must not look like a classification.
  const bare = snapshot({
    record: record({
      stage: "ineligible",
      primary: {
        ...record().primary!,
        failure: { kind: "unknown", reason: "something threw [unclassified: …]" },
      },
    }),
  });
  const block = fallbackReportBlock(bare);
  expect(block).toContain("Evidence: none — the lane threw a value that declared no class");
  expect(block).toContain("Fallback eligible: not evaluated");
  expect(fallbackReportSummary(bare)).toContain(
    "Failure evidence: none — the lane declared no class",
  );
});

it("marks a synthesized failure as synthetic in the evidence line too", () => {
  const injected = snapshot({
    record: record({
      primary: {
        ...record().primary!,
        failure: {
          kind: "generation-failed-before-output",
          reason: "Injected fail-before-output (test failure injection…).",
          nativeCode: "LODNARB_INJECTED_FAILURE",
          evidence: {
            backend: "qualcomm_npu",
            operation: "generate",
            source: "injected",
            recognised: true,
            rationale: "Synthesized by the test seam.",
          },
        },
      },
    }),
  });
  expect(fallbackReportBlock(injected)).toContain(
    "Evidence: injected — SYNTHETIC, no real backend error occurred",
  );
});

// ── Thread routing provenance in the fallback report ──────────────────────

describe("what the profile proposed, what the user chose, what ran", () => {
  const proposed = {
    modelId: "hifi", modelName: "Qwen3 4B HiFi", lane: "htp" as const,
    backend: "geniex_llama_cpp" as const, computeUnit: "npu" as const, capability: "CONFIRMED",
  };

  it("keeps the profile's proposal and the user's alternate on separate lines", () => {
    const block = fallbackReportBlock(snapshot({
      record: record({
        proposed,
        userChoice: {
          choice: "alternate", modelId: "hifi", modelName: "Qwen3 4B HiFi", lane: "gpu",
          backend: "geniex_llama_cpp", computeUnit: "gpu", capability: "SUPPORTED",
          offered: { alternates: 2, otherModels: 1 },
        },
        requestedBy: "thread-override",
      }),
    }));
    expect(block).toMatch(/Proposed fallback: Qwen3 4B HiFi · geniex_llama_cpp · npu · llama \/ HTP NPU/);
    expect(block).toMatch(/User choice: another eligible fallback for this conversation — Qwen3 4B HiFi · geniex_llama_cpp · gpu · GPU \(NOT the profile's proposal\)/);
    expect(block).toMatch(/Offered instead of the proposal: 2 eligible fallback\(s\), 1 other model\(s\)/);
    expect(block).toMatch(/global selection and the profile are unchanged/);
    expect(block).toMatch(/Requested by: this conversation's thread model/);
  });

  it("says when the user simply accepted the proposal", () => {
    const block = fallbackReportBlock(snapshot({
      record: record({
        proposed,
        userChoice: {
          choice: "suggested", modelId: "hifi", modelName: "Qwen3 4B HiFi", lane: "htp",
          backend: "geniex_llama_cpp", computeUnit: "npu", capability: "CONFIRMED",
          offered: { alternates: 0, otherModels: 0 },
        },
      }),
    }));
    expect(block).toMatch(/User choice: accepted the profile's proposal/);
    expect(block).not.toMatch(/Requested by/);
  });

  it("prints nothing new for a run with no confirmation choice", () => {
    const block = fallbackReportBlock(snapshot({ record: record({ proposed }) }));
    expect(block).not.toMatch(/User choice/);
  });
});

describe("a primary skipped before any load", () => {
  // The build-1088 shape: the QAIRT primary's runtime is absent, a configured
  // GPU fallback is skipped too, and the CPU fallback answers.
  const skippedPrimary = (): FallbackExecutionRecord => {
    const base = record();
    return record({
      primary: {
        ...base.primary!,
        failure: { kind: "backend-unavailable", reason: "QAIRT runtime is not in this build." },
        preparation: { attempted: false, stage: "runtime", code: "runtime-missing" },
      },
      cleanup: {
        status: "confirmed-clean",
        reason: "The primary was not loaded, and the engine reports no loaded session.",
        receiptSessionSerial: null,
        receiptOutcome: null,
        authorized: true,
      },
      skipped: [
        {
          role: "fallback", modelId: "gpu-row", modelName: "Qwen3 4B GPU", lane: "gpu",
          stage: "artifact", code: "not-ready", reason: "The artifact is still downloading.",
        },
      ],
    });
  };

  it("shows the primary as not attempted with its reason, never as attempt 1 failed", () => {
    const block = fallbackReportBlock(snapshot({ record: skippedPrimary() }));
    expect(block).toMatch(/Primary: Qwen3 4B \(NPU\) — NOT ATTEMPTED \(skipped before load\)/);
    expect(block).toMatch(/Skipped at: runtime \(runtime-missing\) — QAIRT runtime is not in this build\./);
    expect(block).toMatch(/no real attempt was spent/);
    expect(block).not.toMatch(/Primary \(attempt 1\)/);
    expect(block).not.toMatch(/Emitted output: none\n {2}Result: failed/);
  });

  it("lists skipped fallbacks without attempt numbers and keeps the contract's slot for the run", () => {
    const block = fallbackReportBlock(snapshot({ record: skippedPrimary() }));
    expect(block).toMatch(/Skipped fallback candidates \(not attempted\): 1/);
    expect(block).toMatch(/Qwen3 4B GPU · GPU — skipped \(artifact not available, not-ready\): The artifact is still downloading\./);
    // The real fallback keeps the contract's number; the report says it was
    // the first real execution rather than renumbering it.
    expect(block).toMatch(/Fallback \(attempt 2\): Qwen3-4B HiFi/);
    expect(block).toMatch(/this was the run's first real execution/);
    expect(fallbackHeadline(snapshot({ record: skippedPrimary() })).summary).toMatch(
      /^fallback succeeded \(primary skipped, not attempted\):/,
    );
  });

  it("says so in the compact summary as well", () => {
    const summary = fallbackReportSummary(snapshot({ record: skippedPrimary() }));
    expect(summary).toMatch(/Primary: Qwen3 4B \(NPU\) · QAIRT \/ NPU · NOT ATTEMPTED \(skipped: runtime, runtime-missing\)/);
    expect(summary).toMatch(/Skipped fallbacks \(not attempted\): Qwen3 4B GPU \(not-ready\)/);
  });

  it("leaves an actually attempted primary failure described as an attempt", () => {
    const block = fallbackReportBlock(snapshot());
    expect(block).toMatch(/Primary \(attempt 1\): Qwen3 4B \(NPU\)/);
    expect(block).toMatch(/Result: failed/);
    expect(block).not.toMatch(/NOT ATTEMPTED/);
    expect(block).not.toMatch(/Skipped fallback candidates/);
    expect(block).not.toMatch(/first real execution/);
    expect(fallbackReportSummary(snapshot())).toMatch(/output none · generation-failed-before-output/);
  });
});
