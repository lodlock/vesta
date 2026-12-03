/**
 * How a REAL backend failure gets a fallback failure class, from evidence.
 *
 * Pure. No I/O, no runtime, no state, no clock.
 *
 * `attempt-failure.ts` holds the rule that a failure is classified only if the
 * thrower SAID what it was. This module is what lets the three lanes say it:
 * it reads the structured evidence a native failure actually carries and maps
 * it, per backend and per operation, onto a {@link FallbackFailureClass}.
 *
 * Before this existed, every real generation failure in a release build
 * reached the executor as `unknown` and was terminal — the fallback path was
 * reachable only through the injection seam. This closes that gap WITHOUT
 * relaxing anything: eligibility still needs a classified eligible failure
 * *and* positively observed zero output *and* an authoritative cleanup
 * receipt, in that order, and this module decides only the first of the three.
 *
 * ## What counts as evidence here
 *
 * Three sources, in descending strength, and every row in the tables below
 * declares which one it rests on:
 *
 *   `native-code`             a React Native promise-rejection code. Every
 *                             failure out of `LodnarbNpuModule` carries one in
 *                             `err.code` (RN puts the first argument of
 *                             `promise.reject(code, message, throwable)`
 *                             there), and each code has exactly one or two
 *                             throw sites in that module. This is a stable,
 *                             enumerable identifier and it is the signal both
 *                             GenieX lanes are classified from.
 *
 *   `pinned-runtime-message`  an EXACT string equality against a message a
 *                             pinned runtime's own source constructs as a
 *                             literal. This is the llama.rn lane's only
 *                             option, and the reason it is sound rather than a
 *                             guess is in {@link LLAMA_RN_FAILURES}.
 *
 *   `adapter-refusal`         LODNARB's own pre-flight refusal, thrown by a
 *                             backend adapter before the runtime was called at
 *                             all. The evidence is that we wrote the throw.
 *
 * What is NOT used anywhere: a substring search over an unstructured message,
 * a stack trace, a `name`, or anything about the model. The one place a
 * message is consulted for a code that already matched is
 * {@link refineGenieXGenerateFailure}, which distinguishes the SDK's two
 * context-capacity sentences — and those are a fixed switch in the SDK's own
 * `error.cpp`, already relied upon by `lib/models/npu-errors.ts`, which
 * documents why at length.
 *
 * ## Recognised, and still terminal
 *
 * `recognised: true` with `kind: "unknown"` is a deliberate pairing, not a
 * contradiction. It means "this code has exactly one meaning, we know what it
 * is, and it is not a licence to tear down a session and load another model".
 * A shared GenieX wrapper that could not be released, a llama.rn context that
 * is busy or already gone, a sampler that would not initialise: each names a
 * state in which entering a second lane is either useless or unsafe, and none
 * of them is an infrastructure fault another lane repairs. Keeping them
 * `unknown` holds the contract's terminal behaviour while the `rationale`
 * below keeps the evidence, which is what a diagnostics reader needs.
 *
 * ## Two classes this module never produces, on purpose
 *
 * `resource-exhausted` — nothing in any of the three lanes reports memory
 * pressure, a budget, or an OOM code. QAIRT and the GenieX llama.cpp plugin
 * both surface a failed create as `NPU_LOAD_FAILED` /
 * `NPU_LLAMA_CPP_LOAD_FAILED` with the runtime's own sentence and no code, and
 * llama.rn rejects a failed `initLlama` with the literal string
 * `"Failed to load model"` whether the file was absent, truncated, an
 * incompatible quant or too large for the device. There is therefore no
 * evidence from which OOM could be read, and inventing one would be the exact
 * mistake `npu-errors.ts` refuses for unverified return codes. llama.rn's
 * `"Context limit reached"` is a real, exact resource signal — but it is about
 * llama.rn's own cap on simultaneous contexts, which is a defect in LODNARB's
 * context lifecycle rather than a shortage another lane has more of, so it is
 * recognised and terminal rather than relabelled as OOM.
 *
 * `compute-unavailable` — the GenieX llama.cpp lane validates its compute
 * alias in Kotlin before the FFI (`NPU_LLAMA_CPP_BAD_COMPUTE_UNIT`), which
 * makes a bad alias a request error, and a device that cannot honour an
 * admitted alias does not report one: the only trace is the advisory
 * device-selection log, which `LodnarbNpuModule.deviceSelectionReport` is
 * explicit about not gating on. So no row produces this class, and the lane
 * admission that would have to be re-derived from it stays with the planner.
 *
 * ## Cancellation
 *
 * `user-cancelled` is not produced either, and the reason is that cancellation
 * does not arrive here as a failure at all. Both GenieX lanes RESOLVE a
 * cancelled generation (`LodnarbNpuModule.generate` catches
 * `CancellationException` and resolves `canceled = true`), and llama.rn's
 * `stopCompletion` lets the completion resolve with its stop flags. The
 * executor reads that through `result.stoppedByUser` and through its own
 * permanent latch, which it consults BEFORE eligibility. A classifier row for
 * cancellation would describe a path no lane takes.
 */

