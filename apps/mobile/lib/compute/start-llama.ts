// Starting a model on the graphics chip through llama.rn, so that it either runs there and agrees
// with the CPU, or does not run and says why. The engine (lib/llm/llm-engine.ts) owns the context;
// this decides what is opened when, and what the outcome means.

import { t } from "../strings";
import { agreement, CHECK_NEEDED, CHECK_PLACES, nextWords, scopeKey, type Checkable, type CheckResult, type Checks, type CheckScope } from "./check";
import type { GpuState } from "./modes";
import { weightsIn, type LlamaCompute } from "./llama-compute";

export interface StartPorts {
  gpu: () => Promise<GpuState>;
  scope: () => Promise<CheckScope>;
  checks: () => Promise<Checks>;
  saveCheck: (compute: LlamaCompute, result: CheckResult) => Promise<void>;
  /** The mode runs although its comparison failed, because the user said so. */
  unchecked?: (on: boolean) => void;
  unfinished: () => Promise<LlamaCompute | null>;
  mark: (compute: LlamaCompute | null) => Promise<void>;
  /** Opens the model; `device` is null for the CPU. Gives llama.cpp's own lines while loading. */
  open: (compute: LlamaCompute, device: string | null) => Promise<{ context: Checkable & { gpu: boolean }; log: string[] }>;
  /** Releases what `open` opened, or throws. */
  close: () => Promise<void>;
  now?: () => number;
}

/** A GPU mode that did not start. The message is for the user. */
export class GpuStartError extends Error {}

export async function startOnGpu(compute: LlamaCompute, ports: StartPorts): Promise<{ gpuMib: number; cpuMib: number } | null> {
  const no = (reason: string): never => { throw new GpuStartError(reason); };
  if (await ports.unfinished()) no(t("compute.failed.ended"));
  const gpu = await ports.gpu();
  if (gpu.device === null) return no(gpu.why ?? t("compute.no.gpu"));
  const { device } = gpu;
  const scope = scopeKey(await ports.scope());
  const saved = (await ports.checks())[compute];
  const known = saved?.scope === scope ? saved : null;
  if (known?.verdict === "ended" && !known.accepted) no(t("compute.failed.ended"));
  if (known && known.verdict !== "passed" && !known.accepted) no(t("compute.failed.check", { agreed: known.agreed, places: known.places }));

  // A driver can end the whole app. Then this mark is what the next start finds.
  await ports.mark(compute);
  try {
    let expected: string[] | null = null;
    if (!known) {
      expected = await nextWords((await ports.open("cpu", null)).context);
      await ports.close();
    }
    const { context, log } = await ports.open(compute, device);
    const weights = weightsIn(log);
    if (!context.gpu || weights?.gpuMib === 0) {
      await ports.close();
      no(t("compute.failed.unused"));
    }
    if (expected) {
      const agreed = agreement(expected, await nextWords(context));
      const verdict = agreed >= CHECK_NEEDED ? "passed" as const : "failed" as const;
      await ports.saveCheck(compute, { verdict, agreed, places: CHECK_PLACES, scope, at: (ports.now ?? Date.now)() });
      if (verdict === "failed") {
        await ports.close();
        no(t("compute.failed.check", { agreed, places: CHECK_PLACES }));
      }
    }
    ports.unchecked?.(known?.verdict === "failed");
    return weights;
  } catch (err) {
    // The Vulkan engine is a process of its own: its end leaves the app, and no mark, behind.
    if ((err as { engineEnded?: boolean })?.engineEnded) {
      await ports.saveCheck(compute, { verdict: "ended", agreed: 0, places: CHECK_PLACES, scope, at: (ports.now ?? Date.now)() });
    }
    throw err;
  } finally {
    await ports.mark(null);
  }
}
