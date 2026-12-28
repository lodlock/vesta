// The app's engines, each by itself: in this app, usable on this phone, running now. One reading for
// the Diagnostics screen, its report and a bug report. Nothing is loaded or started for it.

import type { ModelBackendId } from "../models/types";
import { t, type StringId } from "../strings";
import { redactSecrets } from "./secret-redaction";

export interface EngineState {
  id: "npu" | "genieX" | "gpu" | "cpu";
  builtIn: boolean;
  /** Null: not known, or not asked yet. */
  usable: boolean | null;
  /** Why it is not usable. */
  why: string | null;
  running: boolean;
}

async function attempt<T>(read: () => T | Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    console.warn("[engines] a value was not read:", err);
    return null;
  }
}

export async function readEngines(): Promise<EngineState[]> {
  const { bigMoeNative } = require("../native/bigmoe") as typeof import("../native/bigmoe");
  const { computeOffers } = require("../bigmoe/compute") as typeof import("../bigmoe/compute");
  const { isNpuBuild, npuProbeHasRun, npuRuntimeInfo, npuUnavailableReason } = require("../native/npu") as typeof import("../native/npu");
  const engine = await attempt(bigMoeNative);
  const [session, gpu, probe, status, genieXBuilt] = await Promise.all([
    attempt(() => (require("../llm/llm-engine") as typeof import("../llm/llm-engine")).loadedSession()),
    attempt(() => (require("../compute/device") as typeof import("../compute/device")).gpuState()),
    engine && attempt(() => engine.probe()),
    engine && attempt(() => engine.status()),
    attempt(isNpuBuild),
  ]);
  const on = (...backends: ModelBackendId[]) => !!session && backends.includes(session.backend);
  const llama = on("llama_cpp") ? session!.computeUnit : null;
  const npuReason = probe ? computeOffers(probe).find((o) => o.compute === "npu_reads")!.reason : null;
  const asked = !!genieXBuilt && !!(await attempt(npuProbeHasRun));
  const genieX = asked ? await attempt(() => npuRuntimeInfo()?.available === true) : null;
  return [
    { id: "npu", builtIn: engine !== null, usable: probe ? npuReason === null : null, why: npuReason, running: !!status?.running },
    { id: "genieX", builtIn: !!genieXBuilt, usable: genieX, why: genieX === false ? await attempt(npuUnavailableReason) : null,
      running: on("qualcomm_npu", "geniex_llama_cpp") },
    { id: "gpu", builtIn: true, usable: gpu && gpu.device !== null, why: gpu && gpu.device === null ? gpu.why ?? t("compute.no.gpu") : null,
      running: llama === "gpu" || llama === "hybrid" },
    { id: "cpu", builtIn: true, usable: true, why: null, running: llama === "cpu" || llama === "hybrid" },
  ];
}

export const engineName = (e: EngineState): string => t(`engines.${e.id}` as StringId);

/** "built in, usable here, running now". */
export function engineLine(e: EngineState): string {
  if (!e.builtIn) return t("engines.notBuiltIn");
  return [t("engines.builtIn"), t(e.usable === null ? "engines.usableUnknown" : e.usable ? "engines.usable" : "engines.notUsable"),
    t(e.running ? "engines.running" : "engines.notRunning")].join(", ");
}

/** Everything in one text, with the reasons. */
export function enginesText(engines: readonly EngineState[]): string {
  return engines.map((e) => `${engineName(e)}: ${engineLine(e)}${e.why ? ` (${redactSecrets(e.why)})` : ""}`).join("\n");
}
