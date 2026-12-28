// The seam between "a model" and "the thing that runs it".
//
// LODNARB has one runtime today (llama.cpp via llama.rn) and will likely have a
// second (Qualcomm's NPU stack — see docs/ARCHITECTURE.md ADR-021). These are
// not variants of each other: they take different model FORMATS, compiled for
// different targets, with different portability. A .gguf runs anywhere; a QNN
// context binary is built for one SoC family and is useless on another phone.
//
// So the abstraction deliberately does NOT try to make them interchangeable.
// `supports()` is the whole point: each backend answers for itself whether it
// can run a given model on this device, and the registry picks the first that
// can. A model no accelerated backend claims falls back to llama.cpp, which is
// the one that can always run — that fallback is a requirement, not a nicety.

import type { ModelArtifact, ModelBackendId } from "../../models/types";
import type { BackendCleanupReceipt, LoadedSessionIdentity } from "../cleanup-receipt";

/** What a backend needs to know about a model to answer `supports()`. */
export interface BackendModelRef {
  /**
   * The registry row's id, for callers that have a row.
   *
   * Names the installed model in run records and scopes its saved GenieX
   * compute preference. Absent for a caller holding a bare path.
   */
  id?: string;
  /** Recorded installation provenance at load; diagnostics only. */
  installationKey?: string | null;
  filePath: string;
  artifact: ModelArtifact;
  // The runtime the REGISTRY ROW declares — written at install or import, and
  // a fact about the file rather than about this boot. Routing reads it first
  // and binds the model to that lane; see backends/routing.ts for why a
  // capability answer alone was not enough. Undefined for a caller that has a
  // path and nothing else, and for rows written before the column existed.
  backend?: ModelBackendId;
  // G22-M1: set on an alternate registration — the installed llama.cpp row
  // whose bytes this GenieX row loads by path. Routing never reads it; the
  // GenieX lane requires it (with no `runtimeModelName`) to load by path.
  sharedArtifactOf?: string | null;
  contextSize: number;
  displayName: string;
  // The SoC the artifact was compiled for ("SM8850"). Null for portable
  // formats like GGUF — and a Qualcomm artifact without one is refused, not
  // guessed at.
  targetSoc?: string | null;
  runtimeVersion?: string | null;
  chatTemplate?: string | null;
  // Where the tokenizer is, for bundles that don't keep it beside the weights.
  tokenizerPath?: string | null;
  // How the RUNTIME addresses this model, when it owns the files itself.
  // GenieX's model manager keys its cache by name ("ai-hub-models/Qwen3-4B-
  // Instruct-2507") and resolves the paths; handing it a path instead would
  // bypass the manifest that says which runtime the bundle is for. Null for
  // everything LODNARB stores itself, which is every GGUF.
  runtimeModelName?: string | null;
  /** Quantization, for the artifact label in diagnostics ("Q4_K_M", "w4a16"). */
  quant?: string | null;
  /**
   * The row recorded that the user imported this local Qualcomm bundle despite
   * a chipset mismatch and asked for it anyway — see NpuAdmission in
   * models/npu-compat. Undefined everywhere else, which is the strict reading.
   */
  chipsetOverride?: boolean;
}

