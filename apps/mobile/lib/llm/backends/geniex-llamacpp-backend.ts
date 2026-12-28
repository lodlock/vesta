// GenieX llama.cpp backend — the Snapdragon GGUF lane. SPIKE.
//
// A third runtime, and deliberately not a variant of either neighbour:
//
//   llama.cpp (llama.rn)   a GGUF LODNARB downloaded, on the CPU. Portable, and
//                          the fallback that can always run.
//   THIS                   a GGUF the GENIEX model manager owns, run by
//                          GenieX's llama.cpp plugin across Hexagon HTP and
//                          CPU. Snapdragon only.
//   qualcomm_npu (QAIRT)   a pre-compiled context bundle, NPU only, one SoC.
//
// ## What this may be called, and what it may not
//
// Not "NPU". The prototype runs with `compute_unit = "hybrid"`, and hybrid is
// HTP **and** CPU by design — GenieX resolves it to an EMPTY device id and lets
// llama.cpp's per-tensor scheduler split the graph:
//
//     // sdk/src/device.cpp, v0.4.0 — the llama_cpp branch
//     if (alias == kAliasCPU)      { output->ngl = 0; }
//     else if (alias == kAliasGPU) { output->device_id = "GPUOpenCL"; }
//     else if (alias == kAliasNPU) { output->device_id = "HTP0"; }
//     // hybrid: device_id stays null, ngl passes through (-1 = all layers)
//
// So every op landing on the DSP is not a claim this backend can make, and it
// does not make it. What it CAN show is what the runtime logged while binding
// devices — see `deviceSelection` — which is more than the QAIRT lane has ever
// had, and is still evidence rather than attestation. `computeAttested` stays
// false: GenieX exposes no API that reports where a generation executed.
//
// ## No fallback
//
// If the GenieX session cannot be created the error propagates, exactly as on
// the QAIRT path. Quietly re-loading the same file on llama.rn would produce a
// CPU run wearing this backend's label, which is the one outcome the whole
// three-lane split exists to prevent.
//
// ## Why `supports()` is this narrow
//
// A GenieX-owned GGUF and an ordinary one are the same file format; only the
// OWNERSHIP differs. `runtimeModelName` is exactly that fact — "the runtime
// addresses this by name and resolved the path itself" — and nothing in LODNARB
// produces a row with `artifact: "gguf"` AND a `runtimeModelName` except the
// import that feeds this lane. Claiming every GGUF instead would take the
// portable ones away from the backend that can always run them.

import { contextLabel } from "../../context/wanted";
import { estimateTokens } from "../context-budget";
import { genieXUnitRefusal, isGenieXPathRegistration } from "../../models/geniex-gguf-lane";
import { refineOutputLimit } from "../output-limit";
import {
  isNpuBuild,
  isNpuRuntimeAvailable,
  npuUnavailableReason,
  npuLoadLlamaCpp,
  npuGenerate,
  npuUnload,
  npuCancel,
  npuResetSession,
  onNpuToken,
  DEFAULT_GENIEX_COMPUTE_UNIT,
  type GenieXComputeUnit,
  type NpuDeviceSelection,
  type NpuRawResult,
  type NpuRuntimeInfo,
} from "../../native/npu";
import {
  clearGenieXScope,
  genieXScopeDecision,
  genieXScopeDiagnostics,
  markGenieXScopeDirty,
  noteGenieXScopeTurn,
  recordGenieXScopeDecision,
  GENIEX_DIRTY_REASONS,
} from "./geniex-session-scope";
import { recordRun } from "../run-record";
import { chosenControls, requestedSampling } from "../sampling";
import {
  adapterAttemptFailure,
  backendAttemptFailure,
  isSessionResetFailure,
} from "../attempt-failure";
import { getDeviceInfo } from "../../native/system-actions";
import { successfulComputeEvidence } from "./geniex-compute-evidence";
import {
  cleanupReceipt,
  issueSessionSerial,
  type BackendCleanupReceipt,
  type LoadedSessionIdentity,
} from "../cleanup-receipt";
import type { ComputeEvidence } from "../../models/compute-evidence";
import type {
  BackendDiagnostics,
  BackendGenerateOptions,
  BackendGenerateResult,
  BackendMessage,
  BackendModelRef,
  ModelBackend,
} from "./types";

/** The manifest runtime a model must declare to belong to this lane. */
const LLAMA_CPP_RUNTIME = "llama_cpp";

/**
 * The runtime's echoed compute unit, when it is one we recognise.
 *
 * `NpuRuntimeInfo.computeUnit` is a bare string off the bridge. An unrecognised
 * one is dropped rather than cast, so a runtime that starts answering something
 * new cannot silently become a label nothing else in the app understands.
 */
