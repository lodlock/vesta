// Qualcomm NPU backend.
//
// The TypeScript half is real: availability, compatibility, diagnostics and
// the refusals are all decided here and are fully testable without a Qualcomm
// device. The native half — binding GenieX's Kotlin API — is only present in a
// build made with LODNARB_ENABLE_NPU=1, so `isAvailable()` is false in a default
// build and this backend claims nothing.
//
// It claims nothing under any doubt, either. `supports()` delegates to
// checkNpuCompatibility, which refuses on every unknown: an unreported
// chipset, an artifact that doesn't say what it was compiled for, a runtime
// older than the artifact needs. A backend that claims a model it cannot run
// turns a clean fallback to llama.cpp into a failed load, and the user has
// already waited for gigabytes by then.
//
// One doubt is weighed differently, and only one: a chipset the runtime's
// table does not list, for an artifact ALREADY INSTALLED here whose recorded
// target is this exact SoC id. `admissionFor()` tells the check which kind of
// caller it is answering — see NpuAdmission in models/npu-compat.
//
// ## What "NPU" is allowed to mean here
//
// GenieX exposes no post-hoc attestation — nothing in its API says "that
// generation executed on the Hexagon DSP". So the claim this backend makes is
// precisely the one it can support, and the diagnostics screen says so in those
// words. All four of these must hold before a run is labelled NPU:
//
//   1. the QAIRT plugin registered (the SDK returned a version for it)
//   2. the session was created with runtime_id = "qairt"
//   3. the session was created with compute_unit = "npu"
//   4. THIS backend's wrapper produced the tokens
//
// Plus one fact from the runtime rather than from us: the QAIRT plugin refuses
// to run anywhere else. Its own words are "qairt plugin only supports NPU
// inference; ignoring device='…'". So a successful create on that plugin is a
// strong claim — but it is still an inference from a successful create, not an
// attestation, and `computeAttested: false` in the diagnostics details says so.
//
// There is deliberately NO fallback. If QAIRT/NPU creation fails the error
// propagates. Falling back to the CPU while keeping the label is the exact bug
// this design exists to prevent; a CPU fallback with an honest warning is a
// later feature, not this one.
//
// See docs/NPU-BACKEND.md for the licensing position and the build setup.

