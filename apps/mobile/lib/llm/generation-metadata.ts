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

import { t } from "../strings";
import { isLengthStop } from "./output-limit";
import type { RunBackendId, RunRecord } from "./run-record";
import { lengthStop } from "./length-stop";
import type { PromptPart } from "../diagnostics/prompt-parts";
import type { FallbackTurnSummary } from "./fallback-attempt-log";
import type { FallbackSessionSummary } from "./fallback-session";
import { FALLBACK_LANE_LABELS } from "../models/fallback-profile";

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
 * Which lane produced a message. The three local runtimes, plus the one remote lane.
 *
 * Widened rather than a second record type, so every message — local or remote — answers the
 * same questions (what handled this, which model, local or remote, how long, what usage, what
 * terminal state) through one record and one renderer. Additive: an older build reads a remote
 * record's labels and skips the keys it does not know.
 */
export type GenerationBackendId = RunBackendId | "chatgpt_plan";

/** How a remote plan request ended, as LODNARB observed it. Only `response.completed` is success. */
export type RemoteTerminal =
  | "response.completed"
  | "response.failed"
  | "response.incomplete"
  /** A stream-level `error` event with no response object. */
  | "stream.error"
  /** The user pressed Stop; the request was aborted. */
  | "stopped"
  /** The stream ended, or broke, before any terminal event. */
  | "transport_interrupted";

/**
 * A remote (ChatGPT plan, OpenAI Responses API) generation, as observed by LODNARB.
 *
 * Its measurements are deliberately NOT written into the local fields below. `promptTokens` /
 * `cachedPromptTokens` there mean a local runtime's prefill and KV reuse, `ttftMs`/`totalMs` a
 * local decode, and `decodeTokensPerSecond` a model's decode speed — none of which LODNARB can
 * observe for a cloud request. Timings here are wall-clock as LODNARB saw them, network included,
 * and token counts are exactly what the server reported.
 *
 * Only a request whose stream opened produces one: a request refused before any stream (an HTTP
 * error, no network) produced no generation, and is a failure record instead.
 */
export interface RemoteGenerationMetadata {
  provider: "chatgpt_plan";
  transport: "openai_responses";
  execution: "remote";
  /** LODNARB's own (nonsecret) profile id: which account registration served the request. */
  profileId: string;
  /** The slug sent as `model`. */
  requestedModel: string;
  /** The display name the account's model list gave that slug. */
  requestedModelName?: string;
  /** `response.model` as the server returned it. Kept even when it equals the request. */
  responseModel?: string;
  responseId?: string;
  /** The `x-request-id` response header. */
  requestId?: string;
  terminal: RemoteTerminal;
  /** `response.incomplete_details.reason`. */
  incompleteReason?: string;
  /** The structured error code from the stream, never a message text. */
  errorCode?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  /** Epoch ms, LODNARB's clock. */
  requestStartedAt: number;
  firstDeltaAt?: number;
  terminalAt: number;
  /** HTTP requests made for this turn (2 when one refresh-and-retry or backoff retry happened). */
  attempts?: number;
}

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
  backend: GenerationBackendId;
  /** "llama.cpp", "Qualcomm GenieX / QAIRT", "Qualcomm GenieX / llama.cpp", "OpenAI Responses API". */
  backendLabel: string;
  /** "CPU", "Hexagon HTP / NPU", "Hexagon HTP + CPU (hybrid)". */
  computeLabel: string;
  /** Coarse mode that really ran (BigMoE: "npu_only" | "npu_layers" | "npu_reads" | "cpu_only"). */
  computeMode?: "npu_only" | "npu_layers" | "npu_reads" | "cpu_only";
  /** When the mode that ran differed from the chosen mode, what was chosen and why it changed. */
  wantedCompute?: string;
  computeChangeReason?: string;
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
  /** Requested vs effective output limit of the run (../llm/output-limit). Absent: none set. */
  outputLimit?: import("./output-limit").OutputLimit;
  /** The sampling values the run was sent. Absent on messages from before it was kept. */
  sampling?: import("./sampling").RequestedSampling;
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
  /** What the prompt was made of, in estimated tokens. Sizes only, never a word of it. */
  promptParts?: PromptPart[];

  /**
   * Set only when a FALLBACK attempt produced this answer.
   *
   * Absent — not `false`, not an empty object — on every ordinary turn, which
   * is almost all of them, so the field costs nothing in the stored row and a
   * reader can take its presence as the claim. Everything above it already
   * describes the model that ANSWERED; this names the one that did not, so the
   * two together say what happened.
   *
   * Deliberately small and serial-free: it is persisted beside the message and
   * has to stay meaningful in a later process, where a session serial would
   * mean nothing. The full execution provenance — receipts, serials, every
   * fresh check — lives in the process-local
   * `lib/llm/fallback-attempt-log.ts` and in Diagnostics, not here.
   */
  fallback?: FallbackTurnSummary;

  /**
   * Set when this turn ran ON a fallback session it did not itself open.
   *
   * Mutually exclusive with `fallback` above, and the distinction is the point.
   * `fallback` is the turn where the switch HAPPENED — it is news, and it is
   * announced. This is every turn after it, while the fallback's session is
   * still the loaded one: not news, but not nothing either, because the model
   * named beside it is still not the model the user selected and the registry's
   * selection is deliberately left untouched by a fallback.
   *
   * Without it, the second turn of a fallback conversation was
   * indistinguishable from an ordinary turn on a deliberately chosen model.
   * With it, the line stays quiet and factual rather than repeating the warning
   * — see {@link fallbackSessionNotice}.
   */
  fallbackSession?: FallbackSessionSummary;

  /**
   * Set when this turn ran under its CONVERSATION's own model choice (the
   * thread routing override) rather than the global selection.
   *
   * The label of the target the thread asked for, which is not necessarily
   * the model that answered: a thread whose target failed and fell back says
   * both, through `fallback`/`fallbackSession` beside it. Small and
   * serial-free, like everything persisted here. Absent on every turn of a
   * conversation with default routing.
   */
  threadRouting?: { targetLabel: string };

  /** Set only on a remote plan generation. See {@link RemoteGenerationMetadata}. */
  remote?: RemoteGenerationMetadata;
}

