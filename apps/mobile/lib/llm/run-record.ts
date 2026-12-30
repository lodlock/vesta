// What actually ran, recorded by whoever ran it.
//
// The rule this exists to enforce: **nothing reports NPU unless the Qualcomm
// backend created the session and produced the tokens.** A diagnostics screen
// that infers the backend from settings, or from which model is selected, will
// eventually say "Hexagon NPU" about work the CPU did — the selected model can
// be an NPU model while the load fell back, the runtime can register and then
// fail, a session can be created and the generation still come from elsewhere.
//
// So the record is written at the point of execution, by the backend itself,
// and the screen shows only what it was told. A field the runtime does not
// report stays undefined and is displayed as "not reported", never as zero.

import { isUnchecked } from "../compute/unchecked";
import { t } from "../strings";

/** Start of a `stopReason` when the runtime's process vanished under an answer; the reason follows. */
export const ENGINE_ENDED = "engine-ended: ";

export type RunBackendId = "llama_cpp" | "qualcomm_npu" | "geniex_llama_cpp" | "bigmoe";

/**
 * WHY a generation ran — and therefore which slot its record belongs in.
 *
 * This exists because a single `lastRun` slot once made the diagnostics screen
 * lie by omission. Every substantive chat turn is followed by a background
 * memory-extraction pass (orchestrator -> extractMemories), which is a second
 * full generation through the same engine and the same backend. It called
 * `recordRun` too, so it OVERWROTE the turn the user had just read, and the
 * screen showed the extraction's numbers under the answer's heading.
 *
 * That is how "GenieX reports 1 generated token for a 42-character answer"
 * was born: the answer came from the foreground turn, the count came from the
 * extraction reply `[]`. A logcat capture of one real turn settled it —
 * foreground 1629 prompt tokens at 10.4 tok/s decode, then extraction 137
 * prompt tokens, `full_text = []`, `generated_tokens = 2`, `stop_reason = eos`.
 * Both profiles were correct about their own generation.
 *
 * So the purpose is carried, not inferred. A record is filed under the purpose
 * its CALLER declared: nothing here reads the prompt, the token count or the
 * backend to guess what kind of run it was, because every one of those signals
 * is exactly what was misread the first time.
 */
export type RunPurpose = "foreground" | "extraction" | "benchmark";

export interface RunRecord {
  /**
   * Declared by the call site, threaded through `llm-engine.generate`. Required
   * so a new background caller cannot reach `recordRun` without saying what it
   * is — the compiler asks the question the architecture needs answered.
   */
  purpose: RunPurpose;
  /**
   * When this run was filed, in epoch milliseconds.
   *
   * What makes "most recent" a fact a reader can check rather than an ordering
   * they have to trust. Stamped by `recordRun` unless the caller supplies one,
   * so no backend can forget it and no backend can flatter itself with one.
   */
  at: number;
  backend: RunBackendId;
  /** How the backend describes itself: "llama.cpp", "Qualcomm GenieX / QAIRT". */
  backendLabel: string;
  /** What executed it: "CPU", "Hexagon HTP / NPU". */
  computeLabel: string;
  /** Coarse mode that really ran (BigMoE: "npu_only" | "npu_layers" | "npu_reads" | "cpu_only"). */
  computeMode?: "npu_only" | "npu_layers" | "npu_reads" | "cpu_only";
  /** When the mode that ran differed from the chosen mode, what was chosen and why it changed. */
  wantedCompute?: string;
  computeChangeReason?: string;
  modelName: string;
  /**
   * The registry row's id, when the run came from one.
   *
   * `modelName` is a display name: it is what a user renames, and two rows can
   * share one. The id is what a later reader can join back to the installed
   * model. Absent for every caller that hands the engine a bare path (the dev
   * benchmark, validation, the legacy migration) — those have no row.
   */
  modelId?: string;
  /** The on-disk shape: "GGUF Q4_K_M", "w4a16 context bundle". */
  artifactLabel: string;
  /** The chipset, when the run was hardware-specific. */
  soc?: string;
  /** Runtime version, when the runtime reports one. */
  runtimeVersion?: string;

