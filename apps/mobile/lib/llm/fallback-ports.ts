/**
 * The real ports the fallback executor runs on, and the one entry point the
 * request pipeline calls.
 *
 * Everything that touches the device lives here; `fallback-executor.ts` holds
 * the sequencing and the contract calls and nothing else. That split is what
 * makes the executor testable with fakes and keeps the dev failure-injection
 * seam out of its call path entirely (see `fallback-failure-injection.ts`).
 *
 * Every reader below is an EXISTING one. Nothing here adds a second way to ask
 * a question something already answers:
 *
 *   loaded session        `llm-engine.loadedSession()`
 *   teardown + receipts   `llm-engine.unloadModel()`
 *   planner input         `gatherModelExecutionSnapshot()` — the read-only
 *                         adapter, re-run per attempt so no stale snapshot is
 *                         treated as authority
 *   profile               `getFallbackProfile()`
 *   payload               `FileSystem.getInfoAsync` / `npuBundleInfo`, the same
 *                         two checks `runActivation` makes before a load
 *   thinking preference   `turnThinkingMode()`, which reads the LOADED row
 *   cancellation          `llm-engine.stopRequestedBy(owner)`
 *   sticky session        `fallback-session.currentFallbackSession()` — the
 *                         claim on what is loaded, which is what makes "one
 *                         hop per session" enforceable
 *   the load              `llm-engine.loadModel()` with `backendModel`, plus
 *                         the pinned `computeUnit` for the GenieX lane
 */

import { isGenieXPathRegistration } from "../models/geniex-gguf-lane";
import * as FileSystem from "expo-file-system/legacy";
import {
  generate,
  loadModel,
  loadedSession,
  unloadModel,
  stopGeneration,
  stopRequestedBy,
} from "./llm-engine";
import {
  currentGenerationProgress,
  describeGenerationProgress,
} from "./generation-progress";
import { turnThinkingMode } from "./thinking-mode";
import { recordFallbackExecution } from "./fallback-attempt-log";
import {
  runGenerationWithFallback,
  type FallbackExecutorPorts,
  type FallbackGenerationRequest,
  type FallbackGenerationResult,
} from "./fallback-executor";
import { applyFailureInjection } from "./fallback-failure-injection";
import {
  clearFallbackSession,
  currentFallbackSession,
  markFallbackSession,
  markFallbackSessionStalled,
  releaseFallbackSessionClaim,
} from "./fallback-session";
import { cleanupAuthorization, type LoadedSessionIdentity } from "./cleanup-receipt";
import type { FallbackRetryPrimaryPorts } from "./fallback-retry-primary";
import {
  claimIsLive,
  transitionEngineOwner,
  type EngineClaim,
} from "./engine-owner";
import { backendModelRef } from "./backends/registry";
import { getFallbackProfile } from "../models/fallback-profile-settings";
import { isNpuBuild, npuBundleInfo } from "../native/npu";
import { isNpuModel } from "../models/npu-compat";
import { getPerfSettings, perfToLlmOptions } from "./perf-config";
import { requestFallbackConsent } from "../store/fallback-consent-store";
import { closeStallRecovery, requestStallRecovery } from "../store/stall-recovery-store";
import { clearRuntimeBlock, markRuntimeBlocked } from "./runtime-block";
import type { FreshCheck } from "../models/fallback-execution-contract";
import { modelParts } from "../bigmoe/parts";
import { useThreadRoutingStore } from "../store/thread-routing-store";
import type { InstalledModel } from "../models/types";
import type { FallbackOption } from "../models/fallback-profile";
import { endedReceipt, holdsNothing } from "./holds-nothing";
import { timedLoad } from "./load-times";

/**
 * Whether the fallback decision may ASK the user anything on this surface.
 *
 * Chat renders the dialog; the spoken assist surface does not. See
 * `requestFallbackConsent`.
 */
