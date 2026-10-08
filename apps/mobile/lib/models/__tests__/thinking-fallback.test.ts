// Thinking capability reaches the profile data model and changes nothing about
// what it recommends.
//
// This task deliberately made the metadata AVAILABLE without letting it steer
// anything. These cases are the guard on that: the same input with and without
// thinking evidence must produce the same lanes, the same recommendations and
// the same order, and a saved profile from before the field existed must still
// resolve.

import { buildFallbackChoices, sameFallbackSelection } from "../fallback-profile";
import { planModelExecution, type PlannerInput } from "../execution-planner";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";
import {
  thinkingScopeKey,
  type ThinkingObservation,
  type ThinkingStructuralRecord,
} from "../thinking-capability";
import type { InstalledModel } from "../types";

const THINKING_TEMPLATE =
  "{%- if add_generation_prompt %}{{ '<|Assistant|><think>\\n' }}{%- endif %}";

function record(m: InstalledModel): ThinkingStructuralRecord {
  return {
    v: 1, scopeKey: thinkingScopeKey(m)!, derivedAt: 1, probeError: null,
    evidence: [{ source: "gguf-chat-template", capability: "CONFIRMED_THINKING",
      detail: `GGUF metadata key \`tokenizer.chat_template\`: ${THINKING_TEMPLATE}`, weak: false }],
  };
}

function observation(m: InstalledModel): ThinkingObservation {
  return {
    scopeKey: thinkingScopeKey(m)!, modelId: m.id, installationKey: "install",
    backend: "llama_cpp", backendLabel: "llama.cpp", computeLabel: "CPU",
    observedAt: 1_790_000_000_000, marker: "<think>", thinkingChars: 300,
  };
}

function input(over: Partial<PlannerInput> = {}): PlannerInput {
  const rows = [
    model("qairt4", { isActive: true, backend: "qualcomm_npu", artifact: "qairt_context",
      targetSoc: "SM8850", runtimeModelName: "qualcomm/Qwen3-4B-Instruct-2507", quant: "w4a16" }),
    model("htp4", { backend: "geniex_llama_cpp", runtimeModelName: "local/Qwen3-4B-Instruct-2507" }),
    model("gpu1.7", { displayName: "Qwen3-1.7B", backend: "geniex_llama_cpp",
      runtimeModelName: "local/Qwen3-1.7B" }),
    model("cpu1.7", { displayName: "Qwen3-1.7B" }),
  ];
  return {
    installed: rows, requestedModelId: "qairt4", device: { totalRamMb: 16384 },
    npu: runtime().npu, llamaCpp: { available: true, reason: null },
    geniexCompute: [
      { modelId: "htp4", computeUnit: "npu", status: "available", reason: "fixture" },
      { modelId: "gpu1.7", computeUnit: "gpu", status: "available", reason: "fixture" },
    ],
    ...over,
  };
}

/** Everything about a plan a user can see, minus the thinking field. */
function shape(i: PlannerInput) {
  const choices = buildFallbackChoices(i);
  return {
    plan: planModelExecution(i),
    recommended: choices.recommended,
    options: Object.fromEntries(Object.entries(choices.options).map(([lane, list]) => [
      lane, list.map((o) => [o.selection.model.id, o.selection.computeUnit, o.capability,
        o.recommended, o.capabilityReason]),
    ])),
    unavailable: Object.fromEntries(Object.entries(choices.unavailable).map(([lane, list]) => [
      lane, list.map((o) => [o.selection.model.id, o.capability]),
    ])),
    primary: choices.primary,
  };
}

it("changes no lane, recommendation, order or reason when thinking evidence appears", () => {
  const bare = input();
  const withEvidence = input({
    installed: bare.installed.map((m) => ({ ...m, thinking: record(m) })),
    thinkingObservations: bare.installed.map(observation),
  });
  expect(shape(withEvidence)).toEqual(shape(bare));
});

it("does not let a thinking model outrank a non-thinking one anywhere", () => {
  // Only ONE model gets the evidence. If anything ranked on it, the lane order
  // or the recommendation would move.
  const bare = input();
  const biased = input({
    installed: bare.installed.map((m) =>
      m.id === "cpu1.7" ? { ...m, thinking: record(m) } : m),
    thinkingObservations: [observation(bare.installed[3])],
  });
  expect(shape(biased)).toEqual(shape(bare));
});

it("attaches a report to every option, scoped to that option's own artifact", () => {
  const bare = input();
  const i = input({
    installed: bare.installed.map((m) =>
      m.id === "cpu1.7" ? { ...m, thinking: record(m) } : m),
    thinkingObservations: [observation(bare.installed[3])],
  });
  const choices = buildFallbackChoices(i);
  const everyOption = Object.values(choices.options).flat();
  expect(everyOption.length).toBeGreaterThan(1);
  for (const option of everyOption) {
    expect(option.thinking).toBeDefined();
    const expected = option.selection.model.id === "cpu1.7" ? "CONFIRMED_THINKING" : "UNKNOWN";
    expect(option.thinking.capability).toBe(expected);
  }
});

it("keeps the thinking report out of the persisted selection", () => {
  // `sameFallbackSelection` walks every key of `selection.model`. A new key
  // there would make every profile saved before this change compare unequal
  // and resolve as Unavailable, which is why the report hangs off the OPTION.
  const bare = input();
  const i = input({ installed: bare.installed.map((m) => ({ ...m, thinking: record(m) })) });
  const withReport = buildFallbackChoices(i).options.cpu[0];
  const withoutReport = buildFallbackChoices(bare).options.cpu[0];
  expect(Object.keys(withReport.selection.model).sort())
    .toEqual(Object.keys(withoutReport.selection.model).sort());
  expect(sameFallbackSelection(withReport.selection, withoutReport.selection)).toBe(true);
});

it("ignores an observation recorded against bytes that have been replaced", () => {
  const bare = input();
  const original = bare.installed[3];
  const replaced = { ...original, sizeBytes: original.sizeBytes + 1, sha256: "replaced" };
  const i = input({
    installed: bare.installed.map((m) => (m.id === original.id ? replaced : m)),
    // Recorded for the OLD artifact, and the row's id has not changed.
    thinkingObservations: [observation(original)],
  });
  const option = buildFallbackChoices(i).options.cpu.find((o) => o.selection.model.id === original.id)!;
  expect(option.thinking.capability).toBe("UNKNOWN");
});