function asComputeUnit(value: string | null | undefined): GenieXComputeUnit | null {
  return value && value in COMPUTE_LABELS ? (value as GenieXComputeUnit) : null;
}

/** How each compute unit is described once a session exists. */
const COMPUTE_LABELS: Record<GenieXComputeUnit, string> = {
  hybrid: "Hexagon HTP + CPU (hybrid)",
  npu: "Hexagon HTP (pinned HTP0)",
  gpu: "Adreno GPU (OpenCL)",
  cpu: "CPU (GenieX llama.cpp)",
};

export class GenieXLlamaCppBackend implements ModelBackend {
  readonly id = "geniex_llama_cpp";
  readonly displayName = "Qualcomm GenieX / llama.cpp";

  private loadedRef: BackendModelRef | null = null;
  /**
   * The identity of the LIVE session, with its process-wide serial.
   *
   * It carries the LOADED compute unit, not the pending one, for the same
   * reason {@link loadedComputeUnit} exists: a receipt that named the unit a
   * load would use now would describe a session that was never created. The
   * serial is what tells a receipt for this session apart from one for the
   * same model reloaded on the same unit afterwards.
   */
  private session: LoadedSessionIdentity | null = null;
  private runtime: NpuRuntimeInfo | null = null;
  /**
   * The compute unit the NEXT load will use. Mutable at any time, including
   * while a session is running — which is exactly why it must never be used to
   * describe that session. See {@link loadedComputeUnit}.
   */
  private computeUnit: GenieXComputeUnit = DEFAULT_GENIEX_COMPUTE_UNIT;
  private modelComputeUnits = new Map<string, GenieXComputeUnit>();
  /**
   * The compute unit the LOADED session was actually created with, or null when
   * nothing is loaded.
   *
   * These were one field, and that was a bug with two faces. Last Run relabelled
   * a live `npu` session as `hybrid` the moment the selector moved, because the
   * label read the pending value; and nothing could tell that the session no
   * longer matched the configuration, because there was nothing to compare it
   * against. A session's compute unit is a fact about a session, so it is stored
   * with the session and set only by a load that succeeded.
   */
  private loadedComputeUnit: GenieXComputeUnit | null = null;
  private devices: NpuDeviceSelection | null = null;
  private lastError: string | null = null;
  // What the shared session last decided is no longer kept here. It was a
  // per-instance copy of a fact about one shared wrapper, and the QAIRT lane
  // kept the same copy — so the two probe screens could name two different
  // "last rule" values for one native session. It lives on the scope now,
  // beside the owner and the dirty flag.
  private lastProfile: NpuRawResult | null = null;
  private lastLoadMs: number | null = null;
  private turnsSinceLoad = 0;
  private successfulGeneration = false;
  private successEvidence: ComputeEvidence | null = null;
  private evidencePersistenceError: string | null = null;
  /**
   * Why the last successful generation recorded no observation, or null when it
   * recorded one.
   *
   * Separate from {@link evidencePersistenceError}, which is a storage failure.
   * This is the other half, and it was the invisible one: a run that generated
   * text and then failed one identity condition produced no row, no error and
   * no trace, so "nothing was recorded" and "nothing matches" looked identical
   * on the profile screen.
   */
  private evidenceDeclinedReason: string | null = null;

  /**
   * Chooses the compute unit the NEXT load will use.
   *
   * `npu` is the one alias that makes GenieX log the explicit "Found device:
   * HTP0" sentence, so it is the mode that PROVES binding, while `hybrid` is
   * the one that should be fast.
   *
   * Deliberately does not touch the running session: GenieX has no way to move
   * a live session between devices, so the only honest options are "rebuild it"
   * or "leave it alone", and rebuilding several gigabytes of weights as a side
   * effect of a tap is not something a setter should decide. It leaves the
   * session exactly as it is and makes {@link loadFingerprint} disagree, which
   * is what tells activation to reload.
   */
  setComputeUnit(unit: GenieXComputeUnit): void {
    this.computeUnit = unit;
  }

  /** The compute unit the next load will use — NOT necessarily the loaded one. */
  getComputeUnit(modelId?: string): GenieXComputeUnit {
    return (modelId ? this.modelComputeUnits.get(modelId) : null) ?? this.computeUnit;
  }

  setModelComputeUnit(modelId: string, unit: GenieXComputeUnit | null): void {
    if (unit === null) this.modelComputeUnits.delete(modelId);
    else this.modelComputeUnits.set(modelId, unit);
  }

  /** What the loaded session was created with, or null when nothing is loaded. */
  getLoadedComputeUnit(): GenieXComputeUnit | null {
    return this.loadedComputeUnit;
  }