import {
  isContextLengthExceeded,
  isPromptTooLong,
} from "../models/npu-errors";
import type { FallbackFailureClass } from "../models/fallback-execution-contract";
import type { ModelBackendId } from "../models/types";

/** What the lane was doing when it failed. */
export type FailureOperation =
  /** Creating a runtime session for a model. */
  | "load"
  /** Producing tokens on an existing session. */
  | "generate"
  /** Dropping retained conversation state without unloading. */
  | "session-reset";

/** Where a classification's confidence comes from. */
export type FailureEvidenceSource =
  | "native-code"
  | "pinned-runtime-message"
  | "adapter-refusal"
  | "injected"
  | "unrecognised";

/**
 * A thrown value reduced to the facts a classification may rest on.
 *
 * `shape` is kept because it is itself evidence: the two GenieX lanes reject
 * through the React Native bridge and always produce an `Error` carrying a
 * `code`, while llama.rn's JSI layer rejects with a BARE STRING
 * (`JSIUtils.cpp` calls `reject(jsi::String::createFromUtf8(rt, msg))`). A
 * GenieX failure arriving as a string, or a llama.rn failure arriving with a
 * code, would mean the runtime changed how it reports — and a reader of
 * diagnostics should see that rather than have it silently absorbed.
 */
export interface NativeFailureEvidence {
  /** The lane that OBSERVED the failure, never the lane a row declares. */
  backend: ModelBackendId;
  operation: FailureOperation;
  /** The rejection code, when the thrown value carried a non-empty one. */
  nativeCode: string | null;
  /** The thrown value's own words, verbatim and untrimmed of meaning. */
  message: string;
  shape: "rejection-with-code" | "error" | "string" | "other";
}

/** The classification, and everything a reader needs to audit it. */
export interface BackendFailureClassification {
  kind: FallbackFailureClass;
  source: FailureEvidenceSource;
  /**
   * Whether the evidence matched a table row.
   *
   * False means nothing in this module recognised the failure, which is the
   * only case where `kind: "unknown"` carries no further explanation. True
   * with `kind: "unknown"` is the deliberate pairing described in the header.
   */
  recognised: boolean;
  /** One sentence: why this class, from this evidence. Never parsed. */
  rationale: string;
  nativeCode: string | null;
}

/** One table row. `kind` plus the sentence that justifies it. */
interface FailureRow {
  kind: FallbackFailureClass;
  rationale: string;
  /** Operations this row applies to. Absent means every operation. */
  operations?: readonly FailureOperation[];
}

// ── The GenieX code vocabulary ───────────────────────────────────────────
//
// ONE table for both Qualcomm lanes, because there is one `LodnarbNpuModule`
// and one code vocabulary: `qualcomm_npu` and `geniex_llama_cpp` drive the
// same Kotlin module and the same single `LlmWrapper`, and the codes that are
// specific to one lane are named for it (`NPU_LLAMA_CPP_*`). Splitting the
// table in two would mean maintaining two copies of the shared half and would
// invite them to disagree about what `NPU_UNAVAILABLE` means.
//
// Every key below has a throw site in
// `native/android-npu/LodnarbNpuModule.kt`. Codes that belong to the model hub
// (`NPU_PULL_*`, `NPU_IMPORT_*`, `NPU_BUNDLE_FAILED`, `NPU_REMOVE_FAILED`,
// `NPU_CHIPSET_*`) are deliberately absent: they cannot be reached from a
// generation attempt, and a row for one would be a claim about a path this
// module is never on.

