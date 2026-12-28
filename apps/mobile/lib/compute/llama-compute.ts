// How a model runs on llama.rn: the CPU, the GPU, or some of its layers on the GPU.
//
// Layers are shared, not the work: with "GPU + CPU" both take part in reading and in writing.
// llama.rn has no mode in which one reads and the other writes.

import { t } from "../strings";
import type { ComputeMode, FileFacts } from "./modes";

/** `gpu_layers:16` is "16 layers on the GPU, the rest on the CPU". Also the saved form. */
export type LlamaCompute = "cpu" | "gpu" | `gpu_layers:${number}`;

export function gpuLayersOf(compute: LlamaCompute): number | null {
  const m = /^gpu_layers:([1-9]\d{0,2})$/.exec(compute);
  return m ? Number(m[1]) : null;
}

export function isLlamaCompute(raw: string): raw is LlamaCompute {
  return raw === "cpu" || raw === "gpu" || gpuLayersOf(raw as LlamaCompute) !== null;
}

export function llamaMode(compute: LlamaCompute): ComputeMode {
  return compute === "cpu" || compute === "gpu" ? compute : "gpu_cpu";
}

/** Half of the layers, until the user names another number. */
export function llamaCompute(mode: ComputeMode, facts: FileFacts | null): LlamaCompute | null {
  if (mode === "cpu" || mode === "gpu") return mode;
  return mode === "gpu_cpu" && facts?.layers && facts.layers > 1 ? `gpu_layers:${Math.floor(facts.layers / 2)}` : null;
}

/** For `n_gpu_layers`. Everything is one more than the layers: the output layer counts too. */
export function gpuLayerArgument(compute: LlamaCompute): number {
  return compute === "cpu" ? 0 : compute === "gpu" ? 999 : gpuLayersOf(compute)!;
}

export function llamaComputeLabel(compute: LlamaCompute): string {
  const layers = gpuLayersOf(compute);
  return layers !== null ? t("compute.ran.layers", { layers }) : t(compute === "gpu" ? "compute.ran.gpu" : "compute.ran.cpu");
}

/** Where the weights are, in MiB, from llama.cpp's own lines while loading. Null: it named nothing. */
export function weightsIn(lines: readonly string[]): { gpuMib: number; cpuMib: number } | null {
  const out = { gpuMib: 0, cpuMib: 0 };
  let found = false;
  for (const line of lines) {
    for (const m of line.matchAll(/(\S+) model buffer size\s*=\s*([\d.]+) MiB/g)) {
      found = true;
      // "Vulkan_Host" is ordinary memory for the CPU.
      out[/opencl|^vulkan\d/i.test(m[1]) ? "gpuMib" : "cpuMib"] += Number(m[2]);
    }
  }
  return found ? out : null;
}
