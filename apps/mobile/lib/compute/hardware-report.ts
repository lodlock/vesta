// What a user can copy after trying a mode on hardware nobody here has: the phone's parts, the
// checks and the speeds. No names (also not of models), no serial numbers, nothing from a chat.

import { redactSecrets } from "../diagnostics/secret-redaction";
import type { RunRecord } from "../llm/run-record";
import type { NativeComputeHardware } from "../native/system-actions";
import { t, type StringId } from "../strings";
import { scopeKey, type Checks, type CheckScope } from "./check";
import { llamaComputeLabel, llamaMode, type LlamaCompute } from "./llama-compute";
import { modeLabel, type GpuState } from "./modes";

export interface CheckedModel {
  format: string | null;
  checks: Checks;
  /** The GPU mode during whose start the app ended. */
  unfinished: LlamaCompute | null;
  scope: CheckScope | null;
}

export interface HardwareFacts {
  app: string | null;
  llamaBuild: string | null;
  chip: string | null;
  memoryMb: number | null;
  android: string | null;
  hardware: NativeComputeHardware | null;
  gpu: GpuState | null;
  last: Pick<RunRecord, "backendLabel" | "computeLabel" | "artifactLabel" | "promptTokens" | "prefillTokensPerSecond" |
    "generatedTokens" | "decodeTokensPerSecond"> | null;
  models: CheckedModel[];
}

const speed = (value: number | null | undefined) =>
  value === null || value === undefined ? t("hardware.unknown") : t("hardware.speed", { speed: value.toFixed(1) });

export function hardwareReport(f: HardwareFacts): string {
  const unknown = t("hardware.unknown");
  const yes = (value: boolean | null | undefined) =>
    value === null || value === undefined ? unknown : t(value ? "hardware.yes" : "hardware.no");
  const line = (id: StringId, value: string | number | null | undefined) => `${t(id)}: ${value ?? unknown}`;
  const out = [
    t("hardware.title"),
    line("hardware.app", f.app),
    line("hardware.llama", f.llamaBuild),
    line("hardware.chip", f.chip),
    line("hardware.cpu", `dotprod ${yes(f.hardware?.dotprod)}, i8mm ${yes(f.hardware?.i8mm)}`),
    line("hardware.gpu", f.hardware?.gpu),
    line("hardware.driver", f.hardware?.driver),
    line("hardware.android", f.android),
    line("hardware.memory", f.memoryMb === null ? null : `${Math.round(f.memoryMb)} MB`),
    line("hardware.gpuPart", f.gpu && (f.gpu.device === null ? f.gpu.why ?? t("compute.no.gpu") : f.gpu.vulkan ? `Vulkan (${f.gpu.vulkan})` : f.gpu.device)),
  ];
  if (f.last) {
    out.push(line("hardware.last", `${f.last.backendLabel}, ${f.last.computeLabel}, ${f.last.artifactLabel}`),
      line("hardware.reading", `${speed(f.last.prefillTokensPerSecond)}, ${f.last.promptTokens ?? unknown}`),
      line("hardware.writing", `${speed(f.last.decodeTokensPerSecond)}, ${f.last.generatedTokens ?? unknown}`));
  } else out.push(line("hardware.last", t("hardware.none")));
  const checks = f.models.flatMap((m) => {
    const format = m.format ?? unknown;
    const name = (c: LlamaCompute) => (llamaMode(c) === "gpu_cpu" ? llamaComputeLabel(c) : modeLabel(llamaMode(c)));
    const lines = (Object.entries(m.checks) as [LlamaCompute, NonNullable<Checks[LlamaCompute]>][]).map(([compute, r]) =>
      `- ${name(compute)}, ${format}: ${t(r.verdict === "passed" ? "hardware.passed" : "hardware.failed", { agreed: r.agreed, places: r.places })}` +
      (m.scope && r.scope === scopeKey(m.scope) ? "" : ` ${t("hardware.old")}`));
    return m.unfinished ? [...lines, `- ${name(m.unfinished)}, ${format}: ${t("hardware.ended")}`] : lines;
  });
  out.push(checks.length ? `${t("hardware.checks")}:` : line("hardware.checks", t("hardware.none")), ...checks);
  return redactSecrets(out.join("\n"));
}

async function attempt<T>(read: () => T | Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    console.warn("[hardware report] a value was not read:", err);
    return null;
  }
}

/** A value that cannot be read is "not known" in the report; the others stay. */
export async function collectHardwareReport(): Promise<string> {
  const { getComputeHardware, getDeviceInfo } = require("../native/system-actions") as typeof import("../native/system-actions");
  const { checkScope, gpuState } = require("./device") as typeof import("./device");
  const store = require("./store") as typeof import("./store");
  const [device, hardware, phone, gpu, app, llamaBuild, last, installed] = await Promise.all([
    attempt(getDeviceInfo),
    attempt(getComputeHardware),
    attempt(() => (require("../native/bug-reports") as typeof import("../native/bug-reports")).phoneState()),
    attempt(gpuState),
    attempt(() => (require("../bug-reports/capture") as typeof import("../bug-reports/capture")).runningVersion()),
    attempt(() => String((require("llama.rn") as typeof import("llama.rn")).BuildInfo.number)),
    attempt(() => (require("../llm/run-record") as typeof import("../llm/run-record")).getLastRun()),
    attempt(() => (require("../models/model-registry") as typeof import("../models/model-registry")).listInstalled()),
  ]);
  const models = await Promise.all((installed ?? []).filter((m) => m.backend === "llama_cpp").map(async (m) => ({
    format: m.quant,
    checks: (await attempt(() => store.loadChecks(m.id))) ?? {},
    unfinished: await attempt(() => store.unfinishedStart(m.id)),
    scope: await attempt(() => checkScope(m.filePath)),
  })));
  return hardwareReport({
    app: app?.version ?? null, llamaBuild, chip: device?.soc ?? null, memoryMb: device?.totalMemMb ?? null,
    android: phone && `${phone.androidVersion} (API ${phone.sdk})`, hardware, gpu, last, models,
  });
}