  /**
   * What separates one GenieX llama.cpp session from another with the same
   * model: the compute unit, and the context size the session was built around.
   *
   * Compared against the fingerprint recorded at load time, so "same model" can
   * stop meaning "same session". See ModelBackend.loadFingerprint.
   */
  loadFingerprint(model: BackendModelRef): string {
    return `computeUnit=${this.getComputeUnit(model.id)};contextSize=${contextLabel(model)}`;
  }

  isAvailable(): boolean {
    return isNpuRuntimeAvailable();
  }

  isLoaded(): boolean {
    return this.loadedRef !== null;
  }

  /**
   * A GGUF the GenieX model manager owns, on a device whose GenieX runtime
   * actually started. Every other GGUF belongs to llama.rn.
   */
  supports(model: BackendModelRef): boolean {
    return this.refusalFor(model) === null;
  }

  /** Why this model is refused, in words, or null when it is accepted. */
  refusalFor(model: BackendModelRef): string | null {
    if (model.artifact !== "gguf") {
      return "This model is not a GGUF.";
    }
    // Two ways to own a GGUF on this lane: the GenieX model manager owns it
    // (`runtimeModelName`), or the REGISTRY declares it — an alternate
    // registration over an installed file, loaded by path (G22-M1). The second
    // needs the row's own declaration; an undeclared GGUF reaching here through
    // the capability order in routing.ts is a portable file and stays llama.rn's.
    if (!model.runtimeModelName && !isGenieXPathRegistration(model)) {
      return "This GGUF is not registered with the GenieX model manager, so it runs on llama.cpp (CPU).";
    }
    if (!this.isAvailable()) {
      // Reached only by a model this lane OWNS — the runtimeModelName guard
      // above has already sent every portable GGUF to llama.cpp. So these words
      // must not promise a CPU fallback: routing binds a GenieX-managed row to
      // this lane, and a refusal here is a load failure, not a redirection.
      // The runtime's own sentence is kept whole and put after ours, rather
      // than spliced into the middle of it: it is the only part of this that
      // says anything specific, and reshaping it is how it stops matching what
      // the SDK actually reported.
      const why = isNpuBuild()
        ? (npuUnavailableReason() ??
          "The Qualcomm GenieX runtime has not been probed yet.")
        : "There is no Qualcomm GenieX runtime in this build.";
      return `${model.displayName} is managed by the GenieX model manager and can only run on the GenieX llama.cpp runtime. ${why}`;
    }
    return null;
  }

