/**
 * Maximum generated output tokens: what was asked for, what was sent, and whether a reply was
 * cut off by it.
 *
 * Where the limit comes from (build 1206's Florida answer, 320 tokens, stop reason "length"):
 *
 *   assistant setting `assist_max_output_tokens` (default 320, the old ASSIST_MAX_TOKENS)
 *     → orchestrator: `generate({ maxTokens })` for every assistant-surface first pass
 *       (overlay and lock screen; thread chat keeps its own fixed 4096)
 *     → the lane that will actually run, under the engine lock, resolves it with
 *       {@link resolveOutputLimit} against ITS OWN context capacity and THIS prompt:
 *         llama.rn            the engine's n_ctx, prompt counted by the model's own tokenizer
 *                             (the chat template applied); estimated only if that call fails
 *         GenieX/QAIRT        the bundle's compiled `max_cl` (the number QAIRT enforces),
 *                             prompt estimated — the bridge exposes no tokenizer
 *         GenieX/llama.cpp    the runtime's reported context size, prompt estimated
 *     → lane: llama.rn `n_predict`; GenieX/QAIRT and GenieX/llama.cpp `GenerationConfig.maxTokens`
 *       (LodnarbNpuModule.kt; its own 320 default applies only to a caller that sends nothing)
 *     → run record / message metadata: `outputLimit { requested, effective, clampedBy?, … }`
 *
 * "Requested" is the caller's preference; "effective" is the value the lane was actually sent.
 * They differ when the preference exceeds the context capacity, or exceeds what remains of it
 * after this prompt. Sending more than remains is not harmless: llama.rn runs with ctx_shift,
 * which would evict the prompt prefix to keep decoding, and QAIRT stops decoding at `max_cl`.
 * A prompt that already leaves less than {@link MIN_OUTPUT_TOKENS} of room is not "clamped to
 * nothing": the remaining-room clamp is skipped and the lane's own overflow handling (QAIRT's
 * trim-and-retry, recorded as a trim) decides, as it did before.
 *
 * Nothing here substitutes a model, changes a context size or regenerates anything.
 */

/** Stored preference for the assistant surface's maximum generated tokens. */
export const ASSIST_OUTPUT_LIMIT_KEY = "assist_max_output_tokens";

/** The default, unchanged from the fixed value it replaces. */
export const DEFAULT_ASSIST_OUTPUT_TOKENS = 320;

/** The choices the setting offers. Unknown stored values fall back to the default. */
export const ASSIST_OUTPUT_LIMIT_CHOICES: readonly number[] = [128, 192, 320, 512, 768, 1024, 1536, 2048];

/**
 * Hard floor and ceiling for a stored value: a corrupt row never reaches a lane. The ceiling is
 * a sanity bound, NOT a device recommendation: what a run can actually produce is bounded by
 * the loaded model's context, which every lane applies at generation time.
 */
export const MIN_OUTPUT_TOKENS = 16;
export const MAX_OUTPUT_TOKENS = 1_048_576;

/** A custom value typed by the user, or null when it is not a whole number in range. */
export function parseCustomOutputLimit(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,7}$/.test(t)) return null;
  const n = Number(t);
  return n >= MIN_OUTPUT_TOKENS && n <= MAX_OUTPUT_TOKENS ? n : null;
}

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
export type OutputLimitClamp = "context_capacity" | "remaining_context";

/** How a prompt's size was established before generation. */
export type PromptTokenSource = "tokenizer" | "estimate";

/** The prompt a limit was resolved against. */
export interface PromptMeasure {
  tokens: number;
  source: PromptTokenSource;
}

/** The output limit of one run. A sibling of the other run facts; never part of a prompt. */
export interface OutputLimit {
  /** What the caller asked for. */
  requested: number;
  /** What the lane was sent. */
  effective: number;
  /** Present only when `effective` is lower than `requested`. */
  clampedBy?: OutputLimitClamp;
  /** The lane's context capacity the limit was resolved against, when known. */
  contextCapacity?: number;
  /** The prompt size it was resolved against, when measured, and how. */
  promptTokens?: number;
  promptTokensSource?: PromptTokenSource;
  /** Of `effective`, the most that thinking could take. Present where the engine keeps to it. */
  thinking?: number;
  /** How the thinking went. Present where the engine keeps to the limit and the model thought. */
  thought?: ThinkingOutcome;
}

export interface ThinkingOutcome {
  /** The limit chosen for this answer; null for none. `thinking` may be less, for want of room. */
  asked: number | null;
  tokens: number;
  /**
   * `model`: it came to an end by itself. `limit`: LODNARB ended it, after a sentence. `engine`: the
   * engine cut it at the limit, wherever that was. `unfinished`: the answer ended while thinking.
   */
  end: "model" | "limit" | "engine" | "unfinished";
}

/**
 * The limit to send, given the request, the lane's context capacity and (when measured) the
 * prompt. A capacity that is unknown (absent, zero, not finite) clamps nothing — it is not
 * evidence of a smaller window. A prompt measurement narrows the limit to the room left after
 * it, unless that room is below {@link MIN_OUTPUT_TOKENS} (see the module comment).
 */
export function resolveOutputLimit(
  requested: number,
  contextCapacity: number | undefined,
  prompt?: PromptMeasure,
): OutputLimit {
  const capacityKnown = contextCapacity !== undefined && Number.isFinite(contextCapacity) && contextCapacity > 0;
  const out: OutputLimit = { requested, effective: requested };
  if (!capacityKnown) return out;
  const capacity = Math.floor(contextCapacity);
  out.contextCapacity = capacity;
  if (requested > capacity) {
    out.effective = capacity;
    out.clampedBy = "context_capacity";
  }
  if (prompt && Number.isFinite(prompt.tokens) && prompt.tokens >= 0) {
    out.promptTokens = Math.ceil(prompt.tokens);
    out.promptTokensSource = prompt.source;
    const remaining = capacity - out.promptTokens;
    if (remaining >= MIN_OUTPUT_TOKENS && remaining < out.effective) {
      out.effective = remaining;
      out.clampedBy = "remaining_context";
    }
  }
  return out;
}

/**
 * The same request re-resolved by a lane that knows more (its own capacity, this prompt). Only
 * the caller's `requested` value carries over: what an earlier, less informed resolution decided
 * is not evidence.
 */
export function refineOutputLimit(
  limit: OutputLimit | undefined,
  contextCapacity: number | undefined,
  prompt?: PromptMeasure,
): OutputLimit | undefined {
  return limit ? resolveOutputLimit(limit.requested, contextCapacity, prompt) : undefined;
}

/**
 * Whether a runtime stop reason says the reply ended because it reached the length limit.
 * llama.rn reports "max_tokens" (LODNARB's mapping of `stopped_limit`); GenieX reports "length".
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