const GENIEX_FAILURES: Record<string, FailureRow> = {
  // `ensureSdk()` failed, or there is no usable Qualcomm runtime on this
  // device at all. The lane is gone, not the model.
  NPU_UNAVAILABLE: {
    kind: "backend-unavailable",
    rationale:
      "The GenieX SDK did not initialise, so this lane cannot run anything — a " +
      "different lane is the only way this turn can be answered.",
  },
  // The llama.cpp plugin .so is not present as a real file, which the legacy
  // packaging requirement makes a whole-lane fact rather than a model fact.
  NPU_LLAMA_CPP_PLUGIN_MISSING: {
    kind: "backend-unavailable",
    rationale:
      "The GenieX llama.cpp plugin library is not present in this build's native " +
      "library directory, so the lane cannot create any session.",
  },
  // The artifact the row names is not where the row says it is, or the model
  // manager no longer resolves its name. A native load that cannot find its
  // payload, which another lane with another artifact can survive.
  NPU_MODEL_MISSING: {
    kind: "native-load-failed",
    rationale:
      "The artifact this row names did not resolve — the GenieX model manager does " +
      "not know it, or the file is not on disk — so the session was never created.",
    operations: ["load"],
  },
  // The manifest's own runtime disagrees with the lane that was asked. This is
  // exactly the compatibility refusal the contract has a class for, and the
  // Kotlin side refuses it rather than running the model on the wrong plugin.
  NPU_WRONG_RUNTIME: {
    kind: "compatibility-refused",
    rationale:
      "The artifact's manifest declares a different runtime from the lane that was " +
      "asked, and the lane refused it rather than running it on the wrong plugin.",
    operations: ["load"],
  },
  NPU_LOAD_FAILED: {
    kind: "native-load-failed",
    rationale:
      "QAIRT could not create a session for this bundle. The runtime's own sentence " +
      "is carried verbatim; it reports no code and no cause across the bridge.",
    operations: ["load"],
  },
  NPU_LLAMA_CPP_LOAD_FAILED: {
    kind: "native-load-failed",
    rationale:
      "The GenieX llama.cpp plugin could not create a session for this GGUF. The " +
      "runtime's own sentence is carried verbatim; it reports no code across the bridge.",
    operations: ["load"],
  },
  // RECOGNISED AND TERMINAL. `releaseLlmOrReject` refused to create a session
  // because the previous one still reports ownership. The shared native
  // wrapper is therefore still held — and every other lane goes through the
  // SAME `releaseLlmOrReject` on the same wrapper, so a fallback load would
  // hit this identically while a multi-gigabyte allocation stays resident.
  // This is the one code where eligibility would actively make things worse.
  NPU_CLEANUP_FAILED: {
    kind: "unknown",
    rationale:
      "The previous GenieX session could not be released, so the shared native " +
      "wrapper is still held. Both Qualcomm lanes create sessions through that one " +
      "wrapper, so no fallback is considered: this is terminal by design, not " +
      "unidentified.",
  },
  // The native module holds no wrapper while this side believed a session
  // existed. The lane cannot continue, and cleanup authority decides whether
  // anything may follow — a `nothing-loaded` receipt cannot attest to the
  // session the executor requires, so this fails closed one layer down.
  NPU_NOT_LOADED: {
    kind: "backend-unavailable",
    rationale:
      "The native module holds no session while this side believed one existed, so " +
      "the lane cannot generate. Whether anything may follow is decided by the " +
      "cleanup receipt for the session the executor named, not here.",
    operations: ["generate"],
  },
  // The chat template failed over the message array it was handed. Same
  // messages, same template, same answer on any lane that shares the runtime
  // — and a fallback would re-send them. Deterministic request error.
  NPU_TEMPLATE_FAILED: {
    kind: "request-invalid",
    rationale:
      "The runtime's chat template failed over this exact message array. Another lane " +
      "would be handed the same messages, so this is a request error rather than an " +
      "infrastructure one.",
    operations: ["generate"],
  },
  // RECOGNISED AND TERMINAL. The conversation state could not be dropped, so
  // the shared session still holds tokens no message array accounts for.
  // Generating anywhere on that wrapper would answer from a history the prompt
  // does not contain — which is the whole reason the reset exists.
  NPU_RESET_FAILED: {
    kind: "unknown",
    rationale:
      "The shared GenieX session's retained state could not be dropped, so it still " +
      "holds tokens no message array accounts for. No lane may generate on that " +
      "wrapper, so this is terminal by design, not unidentified.",
  },
  // The general generation failure. Refined by message for the SDK's two
  // context-capacity sentences; see refineGenieXGenerateFailure.
  NPU_GENERATE_FAILED: {
    kind: "generation-failed-before-output",
    rationale:
      "The runtime's generation stream reported an error. Whether any tokens had " +
      "already been emitted is decided by the executor's own token observer, never by " +
      "this class.",
    operations: ["generate"],
  },
};

