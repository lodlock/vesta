// What produced one assistant message, frozen at the moment it was produced.
//
// This is NOT the diagnostics screen's data, and the difference is the whole
// reason the module exists. `run-record` holds one mutable slot per purpose and
// answers "what ran most recently" — a question whose answer changes under the
// reader. A chat transcript asks the opposite question: "what produced THIS
// answer", asked minutes or weeks later, after the model has been switched,
// unloaded, deleted and replaced. So the metadata is copied out of the run
// record at the instant of generation, written beside the message, and never
// touched again.
//
// Two rules follow from that and are enforced here rather than trusted:
//
//   1. **Nothing is invented.** A metric the runtime did not report stays
//      absent. `undefined` survives the round-trip as an absent JSON key, and
//      the formatters below skip absent values instead of printing 0, "—" or
//      "n/a" in a position where a real measurement would go. A fabricated
//      zero in a tok/s field is worse than no field: it looks measured.
//   2. **It never reaches the model.** Nothing in this module produces text
//      that is concatenated into message content, and `Message.generation` is
//      a sibling of `content`, not part of it. See the prompt-isolation tests.

import type { RunBackendId, RunRecord } from "./run-record";

/**
 * The envelope version stored with every record.
 *
 * Old messages are read back by code that has moved on. A number in the row is
 * what lets a future reader know which shape it is looking at without guessing
 * from which keys happen to be present — and lets it decline a shape it does
 * not understand rather than half-parse one.
 */
export const GENERATION_METADATA_VERSION = 1;

/**
 * Per-message generation provenance, as persisted.
 *
 * Deliberately its own type rather than a stored `RunRecord`. They overlap
 * today, but they answer to different masters: `RunRecord` is free to change
 * shape whenever a runtime starts reporting something new, while this is a
 * serialization format with rows already written against it. Keeping them
 * separate means a change to one is a decision about the other, not a silent
 * migration of everything ever stored.
 *
 * Every field but `v`, `generatedAt` and the three labels is optional, because
 * every one of them is a measurement some backend does not make.
 */
export interface GenerationMetadata {
  v: number;
  /** When the run that produced this message was recorded (epoch ms). */
  generatedAt: number;

  // --- Identity: which model, on which runtime, on what hardware ---
  /** The registry row id, when the run came from one. */
  modelId?: string;
  /** The model's display name at the time of generation. */
  modelName?: string;
  backend: RunBackendId;
  /** "llama.cpp", "Qualcomm GenieX / QAIRT", "Qualcomm GenieX / llama.cpp". */
  backendLabel: string;
  /** "CPU", "Hexagon HTP / NPU", "Hexagon HTP + CPU (hybrid)". */
  computeLabel: string;
  /** "GGUF Q4_K_M", "w4a16 context bundle". */
  artifactLabel?: string;
  soc?: string;
  runtimeVersion?: string;

  // --- Measurements. Absent means the runtime did not report it. ---
  totalMs?: number;
  ttftMs?: number;
  promptTokens?: number;
  cachedPromptTokens?: number;
  generatedTokens?: number;
  generatedChars?: number;
  prefillMs?: number;
  prefillTokensPerSecond?: number;
  decodeTokensPerSecond?: number;
  contextSize?: number;
  stopReason?: string;
  historyTrimmed?: boolean;
  /**
   * Whether the runtime continued an existing session instead of building one.
   *
   * Reported by every lane, but it means slightly different things: on
   * llama.cpp it is "this was not the first turn since the load" (the KV prefix
   * was there to append to), on the GenieX lanes it is the same statement about
   * their own session. `cachedPromptTokens` is the stronger claim — actual
   * tokens the runtime says it did not re-prefill — and only llama.cpp makes
   * it, which is why both are kept rather than merged into one "cache hit".
   */
  reusedSession?: boolean;

  /**
   * How many model generations this turn ran.
   *
   * Almost always 1. A read/query tool runs two (detect the tool, then answer
   * from its data) and a malformed-JSON retry runs two; in those turns the
   * metrics above describe the LAST generation — the one that produced the text
   * on screen — so the total time here is smaller than the wait the user felt.
   * The count is what makes that visible instead of puzzling.
   */
  generations?: number;
}

/**
 * Copy a finished run into a message's provenance.
 *
 * Takes the record BY VALUE, from `CompletionResult.run`. It must never be
 * called with `getLastRun()`: that reads the shared slot, which by this point
 * may already describe a different turn. See the race note on
 * `BackendGenerateResult.run`.
 */