export interface FallbackSurface {
  interactive: boolean;
  /**
   * The engine claim the turn that asked for this run is holding.
   *
   * Required, and it is what makes the run's cancellation latch honest. The
   * latch used to read `userStopRequested()` — a process-global flag — so a
   * Stop aimed at ANOTHER surface latched this run as cancelled: assist's Back
   * button, or the background extraction's timeout, ended a chat turn's
   * fallback (`docs/BUGS.md` #43). It is also what the consent wait checks
   * against, so an approval cannot be executed on behalf of a turn that has
   * already ended. See `lib/llm/engine-owner.ts`.
   */
  owner: EngineClaim;
}

/**
 * Does the payload this row names still resolve, through its own owner?
 *
 * The same two questions `runActivation` asks before a load, and deliberately
 * not a third one of this module's invention:
 *
 *   a bundle is a DIRECTORY the GenieX model manager owns and resolves by
 *   name, so the check is whether the manager still resolves the name;
 *   a single file is checked for existence and for the size that was recorded
 *   for it, which is the cheap integrity gate — re-hashing multi-GB weights
 *   mid-turn is not a thing to do on a fallback path.
 *
 * `unknown` and `refused` are kept apart. A build with no Qualcomm bridge
 * cannot ask the manager anything, so a null answer there is "nobody to ask",
 * not "the bundle is gone" — and the fresh gate refuses on `unknown` anyway,
 * for its own reason, which is the point of not conflating them.
 */
export async function devicePayloadCheck(model: InstalledModel): Promise<FreshCheck> {
  // A path registration (G22-M1) is a single file LODNARB stores itself: no
  // manager to ask, so it takes the file check below like any GGUF.
  if (isNpuModel(model) || (model.backend === "geniex_llama_cpp" && !isGenieXPathRegistration(model))) {
    if (!model.runtimeModelName) {
      return {
        status: "refused",
        reason: "This row names no GenieX model manager key, so its payload cannot be resolved.",
      };
    }
    if (!isNpuBuild()) {
      return {
        status: "unknown",
        reason:
          "This build has no Qualcomm bridge, so the GenieX model manager cannot be " +
          "asked whether it still resolves this name.",
      };
    }
    const info = await npuBundleInfo(model.runtimeModelName);
    if (!info) {
      return {
        status: "refused",
        reason: `The GenieX model manager no longer resolves "${model.runtimeModelName}".`,
      };
    }
    if (model.backend !== "geniex_llama_cpp") {
      return {
        status: "pass",
        reason: `The GenieX model manager still resolves "${model.runtimeModelName}".`,
      };
    }
    // A GenieX-owned GGUF is both: a manager name AND a file on disk that the
    // plugin opens by path. Both have to hold, so fall through to the file
    // check with the manager answer already in hand.
  }
  // A split model has several files. Its recorded size is that of all of them or of the first.
  let size = 0;
  let first: number | null = null;
  for (const path of modelParts(model.filePath)) {
    const file = await FileSystem.getInfoAsync(path);
    if (!file.exists) {
      return { status: "refused", reason: `The model file is gone: ${path}` };
    }
    size += file.size ?? 0;
    first ??= size;
  }
  if (model.sizeBytes > 0 && size !== model.sizeBytes && first !== model.sizeBytes) {
    return {
      status: "refused",
      reason:
        `The model file changed on disk (${size} bytes, expected ` +
        `${model.sizeBytes}).`,
    };
  }
  return {
    status: "pass",
    reason:
      model.sizeBytes > 0
        ? `The payload exists and is still ${model.sizeBytes} bytes.`
        : "The payload exists; no recorded size to compare it against.",
  };
}

/**
 * Current backend pressure. `pass` when more memory is free than the model file is long, which is
 * the one thing that is measured. Otherwise `unknown`.
 *
 * `unknown` proceeds for an ordinary eligible failure and REFUSES for
 * `resource-exhausted`, where recovery requires positive evidence.
 */