/**
 * The two context-capacity sentences, which change what `NPU_GENERATE_FAILED`
 * means.
 *
 * Both come from the same comparison against the bundle's compiled `max_cl`,
 * and `lib/models/npu-errors.ts` documents at length why matching them on text
 * is sound here and nowhere else: the integer never crosses the bridge
 * (`llm_bridge_jni.cpp` throws `"LLM generate failed: %s"` with
 * `geniex_get_error_message(code)`), and the strings themselves are a fixed
 * switch in the SDK's own `error.cpp` rather than assembled prose. The codes
 * are recorded beside them for a reader looking them up.
 *
 * The PREDICATES are imported from that module rather than its strings being
 * re-spelled, so there is one definition of each sentence in the repository.
 */
const PROMPT_TOO_LONG_ROW: FailureRow = {
  kind: "request-invalid",
  rationale:
    "GENIEX_ERROR_LLM_GENERATION_PROMPT_TOO_LONG (-200103): the prompt was refused at " +
    "prefill because it does not fit beside what the session already holds. Nothing " +
    "was generated, the lane already resets and retries once with the oldest turns " +
    "trimmed, and a second lane would be handed the same prompt.",
};

const CONTEXT_LENGTH_ROW: FailureRow = {
  kind: "generation-failed-after-output",
  rationale:
    "GENIEX_ERROR_LLM_TOKENIZATION_CONTEXT_LENGTH (-200004): the context filled up " +
    "mid-decode, which means a partial answer exists. The contract is terminal for a " +
    "failure after output whatever the token observer saw.",
};

// ── The llama.rn message vocabulary ──────────────────────────────────────

/**
 * llama.rn's own literals, matched by EXACT equality.
 *
 * Three facts make this sound, and all three are load-bearing:
 *
 * 1. **There is no code to match instead.** llama.rn 0.11.4 is JSI, not a
 *    React Native module: `cpp/jsi/JSIUtils.cpp`'s `createPromiseTask` catches
 *    `std::exception` and calls `reject(jsi::String::createFromUtf8(rt,
 *    e.what()))`. The rejected value is a bare JavaScript STRING. There is no
 *    `code`, no `userInfo` and not even an `Error` object. A classifier for
 *    this lane either reads that string or classifies nothing.
 *
 * 2. **The strings are literals in a pinned dependency.** Every key below is a
 *    `throw std::runtime_error("…")` with a literal argument in
 *    `node_modules/llama.rn/cpp/jsi/RNLlamaJSI.cpp`, at the line noted. The
 *    version is pinned in `package.json`, so within a build they are exactly
 *    as stable as an integer code would have been — the same argument
 *    `npu-errors.ts` makes for the SDK's `error.cpp` table.
 *
 * 3. **Matching is exact equality on the whole value, never a substring.** A
 *    substring search would match a longer runtime message that merely
 *    mentions one of these phrases — including the `e.what()` passthrough at
 *    `RNLlamaJSI.cpp:1018`, which forwards an arbitrary prompt-loading error
 *    and must stay unrecognised rather than inherit a class from a phrase
 *    inside it.
 *
 * An upgrade of llama.rn that reworded any of these makes the failure
 * unrecognised, which is terminal — the safe direction, and visible in
 * diagnostics as `unrecognised` rather than silently reclassified.
 */
