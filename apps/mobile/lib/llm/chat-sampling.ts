// How a chat writes: the values a user may set, their three levels, and the presets.
//
// Built on the engine table in ./sampling, which says what each engine takes. Only the answer of a
// thread chat uses these values (lib/orchestrator/orchestrator.ts). Actions, the assistant surface,
// memories and every other internal call keep their own.
//
// All of them are arguments of one generation: a change applies from the next answer, loads
// nothing again and does not touch the prompt the engine has already read.

import { MAX_OUTPUT_TOKENS, MIN_OUTPUT_TOKENS } from "./output-limit";
import { makerSampling } from "./maker-sampling";
import type { RunBackendId } from "./run-record";
import { isThinkingChoice, type ThinkingChoice } from "./thinking-budget";
import { DEFAULT_PENALTY_LAST_N, DEFAULT_PENALTY_REPEAT, DEFAULT_TOP_P, samplerControlSupported } from "./sampling";

export const CHAT_CONTROLS = [
  "temperature", "topP", "topK", "minP", "penaltyRepeat", "penaltyLastN", "seed", "maxTokens",
] as const;
export type ChatControl = (typeof CHAT_CONTROLS)[number];
/** An absent key means "not set at this level". */
export type ChatSampling = Partial<Record<ChatControl, number>> & { thinking?: ThinkingChoice };

/** LODNARB's own values for a chat answer. */
export const CHAT_TEMPERATURE = 0.3;
export const CHAT_MAX_TOKENS = 4096;

interface Range {
  /** What can be stored. No range contains 0: the GenieX engines read a 0 as "not set". */
  min: number;
  max: number;
  /** Outside of this the screen warns, and the user may ignore it. */
  usual: readonly [number, number];
  whole?: boolean;
}

export const RANGES: Record<ChatControl, Range> = {
  temperature: { min: 0.01, max: 5, usual: [0.1, 1.3] },
  topP: { min: 0.01, max: 1, usual: [0.5, 1] },
  topK: { min: 1, max: 1000, usual: [10, 200], whole: true },
  minP: { min: 0.001, max: 1, usual: [0.001, 0.3] },
  penaltyRepeat: { min: 0.5, max: 3, usual: [1, 1.3] },
  penaltyLastN: { min: 1, max: 8192, usual: [32, 2048], whole: true },
  seed: { min: 1, max: 2_147_483_647, usual: [1, 2_147_483_647], whole: true },
  maxTokens: { min: MIN_OUTPUT_TOKENS, max: MAX_OUTPUT_TOKENS, usual: [128, 8192], whole: true },
};

const valid = (control: ChatControl, value: unknown): value is number => {
  const { min, max, whole } = RANGES[control];
  return typeof value === "number" && value >= min && value <= max && (!whole || Number.isInteger(value));
};

/** A typed value, or null when it cannot be used. A comma is a decimal point. */
export function parseControl(control: ChatControl, text: string): number | null {
  const s = text.trim().replace(",", ".");
  const value = /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
  return valid(control, value) ? value : null;
}

export function isUnusual(control: ChatControl, value: number): boolean {
  const [low, high] = RANGES[control].usual;
  return value < low || value > high;
}

/** Whatever was stored, reduced to usable values. */
export function cleanSampling(raw: unknown): ChatSampling {
  const out: ChatSampling = {};
  if (raw && typeof raw === "object") {
    for (const control of CHAT_CONTROLS) {
      const value = (raw as Record<string, unknown>)[control];
      if (valid(control, value)) out[control] = value;
    }
    const { thinking } = raw as { thinking?: unknown };
    if (isThinkingChoice(thinking)) out.thinking = thinking;
  }
  return out;
}

export function parseSampling(json: string | null | undefined): ChatSampling {
  if (!json) return {};
  try {
    return cleanSampling(JSON.parse(json));
  } catch {
    return {};
  }
}

/** Null when nothing is set, so that nothing is kept. */
export function serializeSampling(values: ChatSampling): string | null {
  const clean = cleanSampling(values);
  return Object.keys(clean).length > 0 ? JSON.stringify(clean) : null;
}

