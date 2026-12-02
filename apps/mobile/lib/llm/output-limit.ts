/**
 * Maximum generated output tokens: what was asked for, what was sent, and whether a reply was
 * cut off by it.
 *
 * Where the limit comes from (build 1206's Florida answer, 320 tokens, stop reason "length"):
 *
 *   assistant setting `assist_max_output_tokens` (default 320, the old ASSIST_MAX_TOKENS)
 *     → orchestrator: `generate({ maxTokens })` for every assistant-surface first pass
 *       (overlay and lock screen; thread chat keeps its own fixed 4096)
 *     → llm-engine `generate`: {@link resolveOutputLimit} against the LOADED model's context
 *       capacity (the engine's own `currentContextSize`), under the engine lock
 *     → lane: llama.rn `n_predict`; GenieX/QAIRT and GenieX/llama.cpp `GenerationConfig.maxTokens`
 *       (VestaNpuModule.kt; its own 320 default applies only to a caller that sends nothing)
 *     → run record / message metadata: `outputLimit { requested, effective, clampedBy? }`
 *
 * "Requested" is the caller's preference; "effective" is the value the lane was actually sent.
 * They differ only when the preference exceeds the context capacity, which no lane can produce
 * past. The runtime can still stop earlier when prompt + output fills the context: that is the
 * runtime's own stop reason, reported as such, not something Vesta estimates in advance.
 *
 * Nothing here substitutes a model, changes a context size or regenerates anything.
 */

/** Stored preference for the assistant surface's maximum generated tokens. */
export const ASSIST_OUTPUT_LIMIT_KEY = "assist_max_output_tokens";

/** The default, unchanged from the fixed value it replaces. */
export const DEFAULT_ASSIST_OUTPUT_TOKENS = 320;

/** The choices the setting offers. Unknown stored values fall back to the default. */
export const ASSIST_OUTPUT_LIMIT_CHOICES: readonly number[] = [128, 192, 320, 512, 768, 1024, 1536, 2048];

/** Hard floor and ceiling for a stored value: a corrupt row never reaches a lane. */
export const MIN_OUTPUT_TOKENS = 16;
export const MAX_OUTPUT_TOKENS = 8192;

/** The stored preference, or the default for an absent, corrupt or out-of-range value. */
export function parseAssistOutputLimit(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === "") return DEFAULT_ASSIST_OUTPUT_TOKENS;
  if (!/^\d+$/.test(raw.trim())) return DEFAULT_ASSIST_OUTPUT_TOKENS;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < MIN_OUTPUT_TOKENS || n > MAX_OUTPUT_TOKENS) {
    return DEFAULT_ASSIST_OUTPUT_TOKENS;
  }
  return n;
}

/** What limited a run's output, when it was not simply the requested value. */
export type OutputLimitClamp = "context_capacity";

/** The output limit of one run. A sibling of the other run facts; never part of a prompt. */
export interface OutputLimit {
  /** What the caller asked for. */
  requested: number;
  /** What the lane was sent. */
  effective: number;
  /** Present only when `effective` is lower than `requested`. */
  clampedBy?: OutputLimitClamp;
}

/**
 * The limit to send, given the request and the loaded model's context capacity. A capacity
 * that is unknown (absent, zero, not finite) clamps nothing — it is not evidence of a smaller
 * window.
 */
export function resolveOutputLimit(requested: number, contextCapacity: number | undefined): OutputLimit {
  const capacityKnown = contextCapacity !== undefined && Number.isFinite(contextCapacity) && contextCapacity > 0;
  if (capacityKnown && requested > contextCapacity) {
    return { requested, effective: Math.floor(contextCapacity), clampedBy: "context_capacity" };
  }
  return { requested, effective: requested };
}

/**
 * Whether a runtime stop reason says the reply ended because it reached the length limit.
 * llama.rn reports "max_tokens" (Vesta's mapping of `stopped_limit`); GenieX reports "length".
 * Anything else — "eos", "stop", a user stop, an absent reason — is not a length stop.
 */
export function isLengthStop(stopReason: string | undefined): boolean {
  if (!stopReason) return false;
  const r = stopReason.trim().toLowerCase();
  return r === "length" || r === "max_tokens" || r === "max_length" || r === "limit";
}

/**
 * Advisory only: a rough spoken/assistant-answer ceiling given a measured decode speed. Never
 * enforced and never derived from a model or device name: with no measured speed there is no
 * recommendation. `seconds` is the answer time the assistant aims to stay under.
 */
export function advisoryAssistLimit(decodeTokensPerSecond: number | undefined, seconds = 30): number | null {
  if (decodeTokensPerSecond === undefined || !Number.isFinite(decodeTokensPerSecond) || decodeTokensPerSecond <= 0) {
    return null;
  }
  const budget = decodeTokensPerSecond * seconds;
  // The largest offered choice that fits the budget, at least the smallest one.
  let best = ASSIST_OUTPUT_LIMIT_CHOICES[0];
  for (const c of ASSIST_OUTPUT_LIMIT_CHOICES) if (c <= budget) best = c;
  return best;
}

/** Estimated decode time for `tokens` at a measured speed, in seconds; null without a measurement. */
export function estimatedDecodeSeconds(tokens: number, decodeTokensPerSecond: number | undefined): number | null {
  if (decodeTokensPerSecond === undefined || !Number.isFinite(decodeTokensPerSecond) || decodeTokensPerSecond <= 0) {
    return null;
  }
  return tokens / decodeTokensPerSecond;
}
