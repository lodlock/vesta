// Keeps the user's "Use anyway" beside the result of a failed comparison with the CPU. It is valid
// as long as that result: another app version, Android build or phone compares again.

import type { PlanComputeUnit } from "../models/execution-planner";
import type { InstalledModel } from "../models/types";
import { layersOnNpu } from "../bigmoe/compute";
import { acceptNpuCheck, loadCompute } from "../bigmoe/settings";
import { pinnedLlamaCompute } from "./current";
import { acceptLlamaCheck } from "./store";

export async function acceptCheck(model: Pick<InstalledModel, "id" | "backend" | "filePath">, unit: PlanComputeUnit): Promise<void> {
  if (unit === "cpu") return;
  if (model.backend === "llama_cpp" && unit !== "npu") {
    await acceptLlamaCheck(model.id, await pinnedLlamaCompute(model, unit));
  } else if (model.backend === "bigmoe") {
    const own = unit === "hybrid" ? await loadCompute(model.id) : null;
    await acceptNpuCheck(model.id, own && layersOnNpu(own) !== null ? own : unit === "npu" ? "npu_only" : "npu_reads");
  }
}