  async load(model: BackendModelRef): Promise<void> {
    // Re-checked here and not only in supports(): load() is reachable directly.
    const refusal = this.refusalFor(model);
    if (refusal) {
      this.lastError = refusal;
      // Refused before the runtime was called, so there is no native code to
      // read and the class is stated rather than looked up. The mirror of the
      // QAIRT lane's own pre-flight refusal.
      throw adapterAttemptFailure(
        new Error(refusal),
        { backend: "geniex_llama_cpp", operation: "load" },
        "compatibility-refused",
        "The GenieX llama.cpp lane refused this artifact before calling the runtime: " +
          "it is not a model the GenieX model manager owns, or the runtime is absent.",
      );
    }
    // Read ONCE, before the await. The selector is mutable and a load takes
    // seconds; re-reading the field afterwards would let a tap that arrived
    // mid-load decide how we describe a session it did not configure.
    const requested = this.getComputeUnit(model.id);
    const byPath = isGenieXPathRegistration(model);
    // A path registration is offered only the units its declared quantization
    // supports. A unit it was not offered — a legacy global default of
    // `hybrid`, a stale saved value — is refused here rather than substituted:
    // loading CPU instead would be a run nobody chose under a label nobody set.
    //
    // And the unit must be one the user CHOSE for this row. A path registration
    // never inherits the legacy global default (`hybrid`): with no per-row
    // choice recorded, there is no mode to load in.
    const chosen = !byPath || (!!model.id && this.modelComputeUnits.has(model.id));
    const unitRefusal = !chosen
      ? "no compute mode has been chosen for it."
      : byPath ? genieXUnitRefusal(model, requested) : null;
    if (unitRefusal) {
      const message = chosen
        ? `${model.displayName} cannot run in ${requested} mode: ${unitRefusal} Choose a compute mode for it on the Models screen.`
        : `${model.displayName} cannot load: ${unitRefusal} Choose a compute mode for it on the Models screen.`;
      this.lastError = message;
      throw adapterAttemptFailure(
        new Error(message),
        { backend: "geniex_llama_cpp", operation: "load" },
        "compatibility-refused",
        "The GenieX llama.cpp lane refused a compute mode this GGUF's declared quantization does not support.",
      );
    }
    try {
      const started = Date.now();
      const runtime = await npuLoadLlamaCpp(
        byPath
          ? {
              // The registry's own file, by path. The native side confines it to
              // LODNARB's models directory and checks it is a GGUF; nothing is
              // copied or registered with the model manager.
              modelPath: model.filePath,
              computeUnit: requested,
              contextSize: model.contextSize,
            }
          : {
              // Non-null by the guard above; the manager resolves the path itself.
              modelName: model.runtimeModelName as string,
              computeUnit: requested,
              contextSize: model.contextSize,
            },
      );

      // The manifest's own runtime, reported back by the native side. The
      // mirror of the QAIRT backend's check: a bundle that is not a GGUF must
      // never be run — or labelled — by this lane.
      if (runtime.manifestRuntimeId && runtime.manifestRuntimeId !== LLAMA_CPP_RUNTIME) {
        // A session WAS created before this refusal, so it has to go — and the
        // teardown's own answer goes into the message. `.catch(() => {})` here
        // meant a wrong-runtime refusal and a wrong-runtime refusal that ALSO
        // leaked a live session read identically to every layer above.
        const abort = await npuUnload();
        const stranded =
          abort.ownershipEmpty === true && !abort.errorCode && !abort.errorMessage
            ? ""
            : ` The refused session could not be released (${abort.errorMessage ?? "the runtime still reports ownership"}).`;
        throw new Error(
          `${model.displayName} is a ${runtime.manifestRuntimeId} model, not a GenieX llama.cpp (GGUF) model.${stranded}`,
        );
      }

      // A path load must come back as one. A runtime that answered a path
      // request any other way did not do what this row asked for, and its
      // session is not described by this row.
      if (byPath && runtime.loadSource !== "registry-path") {
        const abort = await npuUnload();
        const stranded =
          abort.ownershipEmpty === true && !abort.errorCode && !abort.errorMessage
            ? ""
            : ` The session could not be released (${abort.errorMessage ?? "the runtime still reports ownership"}).`;
        throw new Error(
          `The GenieX runtime did not confirm a path load of ${model.displayName} (reported ${runtime.loadSource ?? "nothing"}).${stranded}`,
        );
      }

      this.runtime = runtime;
      this.devices = runtime.deviceSelection ?? null;
      this.lastLoadMs = Date.now() - started;
      this.turnsSinceLoad = 0;
      this.successfulGeneration = false;
      this.successEvidence = null;
      this.evidencePersistenceError = null;
      this.evidenceDeclinedReason = null;
      this.loadedRef = model;
      // A new native session: whatever the shared scope believed the wrapper
      // held is gone with the old one. Cleared here rather than left for the
      // first generation to notice, because a stale owner would make that
      // generation reset a session that is already on its first turn.
      clearGenieXScope();
      // The session's own compute unit, taken from what the native side echoed
      // back rather than from what we asked for — LodnarbNpuModule resolves and
      // validates the alias before building LlmCreateInput, so its answer is
      // the one that describes the session. `requested` is the fallback for a
      // runtime that does not echo, and never the pending selector value.
      this.loadedComputeUnit = asComputeUnit(runtime.computeUnit) ?? requested;
      this.session = {
        serial: issueSessionSerial(),
        backend: "geniex_llama_cpp",
        modelId: model.id ?? null,
        installationKey: model.installationKey ?? null,
        filePath: model.filePath,
        computeUnit: this.loadedComputeUnit,
        loadFingerprint: this.loadFingerprint(model),
        loadedAt: Date.now(),
      };
      this.lastError = null;
    } catch (err) {
      this.loadedRef = null;
      this.session = null;
      this.runtime = null;
      this.devices = null;
      this.loadedComputeUnit = null;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.successfulGeneration = false;
      this.successEvidence = null;
      // Classified where the native rejection code is still attached. The
      // message is carried verbatim, which is what `describeGenieXFailure`
      // needs to find `rc=` in it on the Models screen.
      throw backendAttemptFailure(err, {
        backend: "geniex_llama_cpp",
        operation: "load",
      });
    }
  }

  loadedSession(): LoadedSessionIdentity | null {
    return this.session;
  }