export interface BackendGenerateOptions {
  /**
   * Forwarded from the call site by `llm-engine.generate` and written straight
   * into the run record. A backend must never derive this — the whole point is
   * that the runtime cannot tell a chat turn from a background pass, and the
   * one time something tried to tell them apart by their numbers, it was wrong.
   */
  purpose: import("../run-record").RunPurpose;
  /**
   * Which conversation this generation belongs to, or null when it belongs to
   * none (a benchmark, a probe).
   *
   * Carried because a stateful backend's KV can only be reused by the SAME
   * conversation. QAIRT's `apply_chat_template` renders only the messages after
   * the last assistant turn whenever the session is not on its first turn, on
   * the assumption that the KV already holds everything before that — and
   * nothing in the runtime checks the assumption. A backend that cannot tell
   * one conversation from the next will happily append chat B onto chat A's
   * cache and be wrong in a way no token count reveals.
   *
   * Declared by the caller for the same reason `purpose` is: the backend has no
   * honest way to infer it.
   */
  conversationId?: string | null;
  /**
   * This pass's message array is NOT a continuation of what the session
   * produced, so a stateful lane must render the whole array again.
   *
   * Declared by the caller because nothing downstream can tell. The one caller
   * today is the orchestrator's malformed-JSON correction retry, which replaces
   * a runaway assistant output with a capped copy of it: on llama.rn the whole
   * array is re-sent every call and the cap simply works, while on both GenieX
   * lanes the incremental template renders only the messages after the last
   * assistant one, so the capped copy is never sent and the model is still
   * attending to the full bad output resident in the KV
   * (`docs/BUGS.md` #47).
   *
   * Absent means "this array continues the session", which is the ordinary
   * case and the one the incremental path exists for.
   */
  requireFullRender?: boolean;
  /** The EFFECTIVE limit (the engine has already resolved it; see ../output-limit). */
  maxTokens?: number;
  /** Requested vs effective, recorded on the run as-is. Absent when no caller set a limit. */
  outputLimit?: import("../output-limit").OutputLimit;
  temperature?: number;
  /**
   * Repeat penalty, on llama.cpp's convention: 1.0 is off, above 1.0
   * discourages tokens the generation has already produced.
   *
   * Here because it is the ONE intra-generation loop control every lane in this
   * build can be asked for — `geniex_SamplerConfig.repetition_penalty` carries
   * it to both GenieX lanes and llama.rn's `penalty_repeat` to the third. It
   * was absent, and that absence was the whole of `docs/BUGS.md` #53: the
   * engine's own anti-loop default could only ever reach llama.rn.
   *
   * Absent means LODNARB sent nothing, and the runtime's own default stands.
   */
  penaltyRepeat?: number;
  /**
   * Present only when the user chose them. Which of them a lane can take is in
   * `SAMPLER_SUPPORT` (../sampling); a lane passes them through `requestedSampling`
   * and never sends or records one that its runtime has no argument for.
   */
  penaltyLastN?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  seed?: number;
  enableThinking?: boolean;
  /** See `GenerateOptions` in ../types. */
  thinkingLimit?: number | null;
  makerSampling?: { except: readonly string[] };
}

export interface BackendMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface BackendGenerateResult {
  /**
   * The canonical record THIS generation filed, handed back rather than left
   * for the caller to fetch.
   *
   * A caller that wants the metrics of the run it just performed cannot safely
   * read `getLastRun(purpose)` afterwards: that slot is global and mutable, and
   * by the time an assistant message is written a second turn (or a background
   * pass on another purpose the reader forgot about) may already own it. This
   * field is the same object `recordRun` stored, so per-message provenance is a
   * value passed up the stack and never a lookup that can race.
   *
   * Optional only so a backend that somehow produced no record says so by
   * omission instead of inventing one.
   */
  run?: import("../run-record").RunRecord;
  text: string;
  // Reasoning-filtered text where the runtime can separate it; empty otherwise.
  content: string;
  tokensPredicted: number;
  tokensPerSecond: number;
  // Prompt tokens the runtime actually evaluated, when it says. Undefined is
  // "not reported" and must be displayed as such, never as 0 — on the KV-reuse
  // screens a zero here reads as a perfect cache hit.
  tokensEvaluated?: number;
  // True when the turn ended because the user stopped it. A stopped turn still
  // returns the text produced so far, so callers need this to tell "finished"
  // from "interrupted" rather than inferring it from a short answer.
  stoppedByUser?: boolean;
}

export interface BackendDiagnostics {
  id: string;
  displayName: string;
  available: boolean;
  loaded: boolean;
  // Why an unavailable backend is unavailable, in words a diagnostics screen
  // can show. Null when it is available.
  unavailableReason: string | null;
  // Free-form, backend-specific facts (SoC, runtime version, loaded path).
  details: Record<string, string | number | boolean>;
}

export interface ModelBackend {
  readonly id: string;
  readonly displayName: string;

