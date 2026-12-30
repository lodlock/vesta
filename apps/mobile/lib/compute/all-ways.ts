// Every way in which the installed GGUF models can run here, for the planner: a chat's own model and
// the list of fallbacks name a model together with its engine and processor.

import { computeOffers, denseCheckedOnPhone, untested, type BigMoeCompute } from "../bigmoe/compute";
import { bigMoeNative, isBigMoeBuild } from "../native/bigmoe";
import type { GgufWay, GgufWays, PlanComputeUnit } from "../models/execution-planner";
import type { InstalledModel } from "../models/types";
import { fileFacts, gpuState } from "./device";
import type { LlamaCompute } from "./llama-compute";
import { checkWarning } from "./risk";
import { bigMoeOffers, llamaOffers, withFreeMemory, type ComputeMode, type ModeOffer } from "./modes";

export const llamaUnit = (c: LlamaCompute): PlanComputeUnit => (c === "cpu" || c === "gpu" ? c : "hybrid");
export const bigMoeUnit = (c: BigMoeCompute): PlanComputeUnit => (c === "cpu_only" ? "cpu" : c === "npu_only" ? "npu" : "hybrid");

/** What a load of the entry uses without a pin. Null for a GenieX or Qualcomm entry. */
export async function ownUnit(model: Pick<InstalledModel, "id" | "backend" | "filePath">): Promise<PlanComputeUnit | null> {
  if (model.backend === "llama_cpp") {
    const { currentLlamaCompute } = require("./current") as typeof import("./current");
    return llamaUnit(await currentLlamaCompute(model));
  }
  if (model.backend !== "bigmoe") return null;
  const { currentCompute } = require("../bigmoe/settings") as typeof import("../bigmoe/settings");
  const { compute } = await currentCompute(model.id, (await bigMoeNative()?.probe().catch(() => null)) ?? null);
  // Without a usable NPU a load still tries it, and says why not.
  return bigMoeUnit(compute ?? "npu_reads");
}

/** A model whose file cannot be read is left out; the planner then knows only llama.cpp's CPU. */
export async function ggufWays(installed: readonly InstalledModel[]): Promise<Record<string, GgufWays>> {
  const found = await Promise.all(installed
    .filter((m) => m.artifact === "gguf" && m.role === "primary" && m.state === "ready" &&
      (m.backend === "llama_cpp" || m.backend === "bigmoe"))
    .map(async (m) => {
      try {
        return [[m.id, await waysOf(m)] as const];
      } catch (err) {
        console.warn("[compute] modes of a model not read:", err);
        return [];
      }
    }));
  return Object.fromEntries(found.flat());
}

async function waysOf(model: InstalledModel): Promise<GgufWays> {
  const onNpuEngine = model.backend === "bigmoe";
  const facts = await fileFacts(model.filePath);
  const { loadDenseShape, loadNpuCheck } = require("../bigmoe/settings") as typeof import("../bigmoe/settings");
  const { npuPlan } = require("../bigmoe/one-entry") as typeof import("../bigmoe/one-entry");

  let npu: ModeOffer[] | null = null;
  let isUntested = false;
  const probe = isBigMoeBuild() ? (await bigMoeNative()?.probe().catch(() => null)) ?? null : null;
  let expert = facts?.expert ?? false;
  if (onNpuEngine) {
    const dense = await loadDenseShape(model.id);
    expert = dense === null;
    const { npuMemoryOf } = require("../bigmoe/npu-memory-device") as typeof import("../bigmoe/npu-memory-device");
    const memory = await npuMemoryOf(model, dense);
    npu = withFreeMemory(bigMoeOffers(probe, dense, memory), memory);
  } else {
    const plan = await npuPlan(model);
    npu = plan && withFreeMemory(plan.offers, plan.memory);
    isUntested = !!plan && untested(plan.dense);
  }

  const reasonIn = (offers: readonly ModeOffer[], mode: ComputeMode) => offers.find((o) => o.mode === mode)?.reason ?? null;
  const warningIn = (offers: readonly ModeOffer[], mode: ComputeMode) => offers.find((o) => o.mode === mode)?.warning ?? null;
  const ways: GgufWay[] = [];
  if (npu) {
    const [check, layersCheck] = await Promise.all([
      loadNpuCheck(model.id, "npu_only"),
      loadNpuCheck(model.id, "npu_layers:1"),
    ]);
    const npuPassed = denseCheckedOnPhone(check);
    const layersPassed = denseCheckedOnPhone(layersCheck);
    ways.push(
      { backend: "bigmoe", computeUnit: "npu", reason: reasonIn(npu, "npu"), warning: checkWarning(check) ?? warningIn(npu, "npu"), confirmed: npuPassed, untested: isUntested && !npuPassed },
      { backend: "bigmoe", computeUnit: "hybrid", reason: reasonIn(npu, "npu_cpu"), warning: warningIn(npu, "npu_cpu"), untested: isUntested && !layersPassed },
    );
  }
  // An entry "(BigMoE)" beside its original stays on its engine; the original has the other ways.
  if (!model.sharedArtifactOf) {
    const llama = llamaOffers(await gpuState(), facts);
    const { pinnedLlamaCompute } = require("./current") as typeof import("./current");
    const { loadChecks } = require("./store") as typeof import("./store");
    const [checks, split] = await Promise.all([loadChecks(model.id), pinnedLlamaCompute(model, "hybrid")]);
    ways.push(
      { backend: "llama_cpp", computeUnit: "gpu", reason: reasonIn(llama, "gpu"), warning: checkWarning(checks.gpu) ?? warningIn(llama, "gpu") },
      { backend: "llama_cpp", computeUnit: "hybrid", reason: reasonIn(llama, "gpu_cpu"), warning: checkWarning(checks[split]) ?? warningIn(llama, "gpu_cpu") });
  }
  ways.push(model.sharedArtifactOf || (onNpuEngine && expert)
    ? { backend: "bigmoe", computeUnit: "cpu", reason: computeOffers(probe).find((o) => o.compute === "cpu_only")!.reason }
    : { backend: "llama_cpp", computeUnit: "cpu", reason: null });

  const unit = await ownUnit(model);
  return { expert, ways, now: unit && { backend: onNpuEngine ? "bigmoe" : "llama_cpp", computeUnit: unit } };
}