export function generationMetadataFromRun(
  run: RunRecord,
  extra: { generations?: number } = {},
): GenerationMetadata {
  const meta: GenerationMetadata = {
    v: GENERATION_METADATA_VERSION,
    generatedAt: run.at,
    backend: run.backend,
    backendLabel: run.backendLabel,
    computeLabel: run.computeLabel,
  };
  // Assigned one at a time, and only when present, so an absent measurement
  // stays an absent KEY rather than becoming `undefined` beside a real one.
  // JSON.stringify drops undefined values anyway; being explicit here means
  // the in-memory object and the stored one have the same shape, which is what
  // makes "survives a reload unchanged" testable.
  if (run.modelId !== undefined) meta.modelId = run.modelId;
  if (run.modelName) meta.modelName = run.modelName;
  if (run.artifactLabel) meta.artifactLabel = run.artifactLabel;
  if (run.soc !== undefined) meta.soc = run.soc;
  if (run.runtimeVersion !== undefined) meta.runtimeVersion = run.runtimeVersion;
  if (run.totalMs !== undefined) meta.totalMs = run.totalMs;
  if (run.ttftMs !== undefined) meta.ttftMs = run.ttftMs;
  if (run.promptTokens !== undefined) meta.promptTokens = run.promptTokens;
  if (run.cachedPromptTokens !== undefined) {
    meta.cachedPromptTokens = run.cachedPromptTokens;
  }
  if (run.generatedTokens !== undefined) meta.generatedTokens = run.generatedTokens;
  if (run.generatedChars !== undefined) meta.generatedChars = run.generatedChars;
  if (run.prefillMs !== undefined) meta.prefillMs = run.prefillMs;
  if (run.prefillTokensPerSecond !== undefined) {
    meta.prefillTokensPerSecond = run.prefillTokensPerSecond;
  }
  if (run.decodeTokensPerSecond !== undefined) {
    meta.decodeTokensPerSecond = run.decodeTokensPerSecond;
  }
  if (run.contextSize !== undefined) meta.contextSize = run.contextSize;
  if (run.stopReason !== undefined) meta.stopReason = run.stopReason;
  if (run.historyTrimmed !== undefined) meta.historyTrimmed = run.historyTrimmed;
  if (run.reusedSession !== undefined) meta.reusedSession = run.reusedSession;
  if (extra.generations !== undefined) meta.generations = extra.generations;
  return meta;
}

export function serializeGenerationMetadata(meta: GenerationMetadata): string {
  return JSON.stringify(meta);
}

/**
 * Read a stored record back, or null.
 *
 * Null for every message written before this feature existed (the column is
 * NULL there), for a row whose JSON is corrupt, and for an envelope version
 * this build does not know. All three are the same outcome for the UI — show
 * nothing — and none of them is an error worth surfacing: the message itself
 * is intact, and provenance is the part that is allowed to be missing.
 */
export function parseGenerationMetadata(
  raw: string | null | undefined,
): GenerationMetadata | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const meta = parsed as GenerationMetadata;
    if (meta.v !== GENERATION_METADATA_VERSION) return null;
    if (typeof meta.generatedAt !== "number") return null;
    if (typeof meta.backendLabel !== "string") return null;
    if (typeof meta.computeLabel !== "string") return null;
    return meta;
  } catch {
    return null;
  }
}

// --- Formatting -------------------------------------------------------------
//
// Shared by the compact line and the expanded rows so the two can never
// disagree about a number. `reportedOr` in run-record does the same job for the
// diagnostics screen, but it renders an absent value as the words "not
// reported" — right on a screen of labelled rows, wrong in a one-line summary,
// where the answer is to leave the segment out entirely.

/** A number rounded the way a reader wants it: coarse when large, finer when small. */
function round(value: number): number {
  if (value >= 100) return Math.round(value);
  if (value >= 10) return Math.round(value * 10) / 10;
  return Math.round(value * 100) / 100;
}