export async function deviceResourceCheck(option?: Pick<FallbackOption, "selection">): Promise<FreshCheck> {
  const model = option?.selection.model;
  if (model?.artifact === "gguf") {
    const { fileBytes, freeMemory } = require("../context/device") as typeof import("../context/device");
    const [free, size] = await Promise.all([freeMemory(), fileBytes(modelParts(model.filePath))]).catch(() => [null, null]);
    if (free !== null && size !== null && free >= size) {
      return { status: "pass", reason: `${(free / 1e9).toFixed(1)} GB are free for a model of ${(size / 1e9).toFixed(1)} GB.` };
    }
  }
  return {
    status: "unknown",
    reason:
      "No live backend pressure, budget or thermal reader exists in this build. The " +
      "only resource evidence is the planner's RAM practicality for this candidate, " +
      "which the fresh gate reads from the candidate itself.",
  };
}

/**
 * Told, immediately before each attempt's generation, that one is about to run.
 *
 * The one thing a caller cannot observe from outside: a turn gets ONE result
 * back, and a fallback attempt's generation runs on a lane that was loaded
 * during the run. The orchestrator's turn trace reads the session scope in this
 * callback, so each pass's session decision belongs to the output that pass
 * actually produced rather than to the lane the turn started on.
 *
 * Deliberately a callback and not an import: `lib/orchestrator/turn-trace` has
 * exactly two importers and is asserted to (see its isolation test), so the
 * instrumentation is handed down rather than reached for.
 *
 * It is told nothing about WHICH attempt this is, because the ports cannot
 * honestly say: with failure injection armed, the primary attempt never reaches
 * this port at all. The caller correlates by ORDER — the last call before the
 * result is the generation that produced it — which is true in both cases.
 */
export interface FallbackGenerationObserver {
  beforeGenerate?(): void;
}