  async generate(
    messages: BackendMessage[],
    options: BackendGenerateOptions,
    onToken?: (token: string) => void,
  ): Promise<BackendGenerateResult> {
    const model = this.loadedRef;
    if (!model) {
      throw adapterAttemptFailure(
        new Error("No GenieX llama.cpp model loaded."),
        { backend: "geniex_llama_cpp", operation: "generate" },
        "backend-unavailable",
        "This lane holds no loaded model, so it cannot generate. A run that reaches " +
          "this has no session for a cleanup receipt to attest to either, which is " +
          "where it stops.",
      );
    }
    const observedRuntime = this.runtime;
    const observedUnit = this.loadedComputeUnit;
    const started = Date.now();

    // Whose tokens are in the wrapper? This lane used to ask nothing: it read
    // no `conversationId`, had no `resetSession` for `resetConversationSession`
    // to call, and so appended every generation it was ever handed onto
    // whatever the shared native session already held. Because GenieX's chat
    // template is incremental after the first turn, that meant a background
    // memory-extraction pass — a standalone prompt whose instruction is "reply
    // with ONLY a valid JSON array", sent with `conversationId: null` — stayed
    // in the KV and kept the model answering ordinary messages in extraction
    // JSON. The decision also covers the lane handoff a one-hop fallback
    // performs, which no backend was asking about. See ./geniex-session-scope.
    const scope = genieXScopeDecision("geniex_llama_cpp", options.conversationId, {
      ...(options.requireFullRender === true ? { requireFullRender: true } : {}),
    });
    recordGenieXScopeDecision(scope);
    if (scope.reset) {
      await this.resetSessionOrFail();
    }
    // Recorded BEFORE the generation, so a generation that throws still leaves
    // an owner behind rather than an empty scope the next turn reads as a first
    // turn.
    noteGenieXScopeTurn("geniex_llama_cpp", options.conversationId);

    const unsubscribe = onToken ? onNpuToken(onToken) : null;

    // One object for the bridge call and the run record both, so what is
    // reported is what was sent. The lane's support table drops the penalty
    // WINDOW: `build_sampling_params` in the GenieX llama.cpp plugin never
    // assigns `penalty_last_n`, so llama.cpp's own default applies and nothing
    // LODNARB sends can widen it.
    const sampling = requestedSampling("geniex_llama_cpp", {
      temperature: options.temperature,
      penaltyRepeat: options.penaltyRepeat,
      ...chosenControls(options),
    });

    // The output limit against the context this runtime reports it built (the declared size
    // when it reports none), minus this prompt — estimated: the bridge exposes no tokenizer.
    // See ../output-limit.
    const outputLimit = refineOutputLimit(options.outputLimit, this.runtime?.contextSize ?? model.contextSize, {
      tokens: estimateTokens(messages),
      source: "estimate",
    });

    try {
      // The same native session the QAIRT lane drives — one LlmWrapper per
      // process, whichever runtime created it. Which is exactly why the scope
      // above is shared with that lane rather than tracked here.
      const result = await npuGenerate(messages, {
        maxTokens: outputLimit ? outputLimit.effective : options.maxTokens,
        temperature: options.temperature,
        // Lands on `common_params_sampling.penalty_repeat` — the same llama.cpp
        // field llama.rn sets, through the same `common_sampler_init`. This is
        // the one control that is genuinely identical across the two runtimes.
        repetitionPenalty: sampling.penaltyRepeat,
        ...chosenControls(sampling),
        enableThinking: options.enableThinking,
        streamTokens: !!onToken,
      });
      this.lastError = null;
      // A cancelled decode advanced `n_past` through the prefill and some
      // number of decoded tokens, but LODNARB persists no assistant message for
      // an interrupted turn — so the next array's last assistant is EARLIER
      // than the KV's and the incremental render would duplicate messages the
      // cache already holds. Same rule as the QAIRT lane.
      if (result.canceled === true) {
        markGenieXScopeDirty(GENIEX_DIRTY_REASONS.cancelled);
      }
      this.lastProfile = result;
      const successful = result.canceled !== true && !!result.text && (result.generatedTokens ?? 0) > 0;
      const successAt = Date.now();
      if (successful) this.successfulGeneration = true;

      const coldLoad = this.turnsSinceLoad === 0;
      this.turnsSinceLoad++;
      const run = recordRun({
        purpose: options.purpose,
        backend: "geniex_llama_cpp",
        backendLabel: "Qualcomm GenieX / llama.cpp",
        computeLabel: this.computeLabel(),
        modelName: model.displayName,
        modelId: model.id,
        artifactLabel: model.quant ? `GGUF ${model.quant}` : "GGUF",
        soc: this.runtime?.soc ?? undefined,
        runtimeVersion: this.runtime?.version ?? undefined,
        coldLoadMs: coldLoad ? (this.lastLoadMs ?? undefined) : undefined,
        reusedSession: !coldLoad,
        promptTokens: result.promptTokens,
        ttftMs: result.ttftMs,
        prefillTokensPerSecond: result.prefillSpeed,
        generatedTokens: result.generatedTokens,
        generatedChars: result.text?.length ?? 0,
        decodeTokensPerSecond: result.decodeSpeed,
        totalMs: Date.now() - started,
        stopReason: result.stopReason,
        ...(outputLimit ? { outputLimit } : {}),
        // What the runtime says it built, when it says; the requested size
        // otherwise. Never both averaged, never a guess.
        contextSize: this.runtime?.contextSize ?? model.contextSize,
        // This lane never trims: it sends the message array it was given and
        // lets the runtime refuse. `false` is therefore a fact about the run.
        historyTrimmed: false,
        // Sent, not attested: the plugin rebuilds its sampler per generate and
        // reports nothing about it back through the SDK.
        requestedSampling: sampling,
      });
      // Record execution metrics before storage I/O; evidence does not become generation latency.
      // Evidence failure must never turn a successful answer into execution failure.
      // Attempted for EVERY successful generation, including one from a bare
      // path or an incompletely provenanced row: the attempt is what produces
      // the reason, and the reason is the only thing that distinguishes "could
      // not record" from "recorded but does not match the current scope".
      if (successful) {
        try {
          const attempt = successfulComputeEvidence(model, observedRuntime, observedUnit,
            result, await getDeviceInfo(), successAt);
          this.evidenceDeclinedReason = attempt.declined;
          if (attempt.evidence) {
            if (this.loadedRef === model && this.runtime === observedRuntime) this.successEvidence = attempt.evidence;
            // Storage is needed only for a complete successful installed scope.
            const { saveComputeEvidence }: typeof import("../../storage/compute-evidence-store") =
              require("../../storage/compute-evidence-store");
            await saveComputeEvidence(attempt.evidence);
            this.evidencePersistenceError = null;
          }
        } catch (error) {
          this.evidencePersistenceError = error instanceof Error ? error.message : String(error);
        }
      }
      return {
        run,
        text: result.text,
        content: result.text,
        tokensPredicted: result.generatedTokens ?? 0,
        tokensPerSecond: result.decodeSpeed ?? 0,
        tokensEvaluated: result.promptTokens,
        stoppedByUser: result.canceled === true,
      };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      // The failure may have landed part-way through a prefill, so the next
      // turn cannot trust the incremental path. The exception is a reset that
      // failed — `resetSessionOrFail` has already marked the scope with its
      // own, more precise reason, and no generation ran to describe. Same rule,
      // same wording and same exception as the QAIRT lane.
      if (!isSessionResetFailure(err)) {
        markGenieXScopeDirty(GENIEX_DIRTY_REASONS.generationFailed);
      }
      // Idempotent, so a reset failure thrown above keeps its own
      // `session-reset` operation instead of being relabelled here.
      throw backendAttemptFailure(err, {
        backend: "geniex_llama_cpp",
        operation: "generate",
      });
    } finally {
      unsubscribe?.();
    }
  }

