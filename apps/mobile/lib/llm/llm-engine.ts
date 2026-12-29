// LLM Engine — TypeScript adapter wrapping llama.rn into LODNARB's interface.
// Handles model lifecycle (load/unload) and completion with streaming support.

import { contextLabel } from "../context/wanted";
import { refineOutputLimit, resolveOutputLimit, type OutputLimit, type PromptMeasure } from "./output-limit";
import {
  initLlama,
  loadLlamaModelInfo,
  LlamaContext,
  type RNLlamaOAICompatibleMessage,
  type NativeCompletionResult,
  type TokenData,
} from "llama.rn";
import { prepareLlamaDevices } from "./llama-devices";
import type { LlmOptions, GenerateOptions, ModelInfo } from "./types";
import { npuBackend } from "./backends/npu-instance";
import { genieXLlamaCppBackend } from "./backends/geniex-llamacpp-instance";
import { bigMoeBackend } from "./backends/bigmoe-instance";
import { routeModel } from "./backends/routing";
import type { BackendModelRef, ModelBackend } from "./backends/types";
import type { ModelBackendId } from "../models/types";
import { recordRun } from "./run-record";
import { chosenControls, DEFAULT_PENALTY_LAST_N, DEFAULT_PENALTY_REPEAT, DEFAULT_TOP_P, requestedSampling } from "./sampling";
import { adapterAttemptFailure, backendAttemptFailure } from "./attempt-failure";
import {
  cancellableOwner,
  currentEngineOwner,
  type CancelAuthority,
  type EngineClaim,
  turnIsRunning,
} from "./engine-owner";
import {
  cleanupReceipt,
  issueSessionSerial,
  type BackendCleanupReceipt,
  type LoadedSessionIdentity,
} from "./cleanup-receipt";
import { markedLoad } from "./load-mark";
import { noteModelLoadPercent } from "./load-progress";
import {
  beginGenerationProgress,
  noteGenerationPhase,
  noteGenerationSynthetic,
  noteGenerationToken,
} from "./generation-progress";
import { refuseIfRuntimeBlocked } from "./runtime-block";
import { gpuLayerArgument, llamaComputeLabel, llamaMode, type LlamaCompute } from "../compute/llama-compute";
import { redactSecrets } from "../diagnostics/secret-redaction";
import {
  runSyntheticLaneStall,
  signalSyntheticLaneStop,
  takePrimedSyntheticLaneStall,
} from "./synthetic-lane-stall";

/**
 * Whose decision a cancellation was.
 *
 * `"user"` is a Stop gesture. `"recovery"` is LODNARB cancelling a generation in
 * order to RECOVER from it — the stall-recovery sequence, which must stop a
 * native call before it is allowed to tear a session down or start another
 * lane. Only the first is a cancellation of the run. See {@link stopGeneration}.
 */
export type StopCause = "user" | "recovery";

// ── The llama.rn lane's failure classification boundary ──────────────────
//
// The other two lanes have a backend object with its own `catch`, which is
// where they declare their failure class. llama.rn has none in this path —
// `initLlama` and `context.completion` are driven here, inline — so these two
// one-line wrappers ARE this lane's adapter boundary, and they exist so that
// "every lane declares its own failures" is true of all three rather than of
// two. `LlamaCppBackend.generate` forwards to `generate()` below, so it
// inherits the same classification without a second call site.

type InitLlama = typeof initLlama;

/** `initLlama`, with the lane's load failures classified. */
async function initLlamaClassified(
  params: Parameters<InitLlama>[0],
  onProgress?: (progress: number) => void,
): Promise<Awaited<ReturnType<InitLlama>>> {
  await prepareLlamaDevices();
  try {
    return await initLlama(params, (progress) => {
      noteModelLoadPercent(progress);
      onProgress?.(progress);
    });
  } catch (err) {
    throw backendAttemptFailure(err, { backend: "llama_cpp", operation: "load" });
  }
}

/** `context.completion`, with the lane's generation failures classified. */
async function completionClassified(
  ctx: LlamaContext,
  ...args: Parameters<LlamaContext["completion"]>
): Promise<NativeCompletionResult> {
  try {
    return await ctx.completion(...args);
  } catch (err) {
    if ((err as { engineEnded?: boolean })?.engineEnded) {
      throw adapterAttemptFailure(err, { backend: "llama_cpp", operation: "generate" },
        "resource-exhausted", "The Vulkan engine's process ended during the answer.");
    }
    throw backendAttemptFailure(err, { backend: "llama_cpp", operation: "generate" });
  }
}

export interface CompletionMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompletionResult {
  /**
   * The canonical run record for THIS generation, filed by the lane that ran
   * it and handed straight back.
   *
   * Callers that want to keep a turn's metrics — the per-message generation
   * metadata in chat — must read it here and never from `getLastRun()`. The
   * global slot is correct about "what ran most recently" and useless as
   * provenance: a second foreground turn, or a background pass, overwrites it
   * between the generation finishing and the message being persisted. This
   * field cannot be overwritten, because it is a value and not a lookup.
   *
   * Undefined only where no record was filed at all.
   */
  run?: import("./run-record").RunRecord;
  text: string;
  // llama.rn's reasoning- and tool-call-filtered text. Empty when the runtime
  // could not parse a reasoning format for this model, so treat it as a hint
  // and not a guarantee — assist mode sanitizes on top of it.
  content: string;
  reasoningContent: string;
  tokensPredicted: number;
  tokensEvaluated: number;
  timings: {
    promptMs: number;
    predictedMs: number;
    predictedPerSecond: number;
  };
  stoppedByLimit: boolean;
  // True when this completion ended because the user tapped Stop (vs. a natural
  // finish or token-limit). Lets callers avoid follow-up work after a stop.
  stoppedByUser: boolean;
}

const DEFAULT_OPTIONS: Required<
  Pick<LlmOptions, "contextSize" | "gpuLayers" | "threads" | "useMlock">
> = {
  contextSize: 4096,
  gpuLayers: 0,
  threads: 4,
  useMlock: false,
};

export { DEFAULT_PENALTY_LAST_N, DEFAULT_PENALTY_REPEAT };

const DEFAULT_GENERATE: Required<
  Pick<
    GenerateOptions,
    | "maxTokens"
    | "temperature"
    | "topP"
    | "stopSequences"
    | "penaltyRepeat"
    | "penaltyLastN"
  >
> = {
  maxTokens: 4096,
  temperature: 0.7,
  topP: DEFAULT_TOP_P,
  stopSequences: [],
  // Anti-loop defaults. 1.1 is the conventional llama.cpp repeat penalty; the
  // engine default is 1.0 (off), which lets greedy/low-temp decoding degenerate
  // into endless repetition on long chat answers.
  penaltyRepeat: DEFAULT_PENALTY_REPEAT,
  penaltyLastN: DEFAULT_PENALTY_LAST_N,
};

// --- Async mutex: serializes load/unload/generate to prevent races ---
let operationLock: Promise<void> = Promise.resolve();

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  let release: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  const prev = operationLock;
  operationLock = next;
  return prev.then(fn).finally(() => release!());
}

/** Runs an engine-level operation (such as crash recovery restore) under the engine mutex. */
export function runWithEngineLock<T>(fn: () => Promise<T>): Promise<T> {
  return withLock(fn);
}

/** Records a BigMoE session restored directly by recovery so `getContextSize()` and `getModelInfo()` match. */
export function noteRestoredBigMoeSession(modelPath: string, contextSize: number): void {
  currentModelPath = modelPath;
  currentContextSize = contextSize;
  currentKvCacheType = "n/a";
  kvStateDirty = false;
}

let context: LlamaContext | null = null;
let currentModelPath: string | null = null;
// The NPU session, when one is loaded. Mutually exclusive with `context` —
// loading either releases the other, because both are multi-gigabyte
// allocations and a phone that holds two of them holds neither for long.
let npuModel: import("./backends/types").BackendModelRef | null = null;
// The GenieX llama.cpp session (spike), when one is loaded. Kept in its OWN
// variable rather than folded into `npuModel`: the two share the native
// wrapper and its lifecycle, but not their claims. `isNpuSession()` means
// QAIRT, and a GGUF running across HTP and CPU must not turn it true.
let genieXLlamaModel: import("./backends/types").BackendModelRef | null = null;
// The llama.rn session's own identity and load cost.
//
// The other two lanes keep this inside their backend objects, which is where
// `recordRun` reads it from. llama.rn has no backend object in the generation
// path — `generate()` drives `context.completion` here, inline — so the same
// three facts (which model, what it cost to load, how many turns since) live
// beside the context they describe. Without them a CPU turn could be recorded
// only as "something on the CPU", which is how it came to not be recorded at
// all.
let llamaCppModel: import("./backends/types").BackendModelRef | null = null;
let llamaCppLoadMs: number | null = null;
let llamaCppTurnsSinceLoad = 0;
// The llama.rn session's cleanup identity, with its process-wide serial.
//
// The GenieX lanes keep theirs inside their backend objects, which is where
// their receipts are built. llama.rn has no backend object in this path -
// `initLlama` and `context.release()` are driven here - so its session
// identity lives beside the context it describes, for the same reason its run
// record fields do.
let llamaCppSession: LoadedSessionIdentity | null = null;
/** What the loaded context runs on, and the last known choice per entry for the next load. */
let llamaCppCompute: LlamaCompute = "cpu";
/** `context` is the Vulkan engine's (lib/vulkan/context.ts) and not llama.rn's. */
let llamaCppVulkan = false;
const llamaCppWanted = new Map<string, LlamaCompute>();
/** The choice of context the llama.rn session was loaded with. */
let llamaCppContext: string | null = null;