/** The real ports. `surface` decides only whether the user may be asked. */
export function deviceFallbackPorts(
  surface: FallbackSurface,
  observer?: FallbackGenerationObserver,
): FallbackExecutorPorts {
  return {
    generate: (messages, options, onToken) => {
      // Before the call, not after: what is interesting is the state the lane
      // is about to act on. Wrapped, because a reporting callback must never
      // be able to fail the generation it is reporting on.
      try {
        observer?.beforeGenerate?.();
      } catch (err) {
        console.warn("[Fallback] A generation observer threw and was ignored:", err);
      }
      return generate(messages, options, onToken);
    },
    loadedSession,
    cleanup: async (required) => {
      const result = await unloadModel();
      return {
        // The receipt for THAT session, matched by its serial. Never "the
        // newest receipt": a release can produce several, one per lane that
        // was holding something, and only the one about the failed session can
        // attest to it.
        // An NPU engine that ended by itself is not there to be released any more.
        receipt: result.receipts.find((r) => r.session?.serial === required.serial) ??
          (result.live === null ? await endedReceipt(required) : null),
        live: result.live,
      };
    },
    profile: getFallbackProfile,
    plannerInput: async (requestedModelId) => {
      // Required LAZILY, and for two separate reasons.
      //
      // It would be a require cycle as a static import: the snapshot adapter
      // reads `useModelStore`, the model store reaches the chat store, the chat
      // store imports the orchestrator, and the orchestrator imports this
      // module. Metro tolerates a cycle by handing one side a half-built
      // module, which is the worst possible failure for a reader whose whole
      // job is to be authoritative.
      //
      // And it would put the model store — downloads, the hub, integrity — into
      // the static graph of every request, for a reader only the failure path
      // ever calls.
      const { gatherModelExecutionSnapshot } =
        require("../diagnostics/execution-plan-snapshot") as
          typeof import("../diagnostics/execution-plan-snapshot");
      const snapshot = await gatherModelExecutionSnapshot();
      if (!snapshot.input) return null;
      // The snapshot's `requestedModelId` is the registry's SELECTED row, which
      // is the right default for a diagnostics screen and the wrong one here:
      // for this run the requested model is the one whose session just failed,
      // and the two come apart. Overriding it is what makes the planner's
      // relation/recommendation answers describe this request.
      return { ...snapshot.input, requestedModelId };
    },
    payloadCheck: devicePayloadCheck,
    resourceCheck: deviceResourceCheck,
    consent: (proposal) => requestFallbackConsent(proposal, surface.interactive),
    // The user's confirmation choice becomes the conversation's thread routing
    // override — its own column on the conversation row, and nothing else: not
    // the registry selection, not the fallback profile, not the sticky claim.
    // Not awaited by the run, which must not wait on storage to continue; a
    // write that fails is logged, and the turn still runs the chosen target.
    noteThreadChoice: ({ conversationId, target, origin }) => {
      useThreadRoutingStore
        .getState()
        .setOverride(conversationId, { version: 1, target, setAt: Date.now(), origin })
        .catch((err) => console.warn("[Fallback] Could not persist the thread choice:", err));
    },
    holdsNothing,
    load: async (target, row) => {
      const perf = perfToLlmOptions(await getPerfSettings());
      await timedLoad({ ...row, backend: target.selection.model.backend }, target.selection.computeUnit, () => loadModel(row.filePath, {
        ...perf,
        contextSize: row.contextSize,
        gpuLayers: 0,
        chatTemplate: row.chatTemplate ?? undefined,
        // PINNED for this load. Without it the GenieX lane would hydrate the
        // model's persisted preference and could execute a compute unit the
        // fallback decision never admitted. See LlmOptions.computeUnit.
        computeUnit: target.selection.computeUnit,
        backendModel: backendModelRef({
          ...row,
          id: row.id,
          filePath: row.filePath,
          artifact: row.artifact,
          backend: target.selection.model.backend,
          contextSize: row.contextSize,
          displayName: row.displayName,
          chatTemplate: row.chatTemplate,
          targetSoc: row.targetSoc,
          runtimeVersion: row.runtimeVersion,
          quant: row.quant,
          tokenizerPath: row.tokenizerPath,
          runtimeModelName: row.runtimeModelName,
          sharedArtifactOf: row.sharedArtifactOf ?? null,
          chipsetOverride: row.chipsetOverride,
        }),
      }));
      // Deliberately no `setActiveModel` and no `warmSessionCache`.
      //
      // The registry's selection is the user's choice and a fallback is not a
      // change to it — "do not persist fallback as a new preferred model". And
      // the prefix KV cache is keyed by the stable prompt prefix; restoring a
      // file into a session built mid-turn is the one place the contract's "no
      // dirty KV/session cache may be reused" rule is easiest to break, so the
      // fallback attempt starts cold and says so in its own run record.
    },
    thinkingMode: turnThinkingMode,
    // The claim on whatever is loaded right now, which — read at the one
    // moment the executor asks, before any teardown — is the session the
    // primary attempt just failed on. `currentFallbackSession` compares the
    // engine's live serial itself, so a claim from an older session is already
    // gone by the time this returns.
    stickySession: currentFallbackSession,
    // The claim's one writer, reached only from the executor. It is written
    // when the fallback's session is OPENED and again when a generation on it
    // answers — see FallbackExecutorPorts.noteFallbackSession. It used to be
    // written here instead, after `runGenerationWithFallback` resolved, which
    // meant a fallback session that loaded and then did not answer was never
    // claimed at all.
    noteFallbackSession: markFallbackSession,
    // Only a Stop aimed at THIS turn. See FallbackSurface.owner.
    cancelled: () => stopRequestedBy(surface.owner),
    ownerStillLive: () => claimIsLive(surface.owner),
    owner: surface.owner,
    noteOwnerState: (state) => {
      transitionEngineOwner(surface.owner, state);
    },
    // A plain `setTimeout`, and the only reason it is a port at all is that
    // the executor's bounded waits have to be drivable in a test without real
    // time passing. `cancel()` leaves `expired` permanently unresolved, which
    // is what a `Promise.race` needs from a cancelled deadline.
    //
    // `purpose` is ignored here on purpose: on the device both waits are the
    // same mechanism, and the label exists so that the executor's two
    // different questions — "has this generation been silent for three
    // minutes" and "has the cancelled native call come back" — are nameable by
    // a reader and separable by a test without matching on a duration.
    timer: (ms) => {
      let fire: (() => void) | null = null;
      const expired = new Promise<void>((resolve) => {
        fire = resolve;
      });
      const handle = setTimeout(() => fire?.(), ms);
      return {
        expired,
        cancel: () => {
          fire = null;
          clearTimeout(handle);
        },
      };
    },
    // The engine's own cursor, in words. Read only to DESCRIBE a stall — the
    // deadline is cancelled by observed tokens, never by a phase.
    generationProgress: () => describeGenerationProgress(currentGenerationProgress()),
    // The holder's own claim, which is what `stopGeneration` requires: a Stop
    // that does not match the live owner is ignored, so this cannot reach
    // another surface's work. It also drives the loaded lane's `stop()`, which
    // is what marks a GenieX session dirty — the abandoned native call may
    // still write to the KV, and the next turn must re-render in full.
    //
    // It says nothing about whether the native call let go; the executor
    // establishes that for itself by waiting for the abandoned generation's
    // own promise, which is what every teardown and every further load is
    // gated on.
    //
    // Issued with cause `"recovery"`, which is the whole of the distinction
    // #69 needed: it stops the native call exactly as a Stop does, and it is
    // NOT a cancellation of the run, so `cancelled` above does not report the
    // executor's own recovery cancel back to it as the user's. A genuine Stop
    // that lands anywhere around this one still wins — `stopGeneration` never
    // downgrades a `"user"` cause.
    cancelGeneration: () => stopGeneration({ claim: surface.owner }, "recovery"),
    // The stall-recovery prompt, which only the chat surface can draw. A
    // surface that declared itself non-interactive gets `stop`, which is
    // exactly what the threshold did before it became a question — so the
    // spoken assist surface is unchanged by this feature.
    stallRecovery: (prompt) => requestStallRecovery(prompt, surface.interactive),
    // Withdrawing a prompt whose question has stopped applying. Safe to call
    // when nothing is open, which is the ordinary case.
    closeStallPrompt: closeStallRecovery,
    // The mark that bounds the NEXT turn on a session the user stopped at the
    // threshold and left loaded. Serial-keyed, so it expires with the session
    // and cannot bound a turn on a different one.
    noteSessionStalled: markFallbackSessionStalled,
    // The explicit transition a user-authorized hop off a STICKY session
    // needs: the claim that refuses a second AUTOMATIC hop is dropped, by
    // serial, once that exact session's release has been confirmed by a
    // receipt. Nothing else clears it, and a stale serial is refused.
    releaseStickyClaim: releaseFallbackSessionClaim,
    noteRuntimeBlocked: (block) => markRuntimeBlocked({ at: Date.now(), ...block }),
    noteRuntimeUnblocked: clearRuntimeBlock,
    now: Date.now,
    newRunId: () =>
      `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    record: recordFallbackExecution,
  };
}

/**
 * Run one generation with the list of fallbacks behind it, on the real device.
 *
 * The orchestrator's first-pass `generate` call goes through this. Every other
 * generation in a turn — the read/query follow-up, the malformed-JSON retry,
 * background extraction — keeps calling `generate` directly, because by then
 * output has already been emitted and the contract forbids a fallback anyway.
 */
export async function generateWithFallback(
  request: FallbackGenerationRequest,
  surface: FallbackSurface,
  observer?: FallbackGenerationObserver,
): Promise<FallbackGenerationResult> {
  const outcome = await runGenerationWithFallback(
    request,
    // The decorator is the identity function unless a case has been armed, so
    // an ordinary build has no wrapper in the call path at all.
    applyFailureInjection(deviceFallbackPorts(surface, observer)),
  );
  // Nothing to record here any more. The sticky claim is written by the
  // executor through `noteFallbackSession`, at the moment the fallback's
  // session is opened and again when a generation on it answers — which is
  // what closed the window this function used to leave open: between a
  // successful load and a resolved generation the session was resident and
  // unclaimed, so a run that was stranded, cancelled or failed in its
  // generation left a fallback model loaded that Diagnostics could only call
  // `unexplained-session`.
  return outcome;
}

/**
 * The real ports for `/fallback-retry-primary`.
 *
 * Here rather than beside the command for the same reason the executor's ports
 * are here: the command is the sequence and the decisions, and everything that
 * touches the device is in this module. Every reader is an existing one, and
 * two of them are deliberately the SAME readers the fallback run itself uses —
 * `cleanupAuthorization` for "did it let go", and the activation path's
 * `loadModel` + `warmSessionCache` pair for the load — so a retry cannot come
 * to mean something different by "released" or "loaded" than the paths it is
 * undoing and redoing.
 */
export function deviceFallbackRetryPrimaryPorts(): FallbackRetryPrimaryPorts {
  return {
    claim: currentFallbackSession,
    // Required LAZILY, for the same reason `plannerInput` above is: this is a
    // reader only one command ever calls, and a static import would put the
    // whole model registry into the startup graph of every request that
    // touches this module. (It also keeps `uuid`'s ESM entry point out of
    // Jest's path for every suite that drives the orchestrator.)
    selected: () => {
      const { getActiveModel } =
        require("../models/model-registry") as typeof import("../models/model-registry");
      return getActiveModel();
    },
    loadedSession,
    release: async (required: LoadedSessionIdentity) => {
      const result = await unloadModel();
      // The receipt for THAT session, matched by serial — never "the newest
      // one", which on a release that produced several (one per lane holding
      // something) could attest to a session this command was not about.
      const receipt = result.receipts.find((r) => r.session?.serial === required.serial) ?? null;
      const auth = cleanupAuthorization(receipt, required, result.live);
      return { confirmed: auth.authorized, reason: auth.reason };
    },
    clearClaim: clearFallbackSession,
    load: async (model) => {
      const perf = perfToLlmOptions(await getPerfSettings());
      await loadModel(model.filePath, {
        ...perf,
        contextSize: model.contextSize,
        gpuLayers: 0,
        chatTemplate: model.chatTemplate ?? undefined,
        // Deliberately NO pinned `computeUnit`: unlike a fallback target, this
        // is the user's own selected row being restored, so the GenieX lane
        // should hydrate that row's persisted compute preference exactly as
        // Manage Models' Activate does.
        backendModel: backendModelRef({
          ...model,
          id: model.id,
          filePath: model.filePath,
          artifact: model.artifact,
          backend: model.backend,
          contextSize: model.contextSize,
          displayName: model.displayName,
          chatTemplate: model.chatTemplate,
          targetSoc: model.targetSoc,
          runtimeVersion: model.runtimeVersion,
          quant: model.quant,
          tokenizerPath: model.tokenizerPath,
          runtimeModelName: model.runtimeModelName,
          sharedArtifactOf: model.sharedArtifactOf ?? null,
          chipsetOverride: model.chipsetOverride,
        }),
      });
      // The same cold-start saving an activation gets: this model's prefix KV
      // is on disk, and restoring it is what stops the first message after a
      // retry paying a full cold prefill. Failures start cold, as there.
      // Lazy for the same reason as the registry read above.
      const { warmSessionCache } =
        require("../orchestrator/session-warmer") as typeof import("../orchestrator/session-warmer");
      await warmSessionCache();
    },
  };
}
