// The figures of the overlay: worked out from what Android, the engine and the last answer say.
// Pure. A value nobody gives is null and shown as "not available"; nothing is estimated.

import type { EnginePhase } from "../bigmoe/engine";
import type { GenerationProgress } from "../llm/generation-progress";
import type { RunRecord } from "../llm/run-record";
import type { LiveState } from "../native/bug-reports";
import { t, type StringId } from "../strings";

/** What BigMoE says about each written token, added up since the last look. */
export interface EngineTokens {
  wallMs: number;
  cpuMs: number;
  readMib: number;
  /** The newest values. They stay true after the answer. */
  memoryMib: number | null;
  cacheMib: number | null;
  cacheHitPct: number | null;
}

export interface Raw {
  at: number;
  phone: LiveState | null;
  session: { model: string | null; modelId: string | null; engine: string; processor: string; backend: RunRecord["backend"]; bigMoe: boolean; contextSize: number | null; loadedAt: number } | null;
  loading: boolean;
  progress: Pick<GenerationProgress, "sequence" | "phase" | "since" | "startedAt" | "tokens" | "thinking" | "purpose"> | null;
  /** Tokens of the prompt of the running answer, where the engine has said it. */
  promptTokens: number | null;
  activity: EnginePhase | null;
  run: Pick<RunRecord, "at" | "backend" | "modelId" | "promptTokens" | "generatedTokens" | "prefillTokensPerSecond" | "decodeTokensPerSecond" | "ttftMs"> | null;
  tokens: EngineTokens | null;
  /** The last temperature of the processor that any engine told, kept when its stream ends. */
  processor: { celsius: number; at: number } | null;
  /** Since when the battery's temperature has been the same. Android tells no time with it. */
  batterySince: number | null;
}

export type LivePhase = "none" | "loading" | "ready" | "waiting" | "background" | "reading" | "thinking" | "writing";

export interface LiveSample {
  at: number;
  model: string | null;
  engine: string | null;
  processor: string | null;
  phase: LivePhase;
  readPerSecond: number | null;
  writePerSecond: number | null;
  firstTokenMs: number | null;
  contextUsed: number | null;
  contextSize: number | null;
  appMemoryMb: number | null;
  engineMemoryMb: number | null;
  freeMemoryMb: number | null;
  cacheMb: number | null;
  cacheHitPct: number | null;
  appCpuPct: number | null;
  engineCpuPct: number | null;
  gpuPct: number | null;
  freeStorageMb: number | null;
  storageReadMbPerSecond: number | null;
  batteryC: number | null;
  batterySameMs: number | null;
  /** Null when it is older than a few seconds; it is then in `cpuBefore`, which the record leaves out. */
  cpuC: number | null;
  cpuBefore: { celsius: number; ageMs: number } | null;
  heat: string | null;
  headroom: number | null;
  batteryPct: number | null;
  batteryMa: number | null;
}

/** Speeds are taken over this time: at 4 tokens per second, one second alone would jump. */
export const SPEED_WINDOW_MS = 5_000;
/** So old a value may be. Android refuses the headroom when asked often; tokens can take seconds. */
const MAX_AGE_MS = 10_000;
/** The sampler keeps the looks of this time. */
export const KEPT_MS = 10_000;

const perSecond = (amount: number, ms: number) => (ms > 0 && amount >= 0 ? (amount * 1000) / ms : null);

function phaseOf(r: Raw): LivePhase {
  const writing = r.progress?.phase === "streaming";
  if (r.loading || r.activity?.phase === "starting" || r.activity?.phase === "loading") return "loading";
  // No words arrive here from background work, so reading and writing cannot be told apart.
  if (r.progress && r.progress.purpose !== "foreground" && r.progress.phase !== "settled") return "background";
  if (writing) return r.progress!.thinking ? "thinking" : "writing";
  if (r.progress?.phase === "lane-dispatch") return "reading";
  if (r.progress?.phase === "lock-wait") return "waiting";
  return r.session ? "ready" : "none";
}

