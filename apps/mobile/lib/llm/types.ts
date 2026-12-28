export interface LlmOptions {
  contextSize?: number;
  gpuLayers?: number;
  threads?: number;
  useMlock?: boolean;
  // KV-cache quantization (e.g. "q8_0") — halves KV memory so longer contexts
  // fit, at a small quality cost. Undefined leaves the cache at f16.
  kvCacheType?: "f16" | "q8_0" | "q4_0";
  // Optional per-model chat template (Jinja). When a GGUF ships a wrong/missing
  // template, pass the correct one so tool-call JSON stays parseable.
  chatTemplate?: string;
  // WHICH runtime this model belongs to, when the caller knows.
  //
  // Present only for a caller that has a registry row — the Models screen
  // activating a model. Without it the engine does what it always did and
  // loads a GGUF on llama.cpp, which is right for every path that hands over a
  // bare path (validation, the dev benchmark, the legacy migration).
  backendModel?: import("./backends/types").BackendModelRef;
  /**
   * PIN the GenieX llama.cpp compute unit for this one load, instead of reading
   * the model's persisted preference.
   *
   * Only the GenieX llama.cpp lane varies its compute unit per load; QAIRT's is
   * pinned in Kotlin and llama.rn is the CPU. So this is read in that lane's
   * branch and nowhere else, and it is absent for every existing caller — the
   * Models screen and the startup restore both WANT the user's saved
   * preference, which stays the default.
   *
   * It exists for the fallback executor. A fallback target is an exact
   * (model, compute unit) pair the profile selected and the planner admitted;
   * loading it under whatever preference happens to be stored for that model
   * would execute a lane the fallback decision never evaluated, and then label
   * the run with the lane that was chosen. It does not WRITE the preference —
   * one load, nothing persisted.
   *
   * A conversation's thread routing override loads its saved target the same
   * way, for the same reason (`lib/llm/thread-target.ts`): the target is an
   * exact pair the user chose for that thread, not the row's global preference.
   */
  computeUnit?: import("../native/npu").GenieXComputeUnit;
}

export interface GenerateOptions {
  /**
   * What this generation is FOR. Required, and required on purpose: every
   * caller of `generate` files a diagnostics record, and a caller that does not
   * declare itself is exactly how a background pass came to overwrite the
   * user's turn. See [RunPurpose] in llm/run-record.
   */
  purpose: import("./run-record").RunPurpose;
  /**
   * Which conversation this generation belongs to, or null when none does.
   *
   * Only stateful backends read it, but it is declared here because only the
   * CALLER knows the answer. QAIRT keeps a real KV cache and renders just the
   * tail of the message array on any turn after its first, trusting the cache
   * to hold the rest — so a generation that belongs to a different conversation
   * (or to no conversation, like a background extraction) must say so, or it is
   * silently appended onto someone else's context.
   */
  conversationId?: string | null;
  /**
   * This pass's message array is NOT a continuation of what the loaded session
   * produced, so a stateful lane must re-render the whole array.
   *
   * Only the caller knows: the orchestrator's correction retry rewrites the
   * previous assistant output (capping a runaway one) before asking again, and
   * on a lane whose template renders only the tail that rewrite would never be
   * sent at all. llama.rn is handed the whole array every call, so it is a
   * no-op there — which is why the flag describes the ARRAY rather than naming
   * a backend.
   */
  renderFullHistory?: boolean;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  /** Fixes the draw. Absent: a new one each time. */
  seed?: number;
  stopSequences?: string[];
  // Repetition control. Without a penalty, low-temperature decoding on long
  // free-text answers can fall into an endless loop (the model repeats the same
  // phrase until it hits the token limit). >1.0 penalizes recently-seen tokens.
  penaltyRepeat?: number;
  penaltyLastN?: number;
  // When false, suppresses Qwen3-style chain-of-thought for this turn (faster).
  // Leave undefined to use the model's default (thinking on).
  enableThinking?: boolean;
  /**
   * The most tokens for thinking; null for no limit of the user's. An engine that can end the thinking
   * keeps a share of the room for the answer in both cases (./thinking-budget). The others ignore it.
   */
  thinkingLimit?: number | null;
  /**
   * The model maker's sampling may replace LODNARB's own, except for the values named here, which
   * the user chose (./maker-sampling). Absent: LODNARB's values stand.
   */
  makerSampling?: { except: readonly string[] };
}

export interface ModelInfo {
  loaded: boolean;
  path?: string;
}