import { checkNpuCompatibility } from "../../models/npu-compat";
import {
  canonicalChipset,
  type ChipsetIdentity,
  type RuntimeChipset,
} from "../../models/chipset-identity";
import {
  clearGenieXScope,
  genieXScopeDecision,
  genieXScopeDiagnostics,
  genieXScopeSnapshot,
  markGenieXScopeDirty,
  markGenieXScopeHistoryTrimmed,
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
import { isPromptTooLong } from "../../models/npu-errors";
import { estimateTokens, trimHistoryToFit, DEFAULT_QAIRT_CONTEXT_TOKENS } from "../context-budget";
import { refineOutputLimit } from "../output-limit";
import {
  isNpuBuild,
  isNpuRuntimeAvailable,
  npuRuntimeInfo,
  npuUnavailableReason,
  npuLoad,
  npuGenerate,
  npuUnload,
  npuResetSession,
  npuCancel,
  onNpuToken,
  type NpuRuntimeInfo,
  type NpuRawResult,
} from "../../native/npu";
import {
  cleanupReceipt,
  issueSessionSerial,
  type BackendCleanupReceipt,
  type LoadedSessionIdentity,
} from "../cleanup-receipt";
import type {
  BackendDiagnostics,
  BackendGenerateOptions,
  BackendGenerateResult,
  BackendMessage,
  BackendModelRef,
  ModelBackend,
} from "./types";

export class QualcommNpuBackend implements ModelBackend {
  readonly id = "qualcomm_npu";
  readonly displayName = "Qualcomm Hexagon NPU";

  private runtime: NpuRuntimeInfo | null = null;
  private loadedRef: BackendModelRef | null = null;
  /**
   * The identity of the LIVE session, with its process-wide serial.
   *
   * Kept beside `loadedRef` rather than derived from it on demand, because a
   * cleanup receipt has to name the session that existed when teardown was
   * requested — and after a successful teardown `loadedRef` is gone. The
   * serial is what distinguishes a receipt for this session from one for the
   * identical model reloaded afterwards.
   */
  private session: LoadedSessionIdentity | null = null;
  private lastError: string | null = null;
  private lastProfile: NpuRawResult | null = null;
  private lastLoadMs: number | null = null;
  private turnsSinceLoad = 0;

  /**
   * Who the resident KV belongs to. Three states, all load-bearing:
   *   undefined  the session holds NOTHING — freshly created, or just reset.
   *              Anyone may claim it without a reset.
   *   null       claimed by a generation that declared no conversation (a
   *              background extraction). A real conversation must reset first.
   *   string     claimed by that conversation, and only it may continue.
   *
   * The empty state is distinct from "owned by nobody" on purpose: collapsing
   * them made every first turn after a load reset a session that was already
   * clean, paying a full re-prefill to reach the state it was in.
   *
   * This exists because the QAIRT chat template is incremental: on any turn
   * after the first it renders ONLY the messages following the last assistant
   * one, trusting the session to already hold the rest. Handing it a different
   * conversation does not fail — it appends, and the model answers with the
   * previous chat still in its attention. So the session gets an owner, and a
   * generation for anyone else resets it first.
   */
  // The session's conversation owner and its dirty flag moved to
  // ./geniex-session-scope: both are properties of the ONE native LlmWrapper,
  // which the GenieX llama.cpp lane drives too. Tracked per backend instance,
  // the two lanes could disagree about one shared resource — and did, because
  // that lane tracked nothing at all.
  // The decision the shared session last acted on moved to the scope module
  // too. It used to live here as `lastScopeDecision`, and the GenieX llama.cpp
  // lane kept its own copy of the same thing — so the two probe screens could
  // name two different "last rule" values for one wrapper, which is the same
  // divergence as tracking the owner twice.

  /**
   * Set when the session may hold tokens that no message array accounts for —
   * a cancelled generation, or a failure part-way through. The next generation
   * resets rather than trusting the incremental path.
   *
   * Cancellation is the case that motivates it: `stopStream` breaks the decode
   * loop after `n_past` has already advanced through the full prompt prefill
   * and some number of decoded tokens, but LODNARB persists no assistant message
   * for an interrupted turn. The next array's last assistant is therefore
   * EARLIER than the KV's, so the incremental render would re-send a user
   * message the cache already holds — silently duplicated at the wrong
   * positions, with no error anywhere.
   */


  /**
   * The bundle's own context capacity, as the loader read it out of
   * metadata.json's graph names. Null when the bundle did not say.
   *
   * Preferred over the model row's declared `contextSize` because this one is
   * the number the runtime actually enforces.
   */
  private bundleContextTokens: number | null = null;

  /** Whether the last turn had to drop old messages to fit. For diagnostics. */
  private lastTurnTrimmed = false;

  /** The chipset this device reports, needed to match an artifact's target. */
  private soc: string | null = null;

  /**
   * The runtime's own chipset vocabulary, once it has been read. `undefined`
   * means "not asked yet" and is passed through as such — see
   * NpuDevice.chipsets, where the three states are load-bearing.
   */
  private chipsets: RuntimeChipset[] | undefined = undefined;

  constructor(soc: string | null = null) {
    this.soc = soc;
  }

  /** The device's chipset, once device-caps has read it. */
  setSoc(soc: string | null): void {
    this.soc = soc;
  }

  /**
   * Feeds in the runtime's own chipset table so the two sources can be
   * cross-checked. Called once, after the probe.
   */
  setRuntimeChipsets(known: RuntimeChipset[] | undefined): void {
    this.chipsets = known;
  }

  /**
   * This device's chipset as one canonical id, resolved through the runtime's
   * own table — with the raw strings both sources reported kept alongside it.
   * Null only when the device reports no chipset at all.
   */
  chipsetIdentity(): ChipsetIdentity | null {
    return canonicalChipset(this.soc, this.chipsets);
  }

  isAvailable(): boolean {
    return isNpuRuntimeAvailable();
  }

  private device() {
    return {
      soc: this.soc,
      runtimeAvailable: this.isAvailable(),
      runtimeVersion: this.runtime?.version ?? npuRuntimeInfo()?.version ?? null,
      chipsets: this.chipsets,
    };
  }

  private modelFor(model: BackendModelRef) {
    return {
      artifact: model.artifact,
      targetSoc: model.targetSoc ?? null,
      runtimeVersion: model.runtimeVersion ?? null,
      displayName: model.displayName,
    };
  }

  /**
   * Whether this ref came from a model already installed on this device.
   *
   * Read off the ref rather than passed in, because the two kinds of caller
   * are already distinguishable and neither has to remember to say so. A
   * registry row carries its `id` and the `backend` column its install wrote;
   * the install-time gates in model-store (`runNpuInstall`, `importNpuBundle`)
   * build a ref with neither, out of a catalog or hub entry, for an artifact
   * that is not here yet. That is the asymmetry NpuAdmission exists for: the
   * chipset table's silence must not veto a bundle already on the device whose
   * target is this exact chip, and must still veto spending gigabytes on one.
   */
  private admissionFor(model: BackendModelRef): {
    installed: boolean;
    chipsetOverride: boolean;
  } {
    return {
      installed: model.id !== undefined || model.backend === "qualcomm_npu",
      // Read off the ref for the same reason: the row carries the decision the
      // local import recorded, and no backend may invent one.
      chipsetOverride: model.chipsetOverride === true,
    };
  }

  supports(model: BackendModelRef): boolean {
    return checkNpuCompatibility(
      this.modelFor(model),
      this.device(),
      this.admissionFor(model),
    ).ok;
  }

  /** The reason this model is refused, for the UI. Null when it is accepted. */
  refusalFor(model: BackendModelRef): string | null {
    const check = checkNpuCompatibility(
      this.modelFor(model),
      this.device(),
      this.admissionFor(model),
    );
    return check.ok ? null : check.message;
  }

  async load(model: BackendModelRef): Promise<void> {
    // Checked again here, not just in supports(): load() is reachable directly
    // and an incompatible artifact must never reach the runtime.
    if (!this.supports(model)) {
      const reason = this.refusalFor(model) ?? "Not supported on this device.";
      this.lastError = reason;
      // A refusal taken before the runtime was called at all, so there is no
      // native code to read and the class is stated rather than looked up.
      // `compatibility-refused` is exactly what it is, and the contract makes
      // it eligible — which costs nothing here, because a refusal that created
      // no session cannot satisfy the executor's cleanup gate either.
      throw adapterAttemptFailure(
        new Error(reason),
        { backend: "qualcomm_npu", operation: "load" },
        "compatibility-refused",
        "The QAIRT lane refused this artifact before calling the runtime: " +
          "chipset, artifact or installation admission did not accept it.",
      );
    }
    try {
      const started = Date.now();
      const runtime = await npuLoad({
        // A bundle is addressed by NAME — the model manager owns its layout and
        // resolves the paths. The path is a fallback for a bundle it doesn't
        // know, and is never how a catalog install is loaded.
        modelName: model.runtimeModelName ?? null,
        modelPath: model.filePath,
        tokenizerPath: model.tokenizerPath ?? null,
      });

      // The manifest's own runtime, reported back by the native side. A
      // mismatch here means the session was created against something that is
      // not a Qualcomm AI Engine Direct bundle, and nothing after this point
      // may call itself NPU.
      if (
        runtime.manifestRuntimeId &&
        runtime.manifestRuntimeId !== "qairt"
      ) {
        // As on the GenieX lane: the session exists by now, so the refusal
        // reports whether it actually went away.
        const abort = await npuUnload();
        const stranded =
          abort.ownershipEmpty === true && !abort.errorCode && !abort.errorMessage
            ? ""
            : ` The refused session could not be released (${abort.errorMessage ?? "the runtime still reports ownership"}).`;
        throw new Error(
          `${model.displayName} is a ${runtime.manifestRuntimeId} model, not a Qualcomm NPU bundle.${stranded}`,
        );
      }

      this.runtime = runtime;
      this.lastLoadMs = Date.now() - started;
      this.turnsSinceLoad = 0;
      this.loadedRef = model;
      this.session = {
        serial: issueSessionSerial(),
        backend: "qualcomm_npu",
        modelId: model.id ?? null,
        installationKey: model.installationKey ?? null,
        filePath: model.filePath,
        // QAIRT is only ever created with compute_unit = "npu"; the unit is
        // pinned in Kotlin and is not a per-load choice on this lane.
        computeUnit: "npu",
        // This lane declares no `loadFingerprint`: QAIRT's compute unit and
        // context length are fixed inside the bundle's own graph metadata, so
        // nothing outside the model ref varies its session. Null is the same
        // answer `fingerprintFor` gives for it in the engine.
        loadFingerprint: null,
        loadedAt: Date.now(),
      };
      this.lastError = null;
      // A fresh create starts at n_past = 0 with is_first_turn set, so the
      // session holds nothing and the first generation may claim it without
      // paying for a reset.
      clearGenieXScope();
      this.lastTurnTrimmed = false;
      // -1 is the loader's "could not read the bundle", which must stay null
      // here rather than becoming a number nobody measured.
      this.bundleContextTokens =
        typeof runtime.bundleContextTokens === "number" &&
        runtime.bundleContextTokens > 0
          ? runtime.bundleContextTokens
          : null;
    } catch (err) {
      this.loadedRef = null;
      this.session = null;
      this.runtime = null;
      this.lastError = err instanceof Error ? err.message : String(err);
      // Classified HERE, where the native rejection code is still attached and
      // where the lane and the operation are known for certain. The message is
      // carried verbatim: `model-store` renders an activation failure through
      // `describeGenieXFailure`, which reads `rc=` out of it.
      throw backendAttemptFailure(err, { backend: "qualcomm_npu", operation: "load" });
    }
  }

  loadedSession(): LoadedSessionIdentity | null {
    return this.session;
  }

  isLoaded(): boolean {
    return this.loadedRef !== null;
  }

  async generate(
    messages: BackendMessage[],
    options: BackendGenerateOptions,
    onToken?: (token: string) => void,
  ): Promise<BackendGenerateResult> {
    const model = this.loadedRef;
    if (!model) {
      throw adapterAttemptFailure(
        new Error("No NPU model loaded."),
        { backend: "qualcomm_npu", operation: "generate" },
        "backend-unavailable",
        "This lane holds no loaded model, so it cannot generate. A run that reaches " +
          "this has no session for a cleanup receipt to attest to either, which is " +
          "where it stops.",
      );
    }
    const started = Date.now();

    // Whose tokens are in the cache? The incremental chat template will render
    // only the tail of `messages` unless the session is on its first turn, so a
    // session holding someone else's conversation — or another LANE's tokens,
    // or tokens from a cancelled turn that no message array accounts for — has
    // to be cleared BEFORE the prompt is built, not after it goes wrong.
    //
    // The rule itself lives in ./geniex-session-scope because the session is
    // shared with the GenieX llama.cpp lane. The caller's value is passed
    // through UNCHANGED — this lane used to collapse "never said" (`undefined`)
    // onto "no conversation" (`null`) with a `?? null`, which wrote a different
    // owner into one shared scope than the other lane writes for the same
    // input. Both are unowned and both reset, so nothing about the behaviour
    // changes; what changes is that one wrapper now has one description of what
    // it holds.
    const conversationId = options.conversationId;
    const scope = genieXScopeDecision("qualcomm_npu", conversationId, {
      ...(options.requireFullRender === true ? { requireFullRender: true } : {}),
    });
    recordGenieXScopeDecision(scope);
    if (scope.reset) {
      await this.resetSessionOrFail();
    }
    noteGenieXScopeTurn("qualcomm_npu", conversationId);

    // Subscribe only when someone is watching, so an unwatched turn doesn't pay
    // a bridge hop per token.
    const unsubscribe = onToken ? onNpuToken(onToken) : null;

    // Built ONCE, from the options this turn was handed, and used for both the
    // bridge calls below and the run record further down — so the diagnostics
    // line describes the bytes that crossed the bridge rather than a second
    // reading of the same options that could drift from it. The lane's support
    // table drops what QAIRT cannot carry: no penalty window, no stop list.
    const sampling = requestedSampling("qualcomm_npu", {
      temperature: options.temperature,
      penaltyRepeat: options.penaltyRepeat,
      ...chosenControls(options),
    });

    // The output limit against the number QAIRT actually enforces — the bundle's compiled
    // `max_cl`, which can be smaller than the engine's context size — minus this prompt. The
    // bridge exposes no tokenizer, so the prompt is estimated (it errs high: the limit errs small).
    // Decode past `max_cl` is not possible on this lane; this keeps "requested vs effective"
    // describing what was really sent. See ../output-limit.
    let outputLimit = refineOutputLimit(options.outputLimit, this.usableContextTokens(), {
      tokens: estimateTokens(messages),
      source: "estimate",
    });
    let maxTokens = outputLimit ? outputLimit.effective : options.maxTokens;

    try {
      this.lastTurnTrimmed = false;
      let result;
      try {
        result = await npuGenerate(messages, {
          maxTokens,
          temperature: options.temperature,
          // `SamplerConfig.repetitionPenalty`, the one anti-loop control this
          // lane has. Genie's sampler, not llama.cpp's, so the convention is
          // shared and the implementation is not — see SAMPLER_SUPPORT.
          repetitionPenalty: sampling.penaltyRepeat,
          ...chosenControls(sampling),
          // Forwarded verbatim, including `undefined`: the bridge reads it
          // with `optBoolean("enableThinking", true)`, so an absent value is
          // the SDK's own default rather than a LODNARB decision. Assist mode
          // and a user's "Thinking off" both arrive here as `false`, and
          // GenieX applies it in `applyChatTemplate(..., enableThinking, ...)`.
          // What this lane cannot do is report back what it did with it — see
          // THINKING_SWITCH_LANES.
          enableThinking: options.enableThinking,
          streamTokens: !!onToken,
        });
      } catch (err) {
        // Anything that is not an overflow refusal may have left the session
        // part-way through a prefill. Rethrown unmarked: the outer catch marks
        // the scope dirty for EVERY failure out of this body, including the
        // retry's own below, which is what `docs/BUGS.md` #44 was — the mark
        // lived only here, so a second `npuGenerate` that threw left the scope
        // recording a clean continuation of a session holding a part-way
        // prefill.
        if (!isPromptTooLong(err)) throw err;
        // Refused at prefill: nothing was generated and the KV is untouched by
        // this attempt, but it still holds whatever came before. Clear it, drop
        // the oldest turns so the prompt fits on its own, and try ONCE more.
        // Exactly once — a loop here would re-trim a prompt already at its
        // floor and hammer the device on a conversation that cannot fit.
        await this.resetSessionOrFail();
        const trim = trimHistoryToFit(
          messages,
          this.usableContextTokens(),
          options.maxTokens ?? 0,
        );
        this.lastTurnTrimmed = trim.trimmed;
        noteGenieXScopeTurn("qualcomm_npu", conversationId);
        // The trim is a fact about the SESSION, not about this turn: the KV is
        // now built from a history shorter than the array LODNARB keeps sending,
        // and stays that way until a reset. `lastTurnTrimmed` above answers
        // "did this turn trim", which is a different question and the only one
        // the run record should carry.
        if (trim.trimmed) markGenieXScopeHistoryTrimmed(trim.dropped);
        // Re-resolved against the prompt actually sent on the retry.
        outputLimit = refineOutputLimit(options.outputLimit, this.usableContextTokens(), {
          tokens: estimateTokens(trim.messages),
          source: "estimate",
        });
        maxTokens = outputLimit ? outputLimit.effective : options.maxTokens;
        result = await npuGenerate(trim.messages, {
          maxTokens,
          temperature: options.temperature,
          // The same sampler as the first attempt. A retry that silently
          // dropped the penalty would be the one generation most likely to
          // loop running with the control off.
          repetitionPenalty: sampling.penaltyRepeat,
          ...chosenControls(sampling),
          enableThinking: options.enableThinking,
          streamTokens: !!onToken,
        });
      }
      this.lastError = null;
      this.lastProfile = result;

      // Only reached because THIS backend created the session and produced the
      // tokens — which, with the pinned runtime and compute unit, is the entire
      // basis on which anything may say "NPU".
      const coldLoad = this.turnsSinceLoad === 0;
      this.turnsSinceLoad++;
      const run = recordRun({
        purpose: options.purpose,
        backend: "qualcomm_npu",
        backendLabel: "Qualcomm GenieX / QAIRT",
        computeLabel: "Hexagon HTP / NPU",
        modelName: model.displayName,
        modelId: model.id,
        artifactLabel: model.quant
          ? `${model.quant} context bundle`
          : "context bundle",
        soc: this.soc ?? undefined,
        runtimeVersion: this.runtime?.version ?? undefined,
        // The load cost belongs to the FIRST turn after a load; a warm turn
        // reused the session and must not re-report it.
        coldLoadMs: coldLoad ? (this.lastLoadMs ?? undefined) : undefined,
        reusedSession: !coldLoad,
        // The runtime's own measurements; absent stays absent.
        promptTokens: result.promptTokens,
        ttftMs: result.ttftMs,
        prefillTokensPerSecond: result.prefillSpeed,
        generatedTokens: result.generatedTokens,
        generatedChars: result.text?.length ?? 0,
        decodeTokensPerSecond: result.decodeSpeed,
        totalMs: Date.now() - started,
        stopReason: result.stopReason,
        ...(outputLimit ? { outputLimit } : {}),
        contextSize: this.usableContextTokens(),
        // Set above, for THIS turn: false on entry, true only if the
        // prompt-too-long retry actually dropped turns.
        historyTrimmed: this.lastTurnTrimmed,
        // What was SENT, not what Genie applied: the plugin reports no sampler
        // back, so there is nothing here to attest with.
        requestedSampling: sampling,
      });
      // A cancelled turn leaves decoded tokens resident that no future message
      // array will account for — LODNARB persists no assistant message for it. So
      // the session is no longer a continuation of any history we can send, and
      // the next generation must start it over.
      if (result.canceled === true) {
        markGenieXScopeDirty(GENIEX_DIRTY_REASONS.cancelled);
      }

      return {
        run,
        text: result.text,
        content: result.text,
        // Absent when the runtime didn't report it — see NpuRawResult.
        tokensPredicted: result.generatedTokens ?? 0,
        tokensPerSecond: result.decodeSpeed ?? 0,
        tokensEvaluated: result.promptTokens,
        stoppedByUser: result.canceled === true,
      };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      // One mark for every way this body can fail, which is the dirty rule
      // both lanes now share: a throw anywhere between the first `npuGenerate`
      // and the return may have left the session part-way through a prefill,
      // so the next turn cannot trust the incremental path. The exception is a
      // reset that failed — `resetSessionOrFail` has already marked the scope
      // with its own, more precise reason, and no generation ran to describe.
      if (!isSessionResetFailure(err)) {
        markGenieXScopeDirty(GENIEX_DIRTY_REASONS.generationFailed);
      }
      // Classified at the point of observation. Idempotent, so the reset
      // failure thrown above keeps its own `session-reset` operation rather
      // than being relabelled a generation failure on the way out.
      throw backendAttemptFailure(err, {
        backend: "qualcomm_npu",
        operation: "generate",
      });
    } finally {
      unsubscribe?.();
    }
  }

  /**
   * Reset the shared session, or fail in the reset's OWN terms.
   *
   * Both places a generation resets — the scope decision before the prompt is
   * built, and the overflow retry — go through this, so a reset failure can
   * never reach the generation catch as an unclassified error. Two things are
   * load-bearing:
   *
   * - **The class.** A reset is a DIFFERENT operation from a generation: a
   *   wrapper whose retained state could not be dropped may not be generated on
   *   by any lane, so `NPU_RESET_FAILED` is recognised and terminal rather than
   *   an eligible generation failure a fallback would act on.
   * The dirty MARK is `resetSession`'s own, one layer down, so a reset asked
   * for by the session boundary gets it too. It was the overflow retry's
   * unguarded `resetSession()` that made the class a hole: the failure arrived
   * at the generation catch and was labelled a generation failure of a
   * generation that never ran.
   */
  private async resetSessionOrFail(): Promise<void> {
    try {
      await this.resetSession();
    } catch (err) {
      throw backendAttemptFailure(err, {
        backend: "qualcomm_npu",
        operation: "session-reset",
      });
    }
  }

  /**
   * Stops an in-flight turn. Safe when nothing is running.
   *
   * Marks the session dirty unconditionally: by the time this returns, the
   * runtime may have prefilled the whole prompt and decoded part of an answer
   * that will never be persisted as a message. Whether it actually did is not
   * knowable here, and guessing wrong leaves the cache silently desynced.
   */
  stop(): void {
    // The reason describes THIS event. It used to read "a teardown did not
    // confirm release of this session", copied from the unload path, so the
    // one line Diagnostics prints to explain a reset named an event that had
    // not happened. It now comes from the shared list, so the other lane —
    // which marks the same event on the same wrapper — cannot word it
    // differently.
    markGenieXScopeDirty(GENIEX_DIRTY_REASONS.cancelRequested);
    npuCancel();
  }

  /**
   * Drops the QAIRT conversation state, keeping the model loaded.
   *
   * Idempotent and safe with nothing loaded. The cost lands on the next
   * generation, which re-prefills its whole prompt rather than a tail.
   */
  async resetSession(): Promise<void> {
    try {
      await npuResetSession();
    } catch (err) {
      // A reset nobody could confirm leaves a wrapper whose contents are
      // unknown. Marked HERE rather than in the per-generation caller, so that
      // every caller gets the rule: `resetConversationSession()` at the session
      // boundary calls this method directly, and a failure there used to leave
      // the scope describing the session the reset had been asked to erase.
      markGenieXScopeDirty(GENIEX_DIRTY_REASONS.resetFailed);
      throw err;
    }
    clearGenieXScope();
  }

  /**
   * The context the RUNTIME will enforce: the bundle's own `max_cl` where it
   * could be read, and only then the declared fallback.
   */
  private usableContextTokens(): number {
    if (this.bundleContextTokens && this.bundleContextTokens > 0) {
      return this.bundleContextTokens;
    }
    return this.loadedRef?.contextSize ?? DEFAULT_QAIRT_CONTEXT_TOKENS;
  }

  /**
   * Releases the QAIRT session and reports what the runtime said.
   *
   * Two things changed here and both are the point. The old body cleared
   * `loadedRef` in a `finally`, so a native teardown failure left this backend
   * reporting `loaded: false` — which made `llm-engine.isLoaded()` false and
   * the store's `runtimeFault` check see a clean slot, over weights that were
   * still resident. And it returned `void`, so there was nothing for a caller
   * to read even if it had wanted to. Now the native report decides: this
   * process's state is dropped only when the native layer says its own session
   * slot is empty, and otherwise everything is left exactly as it stands so
   * the existing fault path fires and a retried unload can try `destroy()`
   * again.
   *
   * Does not throw. A teardown failure is a receipt, because a rejection loses
   * the steps and the ownership answer the caller has to refuse on.
   */
  async unload(): Promise<BackendCleanupReceipt> {
    const requestedAt = Date.now();
    const session = this.session;
    if (!this.loadedRef || !session) {
      // Idempotent, and honest about it: nothing was loaded, which is not a
      // release and must never stand in for one that failed earlier.
      return cleanupReceipt({
        backend: "qualcomm_npu",
        session: null,
        requestedAt,
        completedAt: Date.now(),
        jsStateCleared: true,
        native: null,
        details: { lane: "qairt", note: "No QAIRT session was held by this backend." },
      });
    }
    const native = await npuUnload();
    const released = native.ownershipEmpty === true && !native.errorCode && !native.errorMessage;
    if (released) {
      this.loadedRef = null;
      this.session = null;
      this.runtime = null;
      this.lastLoadMs = null;
      this.turnsSinceLoad = 0;
      clearGenieXScope();
      this.bundleContextTokens = null;
    } else {
      // The wrapper survived a teardown that was supposed to destroy it, and
      // `releaseLlm` cancels any in-flight generation BEFORE it tries — so
      // whatever is still resident now includes a cancelled turn nothing
      // accounts for. Leaving the scope as it stood described that session as a
      // clean continuation; the next generation on either lane would have
      // rendered a tail onto it.
      markGenieXScopeDirty(GENIEX_DIRTY_REASONS.teardownUnconfirmed);
    }
    return cleanupReceipt({
      backend: "qualcomm_npu",
      session,
      requestedAt,
      completedAt: Date.now(),
      // Reported, never used as the proof: the derivation requires the native
      // ownership answer as well, so a cleared reference cannot promote itself.
      jsStateCleared: released,
      native,
      details: {
        lane: "qairt",
        runtimeId: this.runtime?.runtimeId ?? "qairt",
        // Carried because QAIRT's KV is append-only and conversation-scoped:
        // a session that did not go away still holds this conversation's cache.
        sessionConversationId:
          session && !released
            ? (genieXScopeSnapshot().conversationId ?? "none")
            : "cleared",
        sessionDirty: released ? false : genieXScopeSnapshot().dirty,
        bundleContextTokens: this.bundleContextTokens ?? -1,
      },
    });
  }

  getDiagnostics(): BackendDiagnostics {
    const available = this.isAvailable();
    const info = this.runtime ?? npuRuntimeInfo();
    const identity = this.chipsetIdentity();
    return {
      id: this.id,
      displayName: this.displayName,
      available,
      loaded: this.loadedRef !== null,
      unavailableReason: available
        ? null
        : // Three genuinely different situations, told apart rather than
          // flattened into "unavailable": no bridge in this build, a bridge
          // that could not start (with the SDK's own words), or a bridge that
          // has not been asked yet.
          !isNpuBuild()
          ? "No Qualcomm NPU runtime in this build — models run on llama.cpp."
          : (npuUnavailableReason() ??
            "The Qualcomm runtime has not been probed yet."),
      details: {
        // Raw first, canonical second, and both always shown. The canonical id
        // is what the compatibility guard compares; the raw strings are how we
        // find out what Qualcomm actually reported when it refuses.
        soc: this.soc ?? "unknown",
        runtimeChipset:
          identity === null
            ? "unknown"
            : !identity.tableConsulted
              ? "not checked"
              : (identity.runtimeName ?? "not recognised"),
        runtimeChipsetAliases: identity?.aliases.join(", ") || "n/a",
        canonicalChipset: identity?.canonical ?? "unknown",
        // What the runtime's table actually holds. Only useful in one
        // situation, and that is the situation it exists for: when the chip is
        // NOT in the table, every field above goes blank and this is the only
        // thing on the screen that says what Qualcomm did report.
        runtimeChipsetTable: this.chipsets
          ? this.chipsets
              .slice(0, 12)
              .map((c) => c.name)
              .join(", ") || "empty"
          : "not read",
        runtimeVersion: info?.version ?? "n/a",
        // What the session was REQUESTED with. Named that way on purpose.
        requestedRuntime: info?.runtimeId ?? "qairt",
        requestedComputeUnit: info?.computeUnit ?? "npu",
        manifestRuntime: info?.manifestRuntimeId ?? "n/a",
        // The honesty flag the diagnostics screen turns into a sentence: NPU
        // execution is inferred from a successful QAIRT+NPU create, not
        // attested by the runtime afterwards.
        computeAttested: false,
        modelPath: this.loadedRef?.filePath ?? "",
        lastError: this.lastError ?? "",
        // The runtime's own numbers from the last turn, or absent.
        ttftMs: this.lastProfile?.ttftMs ?? -1,
        prefillTokensPerSecond: this.lastProfile?.prefillSpeed ?? -1,
        decodeTokensPerSecond: this.lastProfile?.decodeSpeed ?? -1,
        stopReason: this.lastProfile?.stopReason ?? "n/a",
        // Session state, because "prompt too long" is unreadable without it:
        // the same prompt fits or does not depending on what the KV already
        // holds and on the bundle's own ceiling. One block, read from the
        // shared scope by the same function the other lane reads it with, so
        // the two probe screens cannot describe one wrapper differently.
        ...genieXScopeDiagnostics(),
        // The bundle's own number where it could be read, so a disagreement
        // with the model row is visible rather than fatal-and-silent.
        bundleContextTokens: this.bundleContextTokens ?? -1,
        declaredContextTokens: this.loadedRef?.contextSize ?? -1,
        usableContextTokens: this.loadedRef ? this.usableContextTokens() : -1,
        lastTurnHistoryTrimmed: this.lastTurnTrimmed,
      },
    };
  }
}