/** `before`: the looks before this one, oldest first. */
export function sampleOf(now: Raw, before: readonly Raw[]): LiveSample {
  const { phone, session, progress, activity, tokens } = now;
  const phase = phaseOf(now);
  const active = phase === "reading" || phase === "thinking" || phase === "writing";
  const last = before.at(-1) ?? null;
  const recent = before.filter((r) => now.at - r.at <= SPEED_WINDOW_MS);
  // The last answer counts only for the model that wrote it, on the engine and processor it is on now.
  const run = session && now.run && now.run.modelId === (session.modelId ?? undefined) &&
    now.run.backend === session.backend && now.run.at >= session.loadedAt ? now.run : null;

  let writePerSecond = active ? null : run?.decodeTokensPerSecond ?? null;
  let firstTokenMs = active ? null : run?.ttftMs ?? null;
  if (progress && (phase === "thinking" || phase === "writing")) {
    firstTokenMs = progress.since - progress.startedAt;
    const from = recent.find((r) => r.progress?.sequence === progress.sequence && r.progress.phase === "streaming");
    if (from) writePerSecond = perSecond(progress.tokens - from.progress!.tokens, now.at - from.at);
  }

  let readPerSecond = phase === "reading" ? null : run?.prefillTokensPerSecond ?? null;
  const done = activity?.promptTokens?.done;
  if (phase === "reading" && done !== undefined) {
    const from = recent.find((r) => r.progress?.sequence === progress?.sequence && r.activity?.promptTokens !== undefined);
    if (from) readPerSecond = perSecond(done - from.activity!.promptTokens!.done, now.at - from.at);
  }

  const contextUsed = active
    ? (now.promptTokens === null ? null : now.promptTokens + (progress?.tokens ?? 0))
    : run?.promptTokens === undefined ? null : run.promptTokens + (run.generatedTokens ?? 0);

  const cores = phone?.cores || null;
  const appCpu = last?.phone && phone && cores ? perSecond(phone.appCpuMs - last.phone.appCpuMs, now.at - last.at) : null;
  const mine = session?.bigMoe ? tokens : null;
  // Over the same time as the speeds: with slow models many looks see no new token.
  const looks = [...recent, now];
  const total = (key: "wallMs" | "cpuMs" | "readMib") => looks.reduce((sum, r) => sum + (r.tokens?.[key] ?? 0), 0);
  const heard = now.processor && { celsius: now.processor.celsius, ageMs: now.at - now.processor.at };
  const fresh = heard !== null && heard.ageMs <= MAX_AGE_MS;
  return {
    at: now.at,
    model: session?.model ?? null, engine: session?.engine ?? null, processor: session?.processor ?? null, phase,
    readPerSecond, writePerSecond, firstTokenMs, contextUsed, contextSize: session?.contextSize ?? null,
    appMemoryMb: phone?.appMemoryMb ?? null, engineMemoryMb: mine?.memoryMib ?? null, freeMemoryMb: phone?.freeMemoryMb ?? null,
    cacheMb: mine?.cacheMib ?? null, cacheHitPct: mine?.cacheHitPct ?? null,
    appCpuPct: appCpu === null ? null : appCpu / 10 / cores!,
    engineCpuPct: mine && cores && total("wallMs") > 0 ? (total("cpuMs") / total("wallMs") / cores) * 100 : null,
    gpuPct: phone?.gpuPct ?? null,
    freeStorageMb: phone?.freeStorageMb ?? null,
    storageReadMbPerSecond: mine && recent.length > 0 && total("wallMs") > 0 ? perSecond(total("readMib") - (recent[0].tokens?.readMib ?? 0), now.at - recent[0].at) : null,
    batteryC: phone?.batteryC ?? null, cpuC: fresh ? heard.celsius : null, cpuBefore: fresh ? null : heard,
    batterySameMs: now.batterySince === null ? null : now.at - now.batterySince, heat: phone?.heat ?? null,
    headroom: phone?.headroom ?? before.findLast((r) => r.phone?.headroom != null && now.at - r.at <= MAX_AGE_MS)?.phone!.headroom ?? null,
    batteryPct: phone?.batteryPercent ?? null, batteryMa: phone?.batteryMa ?? null,
  };
}

export const LINES = [
  "temperature", "heat", "phase", "speed", "firstToken", "context", "memory", "cache", "cpu", "gpu", "npu",
  "storage", "battery", "model", "engine",
] as const;
export type LineId = (typeof LINES)[number];
export type Level = "normal" | "warm" | "hot";

/** From the first value on a line is yellow, from the second red. For free memory: below them. */
export interface LiveLimits {
  batteryWarm: number; batteryHot: number; cpuWarm: number; cpuHot: number;
  /** Android's step, 0 (none) to 6 (shutdown), and how much of its limit is used. */
  heatWarm: number; heatHot: number; headroomWarm: number; headroomHot: number;
  /** MB. */
  freeWarm: number; freeHot: number;
  /** Percent. */
  contextWarm: number; contextHot: number; loadWarm: number; loadHot: number;
}