  /**
   * Reset the shared session, or fail in the reset's OWN terms.
   *
   * The QAIRT lane's method, word for word, because it is one wrapper and one
   * rule. Not swallowed: if the session cannot be cleared we must not generate
   * into it, because continuing would answer from a history the prompt does not
   * contain, which is the failure the scope decision exists to prevent. What
   * the catch adds is the CLASS: a reset failure is a different operation from
   * a generation, and `NPU_RESET_FAILED` is recognised and terminal rather than
   * an eligible generation failure. The dirty MARK is `resetSession`'s own, one
   * layer down, so a reset asked for by the session boundary gets it too.
   */
  private async resetSessionOrFail(): Promise<void> {
    try {
      await this.resetSession();
    } catch (err) {
      throw backendAttemptFailure(err, {
        backend: "geniex_llama_cpp",
        operation: "session-reset",
      });
    }
  }

  /**
   * Drops the GenieX conversation state, keeping the model loaded.
   *
   * The method whose ABSENCE was the defect: `resetConversationSession()` in
   * llm-engine calls `backend.resetSession?.()`, so a lane that does not define
   * it turns the session boundary's reset into a silent no-op — and the memory
   * extraction that boundary deliberately runs FIRST, relying on that reset to
   * erase it, stayed in the KV instead.
   *
   * Idempotent. The cost lands on the next generation, which re-prefills its
   * whole prompt rather than a tail.
   */
  async resetSession(): Promise<void> {
    try {
      await npuResetSession();
    } catch (err) {
      // The QAIRT lane's rule, in the same place: a reset nobody could confirm
      // leaves a wrapper whose contents are unknown, and marking it here rather
      // than in the per-generation caller is what gives the session boundary's
      // own reset the same treatment.
      markGenieXScopeDirty(GENIEX_DIRTY_REASONS.resetFailed);
      throw err;
    }
    clearGenieXScope();
  }

