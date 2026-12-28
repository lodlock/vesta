import { planModelExecution, type PlannerInput, type ComputeCapability } from "../execution-planner";
import { plannerIdentity } from "../planner-identity";
import { importedBundleSpec } from "../npu-bundle-identity";
import type { InstalledModel } from "../types";

function model(id: string, over: Partial<InstalledModel> = {}): InstalledModel {
  return {
    id, displayName: "Qwen3-4B-Instruct-2507", hfRepo: null, hfFile: null,
    filePath: `/models/${id}.gguf`, quant: "Q4_0", sizeBytes: 2_500_000_000,
    minRamMb: 4096, chatTemplate: null, contextSize: 4096, role: "primary", state: "ready",
    resumeToken: null, sha256: null, trust: "unverified", backend: "llama_cpp", artifact: "gguf",
    targetSoc: null, runtimeVersion: null, runtimeModelName: null, tokenizerPath: null,
    bundleFiles: [], chipsetOverride: false, thinking: null, thinkingPreference: null, isActive: false, createdAt: 1, ...over,
  };
}
const qairt = model("qairt", {
  backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850",
  runtimeModelName: "qualcomm/Qwen3-4B-Instruct-2507", quant: "w4a16", minRamMb: 12288,
});
const gguf = model("geniex", {
  backend: "geniex_llama_cpp", runtimeModelName: "local/Qwen3-4B-Instruct-2507",
});
const cpu = model("cpu", { hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF" });
const capabilities: ComputeCapability[] = ["npu", "gpu", "cpu"].map((unit) => ({
  modelId: gguf.id, computeUnit: unit as ComputeCapability["computeUnit"],
  status: "available", reason: `Per-model ${unit} support supplied by caller`,
}));
function input(over: Partial<PlannerInput> = {}): PlannerInput {
  return {
    installed: [cpu, gguf, qairt], requestedModelId: qairt.id, device: { totalRamMb: 16384 },
    npu: { inBuild: true, probed: true, available: true, reason: null, soc: "SM8850",
      runtimeVersion: "2.45", chipsets: [] }, geniexCompute: capabilities, ...over,
  };
}
const keys = (p: ReturnType<typeof planModelExecution>) =>
  p.candidates.map((c) => `${c.modelId}/${c.computeUnit}`);

describe("advisory model/backend planner", () => {
  it("orders requested QAIRT, equivalent HTP, GPU, then CPU", () => {
    const plan = planModelExecution(input());
    expect(keys(plan).slice(0, 3)).toEqual(["qairt/npu", "geniex/npu", "geniex/gpu"]);
    expect(plan.candidates.slice(3).every((c) => c.computeUnit === "cpu")).toBe(true);
    expect(plan.candidates[0].relation).toBe("requested");
    expect(plan.candidates[1]).toMatchObject({ relation: "alternate-representation",
      relativeStrength: "same-logical-model", identity: { paramsB: 4 } });
    expect(plan.excluded).toEqual([]);
  });

  it("keeps requested GGUF preference separate from backend preference", () => {
    const plan = planModelExecution(input({ requestedModelId: gguf.id }));
    expect(keys(plan).slice(0, 3)).toEqual(["geniex/npu", "geniex/gpu", "geniex/cpu"]);
    expect(plan.candidates[3].backend).toBe("qualcomm_npu");
  });

  it("ranks a smaller CPU model ahead of requested but impractical CPU weights using RAM fit", () => {
    const big = model("big", { displayName: "Qwen3-8B", minRamMb: 8192 });
    const small = model("small", { displayName: "Qwen3-1.7B", minRamMb: 3072 });
    const plan = planModelExecution(input({ installed: [big, small], requestedModelId: big.id,
      device: { totalRamMb: 4096 } }));
    expect(keys(plan)).toEqual(["small/cpu", "big/cpu"]);
    expect(plan.candidates[0]).toMatchObject({ relation: "weaker", practicality: "practical",
      identity: { paramsB: 1.7 } });
    expect(plan.candidates[1].practicality).toBe("impractical");
  });

  it("applies supplied CPU limits per backend without demoting the same model's HTP/GPU", () => {
    const small = model("small", { displayName: "Qwen3-1.6B", minRamMb: 2048 });
    const plan = planModelExecution(input({ installed: [gguf, small], requestedModelId: gguf.id,
      budgets: [{ backend: "geniex_llama_cpp", computeUnit: "cpu", maxParamsB: 3,
        reason: "Caller supplied CPU latency budget" }] }));
    expect(keys(plan)).toEqual(["geniex/npu", "geniex/gpu", "small/cpu", "geniex/cpu"]);
    expect(plan.candidates[3].reasons).toContain("Caller supplied CPU latency budget");
  });

  it("normally orders known smaller family members by size before backend", () => {
    const small = model("small", { displayName: "Qwen3-1.7B" });
    const medium = model("medium", { displayName: "Qwen3-3B" });
    const bigger = model("bigger", { displayName: "Qwen3-8B" });
    const plan = planModelExecution(input({ installed: [small, bigger, medium, qairt] }));
    expect(keys(plan)).toEqual(["qairt/npu", "medium/cpu", "small/cpu"]);
    expect(plan.excluded[0]).toMatchObject({ code: "stronger-model", candidate: { modelId: "bigger" } });
  });

  it("excludes unavailable runtimes and names requested refusal without creating cross-owner plans", () => {
    const plan = planModelExecution(input({ npu: { ...input().npu, available: false, reason: "SDK failed" } }));
    expect(keys(plan)).toEqual(["cpu/cpu"]);
    expect(plan.excluded.find((e) => e.candidate.modelId === "qairt")).toMatchObject({
      code: "runtime-missing", reason: "SDK failed" });
    expect(plan.candidates.some((c) => c.modelId === "geniex")).toBe(false);
  });

  it("excludes unprobed readiness even with an optimistic available flag", () => {
    expect(keys(planModelExecution(input({ npu: { ...input().npu, probed: false } })))).toEqual(["cpu/cpu"]);
  });

  it("does not invent HTP/GPU support from runtime readiness", () => {
    const plan = planModelExecution(input({ geniexCompute: [] }));
    expect(keys(plan)).toEqual(["qairt/npu", "cpu/cpu"]);
    expect(plan.excluded.map((e) => e.code)).toEqual(["compute-unknown", "compute-unknown", "compute-unknown"]);
  });

  it("keeps per-model refusals and treats conflicting capability reports conservatively", () => {
    const evidence: ComputeCapability[] = [...capabilities, {
      modelId: gguf.id, computeUnit: "npu", status: "unavailable", reason: "Unsupported quant kernels",
    }];
    const plan = planModelExecution(input({ geniexCompute: evidence }));
    expect(keys(plan)).not.toContain("geniex/npu");
    expect(plan.excluded[0]).toMatchObject({ code: "compute-unavailable" });
    expect(plan.excluded[0].reason).toContain("Unsupported quant kernels");
  });

  it("does not alias SM8850-AD and shows a required unrecorded override", () => {
    const galaxy = { ...qairt, targetSoc: "SM8850-AD" };
    const plan = planModelExecution(input({ installed: [galaxy, cpu] }));
    expect(keys(plan)).toEqual(["cpu/cpu"]);
    expect(plan.excluded[0]).toMatchObject({ code: "soc-mismatch", candidate: {
      compatibilityOverride: { required: true, recorded: false } } });
    expect(galaxy.targetSoc).toBe("SM8850-AD");
  });

  it("honors only an already recorded local override, preserving strict refusal explanation", () => {
    const galaxy = { ...qairt, targetSoc: "SM8850-AD", chipsetOverride: true };
    const plan = planModelExecution(input({ installed: [galaxy, cpu] }));
    expect(plan.candidates[0].compatibilityOverride).toMatchObject({ required: true, recorded: true });
    expect(plan.candidates[0].compatibilityOverride.reason).toContain("SM8850-AD");
    expect(keys(planModelExecution(input({ installed: [galaxy], npu: { ...input().npu, soc: null } })))).toEqual([]);
  });

  it("does not waive runtime floors with a recorded override", () => {
    const plan = planModelExecution(input({ installed: [{ ...qairt, chipsetOverride: true,
      targetSoc: "SM8850-AD", runtimeVersion: "9.0" }] }));
    expect(plan.candidates).toEqual([]);
    expect(plan.excluded[0].code).toBe("runtime-too-old");
  });

  it.each([{ state: "error" }, { state: "downloading" }, { role: "embedding" }, { role: "router" }])(
    "reuses activation eligibility for %j", (over) => {
      const plan = planModelExecution(input({ installed: [model("bad", over as Partial<InstalledModel>)] }));
      expect(plan.candidates).toEqual([]);
      expect(plan.excluded).toHaveLength(1);
    });

  it("rejects malformed representation/owner combinations and missing manager names", () => {
    const plan = planModelExecution(input({ installed: [model("bad", { artifact: "qairt_context" }),
      { ...gguf, runtimeModelName: null }] }));
    expect(plan.candidates).toEqual([]);
    expect(plan.excluded.map((e) => e.code)).toContain("artifact-mismatch");
    // No manager key AND no registration link: malformed, not a path registration.
    expect(plan.excluded.map((e) => e.code)).toContain("manager-name-missing");
  });

  // G22-M1: a declared GenieX GGUF with no manager name is a path registration
  // over an installed file. Its units follow the metadata quantization.
  it("offers a Q4_K_M path registration CPU and GPU only; HTP is a refusal, not untested", () => {
    const alt = model("alt", { backend: "geniex_llama_cpp", runtimeModelName: null, quant: "Q4_K_M",
      sharedArtifactOf: "cpu" });
    const caps: ComputeCapability[] = ["npu", "gpu", "cpu"].map((unit) => ({
      modelId: alt.id, computeUnit: unit as ComputeCapability["computeUnit"], status: "available", reason: "supplied" }));
    const plan = planModelExecution(input({ installed: [alt], requestedModelId: alt.id, geniexCompute: caps }));
    expect(keys(plan)).toEqual(["alt/gpu", "alt/cpu"]);
    expect(plan.excluded).toEqual([expect.objectContaining({ code: "quant-unsupported",
      candidate: expect.objectContaining({ computeUnit: "npu" }) })]);
  });

  it("offers a Q4_0 path registration every pinned unit, and leaves untested ones compute-unknown", () => {
    const alt = model("alt", { backend: "geniex_llama_cpp", runtimeModelName: null, quant: "Q4_0",
      sharedArtifactOf: "cpu" });
    const plan = planModelExecution(input({ installed: [alt], requestedModelId: alt.id, geniexCompute: [] }));
    expect(plan.candidates).toEqual([]);
    expect(plan.excluded.map((e) => e.code)).toEqual(["compute-unknown", "compute-unknown", "compute-unknown"]);
  });

  it("marks unknown strength/practicality explicitly; bytes do not become size or RAM estimates", () => {
    const mystery = model("unknown", { displayName: "Custom model", sizeBytes: 10_000_000_000,
      minRamMb: null, quant: null });
    const plan = planModelExecution(input({ installed: [mystery], requestedModelId: mystery.id }));
    expect(plan.candidates[0]).toMatchObject({ practicality: "unknown", identity: {
      paramsB: null, strengthSource: "unknown" } });
  });

  it("keeps unknown parameter count under a CPU size budget explicitly unevaluated", () => {
    const mystery = model("unknown", { displayName: "Custom model" });
    const plan = planModelExecution(input({ installed: [mystery], requestedModelId: mystery.id,
      budgets: [{ backend: "llama_cpp", computeUnit: "cpu", maxParamsB: 2, reason: "CPU limit" }] }));
    expect(plan.candidates[0]).toMatchObject({ practicality: "unknown", identity: { paramsB: null } });
  });

  it("reports equivalent installed copies separately from an alternate artifact/quant", () => {
    const second = { ...gguf, id: "second" };
    const plan = planModelExecution(input({ installed: [gguf, second], requestedModelId: gguf.id,
      geniexCompute: [...capabilities, ...capabilities.map((c) => ({ ...c, modelId: second.id }))] }));
    expect(plan.candidates.filter((c) => c.modelId === second.id).every((c) => c.relation === "equivalent-model")).toBe(true);
  });

  it("permits ready unverified imports while excluding an explicitly unavailable CPU runtime", () => {
    const plan = planModelExecution(input({ installed: [cpu], requestedModelId: cpu.id,
      llamaCpp: { available: false, reason: "CPU native runtime failed" } }));
    expect(plan.candidates).toEqual([]);
    expect(plan.excluded[0]).toMatchObject({ code: "runtime-missing", reason: "CPU native runtime failed" });
    expect(planModelExecution(input({ installed: [cpu], requestedModelId: cpu.id })).candidates).toHaveLength(1);
  });

  it("does not label same-size revisions or other model families as equivalent/weaker", () => {
    const plan = planModelExecution(input({ installed: [qairt,
      model("base", { displayName: "Qwen3-4B" }), model("other", { displayName: "Llama-3B" })] }));
    expect(plan.candidates.slice(1).map((c) => c.relation)).toEqual(["unclassified", "unclassified"]);
    expect(plan.candidates.slice(1).map((c) => c.relativeStrength)).toEqual(["unknown", "unknown"]);
  });

  it("is deterministic across input/evidence/budget ordering and does not mutate snapshots", () => {
    const snapshot = input({ budgets: [
      { backend: "geniex_llama_cpp", computeUnit: "cpu", maxParamsB: 3, reason: "B" },
      { backend: "geniex_llama_cpp", computeUnit: "cpu", maxParamsB: 2, reason: "A" },
    ] });
    const before = JSON.stringify(snapshot);
    const first = planModelExecution(snapshot);
    expect(planModelExecution(snapshot)).toEqual(first);
    expect(planModelExecution({ ...snapshot, installed: [...snapshot.installed].reverse(),
      geniexCompute: [...capabilities].reverse(), budgets: [...snapshot.budgets!].reverse() })).toEqual(first);
    expect(JSON.stringify(snapshot)).toBe(before);
  });

  it("reports a missing requested id honestly", () => {
    const plan = planModelExecution(input({ requestedModelId: "not-installed" }));
    expect(plan.requested).toEqual({ modelId: "not-installed", found: false, identity: null });
    expect(plan.candidates.every((c) => c.relation === "unclassified")).toBe(true);
  });
});

describe("existing identity metadata", () => {
  it("uses catalog parameter metadata for exact HF repo matches", () => {
    expect(plannerIdentity(cpu)).toMatchObject({ logicalId: "qwen3-4b-instruct-2507",
      paramsB: 4, strengthSource: "catalog", source: "catalog" });
  });
  it.each(["Qwen3-1.7B-Q4_0.gguf", "Qwen3-1.7B.Q4_0.gguf"])("preserves decimal size in %s", (hfFile) => {
    expect(plannerIdentity(model("decimal", { hfFile })))
      .toMatchObject({ logicalId: "qwen3-1.7b", paramsB: 1.7 });
  });
  it("recognizes actual imported bundle naming without merging target identities", () => {
    const parsed = importedBundleSpec("qwen3_4b_instruct_2507-genie-w4a16-qualcomm_snapdragon_8_elite_gen5_for_galaxy.zip");
    if (!parsed.ok) throw new Error(parsed.message);
    expect(plannerIdentity({ ...qairt, runtimeModelName: parsed.spec.modelName,
      targetSoc: parsed.spec.targetSoc }).logicalId).toBe(plannerIdentity(cpu).logicalId);
    expect(parsed.spec.targetSoc).toContain("FOR-GALAXY");
  });
  it.each(["Gemma-4-E2B-it", "Qwen3-30B-A3B", "Unknown", "model-Q4_0"])(
    "leaves ambiguous/absent parameter strength unknown for %s", (displayName) => {
      expect(plannerIdentity(model("unknown", { displayName })).paramsB).toBeNull();
    });
});

it("a model that is too large for memory is planned with a warning, behind everything that fits", () => {
  const moe = model("moe", { backend: "bigmoe", artifact: "gguf", sizeBytes: 21.2e9 });
  const same = model("same", { backend: "llama_cpp", artifact: "gguf", sizeBytes: 21.2e9 });
  const plan = planModelExecution(input({ installed: [moe, same], requestedModelId: "moe" }));
  expect(plan.candidates.find((c) => c.modelId === "same")).toMatchObject({ practicality: "impractical", risk: expect.stringContaining("too large") });
});