/** True for a value that was actually measured. */
function measured(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

/** A duration in the largest unit that still reads precisely. */
export function formatDuration(ms: number | undefined): string | null {
  if (!measured(ms)) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${round(ms / 1000)}s`;
}

export function formatRate(perSecond: number | undefined): string | null {
  return measured(perSecond) ? `${round(perSecond)} tok/s` : null;
}

export function formatCount(tokens: number | undefined): string | null {
  return measured(tokens) ? `${Math.round(tokens)} tok` : null;
}

/**
 * The one-line summary: model, compute, total time, generated tokens, decode rate.
 *
 * Segments that have no measurement behind them are omitted, not filled in. A
 * run that reported nothing at all still yields the model and the compute unit,
 * which are facts about the run rather than measurements of it — and if even
 * those were missing there would be no metadata record to render.
 */
export function formatCompactMetadata(meta: GenerationMetadata): string {
  const { modelName, metrics } = compactMetadataSegments(meta);
  return [modelName, metrics].filter((s): s is string => !!s).join(" · ");
}

/**
 * The compact line split where it has to be allowed to break.
 *
 * The model name is the only unbounded part — "Qwen3 4B Instruct 2507 (NPU)"
 * is a real display name, and on a narrow phone it will push "13.9 tok/s" off
 * the end of the row or wrap the whole thing into a ragged two-line header.
 * The metrics are short and fixed in shape, and they are the part worth
 * reading, so the split exists so the renderer can shrink and ellipsize the
 * name while the numbers keep their space.
 *
 * Both halves are optional for the same reason every field is: a run that
 * reported no measurements has no metrics string, and one whose backend did
 * not name the model has no name. Nothing is substituted for either — in
 * particular no abbreviation is invented, because the display name IS the
 * model's short name already and a truncation we compute would be a second,
 * wrong identity for the same model. Shortening is the renderer's job, done
 * visually with an ellipsis, and the full name stays in the expanded rows.
 */
export function compactMetadataSegments(meta: GenerationMetadata): {
  modelName: string | null;
  metrics: string | null;
} {
  const metrics = [
    meta.computeLabel,
    formatDuration(meta.totalMs),
    formatCount(meta.generatedTokens),
    formatRate(meta.decodeTokensPerSecond),
  ].filter((s): s is string => !!s);

  return {
    modelName: meta.modelName || null,
    metrics: metrics.length > 0 ? metrics.join(" · ") : null,
  };
}

export interface MetadataRow {
  label: string;
  value: string;
}

/**
 * The expanded view: every fact this record actually holds, in reading order.
 *
 * A row exists only when its value does. That is deliberate and is the whole
 * difference from the diagnostics screen, which shows a fixed set of rows and
 * writes "not reported" into the ones it lacks: there, the absence is the news
 * ("does this runtime report TTFT?"). Here the record is historical and the
 * question is "what do we know about this answer", so an unknown is simply not
 * part of the answer.
 */
export function generationMetadataRows(meta: GenerationMetadata): MetadataRow[] {
  const rows: MetadataRow[] = [];
  const push = (label: string, value: string | null | undefined) => {
    if (value) rows.push({ label, value });
  };

  push("Generated", new Date(meta.generatedAt).toLocaleString());
  push("Model", meta.modelName);
  push("Model id", meta.modelId);
  push("Backend", meta.backendLabel);
  push("Compute", meta.computeLabel);
  push("Artifact", meta.artifactLabel);
  push("SoC", meta.soc);
  push("Runtime", meta.runtimeVersion);
  push("Total", formatDuration(meta.totalMs));
  push("TTFT", formatDuration(meta.ttftMs));
  push("Prefill time", formatDuration(meta.prefillMs));
  push("Prompt tokens", measured(meta.promptTokens) ? String(meta.promptTokens) : null);
  if (measured(meta.cachedPromptTokens)) {
    push(
      "KV cache reuse",
      measured(meta.promptTokens)
        ? `${meta.cachedPromptTokens} of ${meta.promptTokens} tokens`
        : `${meta.cachedPromptTokens} tokens`,
    );
  }
  push(
    "Generated tokens",
    measured(meta.generatedTokens) ? String(meta.generatedTokens) : null,
  );
  push("Prefill", formatRate(meta.prefillTokensPerSecond));
  push("Decode", formatRate(meta.decodeTokensPerSecond));
  push("Context", measured(meta.contextSize) ? `${meta.contextSize} tokens` : null);
  push("Stop reason", meta.stopReason);
  // Booleans go through their own branch: `push` drops falsy values, and "no"
  // is an answer here, not an absence.
  if (meta.historyTrimmed !== undefined) {
    rows.push({
      label: "History trimmed",
      value: meta.historyTrimmed ? "yes" : "no",
    });
  }
  if (meta.reusedSession !== undefined) {
    rows.push({
      label: "Session reused",
      value: meta.reusedSession ? "yes" : "no (first turn after load)",
    });
  }
  if (measured(meta.generations) && meta.generations! > 1) {
    rows.push({
      label: "Generations this turn",
      // Said in full, because the numbers above describe only the last one.
      value: `${meta.generations} (metrics are for the final pass)`,
    });
  }
  return rows;
}

// --- The visibility setting -------------------------------------------------

/**
 * How much of this the chat shows.
 *
 * `compact` is the default. This is a development-oriented fork whose reason
 * for existing is that three backends produce answers at very different speeds
 * and the interesting question after every turn is "which one just answered,
 * and how fast" — a question the global Diagnostics screen answers only for the
 * most recent turn. One muted line is small enough to live under every message
 * without competing with it, and `off` is one tap away for anyone who disagrees.
 */
export type MetadataVisibility = "off" | "compact" | "detailed";

export const DEFAULT_METADATA_VISIBILITY: MetadataVisibility = "compact";

export const METADATA_VISIBILITY_CHOICES: readonly MetadataVisibility[] = [
  "off",
  "compact",
  "detailed",
];

/** The config-table key the setting is persisted under. */
export const METADATA_VISIBILITY_KEY = "chat_generation_metadata";

/** A stored value, or the default for anything this build does not recognise. */
export function parseMetadataVisibility(
  raw: string | null | undefined,
): MetadataVisibility {
  return raw === "off" || raw === "compact" || raw === "detailed"
    ? raw
    : DEFAULT_METADATA_VISIBILITY;
}

export function metadataVisibilityLabel(v: MetadataVisibility): string {
  return v === "off" ? "Off" : v === "compact" ? "Compact" : "Detailed";
}