  /**
   * Stops an in-flight turn. Safe when nothing is running.
   *
   * Marks the shared session dirty, exactly as the QAIRT lane does, and that
   * parity is the fix rather than an extra precaution. This method used to call
   * `npuCancel()` alone and rely on the generation coming back with
   * `canceled: true` to mark the scope — so a cancel that landed after the
   * decode had already resolved left the lane continuing incrementally from
   * tokens no message array accounts for, while the other lane, driving the
   * SAME native wrapper, considered the identical event dirtying
   * (`docs/BUGS.md` #45).
   *
   * Unconditional for the reason the QAIRT lane states: by the time this
   * returns the runtime may have prefilled the whole prompt and decoded part of
   * an answer that will never be persisted as a message. Whether it actually
   * did is not knowable here, and guessing wrong leaves the cache silently
   * desynced. A mark that turns out to have been unnecessary costs one
   * re-prefill.
   */
  stop(): void {
    markGenieXScopeDirty(GENIEX_DIRTY_REASONS.cancelRequested);
    npuCancel();
  }

  /**
   * Releases the GenieX llama.cpp session and reports what the runtime said.
   *
   * The old body cleared every field in a `finally`, so a native teardown
   * failure left this backend reporting `loaded: false` with the weights still
   * resident — and returned `void`, so no caller could have told. This lane
   * carries the extra hazard that all four compute units share one native
   * `LlmWrapper` with the QAIRT lane: an HTP session that did not let go holds
   * the CDSP domain the next load needs, and reporting that as released is how
   * a fallback would walk straight into it.
   *
   * State is dropped only on a native ownership answer of empty. Does not
   * throw; see the `unload` contract in ./types.ts.
   */
  async unload(): Promise<BackendCleanupReceipt> {
    const requestedAt = Date.now();
    const session = this.session;
    if (!this.loadedRef || !session) {
      return cleanupReceipt({
        backend: "geniex_llama_cpp",
        session: null,
        requestedAt,
        completedAt: Date.now(),
        jsStateCleared: true,
        native: null,
        details: {
          lane: "geniex_llama_cpp",
          note: "No GenieX llama.cpp session was held by this backend.",
        },
      });
    }
    // Read before teardown: these describe the session being released, and
    // after a successful one there is nothing left to read them from.
    const unit = session.computeUnit;
    const deviceLines = this.devices?.lines?.join("\n") ?? "";
    const sawNoValidDevices = this.devices?.sawNoValidDevices === true;
    const native = await npuUnload();
    const released = native.ownershipEmpty === true && !native.errorCode && !native.errorMessage;
    if (released) {
      this.loadedRef = null;
      this.session = null;
      this.runtime = null;
      this.devices = null;
      this.loadedComputeUnit = null;
      this.lastLoadMs = null;
      this.turnsSinceLoad = 0;
      // The wrapper is gone, so the shared scope owns nothing. Only inside
      // `released`: a teardown that did not let go may still hold tokens, and
      // claiming an empty scope there would let the next generation skip the
      // reset it needs.
      clearGenieXScope();
      this.successfulGeneration = false;
      this.successEvidence = null;
      this.evidenceDeclinedReason = null;
    } else {
      // The wrapper survived a teardown meant to destroy it, and `releaseLlm`
      // cancels any in-flight generation BEFORE it tries — so what is still
      // resident includes a cancelled turn nothing accounts for. Same rule as
      // the QAIRT lane: leaving the scope as it stood described that session as
      // a clean continuation.
      markGenieXScopeDirty(GENIEX_DIRTY_REASONS.teardownUnconfirmed);
    }
    return cleanupReceipt({
      backend: "geniex_llama_cpp",
      session,
      requestedAt,
      completedAt: Date.now(),
      jsStateCleared: released,
      native,
      details: {
        lane: "geniex_llama_cpp",
        // The unit matters to a reader of a FAILED receipt: "HTP did not let
        // go" and "CPU did not let go" are different amounts of trouble for
        // the next load, because only the first is holding a CDSP session.
        computeUnit: unit,
        pinnedHtp: unit === "npu",
        sharesNativeWrapperWithQairt: true,
        sawNoValidDevices,
        deviceLines,
      },
    });
  }

  /**
   * What executed this turn, as honestly as the evidence allows.
   *
   * The requested alias is the claim; the logged device lines qualify it. A
   * session that asked for HTP and then logged "No valid devices found" ran on
   * something else entirely, and the label says so rather than repeating the
   * request back.
   */
  private computeLabel(): string {
    // The LOADED session's unit. Reading the pending selector here is what let
    // a turn produced by a pinned-HTP0 session be labelled "hybrid" because
    // somebody had since tapped hybrid in Diagnostics — a label describing a
    // session that did not exist yet. There is no session to label when nothing
    // is loaded, and generate() cannot be reached in that state.
    const unit = this.loadedComputeUnit;
    if (!unit) return "no session";
    const asked = COMPUTE_LABELS[unit];
    if (this.devices?.sawNoValidDevices) {
      return `${asked} — requested, but GenieX found no valid device`;
    }
    return asked;
  }