  // Timings and counts — all optional, all measured, none inferred.
  coldLoadMs?: number;
  reusedSession?: boolean;
  promptTokens?: number;
  /**
   * Wall time the runtime spent on prefill, when it reports one.
   *
   * llama.cpp does (`timings.prompt_ms`); GenieX and QAIRT report TTFT and a
   * prefill RATE in this shape but no prompt-eval wall time, so this stays
   * undefined there rather than being multiplied back out of the two.
   */
  prefillMs?: number;
  /**
   * Prompt tokens the runtime reused from the KV cache instead of re-prefilling.
   *
   * With `promptTokens` this is the JS-visible proxy for cache reuse: a warm
   * append evaluates only what is new, a cold turn re-prefills everything.
   * Undefined where there is no KV prefix cache to describe — the GenieX lanes
   * expose none — because a zero there would read as "reused nothing", which is
   * a different and false claim.
   */
  cachedPromptTokens?: number;
  ttftMs?: number;
  prefillTokensPerSecond?: number;
  /**
   * The runtime's own generated-token count, forwarded verbatim. Never derived
   * from stream callbacks or chunk counts — see llm/token-accounting.
   */
  generatedTokens?: number;
  /**
   * Characters of text the backend actually received for THIS record's run.
   *
   * Kept beside the count as a self-consistency check on one generation: text
   * of n characters cannot come from fewer than n/32 tokens. The original
   * motivating observation turned out to be two different runs compared to
   * each other rather than one run contradicting itself (see [RunPurpose]),
   * and separating the slots is what fixed that. The check stays because it is
   * cheap and now genuinely compares like with like — both fields are written
   * in the same `recordRun` call from the same `BackendGenerateResult`.
   */
  generatedChars?: number;
  decodeTokensPerSecond?: number;
  totalMs?: number;
  unloadMs?: number;
  /** Why generation stopped, when the runtime says ("eos", "max_tokens", …). */
  stopReason?: string;
  /**
   * The output limit this run was asked for and the one the lane was sent (./output-limit).
   * Absent when the caller set no limit: the lane's own default applied, which LODNARB does not
   * restate as a fact it chose.
   */
  outputLimit?: import("./output-limit").OutputLimit;
  /**
   * The context window this run had, in tokens, as the lane that ran it knows
   * it — llama.rn's loaded context size, QAIRT's usable bundle context.
   *
   * Free: every lane already holds this beside the session it describes. It is
   * here so a reader can tell a prompt that nearly filled the window from one
   * that used a tenth of it without opening another screen.
   */
  contextSize?: number;
  /**
   * True when this run dropped the oldest turns to make the prompt fit.
   *
   * Only the QAIRT lane can currently answer: it is the one that catches a
   * prompt-too-long refusal and retries against a trimmed history. The other
   * lanes never trim, so `false` there is a fact and not a default — but a lane
   * that gains the behaviour and forgets this field would report `undefined`,
   * which reads as "unknown" rather than as "no".
   */
  historyTrimmed?: boolean;
  /**
   * The sampler values LODNARB SENT this run — never what the runtime applied.
   *
   * It belongs here and not in `GenerationMetadata` because it answers a
   * question about this process's wiring rather than about a stored answer: "is
   * the anti-loop penalty reaching this lane at all?" It is also the one field
   * on this record that is not a measurement, so it is named for the request
   * and the formatter says so — no lane in this build reports its applied
   * sampler back, and labelling a sent value as honoured would be the same
   * invention the rest of this record exists to avoid.
   *
   * A present object with an absent control means LODNARB sent nothing for it, so
   * the runtime's own default stood. Controls the lane cannot carry are dropped
   * before they get here. See lib/llm/sampling.ts for the support table.
   */
  requestedSampling?: import("./sampling").RequestedSampling;
}

// One slot PER PURPOSE, and exactly one for all backends together. A
// background run and a foreground turn are different facts about the device
// and neither is a newer version of the other, so they do not share storage
// and cannot evict each other — but two foreground turns on two different
// runtimes ARE the same fact at two times, so they share one slot and the
// later one wins.
//
// Chronology decides, never the backend: there is no per-backend slot to fall
// back to and no runtime whose record outranks another's. That is not a policy
// this module enforces by comparing timestamps — generation is serialized by
// `llm-engine`'s single operation lock, so "most recently written" and "most
// recent" are the same order — but it is why `at` is recorded, so a reader can
// see which turn a card is describing instead of inferring it.
const lastRunByPurpose = new Map<RunPurpose, RunRecord>();

/**
 * Called once a generation has actually happened, by whoever ran it.
 *
 * `at` is stamped here when the caller does not supply one, which is the usual
 * case: `recordRun` is called on the line after the generation returns, so
 * "now" is the truth, and a required field every backend had to remember would
 * be a field some backend eventually got wrong.
 */
export type RunRecordInput = Omit<RunRecord, "at"> & { at?: number };

/**
 * Files the record and HANDS IT BACK, stamped.
 *
 * The return value is what makes per-message provenance possible without
 * reading the global slot. A caller that wants to keep the metrics of the
 * generation it just ran must not ask `getLastRun("foreground")` afterwards:
 * the slot is mutable and shared, so between the generation returning and the
 * message being written, a second foreground turn or a purpose the reader did
 * not think about can have replaced it. The record returned here belongs to
 * exactly one generation and is never mutated again.
 */
export function recordRun(run: RunRecordInput): RunRecord {
  const record: RunRecord = { ...run, at: run.at ?? Date.now() };
  // The mode failed its comparison with the CPU, and the user chose it all the same.
  if (record.computeLabel !== "CPU" && isUnchecked(run.backend, run.modelId)) record.computeLabel += `, ${t("compute.notChecked")}`;
  lastRunByPurpose.set(run.purpose, record);
  return record;
}

/**
 * The last run of one purpose, defaulting to the assistant turn.
 *
 * The default is the foreground turn because that is what a screen means by
 * "the last run" — and because defaulting to "whatever ran most recently" is
 * the behaviour this replaced.
 */
export function getLastRun(purpose: RunPurpose = "foreground"): RunRecord | null {
  return lastRunByPurpose.get(purpose) ?? null;
}

/**
 * Forgets every run.
 *
 * NOT called by app code — a claim this comment used to make ("used when a
 * model is unloaded or swapped") and which no caller has ever honoured. An
 * unload deliberately leaves the slots alone: "what ran most recently" stays
 * true after the session that ran it is gone, and Diagnostics names the model
 * in the record rather than assuming it is the loaded one. Per-message
 * provenance does not depend on this either, because a record travels by value
 * (see `recordRun`). Its only callers are the tests, which need a fresh
 * process's slots.
 */
export function clearLastRun(): void {
  lastRunByPurpose.clear();
}

/** A measured value, or the honest absence of one. */
export function reportedOr(value: number | undefined, unit = ""): string {
  if (value === undefined || value < 0 || !Number.isFinite(value)) {
    return "not reported";
  }
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return unit ? `${rounded} ${unit}` : String(rounded);
}
