/**
 * A conversation's thread routing override, as data: exact identity, read
 * back honestly, resolved without substitution.
 */

import {
  DEFAULT_THREAD_ROUTING,
  optionTarget,
  parseThreadRouting,
  resolveThreadTarget,
  serializeThreadOverride,
  sessionIsThreadTarget,
  threadTargetKey,
  threadTargetLabel,
  threadTargetOptions,
  type ThreadRoutingOverride,
} from "../thread-routing";
import { buildFallbackChoices, plannerRelatedKeys } from "../fallback-profile";
import type { PlannerInput } from "../execution-planner";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";

function input(over: Partial<PlannerInput> = {}): PlannerInput {
  return {
    installed: [
      model("qairt", { backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850", quant: "w4a16" }),
      model("hifi", { backend: "geniex_llama_cpp", runtimeModelName: "local/hifi", displayName: "Qwen3-4B HiFi" }),
      model("cpu", { displayName: "Qwen3-1.7B" }),
    ],
    requestedModelId: "qairt",
    device: { totalRamMb: 16384 },
    npu: runtime().npu,
    llamaCpp: { available: true, reason: null },
    geniexCompute: [
      { modelId: "hifi", computeUnit: "npu", status: "available", reason: "test" },
      { modelId: "hifi", computeUnit: "gpu", status: "available", reason: "test" },
    ],
    ...over,
  };
}

function gpuOverride(from: PlannerInput = input()): ThreadRoutingOverride {
  const option = buildFallbackChoices(from).options.gpu.find((o) => o.selection.model.id === "hifi")!;
  return { version: 1, target: optionTarget(option), setAt: 5, origin: { kind: "thread-picker" } };
}

describe("thread routing override — identity", () => {
  it("persists the exact installed provenance, backend, compute and lane — never a label", () => {
    const override = gpuOverride();
    const stored = JSON.parse(serializeThreadOverride(override));
    expect(stored.target.lane).toBe("gpu");
    expect(stored.target.selection.computeUnit).toBe("gpu");
    expect(stored.target.selection.model).toMatchObject({
      id: "hifi",
      backend: "geniex_llama_cpp",
      artifact: "gguf",
      filePath: "/models/hifi.gguf",
      runtimeModelName: "local/hifi",
    });
    expect(threadTargetKey(override.target)).toBe("hifi/geniex_llama_cpp/gpu");
    expect(threadTargetLabel(override.target)).toBe("Qwen3-4B HiFi · GPU");
  });

  it("round-trips through storage", () => {
    const override = gpuOverride();
    expect(parseThreadRouting(serializeThreadOverride(override))).toEqual({ kind: "override", override });
  });

  it("reads NULL as default routing", () => {
    expect(parseThreadRouting(null)).toEqual(DEFAULT_THREAD_ROUTING);
    expect(parseThreadRouting(undefined)).toEqual(DEFAULT_THREAD_ROUTING);
  });

  it("reads a malformed value as UNREADABLE, never as default", () => {
    expect(parseThreadRouting("{nope").kind).toBe("unreadable");
    expect(parseThreadRouting(JSON.stringify({ version: 2 })).kind).toBe("unreadable");
    expect(parseThreadRouting(JSON.stringify({ version: 1, target: { lane: "gpu" } })).kind).toBe("unreadable");
    // A lane that disagrees with its backend/compute pair is not a target.
    const o = gpuOverride();
    const wrongLane = { ...o, target: { ...o.target, lane: "htp" } };
    expect(parseThreadRouting(JSON.stringify(wrongLane)).kind).toBe("unreadable");
  });
});

describe("thread routing override — resolution never substitutes", () => {
  it("resolves the saved target when it still exists exactly", () => {
    const resolved = resolveThreadTarget(gpuOverride(), buildFallbackChoices(input()));
    expect(resolved.status).toBe("available");
  });

  it("is unavailable when the row was replaced, even with the same id and name", () => {
    const override = gpuOverride();
    const replaced = input();
    replaced.installed = replaced.installed.map((m) => (m.id === "hifi" ? { ...m, createdAt: 99 } : m));
    const resolved = resolveThreadTarget(override, buildFallbackChoices(replaced));
    expect(resolved.status).toBe("unavailable");
    if (resolved.status === "unavailable") expect(resolved.reason).toMatch(/no longer matches/);
  });

  it("is unavailable when the row was removed — and never resolves to another row", () => {
    const override = gpuOverride();
    const removed = input();
    removed.installed = removed.installed.filter((m) => m.id !== "hifi");
    expect(resolveThreadTarget(override, buildFallbackChoices(removed)).status).toBe("unavailable");
  });

  it("is unavailable, with the planner's reason, when its lane became ineligible", () => {
    const override = gpuOverride();
    const refused = input({
      geniexCompute: [{ modelId: "hifi", computeUnit: "gpu", status: "unavailable", reason: "GPU refused by runtime" }],
    });
    const resolved = resolveThreadTarget(override, buildFallbackChoices(refused));
    expect(resolved.status).toBe("unavailable");
    if (resolved.status === "unavailable") expect(resolved.reason).toMatch(/GPU refused by runtime/);
  });

  it("offers every runnable lane of every installed model, including ones no profile would propose", () => {
    const keys = threadTargetOptions(buildFallbackChoices(input())).map((o) => threadTargetKey(optionTarget(o)));
    expect(keys).toEqual(expect.arrayContaining([
      "qairt/qualcomm_npu/npu", "hifi/geniex_llama_cpp/npu", "hifi/geniex_llama_cpp/gpu", "cpu/llama_cpp/cpu",
    ]));
  });

  it("relates fallbacks through the planner, not through names", () => {
    const related = plannerRelatedKeys(input());
    expect(related.has("cpu/llama_cpp/cpu")).toBe(true); // smaller member of the family
    expect(related.has("qairt/qualcomm_npu/npu")).toBe(true); // the requested row itself
    expect(plannerRelatedKeys(null).size).toBe(0);
  });
});

describe("thread routing override — the live session is a fact, not intent", () => {
  const target = gpuOverride().target;
  it("matches only the exact row, runtime AND compute unit", () => {
    expect(sessionIsThreadTarget({ modelId: "hifi", backend: "geniex_llama_cpp", computeUnit: "gpu" }, target)).toBe(true);
    expect(sessionIsThreadTarget({ modelId: "hifi", backend: "geniex_llama_cpp", computeUnit: "npu" }, target)).toBe(false);
    expect(sessionIsThreadTarget({ modelId: "cpu", backend: "llama_cpp", computeUnit: "cpu" }, target)).toBe(false);
    expect(sessionIsThreadTarget(null, target)).toBe(false);
  });
});