  getDiagnostics(): BackendDiagnostics {
    const available = this.isAvailable();
    const devices = this.devices;
    return {
      id: this.id,
      displayName: this.displayName,
      available,
      loaded: this.loadedRef !== null,
      unavailableReason: available
        ? null
        : !isNpuBuild()
          ? "No Qualcomm GenieX runtime in this build — GGUF models run on llama.cpp (CPU)."
          : (npuUnavailableReason() ??
            "The Qualcomm GenieX runtime has not been probed yet."),
      details: {
        // What the session was REQUESTED with. Named that way on purpose, as
        // on the QAIRT lane.
        requestedRuntime: this.runtime?.runtimeId ?? LLAMA_CPP_RUNTIME,
        // The LOADED session's compute unit — the source of truth for what is
        // actually running, and "n/a" rather than the pending value when there
        // is no session, so an unloaded backend never looks like a loaded one.
        requestedComputeUnit: this.loadedComputeUnit ?? "n/a",
        // What a load right now would use. Shown beside the above precisely so
        // a disagreement between them is visible instead of being resolved
        // silently in favour of whichever field a screen happened to read.
        pendingComputeUnit: this.getComputeUnit(this.loadedRef?.id),
        computeUnitStale:
          this.loadedComputeUnit !== null &&
          this.loadedComputeUnit !== this.getComputeUnit(this.loadedRef?.id),
        manifestRuntime: this.runtime?.manifestRuntimeId ?? "n/a",
        // How the session's model was addressed: by manager name or, for an
        // alternate registration (G22-M1), by the registry's own path.
        loadSource: this.runtime?.loadSource ?? "n/a",
        runtimeVersion: this.runtime?.version ?? "n/a",
        runtimePluginVersion: this.runtime?.llamaCppVersion ?? "n/a",
        soc: this.runtime?.soc ?? "unknown",
        modelPath: this.loadedRef?.filePath ?? "",
        // What the RUNTIME created the session over, beside what the row
        // records. Shown separately because they are stored by two different
        // conventions and the one place they were compared with `===` silently
        // declined every observation - see sameArtifactPath.
        nativeModelPath: this.runtime?.modelPath ?? "n/a",
        // Omitted rather than null when a record WAS made: `details` has no
        // null, and an empty string there would read as a reason nobody wrote.
        ...(this.evidenceDeclinedReason
          ? { evidenceDeclinedReason: this.evidenceDeclinedReason } : {}),
        installationKey: this.loadedRef?.installationKey ?? "",
        successfulGeneration: this.successfulGeneration,
        successEvidence: this.successEvidence ? JSON.stringify(this.successEvidence) : "",
        evidencePersistenceError: this.evidencePersistenceError ?? "",
        runtimeModelName: this.loadedRef?.runtimeModelName ?? "",
        contextSize: this.runtime?.contextSize ?? -1,
        // The device-binding evidence, and its own caveat. `hybrid` logs no
        // device list at all — an absent HTP0 there is silence, not a negative.
        sawHtpDevice: devices?.sawHtpDevice ?? false,
        sawHexagonBackend: devices?.sawHexagonBackend ?? false,
        sawNoValidDevices: devices?.sawNoValidDevices ?? false,
        deviceEvidenceScoped: devices?.scopedToThisLoad ?? false,
        deviceLines: devices?.lines?.join("\n") ?? "",
        // Never true here. `hybrid` is HTP+CPU by construction and GenieX
        // reports nothing about where a generation actually ran.
        computeAttested: false,
        lastError: this.lastError ?? "",
        ttftMs: this.lastProfile?.ttftMs ?? -1,
        prefillTokensPerSecond: this.lastProfile?.prefillSpeed ?? -1,
        decodeTokensPerSecond: this.lastProfile?.decodeSpeed ?? -1,
        stopReason: this.lastProfile?.stopReason ?? "n/a",
        // Session state, for the same reason the QAIRT lane reports it: this
        // lane shares that native session, and an answer rendered from a tail
        // of someone else's KV is unreadable without knowing whether the last
        // turn continued the session or re-prefilled it. The SAME block, from
        // the same reader, so the two probe screens cannot describe one wrapper
        // differently — which they could while each lane kept its own copy of
        // the last decision.
        ...genieXScopeDiagnostics(),
      },
    };
  }
}