  /**
   * Whether this backend can run this model ON THIS DEVICE. Must be honest:
   * a backend that claims a model it cannot actually run turns a fallback into
   * a failure. Called before load(), and cheap.
   */
  supports(model: BackendModelRef): boolean;

  /**
   * A stable description of the configuration this backend would load `model`
   * with RIGHT NOW — everything that changes the session it creates but is not
   * part of the model's identity.
   *
   * It exists because "the same model is already loaded" is not the same
   * question as "the loaded session is the one a load would produce now", and
   * treating them as one is how a setting silently fails to take effect. The
   * GenieX llama.cpp lane made that concrete: its compute unit (`npu` pins
   * HTP0, `hybrid` lets llama.cpp schedule across HTP and CPU) is chosen per
   * load, so flipping it and re-activating the SAME model has to rebuild the
   * native session — and did not, because every short-circuit on the way
   * compared file paths.
   *
   * Optional, and absence means "nothing outside the model ref affects my
   * session". A backend that does not implement it keeps the plain same-model
   * no-op, which is what QAIRT (compute unit pinned in Kotlin) and llama.rn
   * want. Never used to decide WHICH backend runs a model — only whether the
   * session one already holds can be reused.
   */
  loadFingerprint?(model: BackendModelRef): string;

  load(model: BackendModelRef): Promise<void>;

  /**
   * The exact live session this backend holds, or null when it holds none.
   *
   * Carries the process-wide serial issued at load, which is what makes a
   * cleanup receipt matchable to the session it is about. Optional only so a
   * backend that has not been taught to issue one says so by omission rather
   * than by returning a session identity it made up; such a backend can never
   * produce an authoritative receipt, which is the correct consequence.
   */
  loadedSession?(): LoadedSessionIdentity | null;

  generate(
    messages: BackendMessage[],
    // Not optional: it carries `purpose`, and a backend with no purpose has
    // nothing honest to file its run under.
    options: BackendGenerateOptions,
    // Called per token when the caller is showing the reply as it arrives.
    // Optional on both sides: a backend that cannot stream simply ignores it,
    // and a caller that is not watching lets the backend skip the per-token
    // work entirely.
    onToken?: (token: string) => void,
  ): Promise<BackendGenerateResult>;
  /**
   * Releases the session and RETURNS WHAT THE RUNTIME SAID.
   *
   * `Promise<void>` was not a contract: a resolved void meant only that no
   * exception escaped, and nothing escaped here either — both GenieX lanes
   * cleared `loadedRef` in a `finally`, and `llm-engine.releaseAll()` wrapped
   * the call in `.catch(() => {})`. So a native teardown failure arrived at
   * the store as a clean slot. The receipt is the answer instead, and its
   * `released` field is derived from the native report rather than from the
   * absence of a throw — see lib/llm/cleanup-receipt.ts.
   *
   * Must not throw for a teardown failure: a rejection loses the steps, the
   * ownership answer and the identity of what was being released, which is
   * exactly what a caller needs in order to refuse the next load honestly. An
   * unload with nothing loaded returns a `nothing-loaded` receipt, which is
   * NOT a release — idempotent to call, never retroactive proof.
   */
  unload(): Promise<BackendCleanupReceipt>;

  /** Stops an in-flight generation, where the runtime supports it. */
  stop?(): void;

  /**
   * Drops retained conversation state without unloading, for backends that keep
   * any. Absent on stateless backends (llama.rn rebuilds its cache from the
   * prompt every call), so callers treat "not implemented" as "nothing to do".
   */
  resetSession?(): Promise<void>;

  getDiagnostics(): BackendDiagnostics;
}

/**
 * A guess at the artifact type from a file name, for IMPORT — where the user
 * hands us a path and nothing else. The registry's stored `artifact` column is
 * authoritative everywhere else; a `.bin` could be anything, which is why an
 * imported Qualcomm artifact still has to declare its target SoC before any
 * backend will touch it.
 */
export function guessArtifact(filePath: string): ModelArtifact | "unknown" {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".gguf")) return "gguf";
  if (lower.endsWith(".bin") || lower.endsWith(".serialized")) return "qairt_context";
  return "unknown";
}