const contextStore = () => require("../context/store") as typeof import("../context/store");

/** The context for a load that starts now, with the memory of the model before it released. */
function contextFor(model: BackendModelRef): Promise<number> {
  const { freeMemory, fileBytes } = require("../context/device") as typeof import("../context/device");
  return contextStore().contextForLoad(model, { free: freeMemory, modelBytes: () => fileBytes([model.filePath]) });
}

/** Told by the screens when the choice changed, so that "already loaded" is not said wrongly. */
export function noteLlamaCompute(modelId: string | null, compute: LlamaCompute | null): void {
  if (modelId === null) llamaCppWanted.clear();
  else if (compute === null) llamaCppWanted.delete(modelId);
  else llamaCppWanted.set(modelId, compute);
}

export function loadedLlamaCompute(): LlamaCompute | null {
  return context !== null ? llamaCppCompute : null;
}

const computeChoice = () => require("../compute/current") as typeof import("../compute/current");
/**
 * The receipts from the most recent release, newest first, and nothing older.
 *
 * Capped and in-memory on purpose: this is read by Diagnostics to answer "what
 * was the last cleanup, and was it for the session that is gone?", not kept as
 * durable evidence. A receipt is about one process's session serials, and a
 * serial does not survive a restart - persisting one would invite a reader to
 * match it against a serial from a different process, which is precisely the
 * stale-receipt mistake the serial exists to prevent.
 */
let cleanupLedger: BackendCleanupReceipt[] = [];
const CLEANUP_LEDGER_LIMIT = 8;
let currentContextSize: number = DEFAULT_OPTIONS.contextSize;
// The Stop in force, and the turn it was aimed at.
//
// Set by stopGeneration(), read+cleared by the active generate(). Distinguishes a
// user-initiated Stop from a natural finish (the native layer exposes no such flag).
//
// It carries `turnId` because a bare boolean could not say WHOSE Stop it was,
// and three callers that each meant "cancel my own work" therefore cancelled
// whatever the engine happened to be running (`docs/BUGS.md` #43). A Stop that
// matches no owner sets nothing at all, so this is never a cancellation the
// next turn could read as its own.
//
// It carries `cause` because not every cancellation is the user's. The stall
// recovery sequence has to stop a generation in order to RECOVER from it — to
// prove the runtime is free before it tears a session down or loads another
// lane — and that cancellation used to be indistinguishable from a Stop: the
// executor's own cancel set this flag, its own run latch read it back through
// `stopRequestedBy`, and "Try next fallback" therefore cancelled, settled,
// released the session and then refused to start the next lane because the run
// now looked cancelled by its user (`docs/BUGS.md` #69). The distinction is
// recorded here rather than inferred from timing anywhere else.
let stopRequest: { turnId: string; at: number; cause: StopCause } | null = null;
// True once any completion has touched the KV cache since the last model load
// (or explicit clear). Restoring a session file over live conversation state
// would discard it and force a full history re-prefill on the next turn, so
// loadSessionFile only runs while this is false.
let kvStateDirty = false;
// KV cache tensor type of the loaded context ("f16" default, "q8_0" when the
// perf setting is on). Session files store KV cells in this type, so the
// session cache folds it into its key — a perf toggle must invalidate the
// file deterministically instead of failing the load at the llama.cpp layer.
let currentKvCacheType = "f16";

// Stats from the most recent completion, for the diagnostics screen. promptMs +
// promptTokens are the JS-visible proxy for prefill work: a warm KV append
// evaluates only the new tokens (small), a cold turn re-prefills the whole
// prompt (large). null until the first completion of this process.
export interface LastCompletionStats {
  promptMs: number;
  promptTokens: number; // tokens_evaluated — the prefill this turn
  /** tokens the runtime reused from the KV cache; null when it didn't say. */
  cachedTokens: number | null;
  predictedTokens: number;
  predictedPerSecond: number;
}
let lastCompletion: LastCompletionStats | null = null;

export function getLastCompletion(): LastCompletionStats | null {
  return lastCompletion;
}

// Rough token estimate (~3 chars/token is conservative for Italian/English
// BPE) plus per-message chat-template overhead. Used to decide whether
// context-window-sensitive background work (memory extraction, session-cache
// save) is safe to run — precision doesn't matter.
const TEMPLATE_TOKENS_PER_MESSAGE = 8;

/**
 * The prompt llama.rn will evaluate, in tokens: the chat template applied by the model itself,
 * then its tokenizer. Falls back to {@link estimatePromptTokens}, labelled as an estimate, when
 * either call fails — the output limit then errs small rather than not being bounded at all.
 */
async function measureLlamaPrompt(
  ctx: LlamaContext,
  messages: RNLlamaOAICompatibleMessage[],
  enableThinking: boolean | undefined,
): Promise<PromptMeasure> {
  try {
    const formatted = await ctx.getFormattedChat(
      messages,
      undefined,
      typeof enableThinking === "boolean" ? { enable_thinking: enableThinking } : undefined,
    );
    const prompt = typeof formatted === "string" ? formatted : formatted.prompt;
    const { tokens } = await ctx.tokenize(prompt);
    return { tokens: tokens.length, source: "tokenizer" };
  } catch {
    return {
      tokens: estimatePromptTokens(messages.map((m) => ({ role: m.role, content: String(m.content ?? "") })) as CompletionMessage[]),
      source: "estimate",
    };
  }
}

/**
 * Tokens of a text by the loaded model's own tokenizer, or null where that is not to be had cheaply:
 * no model, one without such a call, or an engine that is busy with a turn.
 */
export async function countTextTokens(text: string): Promise<number | null> {
  if (currentEngineOwner()) return null;
  try {
    if (bigMoeBackend.loadedModel()) return await bigMoeBackend.countText(text);
    return context ? (await context.tokenize(text)).tokens.length : null;
  } catch {
    return null;
  }
}

export function estimatePromptTokens(messages: CompletionMessage[]): number {
  return messages.reduce(
    (n, m) => n + Math.ceil(m.content.length / 3) + TEMPLATE_TOKENS_PER_MESSAGE,
    0,
  );
}

// The load configuration each GenieX session was actually built with, as its
// backend described it at the time. Kept beside the model ref because model
// identity alone does not determine a session — see ModelBackend.loadFingerprint.
let npuFingerprint: string | null = null;
let genieXLlamaFingerprint: string | null = null;

/**
 * The load configuration `backend` would use for `model`, or null when it has
 * none that varies.
 *
 * Goes through the `ModelBackend` interface rather than the concrete class so
 * `loadFingerprint` stays genuinely optional: a backend that declares none is
 * saying "my sessions are determined by the model alone", and null on both
 * sides of a comparison is the same-model no-op preserved.
 */
function fingerprintFor(
  backend: ModelBackend,
  model: BackendModelRef,
): string | null {
  return backend.loadFingerprint?.(model) ?? null;
}

/**
 * Whether the session already loaded is the one a load of `model` would produce
 * right now — same model AND same load configuration.
 *
 * The single definition of "nothing to do", shared by `loadModel()` and by the
 * Models screen's activate(). They each had their own before, both comparing
 * file paths and nothing else, and so both answered "already loaded" about a
 * session built with a different compute unit. A setting that silently fails to
 * apply is worse than one that is slow to: the user gets a number from the
 * hardware they did not select, labelled as the hardware they did.
 */
