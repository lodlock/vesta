// Thinking capability reaches the profile data model and changes nothing about
// what it recommends.
//
// This task deliberately made the metadata AVAILABLE without letting it steer
// anything. These cases are the guard on that: the same input with and without
// thinking evidence must produce the same lanes, the same recommendations and
// the same order, and a saved profile from before the field existed must still
// resolve.

import { buildFallbackChoices, fallbackThinkingSummary, sameFallbackSelection } from "../fallback-profile";
import { planModelExecution, type PlannerInput } from "../execution-planner";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";
import {
  thinkingScopeKey,
  THINKING_RECORD_VERSION,
  type ThinkingObservation,
  type ThinkingStructuralRecord,
} from "../thinking-capability";
import type { InstalledModel } from "../types";

/** Qwen3's hybrid shape: the switch is in the artifact's own template. */
const OPTIONAL_TEMPLATE =
  "{%- if add_generation_prompt %}{%- if enable_thinking is defined and enable_thinking is false %}" +
  "{{- '<think>\n\n</think>\n\n' }}{%- endif %}{%- endif %}";

const THINKING_TEMPLATE =
  "{%- if add_generation_prompt %}{{ '<|Assistant|><think>\\n' }}{%- endif %}";

function record(m: InstalledModel): ThinkingStructuralRecord {
  return {
    v: THINKING_RECORD_VERSION, scopeKey: thinkingScopeKey(m)!, derivedAt: 1,
    provenance: null, probeError: null,
    evidence: [{ source: "gguf-chat-template", capability: "CONFIRMED_THINKING",
      detail: `GGUF metadata key \`tokenizer.chat_template\`: ${THINKING_TEMPLATE}`, weak: false }],
  };
}

/** The same record shape, for a template that carries the switch. */
function optionalRecord(m: InstalledModel): ThinkingStructuralRecord {
  return {
    v: THINKING_RECORD_VERSION, scopeKey: thinkingScopeKey(m)!, derivedAt: 1,
    provenance: null, probeError: null,
    evidence: [{ source: "gguf-chat-template", capability: "OPTIONAL_THINKING",
      detail: `GGUF metadata key \`tokenizer.chat_template\`: ${OPTIONAL_TEMPLATE}`,
      weak: false, switchNames: ["enable_thinking"] }],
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
    // cpu1.7 has an artifact template that OPENS a channel, which outranks
    // anything else. The other three resolve from identity alone: the two 4B
    // rows carry `…/Qwen3-4B-Instruct-2507` as the runtime manager's key, and
    // gpu1.7 is named Qwen3-1.7B. None of that is a family rule — the two
    // models' answers are opposite, which is the point.
    const expected = option.selection.model.id === "cpu1.7" ? "CONFIRMED_THINKING"
      : option.selection.model.id === "gpu1.7" ? "OPTIONAL_THINKING"
      : "CONFIRMED_NON_THINKING";
    expect(option.thinking.capability).toBe(expected);
  }
});

it("carries each row's stored thinking preference onto its option", () => {
  const bare = input();
  const i = input({
    installed: bare.installed.map((m) =>
      m.id === "gpu1.7" ? { ...m, thinkingPreference: "off" as const } : m),
  });
  const choices = buildFallbackChoices(i);
  const gpu = choices.options.gpu.find((o) => o.selection.model.id === "gpu1.7")!;
  expect(gpu.thinkingPreference).toBe("off");
  for (const option of Object.values(choices.options).flat()) {
    if (option.selection.model.id !== "gpu1.7") expect(option.thinkingPreference).toBeNull();
  }
  // And it still steers nothing.
  expect(shape(i)).toEqual(shape(bare));
});

it("summarises a saved selection's state and preference for the Preview", () => {
  const bare = input();
  const i = input({
    installed: bare.installed.map((m) =>
      m.id === "gpu1.7"
        // The switch has to be in the ARTIFACT for the preference to be in
        // effect: a row that is only OPTIONAL because its publisher says so
        // has nothing to send it through, and the summary says the state
        // alone. Asserted directly in thinking-capability.test.ts.
        ? { ...m, thinkingPreference: "off" as const, thinking: optionalRecord(m) }
        : m),
  });
  const choices = buildFallbackChoices(i);
  const saved = choices.options.gpu.find((o) => o.selection.model.id === "gpu1.7")!.selection;
  // "capable", not "optional": the GPU lane is GenieX's llama.cpp, which
  // forwards the switch and reports nothing back, so LODNARB names the stored
  // preference (the value is sent) without claiming reasoning is controllable
  // (nothing can confirm the runtime honoured it). See `thinkingStatus`.
  expect(fallbackThinkingSummary("gpu", saved, choices)).toBe("Thinking capable · Thinking off");
  // A lane with nothing saved, and a saved selection that no longer resolves,
  // both say nothing rather than claiming a property for a model the profile
  // cannot use.
  expect(fallbackThinkingSummary("gpu", null, choices)).toBeNull();
  const stale = { ...saved, model: { ...saved.model, sha256: "replaced" } };
  expect(fallbackThinkingSummary("gpu", stale, choices)).toBeNull();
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
  // The observation does not reach the replacement: nothing in the report
  // comes from a generation. What is left is the identity of the model the row
  // still names, which is a statement about the variant rather than about the
  // bytes that produced a reasoning block.
  expect(option.thinking.evidence.map((e) => e.source)).not.toContain("observed-generation");
  expect(option.thinking.decidedBy?.source).toBe("upstream-variant");
});