const LLAMA_RN_FAILURES: Record<string, FailureRow> = {
  // RNLlamaJSI.cpp:585 — `initContext` could not build the context. The one
  // literal for every load failure there is: an absent file, a truncated one,
  // an unsupported quant, a context size the device cannot hold. Eligible
  // because it is a genuine native load failure before any output; which of
  // those causes it was is not claimed, because the runtime does not say.
  "Failed to load model": {
    kind: "native-load-failed",
    rationale:
      "llama.rn could not build a context for this file. The runtime reports one " +
      "literal for every cause — absent, truncated, unsupported or too large — so no " +
      "cause is claimed, only that no session was created.",
    operations: ["load"],
  },
  // RNLlamaJSI.cpp:469 — RECOGNISED AND TERMINAL. llama.rn's own cap on
  // simultaneous contexts. An exact resource signal, and deliberately NOT
  // `resource-exhausted`: the shortage is a slot llama.rn allocates, not
  // memory another lane has more of, and reaching it means LODNARB leaked a
  // context. Loading a second model is not the repair.
  "Context limit reached": {
    kind: "unknown",
    rationale:
      "llama.rn refused a new context because its own simultaneous-context cap is " +
      "full. That is a context-lifecycle defect on this side, not a shortage another " +
      "lane has more of, so it is terminal by design rather than labelled OOM.",
    operations: ["load"],
  },
  // RNLlamaJSI.cpp:351 — RECOGNISED AND TERMINAL. The context id this side
  // holds is not in the runtime's table. Indistinguishable from a release that
  // raced this turn, which is also how a user stop plus an unload looks.
  "Context not found": {
    kind: "unknown",
    rationale:
      "The context id this side holds is not in llama.rn's table. That is " +
      "indistinguishable from a release racing this turn, so no fallback is " +
      "considered.",
  },
  // RNLlamaJSI.cpp:647 — RECOGNISED AND TERMINAL, same reasoning.
  "Context was released": {
    kind: "unknown",
    rationale:
      "The context was released while this call was in flight, which is also what a " +
      "stop plus an unload looks like. Terminal rather than attributed to a backend " +
      "fault.",
  },
  // RNLlamaJSI.cpp:957 — RECOGNISED AND TERMINAL. Another completion is in
  // flight. LODNARB holds a generation lock, so reaching this means two callers
  // got past it; loading a second model while one is decoding is the last
  // thing to do about that.
  "Context is busy": {
    kind: "unknown",
    rationale:
      "Another completion is already predicting on this context. LODNARB holds a " +
      "generation lock, so this means two callers passed it — loading a second model " +
      "mid-decode would make that worse, not better.",
  },
  // RNLlamaJSI.cpp:995 — RECOGNISED AND TERMINAL. The context exists without a
  // completion object: an internal state this side cannot reason about.
  "Completion not initialized": {
    kind: "unknown",
    rationale:
      "The context exists but carries no completion object. Nothing on this side can " +
      "say whether that is a load defect or a teardown race, so it stays terminal.",
  },
  // RNLlamaJSI.cpp:1005 — RECOGNISED AND TERMINAL. `initSampling()` returned
  // false. Could be a sampler parameter the runtime rejects or a genuine
  // allocation failure; the runtime does not distinguish them, so neither does
  // this.
  "Failed to initialize sampling": {
    kind: "unknown",
    rationale:
      "llama.rn's sampler would not initialise, and the runtime does not distinguish a " +
      "rejected sampling parameter from an allocation failure. Terminal rather than " +
      "guessed either way.",
    operations: ["generate"],
  },
  // RNLlamaJSI.cpp:1023 — refused at prefill after `loadPrompt`, so nothing
  // was generated. A deterministic request error: the same prompt reaches any
  // other lane unchanged.
  "Context is full": {
    kind: "request-invalid",
    rationale:
      "The prompt filled the context at prefill, so nothing was generated. Another " +
      "lane would be handed the same prompt, which makes this a request error rather " +
      "than an infrastructure one.",
    operations: ["generate"],
  },
  // index.ts:811 — thrown in llama.rn's JS layer, so this one arrives as a
  // real `Error`. A request LODNARB built wrong.
  "Prompt is required": {
    kind: "request-invalid",
    rationale:
      "llama.rn was handed an empty prompt. That is a request LODNARB built wrong, and " +
      "it would be built the same way for any other lane.",
    operations: ["generate"],
  },
};

// ── Reading a thrown value ───────────────────────────────────────────────

/**
 * What a thrown value actually carries, with nothing inferred.
 *
 * A React Native rejection reaches JavaScript as an `Error` whose `code` is
 * the first argument of `promise.reject(code, message, throwable)`. That is a
 * platform fact rather than a convention of this module, and it is the one
 * every bridge wrapper in `lib/native` relies on to keep a native code intact.
 * A JSI rejection from llama.rn reaches JavaScript as a bare string. Both
 * shapes are recorded as found.
 */
export function readNativeFailure(
  err: unknown,
  context: { backend: ModelBackendId; operation: FailureOperation },
): NativeFailureEvidence {
  const base = { backend: context.backend, operation: context.operation };
  if (typeof err === "string") {
    return { ...base, nativeCode: null, message: err, shape: "string" };
  }
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const nativeCode =
      typeof code === "string" && code.trim().length > 0 ? code : null;
    return {
      ...base,
      nativeCode,
      message: err.message,
      shape: nativeCode ? "rejection-with-code" : "error",
    };
  }
  return { ...base, nativeCode: null, message: String(err ?? ""), shape: "other" };
}