export function sessionMatches(model: BackendModelRef): boolean {
  // A session on the WRONG runtime never matches, whatever its path says.
  // The GenieX lane and llama.rn address the same bytes on disk, so a file-path
  // comparison alone called a CPU session a match for a Hexagon model and left
  // re-activation with nothing to do — the state that turned a one-off bad
  // restore into one that could not be corrected from the Models screen.
  if (loadedBackendId() !== null && loadedBackendId() !== routeModel(model).lane) {
    return false;
  }
  if (npuModel) {
    return (
      npuModel.filePath === model.filePath &&
      fingerprintFor(npuBackend, model) === npuFingerprint
    );
  }
  if (genieXLlamaModel) {
    return (
      genieXLlamaModel.filePath === model.filePath &&
      (genieXLlamaModel.id ?? null) === (model.id ?? null) &&
      fingerprintFor(genieXLlamaCppBackend, model) === genieXLlamaFingerprint
    );
  }
  const bigMoe = bigMoeBackend.loadedModel();
  if (bigMoe) {
    return bigMoe.id === model.id && bigMoe.filePath === model.filePath &&
      bigMoeBackend.loadFingerprint(model) === bigMoeBackend.loadedSession()?.loadFingerprint;
  }
  // Options that change the context are already folded into the path-keyed reload by its callers.
  // The processor is not. A choice not read yet is no reason to load again: `loadModel` reads it.
  return context !== null && currentModelPath === model.filePath && contextLabel(model) === llamaCppContext &&
    (llamaCppWanted.get(model.id ?? "") ?? llamaCppCompute) === llamaCppCompute;
}

export function getModelInfo(): ModelInfo {
  return {
    loaded: context !== null || genieXSession() !== null,
    path: currentModelPath ?? undefined,
  };
}

export function isLoaded(): boolean {
  return context !== null || genieXSession() !== null;
}

/**
 * Which runtime actually owns the live session, or null when nothing is loaded.
 *
 * Not "which runtime should own it" — that is `routeModel()`, and the whole
 * point of having both is that they can disagree. Diagnostics prints them side
 * by side, because "loaded: yes" under a model registered for Hexagon while
 * llama.rn holds the session is the exact shape of the bug this answers.
 */
export function loadedBackendId(): ModelBackendId | null {
  if (npuModel) return "qualcomm_npu";
  if (genieXLlamaModel) return "geniex_llama_cpp";
  if (bigMoeBackend.loadedModel()) return "bigmoe";
  return context !== null ? "llama_cpp" : null;
}

/**
 * The GenieX session that is loaded, with the backend that owns it.
 *
 * One native `LlmWrapper` serves both GenieX lanes, so at most one of these is
 * ever set — but they are tracked separately because they answer to different
 * backends and may claim different things about the hardware.
 */
function genieXSession(): {
  model: import("./backends/types").BackendModelRef;
  backend: import("./backends/types").ModelBackend;
} | null {
  if (npuModel) return { model: npuModel, backend: npuBackend };
  if (genieXLlamaModel) {
    return { model: genieXLlamaModel, backend: genieXLlamaCppBackend };
  }
  // Not a GenieX session, but driven through the same `ModelBackend` calls. Asked of the backend
  // and not remembered here: its process can end by itself, and then nothing is loaded.
  const bigMoe = bigMoeBackend.loadedModel();
  if (bigMoe) return { model: bigMoe, backend: bigMoeBackend };
  return null;
}

/**
 * Whether the loaded runtime can save and restore a prefix KV session.
 *
 * llama.cpp can; the Qualcomm path cannot — a QAIRT context binary has its KV
 * layout compiled in and GenieX exposes no state save/load at all. The session
 * cache asks this instead of discovering it as a thrown error per turn, which
 * would delete the cache files a llama.cpp model still wants.
 */
export function supportsKvSessionCache(): boolean {
  return context !== null;
}

/** True when the loaded model is running on the Qualcomm NPU. */
export function isNpuSession(): boolean {
  return npuModel !== null;
}

/**
 * What a reset request actually did, because "nothing happened" has three
 * different causes and they are not interchangeable.
 */
export type ConversationResetOutcome =
  /** Nothing is loaded. There is no conversation state to drop. */
  | { reset: false; reason: "nothing-loaded" }
  /**
   * A stateless lane: llama.rn rebuilds its cache from the prompt every time
   * and retains no conversation, so there is nothing to forget.
   */
  | { reset: false; reason: "stateless-lane"; backend: ModelBackendId }
  /**
   * A STATEFUL lane that declares no `resetSession`. This is a defect in that
   * backend, not a successful reset, and it is reported as one.
   */
  | { reset: false; reason: "unsupported-by-backend"; backend: ModelBackendId }
  | { reset: true; backend: ModelBackendId };

/**
 * Drop the loaded runtime's retained conversation state, keeping it loaded.
 *
 * Returns what it DID, and that return value is the fix for the bug this
 * function used to hide. The body was `await gx?.backend.resetSession?.()`:
 * two optional calls and a `Promise<void>`, so a stateful backend that simply
 * did not define `resetSession` made every caller's reset a silent success.
 * The GenieX llama.cpp lane was exactly that backend — it shares one native
 * `LlmWrapper` with QAIRT, and nothing ever rewound it. The memory-extraction
 * pass that `runSessionBoundary` deliberately runs BEFORE this call, relying on
 * it to erase the pass from the KV, therefore stayed in the session and kept
 * the model answering later ordinary messages in extraction JSON.
 *
 * `unsupported-by-backend` can now be logged by a caller rather than resolving
 * as if the work had been done.
 *
 * Takes the engine lock so it cannot land between a generation's prefill and
 * its decode — a reset mid-turn would leave the runtime decoding against a
 * cache it no longer has.
 */
export async function resetConversationSession(): Promise<ConversationResetOutcome> {
  return withLock(async () => {
    const gx = genieXSession();
    if (!gx) {
      // llama.rn holds a prefix cache, not a conversation: the prompt is sent
      // in full every turn and the cache is an optimization over its bytes, so
      // there is no retained history for a later turn to inherit.
      return context !== null
        ? ({ reset: false, reason: "stateless-lane", backend: "llama_cpp" } as const)
        : ({ reset: false, reason: "nothing-loaded" } as const);
    }
    // Not `gx.backend.id`, which the ModelBackend interface types as a plain
    // string: this is the engine's own answer to "which lane owns the live
    // session", and inside a non-null `genieXSession()` it is never null.
    const backend = (loadedBackendId() ?? "qualcomm_npu") as ModelBackendId;
    // Every request carries the whole conversation, so there is nothing to forget.
    if (backend === "bigmoe") return { reset: false, reason: "stateless-lane", backend } as const;
    if (!gx.backend.resetSession) {
      return { reset: false, reason: "unsupported-by-backend", backend } as const;
    }
    await gx.backend.resetSession();
    return { reset: true, backend } as const;
  });
}

// Context window (n_ctx) of the loaded model. Callers sizing optional
// background work (e.g. memory extraction) use this to avoid pushing past
// n_ctx, where ctx_shift would evict the cached prompt prefix.
export function getContextSize(): number {
  return currentContextSize;
}