export const CHATGPT_PLAN_BACKEND_LABEL = "OpenAI Responses API";
export const CHATGPT_PLAN_COMPUTE_LABEL = "Cloud (ChatGPT plan)";

/** LODNARB-observed time to first text, network included. Absent when no text arrived. */
export function remoteObservedTtftMs(r: RemoteGenerationMetadata): number | undefined {
  return r.firstDeltaAt === undefined ? undefined : Math.max(0, r.firstDeltaAt - r.requestStartedAt);
}

/** LODNARB-observed request-to-terminal time, network included. */
export function remoteObservedTotalMs(r: RemoteGenerationMetadata): number {
  return Math.max(0, r.terminalAt - r.requestStartedAt);
}

/** The record for a remote plan generation. `generatedChars` is what LODNARB rendered. */
export function generationMetadataFromRemote(
  remote: RemoteGenerationMetadata,
  extra: { generatedChars?: number; threadRouting?: { targetLabel: string } } = {},
): GenerationMetadata {
  const meta: GenerationMetadata = {
    v: GENERATION_METADATA_VERSION,
    generatedAt: remote.terminalAt,
    backend: "chatgpt_plan",
    backendLabel: CHATGPT_PLAN_BACKEND_LABEL,
    computeLabel: CHATGPT_PLAN_COMPUTE_LABEL,
    modelName: remote.requestedModelName ?? remote.requestedModel,
    remote,
  };
  if (extra.generatedChars !== undefined) meta.generatedChars = extra.generatedChars;
  if (extra.threadRouting !== undefined) meta.threadRouting = extra.threadRouting;
  return meta;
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
  extra: {
    generations?: number;
    promptParts?: PromptPart[];
    fallback?: FallbackTurnSummary;
    fallbackSession?: FallbackSessionSummary;
    threadRouting?: { targetLabel: string };
  } = {},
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
  if (run.computeMode !== undefined) meta.computeMode = run.computeMode;
  if (run.wantedCompute !== undefined) meta.wantedCompute = run.wantedCompute;
  if (run.computeChangeReason !== undefined) meta.computeChangeReason = run.computeChangeReason;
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
  if (run.outputLimit !== undefined) meta.outputLimit = { ...run.outputLimit };
  if (run.requestedSampling !== undefined) meta.sampling = { ...run.requestedSampling };
  if (run.historyTrimmed !== undefined) meta.historyTrimmed = run.historyTrimmed;
  if (run.reusedSession !== undefined) meta.reusedSession = run.reusedSession;
  if (extra.generations !== undefined) meta.generations = extra.generations;
  if (extra.promptParts !== undefined) meta.promptParts = extra.promptParts;
  // Only when a fallback actually produced this answer. The caller passes
  // nothing on an ordinary turn, so the key is absent rather than falsy.
  if (extra.fallback !== undefined) meta.fallback = extra.fallback;
  // One or the other, never both: a turn that OPENED the fallback already says
  // so in full, and a second, quieter line about the same fact on the same
  // message would read as two different events. `fallback` wins because it is
  // the stronger statement — it names the failure as well as the primary.
  if (extra.fallback === undefined && extra.fallbackSession !== undefined) {
    meta.fallbackSession = extra.fallbackSession;
  }
  if (extra.threadRouting !== undefined) meta.threadRouting = extra.threadRouting;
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
 * How each GenieX llama.cpp compute unit is said in a summary line.
 *
 * Keyed by the EXACT label that backend produces, so an unrecognised one — a
 * relabelled unit, or the "…requested, but GenieX found no valid device" form
 * it emits when binding failed — falls through to the bare runtime name rather
 * than being pattern-matched into a claim about hardware. Failing towards
 * "GenieX" and away from "NPU" is the whole point: this is the lane that must
 * never say NPU about work it cannot prove ran there.
 */
const SHORT_GENIEX_COMPUTE: Record<string, string> = {
  "Hexagon HTP (pinned HTP0)": "GenieX NPU",
  // Hybrid is HTP *and* CPU by design — GenieX passes an empty device id and
  // lets llama.cpp's scheduler split the graph — so there is no single
  // processor to name and the short form does not invent one. The bare runtime
  // name is the whole truth this line has room for; "Hexagon HTP + CPU
  // (hybrid)" is one tap away.
  "Hexagon HTP + CPU (hybrid)": "GenieX",
  "Adreno GPU (OpenCL)": "GenieX GPU",
  "CPU (GenieX llama.cpp)": "GenieX CPU",
};

/**
 * The widest a short compute label may be, in characters.
 *
 * A budget rather than a measurement, and the reason the metrics line fits:
 * at 12px the bubble holds roughly 40 characters on a 360dp phone, and the
 * numbers need about thirty of them. A label longer than this is how
 * "Hexagon HTP / NPU · 3.78s · 59 tok · 21.9 tok/s" came to run off the edge.
 * Locked by test so a new runtime's label cannot quietly reintroduce it.
 */
export const MAX_SHORT_COMPUTE_CHARS = 10;

/**
 * "CPU", "NPU", "GenieX HTP+CPU" — what ran this turn, in a phone-width line.
 *
 * Derived from the STRUCTURED backend id, not by shortening prose. The stored
 * `computeLabel` is written for the expanded view and the diagnostics screen,
 * where there is room to say "Qualcomm GenieX / QAIRT" and "Hexagon HTP / NPU"
 * and where the distinction between them is the point. In a compact line those
 * strings are most of the width, and they were pushing the numbers off the
 * right edge of the bubble — so the compact line asks a narrower question,
 * "which processor", and the expanded rows keep the full answer.
 *
 * Only the three known backends get a short form. Anything else falls back to
 * the label the backend wrote, because a runtime this function has never heard
 * of is exactly the case where guessing would be wrong.
 */
export function shortComputeLabel(meta: GenerationMetadata): string {
  switch (meta.backend) {
    // llama.cpp ran on the CPU, the GPU or both, and its label says which.
    case "llama_cpp":
      return !meta.computeLabel.includes("GPU") ? "CPU" : meta.computeLabel.includes("CPU") ? "GPU+CPU" : "GPU";
    // QAIRT is pinned to the Hexagon NPU or it does not run.
    case "qualcomm_npu":
      return "NPU";
    // This one is chosen per load and genuinely varies, so it is read rather
    // than assumed — and it keeps the runtime's name, because "GenieX on the
    // HTP" and "QAIRT on the NPU" are different claims worth telling apart.
    case "geniex_llama_cpp":
      return SHORT_GENIEX_COMPUTE[meta.computeLabel] ?? "GenieX";
    // Read from the mode that really ran, not from whether CPU weights appear in the long label.
    case "bigmoe":
      if (meta.computeMode === "npu_only") return "NPU";
      if (meta.computeMode === "cpu_only") return "CPU";
      if (meta.computeMode === "npu_layers") return "NPU+CPU";
      if (meta.computeMode === "npu_reads") return meta.computeLabel.startsWith("NPU") ? "NPU+CPU" : "CPU";
      // Already saved answers written before computeMode was stored:
      if (meta.computeLabel.startsWith("NPU only")) return "NPU";
      if (!meta.computeLabel.startsWith("NPU")) return "CPU";
      return meta.computeLabel.includes("CPU") ? "NPU+CPU" : "NPU";
    case "chatgpt_plan":
      return "Cloud";
    default:
      return meta.computeLabel;
  }
}

/**
 * The two lines of the compact summary: what answered, and how it went.
 *
 * They are separate because they cannot share a line. The first attempt put
 * both in one row and let the name shrink, on the theory that the metrics were
 * bounded. They are not: "Hexagon HTP / NPU · 3.78s · 59 tok · 21.9 tok/s" is
 * wider than a narrow phone's bubble on its own, so the name was squeezed to a
 * bare "…" AND the numbers still ran past the right edge. Shrinking one half to
 * nothing cannot fix a row whose other half already does not fit.
 *
 * So each gets its own line and the whole bubble width, and the compute label
 * shrinks instead — from prose to a processor name (see shortComputeLabel),
 * which is a real reduction rather than a smaller share of too little space.
 *
 * Both halves are optional for the same reason every field is: a run that
 * reported no measurements has no metrics string, and one whose backend did
 * not name the model has no name. Nothing is substituted for either — in
 * particular no abbreviation of the MODEL is invented, because the display name
 * IS its short name already and a truncation computed here would be a second,
 * wrong identity for it. That shortening stays the renderer's job, done
 * visually with an ellipsis, and the full name stays in the expanded rows.
 */
export function compactMetadataSegments(meta: GenerationMetadata): {
  modelName: string | null;
  metrics: string | null;
} {
  if (meta.remote) {
    // The plan's own name for the model, LODNARB-observed total time and the server's reported
    // output tokens. No rate: output tokens over wall-clock time on a network request is not a
    // model decode speed, and printing it beside local tok/s would invite that comparison.
    const r = meta.remote;
    const remoteMetrics = [
      shortComputeLabel(meta),
      formatDuration(remoteObservedTotalMs(r)),
      formatCount(r.outputTokens),
    ].filter((s): s is string => !!s);
    return {
      modelName: `ChatGPT plan · ${r.requestedModelName ?? r.requestedModel}`,
      metrics: remoteMetrics.join(" · "),
    };
  }
  const metrics = [
    // The short form, not the stored label — see shortComputeLabel.
    shortComputeLabel(meta),
    formatDuration(meta.totalMs),
    formatCount(meta.generatedTokens),
    formatRate(meta.decodeTokensPerSecond),
  ].filter((s): s is string => !!s);

  return {
    modelName: meta.modelName || null,
    metrics: metrics.length > 0 ? metrics.join(" · ") : null,
  };
}

/**
 * "Fallback used · primary Qwen3 4B on QAIRT / NPU failed", or null.
 *
 * One line, shown whatever the visibility mode is (short of `off`), because
 * which model answered is the single most surprising thing about such a turn:
 * the model name above it is NOT the model the user selected, and without this
 * line there is nothing to say so.
 *
 * It names the primary's LANE rather than a backend label. A failed attempt
 * filed no run record, so there is no `backendLabel`/`computeLabel` to copy,
 * and inventing one would be a hardware claim about a run that produced no
 * tokens. See `FallbackTurnSummary`.
 */
export function fallbackNotice(meta: GenerationMetadata): string | null {
  const fb = meta.fallback;
  if (!fb) return null;
  const base =
    `Fallback used · ${fb.requestedBy === "thread-override" ? "thread model" : "primary"} ` +
    `${fb.primaryModelName} on ${FALLBACK_LANE_LABELS[fb.primaryLane]} failed (${fb.failureClass})${onlyCpu(meta)}`;
  // What the profile proposed is named only when the user chose something
  // ELSE — so the line can never read as though the profile proposed it.
  if (fb.profileProposed && fb.userChoice && fb.userChoice !== "suggested") {
    return (
      `${base} · profile proposed ${fb.profileProposed.modelName} ` +
      `(${FALLBACK_LANE_LABELS[fb.profileProposed.lane]}) · you chose this model for this thread`
    );
  }
  return fb.userChoice === "suggested" ? `${base} · kept for this thread` : base;
}

/**
 * "Thread model · Qwen3 4B · GPU", or null on a turn with default routing.
 *
 * Quiet and factual, like {@link fallbackSessionNotice}: the conversation's own
 * choice is not news on every message, but the model name beside it is not the
 * global selection either, and without this line nothing would say so.
 */
export function threadRoutingNotice(meta: GenerationMetadata): string | null {
  if (!meta.threadRouting) return null;
  const thread = meta.threadRouting.targetLabel;
  // A confirmation choice on THIS turn changed the thread's model, and
  // `fallbackNotice` already says so ("you chose this model for this thread",
  // "kept for this thread"); repeating the label the turn STARTED under would
  // name the model the user just moved away from.
  if (meta.fallback?.userChoice) return null;
  // A stall-recovery hop (option C) answered, and it is one run's recovery: the
  // thread's own model is unchanged, and saying only "Thread model · X" under
  // an answer Y wrote would read as though Y were it.
  if (meta.fallback?.recoveryHop) {
    const used = meta.modelName ?? "another model";
    return (
      `Recovery used ${used} · this thread is still set to ${thread} — ` +
      `change the thread model to keep using ${used}`
    );
  }
  return `Thread model · ${thread}`;
}

/**
 * "Incomplete · stopped by you", or null when a remote generation completed (or the record is
 * local). Shown whatever the metadata visibility is: a partial answer must never read as a
 * finished one, and a restart reads the same stored terminal state.
 */
export function remoteTerminalNotice(meta: GenerationMetadata, language: "en" | "it" = "en"): string | null {
  const r = meta.remote;
  if (!r || r.terminal === "response.completed") return null;
  const it = language === "it";
  let why: string;
  switch (r.terminal) {
    case "stopped":
      why = it ? "interrotta da te" : "stopped by you";
      break;
    case "transport_interrupted":
      why = it ? "connessione chiusa prima del completamento" : "connection ended before completion";
      break;
    case "response.incomplete":
      why = (it ? "risposta incompleta" : "response incomplete") + (r.incompleteReason ? ` (${r.incompleteReason})` : "");
      break;
    case "response.failed":
    case "stream.error":
      why = (it ? "risposta non riuscita" : "response failed") + (r.errorCode ? ` (${r.errorCode})` : "");
      break;
  }
  return `${it ? "Incompleta" : "Incomplete"} · ${why}`;
}

/**
 * "Cut off · reached the 320-token output limit", or null when the run did not stop on length.
 *
 * Shown whatever the metadata visibility is, like {@link remoteTerminalNotice}: an answer that
 * ended because it ran out of room must never read as a finished one. The limit is named only
 * when the run's own record shows it was reached (generated ≥ effective); a length stop short of
 * the limit (prompt + output filled the context) is reported without a number LODNARB would have
 * to guess.
 */
export function lengthLimitNotice(meta: GenerationMetadata, language: "en" | "it" = "en"): string | null {
  return lengthStop(meta, language, true)?.notice ?? null;
}

/** The "Output limit" diagnostics value: effective, and why it differs from what was asked. */
export function outputLimitLine(l: import("./output-limit").OutputLimit): string {
  if (l.thinking !== undefined) return `${outputLimitLine({ ...l, thinking: undefined })}; at most ${l.thinking} of them for thinking`;
  if (l.effective === l.requested) return `${l.effective} tokens`;
  const of = l.contextCapacity !== undefined ? ` of ${l.contextCapacity}` : "";
  if (l.clampedBy === "remaining_context") {
    const prompt =
      l.promptTokens === undefined
        ? "the prompt"
        : l.promptTokensSource === "estimate"
          ? `an estimated ~${l.promptTokens}-token prompt`
          : `a ${l.promptTokens}-token prompt`;
    return `${l.effective} tokens (requested ${l.requested}; capped by the context left after ${prompt}${of})`;
  }
  return `${l.effective} tokens (requested ${l.requested}; capped by context capacity${of})`;
}

const THOUGHT_END = {
  model: "ended by itself",
  limit: "ended at the limit, after a sentence",
  engine: "cut by the engine at the limit",
  unfinished: "not finished when the answer ended",
} as const;

export function thinkingLine({ asked, tokens, end }: import("./output-limit").ThinkingOutcome): string {
  return `${tokens} tokens; ${THOUGHT_END[end]}; ${asked === null ? "no limit chosen" : `limit asked for: ${asked}`}`;
}

/** "Server reported model X (requested Y)", or null when they agree or the server sent none. */
export function remoteModelMismatchNotice(meta: GenerationMetadata): string | null {
  const r = meta.remote;
  if (!r || !r.responseModel || r.responseModel === r.requestedModel) return null;
  return `Server reported model ${r.responseModel} (requested ${r.requestedModel})`;
}

/**
 * "Fallback session active · primary Qwen3 4B (QAIRT / NPU)", or null.
 *
 * The subtle half of the pair. {@link fallbackNotice} announces the switch on
 * the turn it happened; this one keeps the fact visible on the turns after it
 * WITHOUT repeating a warning on every message — a banner that fires on every
 * turn of a long conversation stops being read, and the thing worth reading is
 * that the session is still not the selected model's.
 *
 * Null when this turn opened the fallback itself (that is `fallbackNotice`'s
 * line) and on every ordinary turn.
 */
export function fallbackSessionNotice(meta: GenerationMetadata): string | null {
  const fb = meta.fallbackSession;
  if (!fb || meta.fallback) return null;
  return (
    `Fallback session active · primary ${fb.primaryModelName} ` +
    `(${FALLBACK_LANE_LABELS[fb.primaryLane]})${onlyCpu(meta)}`
  );
}

/** Under an answer from a mode that failed its comparison and was chosen all the same. */
export function uncheckedNotice(meta: GenerationMetadata): string | null {
  return meta.computeLabel.endsWith(t("compute.notChecked")) ? t("compute.unchecked.answer") : null;
}

function displayComputeName(mode: string): string {
  const layers = /^npu_layers:([1-9]\d?)$/.exec(mode);
  if (layers) return t("bigmoe.compute.npuLayers", { layers: Number(layers[1]) });
  switch (mode) {
    case "npu_only": return t("bigmoe.compute.npuOnly");
    case "npu_layers": return t("compute.mode.npuCpu");
    case "npu_reads": return t("bigmoe.compute.npuReads");
    case "cpu_only": return t("bigmoe.compute.cpuOnly");
    default: return mode;
  }
}

/** Shown when the mode that ran is not the one chosen, with the reason. */
export function computeChangeNotice(meta: GenerationMetadata): string | null {
  if (!meta.wantedCompute) return null;
  const wanted = displayComputeName(meta.wantedCompute);
  const ran = meta.computeMode ? displayComputeName(meta.computeMode) : shortComputeLabel(meta);
  return meta.computeChangeReason
    ? t("metadata.computeChangedReason", { wanted, ran, reason: meta.computeChangeReason })
    : t("metadata.computeChanged", { wanted, ran });
}

/** The CPU is the last step and the slow one, so a fallback to it is always named. */
function onlyCpu(meta: GenerationMetadata): string {
  return (meta.backend === "llama_cpp" || meta.backend === "geniex_llama_cpp") && shortComputeLabel(meta).endsWith("CPU") &&
    !shortComputeLabel(meta).includes("+") ? " · the CPU answered, which is slower" : "";
}

export interface MetadataRow {
  label: string;
  value: string;
}

const SAMPLING_ROWS = [
  ["temperature", "Temperature"], ["topP", "Top-p"], ["topK", "Top-k"], ["minP", "Min-p"],
  ["penaltyRepeat", "Repeat penalty"], ["penaltyLastN", "Repeat window"], ["seed", "Seed"],
] as const;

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

  if (meta.remote) return remoteMetadataRows(meta, meta.remote);
  push("Generated", new Date(meta.generatedAt).toLocaleString());
  push("Model", meta.modelName);
  push("Model id", meta.modelId);
  push("Backend", meta.backendLabel);
  push("Compute", meta.computeLabel);
  if (meta.wantedCompute) {
    push(t("metadata.row.wantedCompute"), displayComputeName(meta.wantedCompute));
    push(t("metadata.row.computeChangeReason"), meta.computeChangeReason);
  }
  push("Artifact", meta.artifactLabel);
  push("SoC", meta.soc);
  push("Runtime", meta.runtimeVersion);
  push("Total", formatDuration(meta.totalMs));
  push("TTFT", formatDuration(meta.ttftMs));
  push("Prefill time", formatDuration(meta.prefillMs));
  push("Prompt tokens", measured(meta.promptTokens) ? String(meta.promptTokens) : null);
  push("Prompt parts (estimated)", meta.promptParts?.map((p) => `${p.id} ${p.tokens}`).join(", "));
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
  if (meta.outputLimit) {
    const l = meta.outputLimit;
    push("Output limit", outputLimitLine(l));
    if (l.thought) push("Thinking", thinkingLine(l.thought));
  }
  const sampled = meta.sampling;
  if (sampled) {
    for (const [control, name] of SAMPLING_ROWS) {
      if (sampled[control] !== undefined) push(name, String(sampled[control]));
    }
  }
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
  if (meta.fallback) {
    // Grouped together and in this order so the three rows read as one
    // statement: a fallback was used, this is what it replaced, and this is why.
    rows.push({ label: "Fallback", value: "yes — this answer came from a fallback attempt" });
    rows.push({ label: "Primary model", value: meta.fallback.primaryModelName });
    rows.push({ label: "Primary lane", value: FALLBACK_LANE_LABELS[meta.fallback.primaryLane] });
    rows.push({ label: "Primary failure", value: meta.fallback.failureClass });
    rows.push({ label: "Fallback reason", value: meta.fallback.reason });
  }
  if (meta.fallbackSession && !meta.fallback) {
    rows.push({
      label: "Fallback session",
      value: "yes — this turn ran on a session a fallback opened earlier",
    });
    rows.push({ label: "Primary model", value: meta.fallbackSession.primaryModelName });
    rows.push({
      label: "Primary lane",
      value: FALLBACK_LANE_LABELS[meta.fallbackSession.primaryLane],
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

/** The expanded rows of a remote record. Same rule: a row exists only when its value does. */
function remoteMetadataRows(meta: GenerationMetadata, r: RemoteGenerationMetadata): MetadataRow[] {
  const rows: MetadataRow[] = [];
  const push = (label: string, value: string | null | undefined) => {
    if (value) rows.push({ label, value });
  };
  const count = (v: number | undefined) => (measured(v) ? v.toLocaleString("en-US") : null);
  push("Generated", new Date(meta.generatedAt).toLocaleString());
  push("Provider", "ChatGPT plan");
  push("Transport", meta.backendLabel);
  push("Execution", "remote / cloud");
  push("Profile", r.profileId);
  push("Model", r.requestedModelName ?? r.requestedModel);
  push("Requested model", r.requestedModel);
  push("Server model", r.responseModel);
  push("Response ID", r.responseId);
  push("Request ID", r.requestId);
  push("Terminal", r.terminal);
  push("Incomplete reason", r.incompleteReason);
  push("Error code", r.errorCode);
  push("Input tokens", count(r.inputTokens));
  push("Cached input tokens", count(r.cachedInputTokens));
  push("Output tokens", count(r.outputTokens));
  push("Reasoning tokens", count(r.reasoningTokens));
  push("Total tokens", count(r.totalTokens));
  push("TTFT (LODNARB-observed, incl. network)", formatDuration(remoteObservedTtftMs(r)));
  push("Total (LODNARB-observed, incl. network)", formatDuration(remoteObservedTotalMs(r)));
  if (r.attempts !== undefined && r.attempts > 1) push("HTTP attempts", String(r.attempts));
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
