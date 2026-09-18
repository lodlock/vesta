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

export type RunBackendId = "llama_cpp" | "qualcomm_npu" | "geniex_llama_cpp";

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
  backend: RunBackendId;
  /** How the backend describes itself: "llama.cpp", "Qualcomm GenieX / QAIRT". */
  backendLabel: string;
  /** What executed it: "CPU", "Hexagon HTP / NPU". */
  computeLabel: string;
  modelName: string;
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
}

// One slot PER PURPOSE. A background run and a foreground turn are different
// facts about the device and neither is a newer version of the other, so they
// do not share storage and cannot evict each other.
const lastRunByPurpose = new Map<RunPurpose, RunRecord>();

/** Called by a backend once it has actually produced a generation. */
export function recordRun(run: RunRecord): void {
  lastRunByPurpose.set(run.purpose, run);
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

/** Forgets every run — used when a model is unloaded or swapped. */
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