export function loadModel(
  modelPath: string,
  options?: LlmOptions,
  onProgress?: (progress: number) => void,
): Promise<void> {
  // BEFORE the lock, deliberately. A load issued while an abandoned native
  // call still owns the mutex does not fail — it queues, behind a call nobody
  // can account for, and never comes back. See ./runtime-block.
  const refusal = refuseIfRuntimeBlocked<void>();
  if (refusal) return refusal;
  return withLock(async () => {
    const backendModel = options?.backendModel;
    // Which lane this model BELONGS to — its row's own `backend` where it has
    // one, the artifact-and-capability order where it does not. Asked once,
    // before anything is loaded, so that no branch below can be reached by a
    // model that a different lane has a claim on. See backends/routing.ts.
    const lane = backendModel ? routeModel(backendModel).lane : "llama_cpp";

    // A Qualcomm bundle goes to the QAIRT backend and nowhere else. The
    // decision comes from the registry row, not from the path or the file name
    // — a `.bin` could be anything, and guessing here is how a context binary
    // ends up being handed to llama.cpp.
    if (backendModel && lane === "qualcomm_npu") {
      const fingerprint = fingerprintFor(npuBackend, backendModel);
      // Same model AND same load configuration. QAIRT declares no fingerprint
      // (its compute unit is pinned in Kotlin), so both sides are null and this
      // stays the plain same-model no-op it has always been.
      if (
        npuModel &&
        npuModel.filePath === modelPath &&
        fingerprint === npuFingerprint
      ) {
        return;
      }
      await releaseForLoad("qualcomm_npu");
      // No fallback: if the NPU cannot take it, the caller hears why. Quietly
      // loading it on the CPU instead would make every later "NPU" label a lie.
      await markedLoad(backendModel, "npu", "npu", () => npuBackend.load(backendModel));
      npuModel = backendModel;
      npuFingerprint = fingerprint;
      currentModelPath = modelPath;
      currentContextSize = backendModel.contextSize;
      // The Qualcomm path has no llama.cpp KV cache to describe, and saying
      // "f16" about one that doesn't exist would be a made-up fact.
      currentKvCacheType = "n/a";
      kvStateDirty = false;
      return;
    }

    // A GGUF the GenieX model manager owns goes to the GenieX llama.cpp lane.
    //
    // This used to ask `genieXLlamaCppBackend.supports()` directly, and that
    // was the restore bug: `supports()` is false until the runtime probe has
    // finished, so on a cold start a GenieX-managed GGUF fell through to
    // llama.rn — which loaded the same file happily, on the CPU, under the
    // accelerated model's name. Routing now reads the row's declared runtime,
    // which does not move between boots, and a declared row that this lane
    // cannot load fails here with the lane's own words rather than landing
    // below. Every other GGUF still reaches llama.rn by falling through.
    if (backendModel && lane === "geniex_llama_cpp") {
      // Hydrate this exact row before comparing or building the session.
      // Load storage lazily; bare-path engine callers need no config database.
      //
      // `options.computeUnit` PINS the unit for this one load and skips the
      // read. Two callers pass it — the fallback executor (the exact unit the
      // fallback decision admitted) and a thread routing override's load
      // (`lib/llm/thread-target.ts`, the unit the conversation's saved target
      // names) — see LlmOptions.computeUnit. The
      // persisted preference is not read and not written, so the user's own
      // choice for this model is neither consulted for a lane they did not
      // pick nor overwritten by one.
      await contextStore().prepareContext(backendModel);
      let unit = options?.computeUnit ?? null;
      if (backendModel.id) {
        if (unit === null) {
          const { chosenGenieXUnit } = require("../models/geniex-compute") as
            typeof import("../models/geniex-compute");
          unit = await chosenGenieXUnit({ ...backendModel, id: backendModel.id });
        }
        genieXLlamaCppBackend.setModelComputeUnit(backendModel.id, unit);
      }
      const fingerprint = fingerprintFor(genieXLlamaCppBackend, backendModel);
      // The reason this is not a path comparison: the compute unit is chosen
      // per load, so the same file loaded as `npu` and as `hybrid` are two
      // different sessions on two different arrangements of hardware. Returning
      // early on the path alone left the old session in place and every later
      // label describing the new selection.
      //
      // The row id as well (G22-M1): an alternate registration and the row it
      // shares bytes with have the same path, and a session built for one row
      // is not the other row's session.
      if (
        genieXLlamaModel &&
        genieXLlamaModel.filePath === modelPath &&
        (genieXLlamaModel.id ?? null) === (backendModel.id ?? null) &&
        fingerprint === genieXLlamaFingerprint
      ) {
        return;
      }
      await releaseForLoad("geniex_llama_cpp");
      const sized = { ...backendModel, contextSize: await contextFor(backendModel) };
      const { genieXMode } = require("../compute/modes") as typeof import("../compute/modes");
      await markedLoad(sized, unit ?? "npu", genieXMode(unit ?? "npu"), () => genieXLlamaCppBackend.load(sized));
      genieXLlamaModel = sized;
      genieXLlamaFingerprint = fingerprint;
      currentModelPath = modelPath;
      currentContextSize = sized.contextSize;
      // GenieX exposes no KV state save/load from Kotlin at 0.4.0, so there is
      // no session cache on this path either — see supportsKvSessionCache.
      currentKvCacheType = "n/a";
      kvStateDirty = false;
      return;
    }

    if (backendModel && lane === "bigmoe") {
      if (backendModel.id && options?.computeUnit !== undefined) {
        const { withPinnedCompute } = require("../bigmoe/settings") as typeof import("../bigmoe/settings");
        await withPinnedCompute(backendModel.id, options.computeUnit, () => bigMoeBackend.prepare(backendModel));
      } else {
        await bigMoeBackend.prepare(backendModel);
      }
      if (sessionMatches(backendModel)) return;
      await releaseForLoad("bigmoe");
      // No fallback, as on the other declared lanes: the backend says what went wrong.
      await bigMoeBackend.load(backendModel);
      currentModelPath = modelPath;
      currentContextSize = bigMoeBackend.contextSize() ?? backendModel.contextSize;
      currentKvCacheType = "n/a";
      kvStateDirty = false;
      return;
    }

    // The saved choice of processor belongs to an entry. A pinned load (a fallback, or a
    // conversation's own model) names its own, and leaves the saved one as it is.
    const entry = backendModel?.id ? { ...backendModel, id: backendModel.id } : null;
    const pinned = options?.computeUnit;
    const compute = !entry || pinned === "cpu" || pinned === "npu" ? "cpu"
      : pinned ? await computeChoice().pinnedLlamaCompute(entry, pinned) : await computeChoice().currentLlamaCompute(entry);
    // After a pinned load, choosing the entry itself still means its own choice.
    if (entry) llamaCppWanted.set(entry.id, pinned ? await computeChoice().currentLlamaCompute(entry) : compute);
    if (backendModel) await contextStore().prepareContext(backendModel);
    const wantedContext = backendModel ? contextLabel(backendModel) : null;
    if (context && currentModelPath === modelPath && llamaCppCompute === compute &&
        (wantedContext === null || wantedContext === llamaCppContext)) return; // already loaded

    // Release whatever was loaded — including an NPU session, which a GGUF
    // load must not leave sitting in memory beside it.
    await releaseForLoad("llama_cpp");

    const opts = { ...DEFAULT_OPTIONS, ...options };
    if (backendModel) opts.contextSize = await contextFor(backendModel);
    llamaCppContext = wantedContext;
    currentContextSize = opts.contextSize;
    const loadStartedAt = Date.now();
    // Wrapped so the llama.rn lane declares its own failure class, like the
    // other two. llama.rn is JSI, not a React Native module: `createPromiseTask`
    // in `cpp/jsi/JSIUtils.cpp` rejects with a BARE STRING built from
    // `e.what()`, so there is no code to read and the classification rests on
    // exact equality against that runtime's own literals. See
    // ./backend-failure-classification.
    const open = async (on: LlamaCompute, device: string | null): Promise<LlamaContext> => {
      const { isVulkanDevice } = require("../vulkan/device") as typeof import("../vulkan/device");
      llamaCppVulkan = isVulkanDevice(device);
      if (isVulkanDevice(device)) {
        const { openVulkan } = require("../vulkan/context") as typeof import("../vulkan/context");
        // It has every call this file makes on a context, and not the others of llama.rn.
        context = (await openVulkan({
          model: modelPath, device, contextSize: opts.contextSize, gpuLayers: gpuLayerArgument(on), threads: opts.threads,
          ...(options?.chatTemplate ? { chatTemplate: options.chatTemplate } : {}),
        })) as unknown as LlamaContext;
      } else context = await initLlamaClassified(
        {
          model: modelPath,
          n_ctx: opts.contextSize,
          n_gpu_layers: device === null ? opts.gpuLayers : gpuLayerArgument(on),
          ...(device === null ? {} : { devices: [device] }),
          n_threads: opts.threads,
          use_mlock: opts.useMlock,
          // Roll the oldest tokens out of the KV cache instead of hard-failing
          // when a long chat exceeds n_ctx (LLM-6).
          ctx_shift: true,
          // Quantize the KV cache when requested (halves KV RAM). V-cache quant
          // needs flash attention, so enable it alongside. The GPU has no code for
          // either, so the CPU would take that work back; there it stays at f16.
          ...(options?.kvCacheType && device === null
            ? {
                cache_type_k: options.kvCacheType,
                cache_type_v: options.kvCacheType,
                flash_attn_type: "on" as const,
              }
            : {}),
          // Only override the embedded template when one is explicitly provided.
          ...(options?.chatTemplate ? { chat_template: options.chatTemplate } : {}),
        },
        onProgress,
      );
      currentModelPath = modelPath;
      // What this session is, for the run record every generation on it files.
      // `backendModel` is absent only for callers that have a path and nothing
      // else (the legacy migration, the dev prefill benchmark), so the filename
      // is the fallback — a name taken from the file is still a fact about the
      // file, unlike a display name guessed from it.
      llamaCppModel = backendModel ?? null;
      llamaCppTurnsSinceLoad = 0;
      llamaCppCompute = on;
      llamaCppSession = {
        serial: issueSessionSerial(),
        backend: "llama_cpp",
        modelId: backendModel?.id ?? null,
        installationKey: backendModel?.installationKey ?? null,
        filePath: modelPath,
        computeUnit: on === "cpu" ? "cpu" : on === "gpu" ? "gpu" : "hybrid",
        // Null on the CPU: context-changing options are already folded into the
        // path-keyed reload by its callers.
        loadFingerprint: on === "cpu" ? null : `compute=${on}`,
        loadedAt: Date.now(),
      };
      return context;
    };
    const start = async () => {
      if (compute === "cpu" || !entry) {
        await open("cpu", null);
        return;
      }
      const { startOnGpu, GpuStartError } = require("../compute/start-llama") as typeof import("../compute/start-llama");
      const { withLlamaLog } = require("../compute/llama-log") as typeof import("../compute/llama-log");
      try {
        await startOnGpu(compute, {
          ...computeChoice().devicePorts(entry),
          open: async (on, device) => {
            const { result, log } = await withLlamaLog(() => open(on, device));
            return { context: result, log: (result as { log?: string[] }).log ?? log };
          },
          close: () => releaseForLoad("llama_cpp"),
        });
      } catch (err) {
        // Whatever is still open is not what was asked for.
        await releaseForLoad("llama_cpp");
        const reason = err instanceof GpuStartError ? err.message : redactSecrets(err instanceof Error ? err.message : String(err));
        // In a turn the list of fallbacks goes on, or the turn says what failed.
        if (pinned || turnIsRunning()) {
          throw adapterAttemptFailure(new Error(reason), { backend: "llama_cpp", operation: "load" },
            "compute-unavailable", "A GPU mode did not start; see docs/COMPUTE-MODES.md.");
        }
        await computeChoice().askAfterFailure(entry, compute, reason).catch(() => undefined);
        // The question to the user is open. No other model or processor may start behind it.
        throw adapterAttemptFailure(new Error(reason), { backend: "llama_cpp", operation: "load" },
          "policy-guard-refused", "A GPU mode did not start; see docs/COMPUTE-MODES.md.");
      }
    };
    if (entry) await markedLoad(entry, compute, llamaMode(compute), start);
    else await start();
    llamaCppLoadMs = Date.now() - loadStartedAt;
    // A prefix saved on one processor is not read back on another.
    currentKvCacheType = compute === "cpu" ? options?.kvCacheType ?? "f16" : `f16+${compute}`;
    kvStateDirty = false;
  });
}