export function takesControl(lane: RunBackendId, control: ChatControl): boolean {
  return control === "maxTokens" || samplerControlSupported(lane, control);
}

export interface SamplingLevels {
  user: ChatSampling;
  chat: ChatSampling;
  /** The creativity of a writing chat. It belongs to the chat, so it wins over the user's default. */
  writingTemperature?: number | null;
  /** The loaded model's architecture, for its maker's advice. */
  architecture?: string | null;
}

export type SamplingSource = "chat" | "writing" | "user" | "maker" | "lodnarb" | "engine";

/** The value that applies and where it comes from. No value: the engine's own default stands. */
export function applied(
  control: ChatControl, levels: SamplingLevels, lane: RunBackendId | null,
): { value: number | null; source: SamplingSource } {
  if (levels.chat[control] !== undefined) return { value: levels.chat[control]!, source: "chat" };
  if (control === "temperature" && levels.writingTemperature != null) {
    return { value: levels.writingTemperature, source: "writing" };
  }
  if (levels.user[control] !== undefined) return { value: levels.user[control]!, source: "user" };
  const thinks = (levels.chat.thinking ?? levels.user.thinking) !== "off";
  const maker = makerSampling(levels.architecture, thinks)?.[control as "temperature"];
  if (maker !== undefined) return { value: maker, source: "maker" };
  const own = {
    temperature: CHAT_TEMPERATURE,
    maxTokens: CHAT_MAX_TOKENS,
    penaltyRepeat: DEFAULT_PENALTY_REPEAT,
    // Sent on this engine only (lib/llm/llm-engine.ts).
    topP: lane === "llama_cpp" ? DEFAULT_TOP_P : undefined,
    penaltyLastN: lane === "llama_cpp" ? DEFAULT_PENALTY_LAST_N : undefined,
  }[control as string];
  return own === undefined ? { value: null, source: "engine" } : { value: own, source: "lodnarb" };
}

/** What a turn is given: the user's choices only. Undefined when there are none. */
export function chosenSampling(levels: SamplingLevels): ChatSampling | undefined {
  const out: ChatSampling = {};
  for (const control of CHAT_CONTROLS) {
    const { value, source } = applied(control, levels, null);
    // The writing mode carries its own temperature.
    if (value !== null && (source === "chat" || source === "user")) out[control] = value;
  }
  const thinking = levels.chat.thinking ?? levels.user.thinking;
  if (thinking !== undefined) out.thinking = thinking;
  return Object.keys(out).length > 0 ? out : undefined;
}

export type BuiltInPreset = "precise" | "balanced" | "creative";
export const PRESETS: Record<BuiltInPreset, ChatSampling> = {
  precise: { temperature: 0.2, topP: 0.9 },
  balanced: { temperature: 0.7, topP: 0.95 },
  creative: { temperature: 1, topP: 0.95 },
};
/** The writing mode's creativity: presets of the same value. */
export const WRITING_PRESETS: readonly { temperature: number }[] = [0.5, 0.8, 1, 1.2].map((temperature) => ({ temperature }));

export interface OwnPreset {
  name: string;
  values: ChatSampling;
}
export const MAX_OWN_PRESETS = 20;
export const MAX_PRESET_NAME = 40;

export function parsePresets(json: string | null | undefined): OwnPreset[] {
  try {
    const raw: unknown = JSON.parse(json ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((p): p is OwnPreset => typeof p?.name === "string" && p.name.trim() !== "")
      .map((p) => ({ name: p.name.slice(0, MAX_PRESET_NAME), values: cleanSampling(p.values) }))
      .slice(0, MAX_OWN_PRESETS);
  } catch {
    return [];
  }
}

/** Seed, longest answer and thinking are no matter of style: a preset that does not name them leaves them. */
export function withPreset(current: ChatSampling, preset: ChatSampling): ChatSampling {
  const { seed, maxTokens, thinking } = current;
  return cleanSampling({ seed, maxTokens, thinking, ...preset });
}

export function matchesPreset(current: ChatSampling, preset: ChatSampling): boolean {
  return serializeSampling(withPreset(current, preset)) === serializeSampling(current);
}
