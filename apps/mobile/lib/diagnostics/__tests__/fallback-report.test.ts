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
    conversationId: "conv-1",
    userMessageId: "msg-1",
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
    "Attempt budget in force: 2",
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