const NO = () => t("live.notAvailable");
const num = (v: number | null, unit: string, digits = 0) => (v === null ? NO() : `${v.toFixed(digits)}${unit}`);
const gb = (mb: number | null) => (mb === null ? NO() : mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
const past = (v: number | null, warm: number, hot: number): Level => (v === null || v < warm ? "normal" : v < hot ? "warm" : "hot");
const worse = (a: Level, b: Level): Level => (a === "hot" || b === "hot" ? "hot" : a === "warm" || b === "warm" ? "warm" : "normal");

const below = (v: number | null, warm: number, hot: number): Level => (v === null || v >= warm ? "normal" : v >= hot ? "warm" : "hot");
/** Android's own steps, as LodnarbBugReportModule.kt names them. From "severe" on it slows the phone down strongly. */
const STEPS = ["none", "light", "moderate", "severe", "critical", "emergency", "shutdown"];
const stepOf = (heat: string | null) => { const i = STEPS.indexOf(heat ?? ""); return i < 0 ? null : i; };

const age = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min`);
/** Android sends the battery's temperature seldom. A value that stood this long gets its age. */
const SAME_MS = 60_000;
function battery(s: LiveSample): string {
  const value = num(s.batteryC, " °C", 1);
  return s.batteryC !== null && (s.batterySameMs ?? 0) >= SAME_MS ? t("live.same", { value, time: age(s.batterySameMs!) }) : value;
}
const processor = (s: LiveSample) =>
  s.cpuBefore ? t("live.before", { value: `${Math.round(s.cpuBefore.celsius)} °C`, time: age(s.cpuBefore.ageMs) }) : num(s.cpuC, " °C");

export function line(id: LineId, s: LiveSample, limits: LiveLimits): { text: string; level: Level } {
  const say = (vars: Record<string, string>, level: Level = "normal") => ({ text: t(`live.line.${id}` as StringId, vars), level });
  switch (id) {
    case "temperature":
      return say({ battery: battery(s), cpu: processor(s) },
        worse(past(s.batteryC, limits.batteryWarm, limits.batteryHot), past(s.cpuC, limits.cpuWarm, limits.cpuHot)));
    case "heat": {
      const step = stepOf(s.heat);
      // 1.0 is the point at which Android slows the phone down strongly.
      return say({ state: s.heat === null ? NO() : step === null ? s.heat : `${s.heat} (${step}/${STEPS.length - 1})`, used: s.headroom === null ? NO() : `${Math.round(s.headroom * 100)} %` },
        worse(past(step, limits.heatWarm, limits.heatHot), past(s.headroom === null ? null : s.headroom * 100, limits.headroomWarm, limits.headroomHot)));
    }
    case "phase": return say({ phase: t(`live.phase.${s.phase}` as StringId) });
    case "speed": return say({ write: num(s.writePerSecond, "", 1), read: num(s.readPerSecond, "") });
    case "firstToken": return say({ time: s.firstTokenMs === null ? NO() : num(s.firstTokenMs / 1000, " s", 1) });
    case "context": {
      const left = s.contextUsed === null || s.contextSize === null ? null : s.contextSize - s.contextUsed;
      return say({ used: num(s.contextUsed, ""), size: num(s.contextSize, ""), left: num(left, "") },
        past(left === null || !s.contextSize ? null : (s.contextUsed! / s.contextSize) * 100, limits.contextWarm, limits.contextHot));
    }
    case "memory": return say({ app: gb(s.appMemoryMb), engine: gb(s.engineMemoryMb), free: gb(s.freeMemoryMb) }, below(s.freeMemoryMb, limits.freeWarm, limits.freeHot));
    case "cache": return say({ size: gb(s.cacheMb), hits: num(s.cacheHitPct, " %") });
    case "cpu": return say({ app: num(s.appCpuPct, " %"), engine: num(s.engineCpuPct, " %") },
      past(s.appCpuPct === null && s.engineCpuPct === null ? null : (s.appCpuPct ?? 0) + (s.engineCpuPct ?? 0), limits.loadWarm, limits.loadHot));
    case "gpu": return say({ load: num(s.gpuPct, " %") });
    // Android and the NPU's driver tell no app how busy it is.
    case "npu": return say({ load: NO() });
    case "storage": return say({ free: gb(s.freeStorageMb), speed: num(s.storageReadMbPerSecond, " MB/s") });
    case "battery": return say({ percent: num(s.batteryPct, " %"), current: num(s.batteryMa, " mA") });
    case "model": return say({ name: s.model ?? t("live.phase.none") });
    case "engine": return say({ name: s.engine ?? NO(), processor: s.processor ?? NO() });
  }
}

/** The line that stays when the panel is folded. */
export function shortLine(s: LiveSample, limits: LiveLimits): { text: string; level: Level } {
  return {
    text: t("live.short", { battery: num(s.batteryC, " °C", 1), write: num(s.writePerSecond, "", 1) }),
    level: worse(line("temperature", s, limits).level, line("heat", s, limits).level),
  };
}

const COLUMNS = [
  "model", "engine", "processor", "phase", "readPerSecond", "writePerSecond", "firstTokenMs", "contextUsed", "contextSize",
  "appMemoryMb", "engineMemoryMb", "freeMemoryMb", "cacheMb", "cacheHitPct", "appCpuPct", "engineCpuPct", "gpuPct",
  "freeStorageMb", "storageReadMbPerSecond", "batteryC", "cpuC", "heat", "headroom", "batteryPct", "batteryMa",
] as const satisfies readonly (keyof LiveSample)[];

const cell = (v: string | number | null): string =>
  v === null ? "" : typeof v === "number" ? String(Math.round(v * 100) / 100) : `"${v.replace(/"/g, '""')}"`;

/** An empty field is a value that was not available. */
export function csvLines(samples: readonly LiveSample[]): string[] {
  return [["utc", ...COLUMNS].join(","),
    ...samples.map((s) => [new Date(s.at).toISOString(), ...COLUMNS.map((c) => cell(s[c] ?? null))].join(","))];
}