// ── Classification ───────────────────────────────────────────────────────

/**
 * The GenieX generate row, refined by the SDK's two context sentences.
 *
 * Only ever consulted for a failure that ALREADY matched
 * `NPU_GENERATE_FAILED`, so the message is read as a discriminator between two
 * documented meanings of one code — not as a way of recognising a failure that
 * carried no code.
 */
function refineGenieXGenerateFailure(
  message: string,
  fallbackRow: FailureRow,
): FailureRow {
  // The two predicates from `npu-errors`, not a second copy of their strings:
  // that module owns both sentences, both return codes and the argument for
  // reading them at all.
  if (isPromptTooLong(message)) return PROMPT_TOO_LONG_ROW;
  if (isContextLengthExceeded(message)) return CONTEXT_LENGTH_ROW;
  return fallbackRow;
}

/**
 * The class for one piece of native evidence.
 *
 * Total: every input produces a classification. An input nothing recognises
 * produces `{ kind: "unknown", recognised: false, source: "unrecognised" }`,
 * which the contract makes terminal — the same answer the executor got for
 * every real failure before this module existed.
 */
export function classifyBackendFailure(
  evidence: NativeFailureEvidence,
): BackendFailureClassification {
  const unrecognised: BackendFailureClassification = {
    kind: "unknown",
    source: "unrecognised",
    recognised: false,
    rationale:
      `Nothing in the ${evidence.backend} failure table matches this ` +
      `${evidence.operation} failure` +
      (evidence.nativeCode ? ` (code ${evidence.nativeCode})` : " (no native code)") +
      ". An unrecognised failure is terminal: no fallback is considered.",
    nativeCode: evidence.nativeCode,
  };

  if (evidence.backend === "llama_cpp") {
    // Exact equality on the whole value. See LLAMA_RN_FAILURES for why that
    // is the rule and why a substring search would be wrong.
    const row = Object.prototype.hasOwnProperty.call(
      LLAMA_RN_FAILURES,
      evidence.message,
    )
      ? LLAMA_RN_FAILURES[evidence.message]
      : null;
    if (!row || !appliesTo(row, evidence.operation)) return unrecognised;
    return {
      kind: row.kind,
      source: "pinned-runtime-message",
      recognised: true,
      rationale: row.rationale,
      nativeCode: evidence.nativeCode,
    };
  }

  if (!evidence.nativeCode) return unrecognised;
  const declared = Object.prototype.hasOwnProperty.call(
    GENIEX_FAILURES,
    evidence.nativeCode,
  )
    ? GENIEX_FAILURES[evidence.nativeCode]
    : null;
  if (!declared || !appliesTo(declared, evidence.operation)) return unrecognised;
  const row =
    evidence.nativeCode === "NPU_GENERATE_FAILED"
      ? refineGenieXGenerateFailure(evidence.message, declared)
      : declared;
  return {
    kind: row.kind,
    source: "native-code",
    recognised: true,
    rationale: row.rationale,
    nativeCode: evidence.nativeCode,
  };
}

/**
 * A row applies to an operation unless it names a narrower set.
 *
 * The narrowing matters: `NPU_MODEL_MISSING` during a load says the artifact
 * is not there, and the same code arriving from a generate call would mean
 * something this module has no account of. Refusing to carry a load row's
 * class onto an operation it was never observed on is cheaper than discovering
 * later which of the two a fallback was authorised by.
 */
function appliesTo(row: FailureRow, operation: FailureOperation): boolean {
  return !row.operations || row.operations.includes(operation);
}

/** The classification for a refusal a backend adapter threw itself. */
export function adapterRefusal(
  kind: FallbackFailureClass,
  rationale: string,
): BackendFailureClassification {
  return { kind, source: "adapter-refusal", recognised: true, rationale, nativeCode: null };
}

/**
 * Every GenieX code this module classifies, for the tests and the docs.
 *
 * Exported so a test can assert the table against the throw sites in
 * `LodnarbNpuModule.kt` rather than against a copy of itself.
 */
export const CLASSIFIED_GENIEX_CODES = Object.freeze(
  Object.keys(GENIEX_FAILURES).sort(),
);

/** Every llama.rn literal this module classifies, for the tests and the docs. */
export const CLASSIFIED_LLAMA_RN_MESSAGES = Object.freeze(
  Object.keys(LLAMA_RN_FAILURES).sort(),
);