// Synchronous on purpose: the session cache computes its key inside the
// persist fast path, which must not await before reaching the engine lock.
export function getKvCacheType(): string {
  return currentKvCacheType;
}

// Cheap pre-load validation: reads GGUF header/metadata without a full context
// init. Returns ok:false for renamed/truncated/non-GGUF files so callers can
// reject before committing disk + load time.
export async function validateGguf(
  modelPath: string,
): Promise<{ ok: boolean; info?: Record<string, unknown>; error?: string }> {
  try {
    const info = (await loadLlamaModelInfo(modelPath)) as Record<string, unknown>;
    if (!info || Object.keys(info).length === 0) {
      return { ok: false, error: "Not a valid GGUF file." };
    }
    return { ok: true, info };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * What a release actually achieved, per lane that was holding something.
 *
 * `released` is the conjunction of every receipt AND the engine's own answer
 * afterwards, because those are two different questions: a lane can report a
 * clean teardown while another lane still holds a session, and a load must not
 * proceed on either count.
 */
export interface EngineCleanupResult {
  receipts: readonly BackendCleanupReceipt[];
  /** Every lane that held something reported an authoritative release. */
  released: boolean;
  /** What the engine reports loaded AFTER the attempt. Null is the clean case. */
  live: LoadedSessionIdentity | null;
}

export function unloadModel(): Promise<EngineCleanupResult> {
  // Refused for the same reason a load is, and it is the harder half to argue:
  // a release is exactly what somebody in this state wants. It cannot be
  // given. `releaseAll` runs under the lock, so an unload issued now queues
  // behind the abandoned call and the user is left watching a teardown that
  // will never report. Refusing says what is true — nothing in this process
  // can release that runtime — and keeps restart as the escape hatch rather
  // than hiding it behind a spinner.
  const refusal = refuseIfRuntimeBlocked<EngineCleanupResult>();
  if (refusal) return refusal;
  return withLock(releaseAll);
}

/**
 * The receipts from the most recent release, newest first.
 *
 * Read-only; a reader of this never causes a release. Empty before the first
 * one in this process - which is not the same as a clean start, and the
 * cleanup authorization treats a missing receipt as a refusal for exactly that
 * reason.
 */
export function lastCleanupReceipts(): readonly BackendCleanupReceipt[] {
  return cleanupLedger;
}

/**
 * The exact session the engine is holding, with its serial, or null.
 *
 * The identity half of `isLoaded()`. `isLoaded()` answers whether anything is
 * loaded; this answers WHICH session, which is what a receipt has to be
 * matched against. Both are read from the same lane state, so they cannot
 * disagree.
 */
export function loadedSession(): LoadedSessionIdentity | null {
  if (npuModel) return npuBackend.loadedSession?.() ?? null;
  if (genieXLlamaModel) return genieXLlamaCppBackend.loadedSession?.() ?? null;
  if (bigMoeBackend.loadedModel()) return bigMoeBackend.loadedSession();
  return context !== null ? llamaCppSession : null;
}

/**
 * Releases whichever runtime is holding memory, and returns the receipts.
 * Always called under the lock.
 *
 * Both branches run: the two are meant to be mutually exclusive, and if a
 * previous failure ever left both set, "release the one I think is loaded"
 * would strand gigabytes.
 *
 * What changed is what happens to a failure. The GenieX branches were
 * `.catch(() => {})`, so a native teardown error was discarded here even
 * before the backends cleared their own `loadedRef` over it; between the two,
 * a wrapper that never let go reached the store as a clean slot. Now each lane
 * returns a receipt, this clears its own markers ONLY for a lane that was
 * authoritatively released, and the result says what is still live.
 */
async function releaseAll(): Promise<EngineCleanupResult> {
  const receipts: BackendCleanupReceipt[] = [];
  if (context) {
    const requestedAt = Date.now();
    const session = llamaCppSession;
    let errorMessage: string | null = null;
    try {
      await context.release();
      context = null;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    const ok = errorMessage === null;
    if (ok) {
      llamaCppModel = null;
      llamaCppLoadMs = null;
      llamaCppTurnsSinceLoad = 0;
      llamaCppSession = null;
      currentModelPath = null;
    }
    receipts.push(
      cleanupReceipt({
        backend: "llama_cpp",
        session,
        requestedAt,
        completedAt: Date.now(),
        jsStateCleared: ok,
        native: {
          attempted: true,
          // llama.rn exposes no ownership query to ask after the fact, so the
          // resolution of its own `release()` is the whole of the evidence -
          // labelled for what it is rather than borrowed from the stronger
          // lane. See CleanupProof.
          proof: ok ? "runtime-release" : "none",
          ownershipEmpty: ok ? true : null,
          steps: [{ step: "llama.rn:LlamaContext.release", ok, detail: errorMessage }],
          errorCode: ok ? null : "LLAMA_RN_RELEASE_FAILED",
          errorMessage,
          details: {},
        },
        details: { lane: "llama_cpp" },
      }),
    );
  }
  if (npuModel) {
    const receipt = await npuBackend.unload();
    receipts.push(receipt);
    if (receipt.released) {
      npuModel = null;
      // A released session has no configuration. Leaving the fingerprint behind
      // would let the next load match against a session that is gone - and
      // clearing it after a FAILED release would do the opposite, hiding a live
      // session from `sessionMatches`, so each is cleared with its own lane.
      npuFingerprint = null;
      currentModelPath = null;
    }
  }
  if (genieXLlamaModel) {
    const receipt = await genieXLlamaCppBackend.unload();
    receipts.push(receipt);
    if (receipt.released) {
      genieXLlamaModel = null;
      genieXLlamaFingerprint = null;
      currentModelPath = null;
    }
  }
  if (bigMoeBackend.loadedModel()) {
    const receipt = await bigMoeBackend.unload();
    receipts.push(receipt);
    if (receipt.released) currentModelPath = null;
  }
  cleanupLedger = [...receipts, ...cleanupLedger].slice(0, CLEANUP_LEDGER_LIMIT);
  const live = loadedSession();
  return {
    receipts,
    // Vacuously true when nothing was loaded, which is correct HERE and is not
    // a release claim: `releaseAll` with an empty engine achieved everything it
    // was asked to. The receipt-level `nothing-loaded` is what refuses to stand
    // in for an earlier failed teardown, and that judgement belongs to
    // `cleanupAuthorization`, which is given a session to match against.
    released: receipts.every((r) => r.released) && live === null,
    live,
  };
}

/**
 * Release whatever is loaded, and REFUSE the load if it was not let go.
 *
 * `loadModel` used to call `releaseAll()` and discard the
 * `EngineCleanupResult` it had just asked for (`docs/BUGS.md` #48). The two
 * GenieX lanes are covered one layer down — `LodnarbNpuModule.releaseLlmOrReject`
 * will not create a session while the previous one still reports ownership —
 * but llama.rn has no such guard: a `LlamaContext.release()` that rejects
 * leaves `context` non-null, and the next statement overwrote it with a fresh
 * context, orphaning the old one AND the only record of its serial. Nothing
 * could ever match a receipt to it afterwards, and llama.rn's own
 * "Context limit reached" is classified here as a leak LODNARB caused — so this
 * was a path that produced one.
 *
 * The refusal is the lane's own words and `operation: "load"`, because that is
 * the operation the caller asked for and did not get. It is an adapter refusal
 * rather than a native failure: the native release may well have succeeded and
 * simply failed to prove it, and building a second multi-gigabyte session over
 * a teardown nobody can describe is the rule being enforced, not a runtime
 * error being reported.
 */
async function releaseForLoad(lane: ModelBackendId): Promise<void> {
  const result = await releaseAll();
  if (result.released) return;
  const live = result.live;
  const unreleased = result.receipts.filter((r) => !r.released).map((r) => r.backend);
  throw adapterAttemptFailure(
    new Error(
      "The previous model session was not confirmed released, so a new one was not " +
        `built over it${
          unreleased.length > 0 ? ` (${unreleased.join(", ")} did not release)` : ""
        }${live ? `; the engine still reports a ${live.backend} session` : ""}. ` +
        "Unload must succeed first.",
    ),
    { backend: lane, operation: "load" },
    "policy-guard-refused",
    "loadModel refuses to allocate a session over a teardown that was not " +
      "authoritatively confirmed; see docs/BUGS.md #48.",
  );
}

/**
 * Why llama.cpp stopped, in its own terms — or nothing.
 *
 * The three flags are mutually exclusive in practice and each is a fact the
 * runtime reported. When none is set the generation ended for a reason it did
 * not name, and the record says nothing rather than guessing "eos".
 */
function llamaCppStopReason(
  result: NativeCompletionResult,
): string | undefined {
  if (result.stopped_limit > 0) return "max_tokens";
  if (result.stopped_word) return `stop_word (${result.stopping_word})`;
  if (result.stopped_eos) return "eos";
  return undefined;
}

export function generate(
  messages: CompletionMessage[],
  // Required because `GenerateOptions.purpose` is: the engine is the one choke
  // point every generation passes through, so it is where the question "who is
  // asking?" is cheapest to make unskippable.
  options: GenerateOptions,
  onToken?: (token: string) => void,
): Promise<CompletionResult> {
  // Before the lock AND before the cursor is opened: a generation that is
  // refused outright never entered the engine, so it must not appear in the
  // progress cursor as a call that is waiting for one. This is the deflection
  // that stops a later send queueing forever behind a cancellation that never
  // settled — the `lock-wait` strand. See ./runtime-block.
  const refusal = refuseIfRuntimeBlocked<CompletionResult>();
  if (refusal) return refusal;
  // Opened BEFORE the lock is requested, so the queue is one of the waits a
  // reader can see. This is the only writer of the generation cursor; see
  // ./generation-progress for why a per-lane writer would be a second answer
  // to a question about one shared engine.
  const progress = beginGenerationProgress(options.purpose);
  // The stall test seam's prime, taken in the same synchronous step the
  // injection decorator set it in, so it can only be THIS call's. Null for
  // every ordinary generation. See ./synthetic-lane-stall.
  const synthetic = takePrimedSyntheticLaneStall();
  // Wrapped once, here, so both lanes below count tokens the same way and the
  // `!!onToken` the GenieX branch uses to decide `streamTokens` keeps its
  // meaning. A counter must never be able to fail the generation it is
  // counting, so the caller's observer is called after the cheap increment and
  // nothing in between can throw.
  const observed = onToken
    ? (token: string) => {
        noteGenerationToken(progress, token);
        onToken(token);
      }
    : undefined;
  return withLock(async () => {
    // Fresh turn: clear any stale stop request so it can't leak across turns.
    stopRequest = null;
    // The lock is held and a lane is about to be asked: from here the wait
    // belongs to the runtime, not to another engine operation.
    noteGenerationPhase(progress, "lane-dispatch", loadedBackendId());

    // The synthetic zero-output call stands in for the lane's own `generate`
    // and for nothing else: the lock is held, the cursor sits at
    // `lane-dispatch`, no token is ever forwarded, and only a Stop this engine
    // accepts below can settle it.
    if (synthetic) {
      noteGenerationSynthetic(progress, synthetic.case);
      return runSyntheticLaneStall(synthetic);
    }

    // The caller's output limit, resolved under the lock against the LOADED model. This is the
    // first, coarse resolution (the engine's context size, no prompt measured); each lane below
    // refines it against its own capacity and THIS prompt before sending it. See ./output-limit;
    // absent when the caller set none (each lane's own default then applies).
    let outputLimit: OutputLimit | undefined =
      options.maxTokens !== undefined ? resolveOutputLimit(options.maxTokens, currentContextSize) : undefined;

    const gx = genieXSession();
    if (gx) {
      const result = await gx.backend.generate(
        messages,
        {
          purpose: options.purpose,
          // Undefined and null mean different things here: undefined is a
          // caller that never said, null is a caller declaring this belongs to
          // no conversation. Both are passed through unchanged so the backend
          // can tell them apart.
          conversationId: options.conversationId,
          // Forwarded only when the caller said so, so "this array continues
          // the session" stays the default and the flag is never a boolean the
          // engine invented. llama.rn below ignores it because it is handed the
          // whole array on every call — the flag is about the ARRAY, not about
          // a lane.
          ...(options.renderFullHistory === true ? { requireFullRender: true } : {}),
          maxTokens: outputLimit?.effective,
          ...(outputLimit ? { outputLimit } : {}),
          temperature: options.temperature,
          // The one anti-loop control both GenieX lanes can actually carry,
          // defaulted HERE so a caller that says nothing still gets it — which
          // is what `docs/BUGS.md` #53 was: the value existed, and reached
          // llama.rn only. Only this field is defaulted on this branch; see
          // DEFAULT_PENALTY_REPEAT for why the rest of the bag is not.
          penaltyRepeat: options.penaltyRepeat ?? DEFAULT_PENALTY_REPEAT,
          // Present only when the user chose them. Each lane sends what its row in
          // SAMPLER_SUPPORT allows and leaves the rest out of the request and the record.
          ...chosenControls(options),
          // Both booleans travel; only `undefined` is dropped, so "the
          // user asked for thinking ON" is a thing the lane can be told
          // rather than a silence that happens to mean the same today.
          ...(typeof options.enableThinking === "boolean"
            ? { enableThinking: options.enableThinking }
            : {}),
          ...(options.thinkingLimit === undefined ? {} : { thinkingLimit: options.thinkingLimit }),
          ...(options.makerSampling ? { makerSampling: options.makerSampling } : {}),
        },
        observed,
      );
      // The runtime's own numbers, mapped onto the shape callers already read.
      // Nothing is invented: GenieX reports decode speed and token counts but
      // no separate prompt-eval wall time in this shape, so promptMs stays 0
      // and the diagnostics screen reads TTFT from the run record instead.
      lastCompletion = {
        // GenieX reports TTFT and prefill SPEED but no prompt-eval wall time in
        // this shape, so promptMs stays 0 and the diagnostics screen reads TTFT
        // from the run record instead of deriving a number nobody measured.
        promptMs: 0,
        promptTokens: result.tokensEvaluated ?? 0,
        // There is no KV prefix cache on this path at all — see
        // supportsKvSessionCache. Null says "not applicable", which is what a
        // reader needs; 0 would read as "reused nothing", a different claim.
        cachedTokens: null,
        predictedTokens: result.tokensPredicted,
        predictedPerSecond: result.tokensPerSecond,
      };
      return {
        // The backend's own record for this generation, forwarded unchanged.
        run: result.run,
        text: result.text,
        // GenieX's chat template suppresses reasoning at generation rather than
        // separating it afterwards, so there is no second filtered string to
        // hand back and `content` is the same text.
        content: result.content,
        reasoningContent: "",
        tokensPredicted: result.tokensPredicted,
        tokensEvaluated: result.tokensEvaluated ?? 0,
        timings: {
          promptMs: 0,
          predictedMs: 0,
          predictedPerSecond: result.tokensPerSecond,
        },
        stoppedByLimit: false,
        stoppedByUser: result.stoppedByUser === true || stopRequest !== null,
      };
    }

    if (!context) {
      // LODNARB's own guard, before any runtime: no session exists, so there is
      // no native evidence and the class is stated. It is eligible, and that
      // costs nothing — a run with no loaded session has nothing for a cleanup
      // receipt to attest to, which is where the executor stops it.
      throw adapterAttemptFailure(
        new Error("No model loaded"),
        { backend: "llama_cpp", operation: "generate" },
        "backend-unavailable",
        "The engine holds no llama.rn context, so this lane cannot generate.",
      );
    }

    const generateStartedAt = Date.now();
    const llamaMessages: RNLlamaOAICompatibleMessage[] = messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    // n_ctx minus THIS prompt, counted by the model's own tokenizer through its chat template.
    // This lane runs with ctx_shift, so a limit past the remaining room would not stop at the
    // edge — it would evict the prompt prefix to keep decoding. Estimated only if the count fails.
    if (outputLimit) {
      outputLimit = refineOutputLimit(outputLimit, currentContextSize, await measureLlamaPrompt(context, llamaMessages, options.enableThinking));
    }
    const opts = {
      ...DEFAULT_GENERATE,
      ...options,
      ...(outputLimit ? { maxTokens: outputLimit.effective } : {}),
    };
    kvStateDirty = true;

    const result: NativeCompletionResult = await completionClassified(
      context,
      {
        messages: llamaMessages,
        n_predict: opts.maxTokens,
        temperature: opts.temperature,
        top_p: opts.topP,
        // Named only when set, so that llama.rn's own defaults stand otherwise.
        ...(opts.topK === undefined ? {} : { top_k: opts.topK }),
        ...(opts.minP === undefined ? {} : { min_p: opts.minP }),
        ...(opts.seed === undefined ? {} : { seed: opts.seed }),
        penalty_repeat: opts.penaltyRepeat,
        penalty_last_n: opts.penaltyLastN,
        stop: opts.stopSequences.length > 0 ? opts.stopSequences : undefined,
        // Pass through only when explicitly set, so the model's default stands
        // otherwise. llama.rn's own default for an unset value is `true`, which
        // is why "unset" and "on" behave alike today and are still kept apart:
        // a template whose default is off would make them differ, and the value
        // LODNARB sends should be the value the user chose.
        ...(typeof options.enableThinking === "boolean"
          ? { enable_thinking: options.enableThinking }
          : {}),
      },
      observed
        ? (data: TokenData) => {
            if (data.token) observed(data.token);
          }
        : undefined,
    );

    // Use raw `text` so <think> blocks are preserved for UI rendering.
    // The orchestrator / response-parser strips them when needed for tool parsing.
    const text = result.text;

    lastCompletion = {
      promptMs: result.timings.prompt_ms,
      promptTokens: result.tokens_evaluated,
      // Tokens the runtime got to reuse from the KV cache. The pair
      // (evaluated, cached) is what distinguishes a warm append from a cold
      // re-prefill of a prefix that changed underneath us.
      cachedTokens: result.timings.cache_n ?? null,
      predictedTokens: result.tokens_predicted,
      predictedPerSecond: result.timings.predicted_per_second,
    };

    // The canonical record, filed here for the same reason the other two lanes
    // file theirs inside their backends: this is the point of execution, and
    // the only place that can honestly say the CPU produced these tokens.
    //
    // It was missing, and that was the bug. `lastCompletion` above is engine
    // state — one slot, no purpose, no backend — so a CPU turn updated it and
    // nothing else, while `getLastRun("foreground")` still held whichever
    // QAIRT or GenieX turn had run before the user switched models. The
    // diagnostics screen then showed a stale Gemma/QAIRT turn under "last
    // foreground turn" above live Qwen/CPU numbers further down. Every lane
    // now writes the same record, so the newest foreground generation wins on
    // chronology alone.
    const coldLoad = llamaCppTurnsSinceLoad === 0;
    llamaCppTurnsSinceLoad++;
    const run = recordRun({
      purpose: options.purpose,
      backend: "llama_cpp",
      backendLabel: llamaCppVulkan ? "llama.cpp (Vulkan)" : "llama.cpp",
      computeLabel: llamaComputeLabel(llamaCppCompute),
      modelName:
        llamaCppModel?.displayName ??
        currentModelPath?.split("/").pop() ??
        "",
      // Only when a registry row routed this load; a bare path has no id.
      modelId: llamaCppModel?.id,
      artifactLabel: llamaCppModel?.quant
        ? `GGUF ${llamaCppModel.quant}`
        : "GGUF",
      // The load cost belongs to the FIRST turn after a load; a warm turn
      // reused the session and must not re-report it.
      coldLoadMs: coldLoad ? (llamaCppLoadMs ?? undefined) : undefined,
      reusedSession: !coldLoad,
      promptTokens: result.tokens_evaluated,
      prefillMs: result.timings.prompt_ms,
      cachedPromptTokens: result.timings.cache_n ?? undefined,
      // llama.cpp measures prefill speed itself; TTFT as such it does not
      // report, so that stays absent rather than being approximated from the
      // prompt time.
      prefillTokensPerSecond: result.timings.prompt_per_second,
      generatedTokens: result.tokens_predicted,
      generatedChars: text.length,
      decodeTokensPerSecond: result.timings.predicted_per_second,
      totalMs: Date.now() - generateStartedAt,
      stopReason: llamaCppStopReason(result),
      ...(outputLimit ? { outputLimit } : {}),
      contextSize: currentContextSize,
      // Every value `completionClassified` was given above, after the
      // defaults were folded in — the only lane that can report a penalty
      // WINDOW, because it is the only one with an argument for one.
      requestedSampling: requestedSampling("llama_cpp", {
        temperature: opts.temperature,
        topP: opts.topP,
        topK: opts.topK,
        minP: opts.minP,
        seed: opts.seed,
        penaltyRepeat: opts.penaltyRepeat,
        penaltyLastN: opts.penaltyLastN,
        stopSequences: opts.stopSequences,
      }),
      // llama.rn is handed the whole message array and never drops turns here;
      // the sliding history window upstream is a different thing, and claiming
      // it as trimming would make every long chat look truncated.
      // The Vulkan engine refuses what does not fit, so its context drops the oldest and says so.
      historyTrimmed: (result as { historyTrimmed?: boolean }).historyTrimmed === true,
    });

    return {
      run,
      text,
      content: result.content ?? "",
      reasoningContent: result.reasoning_content ?? "",
      tokensPredicted: result.tokens_predicted,
      tokensEvaluated: result.tokens_evaluated,
      timings: {
        promptMs: result.timings.prompt_ms,
        predictedMs: result.timings.predicted_ms,
        predictedPerSecond: result.timings.predicted_per_second,
      },
      stoppedByLimit: result.stopped_limit > 0,
      stoppedByUser: stopRequest !== null,
    };
    // Resolved or rejected, the lane has answered. A generation that never
    // reaches this leaves the cursor on the phase it stopped at, which is the
    // fact a stranded turn used to have no way to state.
  }).finally(() => {
    noteGenerationPhase(progress, "settled");
  });
}

// --- KV-session helpers (Fase 4: cold-start prefix cache + dev prefill benchmark) ---

/**
 * Clear the KV cache (and reset the dirty flag). Used by the dev prefill
 * benchmark to guarantee each arm starts from a cold cache.
 */
export function clearKvCache(): Promise<void> {
  return withLock(async () => {
    if (!context) return;
    await context.clearCache();
    kvStateDirty = false;
  });
}

/**
 * Restore a saved KV session. Returns the restored token count plus the
 * DETOKENIZED text of the restored tokens (the caller validates it actually
 * starts with the expected stable prefix — a session file whose content
 * doesn't match would be silently useless forever, since the cache key hashes
 * the prefix text, not the file). Returns null when skipped: no model, or a
 * completion already ran since load (restoring would clobber live state).
 * Callers must treat null/throw as "start cold".
 */
export function loadSessionFile(
  path: string,
): Promise<{ tokensLoaded: number; prompt: string } | null> {
  return withLock(async () => {
    // llama.rn does not fully support saved states with OpenCL.
    if (!context || kvStateDirty || llamaCppCompute !== "cpu") return null;
    const result = await context.loadSession(path);
    return { tokensLoaded: result.tokens_loaded, prompt: result.prompt };
  });
}

// Longest common prefix of two token arrays. Exported for unit tests.
export function commonPrefixLength(a: number[], b: number[]): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i++;
  return i;
}

/**
 * Persist the stable-prefix region of the current KV state to disk.
 *
 * The TOKEN LIST to save is bounded by rendering the static system message
 * followed by two probe FIRST USER MESSAGES that differ at their very first
 * character, tokenizing both, and taking the longest common token prefix —
 * the static system prompt plus whatever opening tokens the chat template
 * puts before any user content, which is the region EVERY real turn shares.
 * A future launch's prompt matches those tokens exactly, so llama.rn resumes
 * KV reuse from the boundary. (The probes used to be one text rendered at two
 * dates, because every user message then opened with a predictable
 * [Contesto temporale: ...] head. They no longer do — see prompt-builder.)
 *
 * COST CAVEAT: llama.cpp's llama_state_save_file serializes the token list
 * truncated at tokenSize but the FULL KV tensor state of every occupied cell
 * (the tail/history/answer cells too — there is no per-token trim in the save
 * path). For Qwen3-4B with f16 KV that is ~147 KB/token, so the file runs to
 * hundreds of MB and the write takes on the order of a second. The extra cells
 * are dead weight (loadSession's next completion purges what doesn't match)
 * but they make saves expensive — which is why session-cache debounces them.
 *
 * Runs as ONE lock acquisition, and callers must invoke it SYNCHRONOUSLY in
 * the same tick as the decision to persist: any completion that slips in
 * between could ctx_shift the prefix out of the cache and persist garbage.
 * Callers must only invoke this after a completion whose prompt began with
 * `prefixText` (the orchestrator's post-turn hook guarantees it).
 *
 * Returns the number of tokens the boundary covers (the reusable region).
 */
export function snapshotPrefixSession(opts: {
  path: string;
  prefixText: string;
  probeUserA: string;
  probeUserB: string;
}): Promise<number> {
  return withLock(async () => {
    if (!context) throw new Error("No model loaded");
    if (llamaCppCompute !== "cpu") throw new Error("A prefix is saved only on the CPU");
    if (!kvStateDirty) throw new Error("No completion has populated the KV cache");

    // Sequential on purpose: two concurrent JSI calls on one context are not
    // guaranteed safe, and this whole op already holds the engine lock.
    // Each probe also gets a DIFFERENT template `now`: a chat template that
    // itself injects the current date (some imported GGUFs do) then diverges
    // at that date, the boundary lands before it, and the <64 guard below
    // correctly refuses to persist a prefix that goes stale at midnight.
    const PROBE_NOW = [946684800, 4102444800]; // epoch 2000-01-01 / 2100-01-01
    const probes: number[][] = [];
    for (const [i, probeUser] of [opts.probeUserA, opts.probeUserB].entries()) {
      const formatted = await context.getFormattedChat(
        [
          { role: "system", content: opts.prefixText },
          { role: "user", content: probeUser },
        ],
        undefined,
        { now: PROBE_NOW[i] },
      );
      probes.push((await context.tokenize(formatted.prompt)).tokens);
    }
    const boundary = commonPrefixLength(probes[0], probes[1]);
    // A tiny boundary means the probes diverged inside the stable prefix —
    // wrong inputs, or a template that injects time itself. Don't persist that.
    if (boundary < 64) {
      throw new Error(`Stable-prefix boundary too short: ${boundary} tokens`);
    }

    // llama.rn 0.11.4 strips file:// in loadSession but NOT in saveSession —
    // normalize here so both accept the same expo-file-system URI form.
    const rawPath = opts.path.startsWith("file://") ? opts.path.slice(7) : opts.path;
    await context.saveSession(rawPath, { tokenSize: boundary });
    return boundary;
  });
}

/**
 * Whether a Stop was requested during the generation that is running, or the
 * one that just finished.
 *
 * Read, never written, and deliberately NOT a run-scoped latch: this flag is
 * cleared at the start of every `generate`, so it answers "was Stop pressed
 * since this generation began". A caller that needs the answer for a whole run
 * — the fallback executor, across a failure, a teardown and a confirmation —
 * must keep its own latch and consult this at each checkpoint. See
 * `fallback-executor.ts`.
 *
 * It says nothing about WHOSE Stop it was, so almost every caller wants
 * { stopRequestedBy} instead: a run that reads this bare flag treats a
 * cancellation aimed at another surface as its own, which is how an assist
 * Back button latched a chat turn's fallback run as cancelled (`docs/BUGS.md`
 * #43). It is kept for the one honest use — "did the generation that just
 * resolved end because somebody pressed Stop" — where the generation is the
 * only one that can have been running.
 */
export function userStopRequested(): boolean {
  return stopRequest !== null;
}

/**
 * Whether the Stop in force is one THIS turn's holder may act on.
 *
 * The cancellation is stamped with the turn it was aimed at, so a run can tell
 * "the user cancelled me" from "the user cancelled something else that was
 * running". A stop with no turn to attribute it to (an unowned generation —
 * the developer prefill benchmark) answers true for everyone, because there is
 * no other turn it could have meant.
 *
 * It answers for a `"user"` cause ONLY, because this is the question "did my
 * user cancel this run" and nothing else reads it. A `"recovery"` stop is
 * LODNARB stopping a generation in order to continue the same run — the stall
 * sequence must cancel a native call before it may tear a session down or load
 * another lane — and reporting that as a user cancellation made the run cancel
 * itself (`docs/BUGS.md` #69). The native call is stopped either way; the
 * difference is whose decision it was.
 */
export function stopRequestedBy(claim: EngineClaim): boolean {
  return (
    stopRequest !== null &&
    stopRequest.turnId === claim.turnId &&
    stopRequest.cause === "user"
  );
}

/**
 * The cause of the Stop in force for this turn, or null when there is none.
 *
 * Reporting only, for diagnostics and for a test that needs to assert WHICH
 * kind of cancellation a sequence issued rather than inferring it from a
 * boolean. No decision reads it.
 */
export function stopCauseFor(claim: EngineClaim): StopCause | null {
  if (stopRequest === null || stopRequest.turnId !== claim.turnId) return null;
  return stopRequest.cause;
}

/**
 * Stop the generation this authority owns. Does nothing to anyone else's.
 *
 * `authority` is required, and that is the whole point of this signature. The
 * previous one took no argument and set a process-global flag, so three
 * callers that each meant "stop MY work" all meant "stop whatever is running":
 * assist's Back button cancelled the chat's turn whenever its own phase was
 * `thinking`, the background extraction's 30 s timeout cancelled the
 * foreground answer it was queued behind, and the chat's Stop cancelled an
 * assist invocation (`docs/BUGS.md` #43).
 *
 * A request that does not match the live owner is IGNORED — not queued, not
 * applied to the owner anyway. Three ways to get there: the engine is idle
 * (Stop pressed after the answer landed), another surface owns it, or the
 * claim belongs to a turn that has already ended. Returning the owner it
 * cancelled, or null, is what lets a caller report an ignored Stop instead of
 * believing it worked.
 *
 * `cause` says whether this is the USER stopping their turn or LODNARB stopping
 * a generation in order to recover from it. Both reach the native layer
 * identically — the call is told to end and the GenieX lane marks its shared
 * session dirty — and they differ in exactly one respect: only a `"user"` stop
 * is a cancellation of the RUN, which is what {@link stopRequestedBy} reports.
 * A `"recovery"` stop never overwrites a `"user"` one (see below), so a genuine
 * Stop that lands anywhere around a recovery cancellation still wins.
 */
export function stopGeneration(
  authority: CancelAuthority,
  cause: StopCause = "user",
): Promise<void> {
  const target = cancellableOwner(authority);
  if (!target) {
    // Nothing is signalled and nothing is recorded. Three ways to get here,
    // and in all three the right answer is to do nothing: somebody else's work
    // is running and cancelling it is the bug; the engine is idle, so a flag
    // set now would be read by the NEXT generation as its own cancellation;
    // or the claim is from a turn that has already ended.
    //
    // It follows that an UNOWNED generation cannot be stopped this way. The
    // only one left is the developer prefill benchmark, which offers no Stop,
    // so there is no caller to strand — and giving it one would mean giving it
    // a claim, which is the right fix rather than a hole here.
    return Promise.resolve();
  }
  // Record the intent so the active generate() reports stoppedByUser and
  // callers (e.g. the orchestrator's malformed-JSON retry) can avoid launching
  // follow-up work the user just asked to cancel.
  //
  // A `"user"` cause is never DOWNGRADED by a later `"recovery"` one. The two
  // can race — the user can press Stop while the stall-recovery sequence is
  // cancelling the same generation for its own reasons — and in that race the
  // user must win, whichever order the two calls land in. Clearing or
  // overwriting the flag afterwards would be exactly the "fix a global flag
  // after the fact" that creates the race instead of closing it.
  const keepUser =
    cause === "recovery" &&
    stopRequest !== null &&
    stopRequest.turnId === target.turnId &&
    stopRequest.cause === "user";
  stopRequest = {
    turnId: target.turnId,
    at: Date.now(),
    cause: keepUser ? "user" : cause,
  };
  // Reaches the stall test seam's synthetic call, if one is outstanding, with
  // the cause just recorded. A no-op for every ordinary Stop.
  signalSyntheticLaneStop(stopRequest.cause);
  // stopCompletion is safe to call outside the lock (it signals the native layer).
  // It's a JSI call typed Promise<void> but can return undefined at runtime, so
  // wrap in Promise.resolve to guarantee callers always get a thenable.
  if (context) {
    return Promise.resolve(context.stopCompletion());
  }
  const gx = genieXSession();
  if (gx) {
    gx.backend.stop?.();
  }
  return Promise.resolve();
}
