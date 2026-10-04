import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";
import { ModelExecutionPlan } from "../ModelExecutionPlan";
import { executionPlanBlocks, executionPlanSection } from "../../lib/diagnostics/execution-plan-report";
import type { ModelExecutionSnapshot } from "../../lib/diagnostics/execution-plan-snapshot";
import { planModelExecution, type PlannerInput } from "../../lib/models/execution-planner";
import { device, installed, runtime } from "../../lib/diagnostics/__tests__/execution-plan-fixtures";

function snapshot(): ModelExecutionSnapshot {
  const state = runtime();
  const input: PlannerInput = { installed: installed(), device, npu: state.npu, requestedModelId: "generic" };
  return { requested: { modelId: "generic", displayName: "Qwen3-4B-Instruct-2507", source: "active" },
    input, plan: planModelExecution(input), device, runtime: state, unavailableReason: null,
    evidenceNotes: ["No per-model GPU evidence; compute unknown."] };
}

describe("advisory execution plan card", () => {
  let tree: ReactTestRenderer;
  afterEach(() => { if (tree) act(() => tree.unmount()); });
  function render(s: ModelExecutionSnapshot) {
    act(() => { tree = renderer.create(<ModelExecutionPlan snapshot={s} />); });
    return tree.root.findAllByType(Text).map((n) => n.props.children).join("\n");
  }

  it("renders all candidates and exclusions in exact planner order", () => {
    const s = snapshot(); const text = render(s);
    const blocks = executionPlanBlocks(s);
    expect(blocks.filter((b) => b.key.startsWith("candidate/")).map((b) => b.key)).toEqual(
      s.plan!.candidates.map((c) => `candidate/${c.modelId}/${c.backend}/${c.computeUnit}`));
    expect(blocks.filter((b) => b.key.startsWith("excluded/")).map((b) => b.key)).toEqual(
      s.plan!.excluded.map((e) => `excluded/${e.candidate.modelId}/${e.candidate.backend}/${e.candidate.computeUnit}`));
    let at = -1;
    for (const b of blocks) { const next = text.indexOf(b.text, at + 1); expect(next).toBeGreaterThan(at); at = next; }
    expect(text).toContain("Excluded 1");
    expect(text).toContain("compute-unknown — No per-model compute capability evidence.");
    expect(text).toContain("not-ready — This model needs verifying");
    expect(text).toContain("Relationship: equivalent (alternate-representation)");
    expect(text).toContain("Relationship: weaker");
    expect(text).toContain("Strength: 4B parameters; source: explicit-size-token");
    expect(text).toContain("Practicality: practical");
    expect(text).toContain("Ranking reason:");
  });

  it("preserves exact Galaxy and generic targets/manager keys and override decisions", () => {
    const s = snapshot(); const text = render(s);
    expect(text).toContain("Artifact target: SM8850\n");
    expect(text).toContain("Artifact target: SM8850-AD\n");
    expect(text).toContain("Runtime manager key: imported/qwen3-4b-instruct-2507-w4a16-sm8850-ad");
    expect(text).toContain("Runtime manager key: qualcomm/Qwen3-4B-Instruct-2507");
    expect(text).toContain("Override required: yes; recorded: yes");
    s.input!.installed.find((m) => m.id === "galaxy")!.chipsetOverride = false;
    s.plan = planModelExecution(s.input!);
    expect(executionPlanSection(s).full).toContain("Exclusion: soc-mismatch");
    expect(executionPlanSection(s).full).toContain("Override required: yes; recorded: no");
  });

  it("explicitly shows no requested model and an empty plan", () => {
    const s = snapshot(); s.requested = null; s.input!.requestedModelId = null;
    s.input!.installed = []; s.plan = planModelExecution(s.input!);
    const text = render(s);
    expect(text).toContain("Requested/preferred: none — no active or selected installed model.");
    expect(text).toContain("No candidates admitted");
  });

  it("makes read-only boundaries explicit and provides no action or settings handlers", () => {
    const s = snapshot(); const before = JSON.stringify(s); const text = render(s);
    expect(text).toContain("Model execution plan (advisory)");
    expect(text).toContain("no activation, loading, downloads, fallback execution, database writes or repairs");
    expect(tree.root.findAll((n) => Object.keys(n.props).some((p) => /^on(?:Press|Change|ValueChange)/.test(p)))).toEqual([]);
    expect(JSON.stringify(s)).toBe(before);
    expect(tree.root.findAllByType(Text).filter((n) => n.props.selectable)
      .every((n) => n.props.numberOfLines === undefined)).toBe(true);
  });

  it("shows the unavailable-request alternatives as a stable subsequence, never executes or reranks", () => {
    const s = snapshot();
    const alternatives = s.plan!.candidates.filter((c) => c.modelId !== s.requested!.modelId)
      .map((c) => `${c.modelId}/${c.backend}/${c.computeUnit}`).join(" → ");
    expect(render(s)).toContain(`remaining candidates in planner order: ${alternatives}. No candidate is executed.`);
  });

  it("shares full exclusions and bounds the compact summary while surfacing runtime caveats", () => {
    const s = snapshot(); s.runtime.runtimeFault = "previous release failed";
    s.runtime.activationErrors.cpu = "native load failed";
    const text = render(s); const section = executionPlanSection(s);
    expect(text).toContain("Activation blocked by current runtime fault: previous release failed");
    expect(text).toContain("Recorded activation error: native load failed (historical; not a fresh probe)");
    for (const b of executionPlanBlocks(s)) expect(section.full).toContain(b.text);
    expect(section.summary).not.toContain("Runtime manager key:");
    expect(executionPlanSection(s)).toEqual(section);
  });

  it("shows registry read unavailability instead of asserting that no model is selected", () => {
    const s = snapshot(); s.plan = null; s.input = null; s.requested = null;
    s.unavailableReason = "Installed registry unavailable: database is not initialized";
    expect(render(s)).toContain(s.unavailableReason);
    expect(executionPlanSection(s).full).not.toContain("no active or selected installed model");
  });
});
