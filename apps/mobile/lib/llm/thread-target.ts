/**
 * Make the engine hold what a conversation turn requests — the thread's own
 * model when the conversation has one, the global primary otherwise.
 *
 * Called by the orchestrator AFTER the turn has taken the engine claim
 * (`ProcessOptions.prepareEngine`), so a load here is part of the turn: no
 * other surface can start one underneath it, the owner state reads `loading`
 * while it runs, and a runtime block refuses it before the lock exactly as it
 * refuses any other load. The routing DECISION is
 * `conversation-routing.conversationTurnRoute`; this module only acts on it.
 *
 * ## What it refuses to do
 *
 * - **Substitute.** A saved target that no longer resolves exactly — removed,
 *   replaced, re-imported, or on a lane that is ineligible now — refuses the
 *   turn with the reason. It never loads the nearest match, never falls back
 *   to the global primary under the override's name, and never clears the
 *   override: the user's recovery is to change the thread's model or return it
 *   to default, and both are one tap from the chat.
 * - **End a turn whose primary cannot run when a fallback can.** A selected or
 *   thread primary whose runtime is absent from this build or whose artifact
 *   is not ready (the planner's own exclusion, `primarySkipsOnExclusion`) is
 *   skipped WITHOUT a load and returned as `primaryUnavailable`: the turn
 *   continues into the fallback executor, which walks the configured
 *   fallbacks (`lib/llm/candidate-chain.ts`). The logical primary, the stored
 *   thread choice and the profile are unchanged. A saved thread target that no
 *   longer resolves at all is still refused, below.
 * - **Load a fallback over a failed load.** A primary whose load was actually
 *   issued and rejected ends the turn with its own sentence, because a rejected
 *   load promise is not proof that the native runtime is empty. Where there is
 *   such proof (`./holds-nothing.ts`), the turn goes on to the fallbacks.
 * - **Touch the global selection or the profile.** Nothing here writes the
 *   registry or the profile; a GenieX target's compute unit is PINNED for this
 *   load, so the row's persisted compute preference is neither read for a lane
 *   the thread did not ask for nor overwritten by one.
 * - **Warm the prefix cache.** A load inside a turn starts cold, the rule the
 *   fallback load already follows: restoring a file into a session built
 *   mid-turn is where "no dirty KV may be reused" is easiest to break.
 */

import {
  conversationTurnRoute,
  type ConversationRoute,
} from "./conversation-routing";
import type { LoadedSessionIdentity } from "./cleanup-receipt";
import type { FallbackSessionClaim } from "./fallback-session";
import type { ThreadSessionClaim } from "./thread-session";
import type { ExecutionTarget, FreshCheck } from "../models/fallback-execution-contract";
import { classifyAttemptFailure } from "./attempt-failure";
import type { PlannerInput } from "../models/execution-planner";
import {
  buildFallbackChoices,
  fallbackLane,
  fallbackSelection,
  sameFallbackSelection,
} from "../models/fallback-profile";
import {
  primarySkipsOnExclusion,
  skipFailureClass,
  skipStageForExclusion,
  type PrimaryPreparationFailure,
} from "./candidate-chain";
import {
  resolveThreadTarget,
  sessionIsThreadTarget,
  threadTargetLabel,
  type ThreadRoutingState,
} from "../models/thread-routing";
import type { InstalledModel } from "../models/types";

export interface ThreadTargetPorts {
  /** The registry's selected row, or null. */
  selected(): Promise<InstalledModel | null>;
  resident(): boolean;
  live(): LoadedSessionIdentity | null;
  fallbackClaim(): FallbackSessionClaim | null;
  threadSession(): ThreadSessionClaim | null;
  /** A FRESH planner input for the device as it is now. */
  plannerInput(): Promise<PlannerInput | null>;
  /** Establish a Qualcomm runtime before a load that needs one. */
  prepareRuntime(model: Pick<InstalledModel, "artifact" | "backend">): Promise<void>;
  payloadCheck(row: InstalledModel): Promise<FreshCheck>;
  /** Load `row` with `computeUnit` pinned. Throws the lane's own words. */
  loadPinned(row: InstalledModel, computeUnit: ExecutionTarget["selection"]["computeUnit"]): Promise<void>;
  /** Load the selected row the way an activation does (persisted compute). */
  loadSelected(row: InstalledModel): Promise<void>;
  /**
   * The compute unit an activation-style load of `row` runs on, or null when
   * it cannot be named (no saved GenieX unit). With no unit there is no lane,
   * and a selected primary that cannot run keeps its old, fallback-free answer.
   * Optional for the same reason: a port set without it names no lane.
   */
  selectedComputeUnit?(row: InstalledModel): Promise<ExecutionTarget["selection"]["computeUnit"] | null>;
  /** Whether a load that failed left nothing behind. Without it the turn ends there. */
  holdsNothing?(backend: InstalledModel["backend"]): Promise<boolean>;
  /** The user changed how this entry runs since it was last loaded by its own choice. */
  modeChanged?(modelId: string): boolean;
  markThreadSession(claim: ThreadSessionClaim): void;
  now(): number;
}

export type TurnTargetOutcome =
  | {
      ok: true;
      route: ConversationRoute;
      /** What this turn requested — the executor records it on any claim. */
      requestedBy: "selected" | "thread-override";
      /** The thread's target when it has one, for the turn's metadata. */
      threadTarget: ExecutionTarget | null;
      /** Whether this call loaded anything. */
      loaded: boolean;
      /**
       * The requested primary was skipped before any load: the planner refuses
       * it on a hard fact about this build or its artifact. The turn continues
       * into the fallback executor with this as its primary failure. Absent
       * whenever the primary is resident, and never set for a load that was
       * issued and failed — that ends the turn (`ok: false`).
       */
      primaryUnavailable?: PrimaryPreparationFailure;
    }
  | { ok: false; route: ConversationRoute; error: string };

const RECOVERY =
  "Nothing was substituted. Change this conversation's model, or return it to default routing.";

export async function prepareConversationTurn(
  args: {
    conversationId: string;
    routing: ThreadRoutingState;
    /** Told immediately before a load, so the owner can say `loading`. */
    onLoading?: () => void;
  },
  ports: ThreadTargetPorts,
): Promise<TurnTargetOutcome> {
  const { conversationId, routing } = args;
  let selectedRow: InstalledModel | null = null;
  try {
    selectedRow = await ports.selected();
  } catch {
    selectedRow = null;
  }
  const route = conversationTurnRoute({
    routing,
    selected: selectedRow ? { modelId: selectedRow.id, displayName: selectedRow.displayName } : null,
    resident: ports.resident(),
    live: ports.live(),
    claim: ports.fallbackClaim(),
    threadSession: ports.threadSession(),
    conversationId,
    modeChanged: !!selectedRow && ports.modeChanged?.(selectedRow.id),
  });
  const threadTarget = routing.kind === "override" ? routing.override.target : null;
  // `chatgpt_plan` is refused below, before anything reads `requestedBy`.
  const requestedBy = routing.kind === "default" ? "selected" : "thread-override";

  if (route.basis === "override-unreadable") {
    return { ok: false, route, error: `${route.sentence} ${RECOVERY}` };
  }
  // A remote thread is never prepared here: the chat turn branches to the ChatGPT-plan lane
  // before any engine claim. Reaching this is a caller defect, refused rather than loaded.
  if (route.basis === "remote-plan") {
    return { ok: false, route, error: route.sentence };
  }
  if (route.load === "none") {
    return { ok: true, route, requestedBy, threadTarget, loaded: false };
  }

  if (route.load === "selected") {
    // Two bases reach here, and both load the GLOBAL selection inside the
    // turn, deliberately: `other-thread-session` (the live session is another
    // conversation's routing) and `default:nothing-loaded` (a default
    // conversation, a selection, nothing resident). Routing intent is not
    // loaded runtime state, so an empty engine is a load to do, not a turn to
    // refuse with "No model loaded". Stop stays effective across the load:
    // the orchestrator re-checks the turn's own Stop before it generates.
    const row = selectedRow!;
    const sentence = (why: string) =>
      route.basis === "other-thread-session"
        ? `The selected model (${row.displayName}) could not be loaded in place of the ` +
          `session another conversation's model choice left loaded: ${why}`
        : `The selected model (${row.displayName}) could not be loaded: ${why}`;
    let runtimeError: string | null = null;
    try {
      await ports.prepareRuntime(row);
    } catch (err) {
      runtimeError = err instanceof Error ? err.message : String(err);
    }
    const computeUnit = ports.selectedComputeUnit
      ? await ports.selectedComputeUnit(row).catch(() => null)
      : null;
    const lane = computeUnit ? fallbackLane({ backend: row.backend, computeUnit }) : null;
    // The planner's own hard refusal of exactly this (row, lane) pairing — the
    // runtime is not in this build, the artifact is not ready — makes a load
    // pointless: it is skipped, and the turn goes on to the fallbacks.
    if (lane && computeUnit) {
      const input = await ports.plannerInput().catch(() => null);
      const excluded = input
        ? buildFallbackChoices(input).unavailable[lane].find(
            (o) =>
              o.selection.model.id === row.id &&
              o.selection.model.backend === row.backend &&
              o.selection.computeUnit === computeUnit,
          )
        : undefined;
      const code = excluded?.exclusionCode;
      if (excluded && code && primarySkipsOnExclusion(code)) {
        const stage = skipStageForExclusion(code);
        return {
          ok: true,
          route,
          requestedBy,
          threadTarget,
          loaded: false,
          primaryUnavailable: {
            target: { lane, selection: excluded.selection },
            modelId: row.id,
            modelName: row.displayName,
            attempted: false,
            stage,
            code,
            failure: { kind: skipFailureClass(stage), reason: excluded.capabilityReason },
            error: sentence(excluded.capabilityReason),
          },
        };
      }
    }
    if (runtimeError !== null) return { ok: false, route, error: sentence(runtimeError) };
    try {
      args.onLoading?.();
      await ports.loadSelected(row);
    } catch (err) {
      // A load that was issued and rejected is terminal: a rejected promise is
      // not proof the native runtime holds nothing, so no fallback is loaded
      // over it — unless it is certain that it holds nothing.
      const error = sentence(err instanceof Error ? err.message : String(err));
      const primaryUnavailable = lane && computeUnit
        ? await failedLoad(err, { lane, selection: fallbackSelection(row, { computeUnit }) }, error, ports) : null;
      return primaryUnavailable ? { ok: true, route, requestedBy, threadTarget, loaded: false, primaryUnavailable }
        : { ok: false, route, error };
    }
    return { ok: true, route, requestedBy, threadTarget, loaded: true };
  }

  // load === "override"
  const override = (routing as Extract<ThreadRoutingState, { kind: "override" }>).override;
  const label = threadTargetLabel(override.target);
  try {
    await ports.prepareRuntime(override.target.selection.model);
  } catch {
    // The resolution below reports a runtime that did not start, in the
    // planner's own words; a throw here adds nothing it cannot say.
  }
  const input = await ports.plannerInput().catch(() => null);
  if (!input) {
    return {
      ok: false,
      route,
      error:
        `This conversation is set to use ${label}, and the installed models could not be ` +
        `read to confirm it is still there. ${RECOVERY}`,
    };
  }
  const overrideChoices = buildFallbackChoices(input);
  const resolved = resolveThreadTarget(override, overrideChoices);
  if (resolved.status === "unavailable") {
    const unavailable =
      `This conversation is set to use ${label}, which is unavailable: ${resolved.reason} ${RECOVERY}`;
    // Still the exact saved target, refused by the planner on a hard fact
    // about this build or its artifact: skipped, and the turn goes on to the
    // fallbacks. A target that matches nothing installed is refused as before.
    const excluded = overrideChoices.unavailable[override.target.lane].find((o) =>
      sameFallbackSelection(o.selection, override.target.selection),
    );
    const code = excluded?.exclusionCode;
    if (excluded && code && primarySkipsOnExclusion(code)) {
      const stage = skipStageForExclusion(code);
      return {
        ok: true,
        route,
        requestedBy,
        threadTarget,
        loaded: false,
        primaryUnavailable: {
          target: override.target,
          modelId: override.target.selection.model.id,
          modelName: override.target.selection.model.displayName,
          attempted: false,
          stage,
          code,
          failure: { kind: skipFailureClass(stage), reason: excluded.capabilityReason },
          error: unavailable,
        },
      };
    }
    return {
      ok: false,
      route,
      error: `This conversation is set to use ${label}, which is unavailable: ${resolved.reason} ${RECOVERY}`,
    };
  }
  const row = input.installed.find((m) => m.id === override.target.selection.model.id)!;
  const payload = await ports.payloadCheck(row).catch(
    (e: unknown): FreshCheck => ({
      status: "unknown",
      reason: `The payload check threw: ${e instanceof Error ? e.message : String(e)}`,
    }),
  );
  if (payload.status !== "pass") {
    return {
      ok: false,
      route,
      error: `This conversation is set to use ${label}, whose files cannot be confirmed: ${payload.reason} ${RECOVERY}`,
    };
  }
  try {
    args.onLoading?.();
    // On the engine the target names, which need not be the one the entry is on now.
    await ports.loadPinned({ ...row, backend: override.target.selection.model.backend }, override.target.selection.computeUnit);
  } catch (err) {
    // Terminal, as above, unless it is certain that nothing is left of it.
    const error =
      `This conversation's model (${label}) failed to load: ` +
      `${err instanceof Error ? err.message : String(err)}. The thread's choice is unchanged — ` +
      "change it, or return this conversation to default routing.";
    const primaryUnavailable = await failedLoad(err, override.target, error, ports);
    return primaryUnavailable ? { ok: true, route, requestedBy, threadTarget, loaded: false, primaryUnavailable }
      : { ok: false, route, error };
  }
  const live = ports.live();
  if (live && !sessionIsThreadTarget(live, override.target)) {
    return {
      ok: false,
      route,
      error:
        `This conversation's model (${label}) was loaded, but the engine reports ` +
        `${live.backend}/${live.computeUnit} for row ${live.modelId ?? "none"}. Nothing was run on it.`,
    };
  }
  if (live) {
    ports.markThreadSession({
      sessionSerial: live.serial,
      conversationId,
      target: override.target,
      loadedAt: ports.now(),
    });
  }
  return { ok: true, route, requestedBy, threadTarget, loaded: true };
}

/**
 * What the list of fallbacks needs to go on after a load that failed, or null while something may be
 * left of it. Whether a failure of this kind may go on is the executor's to say.
 */
async function failedLoad(
  err: unknown, target: ExecutionTarget, error: string, ports: ThreadTargetPorts,
): Promise<PrimaryPreparationFailure | null> {
  const failure = classifyAttemptFailure(err);
  const { model } = target.selection;
  if (!(await ports.holdsNothing?.(model.backend).catch(() => false))) return null;
  return { target, modelId: model.id, modelName: model.displayName, attempted: true, stage: "load", code: failure.kind, failure, error };
}

export type ThreadChoiceAdmission =
  | { ok: true; target: ExecutionTarget }
  | { ok: false; reason: string };

/**
 * Whether a target chosen in the conversation's model picker may be SAVED.
 *
 * The same two questions a turn asks before it loads the target, asked at the
 * moment of choosing so a choice already known to be unusable is refused on
 * the spot rather than saved and refused on the next message: the exact target
 * must resolve against a fresh planner input, and its payload must pass the
 * fallback executor's own lightweight check (`devicePayloadCheck`: the file
 * exists at its recorded size, or the GenieX manager still resolves the name).
 * No hashing, no download, no load. A target that passes may still fail later
 * for runtime reasons, and the turn reports that as it always does.
 */
export async function admitThreadChoice(
  target: ExecutionTarget,
  ports: Pick<ThreadTargetPorts, "plannerInput" | "payloadCheck" | "prepareRuntime">,
): Promise<ThreadChoiceAdmission> {
  const label = threadTargetLabel(target);
  try {
    await ports.prepareRuntime(target.selection.model);
  } catch {
    // As in `prepareConversationTurn`: the resolution says it in the planner's words.
  }
  const input = await ports.plannerInput().catch(() => null);
  if (!input) {
    return { ok: false, reason: `The installed models could not be read to confirm ${label}.` };
  }
  const resolved = resolveThreadTarget(
    { version: 1, target, setAt: 0, origin: { kind: "thread-picker" } },
    buildFallbackChoices(input),
  );
  if (resolved.status === "unavailable") return { ok: false, reason: resolved.reason };
  const row = input.installed.find((m) => m.id === target.selection.model.id)!;
  const payload = await ports.payloadCheck(row).catch(
    (e: unknown): FreshCheck => ({
      status: "unknown",
      reason: `The payload check threw: ${e instanceof Error ? e.message : String(e)}`,
    }),
  );
  if (payload.status !== "pass") {
    return { ok: false, reason: `${label} cannot be used: ${payload.reason}` };
  }
  return { ok: true, target: resolved.target };
}

/** The real ports. Every reader is an existing one. */
export function deviceThreadTargetPorts(): ThreadTargetPorts {
  // Required lazily: this module is reached from the chat store, and the
  // registry, the snapshot adapter and the engine would otherwise join the
  // static graph of everything that imports it (and make cycles through the
  // model store). Same reasoning as `fallback-ports.plannerInput`.
  const engine = () => require("./llm-engine") as typeof import("./llm-engine");
  const loadRow = async (row: InstalledModel, computeUnit?: ExecutionTarget["selection"]["computeUnit"]) => {
    const { getPerfSettings, perfToLlmOptions } = require("./perf-config") as typeof import("./perf-config");
    const { backendModelRef } = require("./backends/registry") as typeof import("./backends/registry");
    const perf = perfToLlmOptions(await getPerfSettings());
    const { timedLoad } = require("./load-times") as typeof import("./load-times");
    await timedLoad(row, computeUnit ?? null, () => engine().loadModel(row.filePath, {
      ...perf,
      contextSize: row.contextSize,
      gpuLayers: 0,
      chatTemplate: row.chatTemplate ?? undefined,
      ...(computeUnit ? { computeUnit } : {}),
      backendModel: backendModelRef(row),
    }));
  };
  return {
    selected: async () => {
      const { getActiveModel } = require("../models/model-registry") as typeof import("../models/model-registry");
      return getActiveModel();
    },
    resident: () => engine().isLoaded(),
    live: () => engine().loadedSession(),
    fallbackClaim: () =>
      (require("./fallback-session") as typeof import("./fallback-session")).currentFallbackSession(),
    threadSession: () =>
      (require("./thread-session") as typeof import("./thread-session")).currentThreadSession(),
    plannerInput: async () => {
      const { gatherModelExecutionSnapshot } =
        require("../diagnostics/execution-plan-snapshot") as typeof import("../diagnostics/execution-plan-snapshot");
      return (await gatherModelExecutionSnapshot()).input;
    },
    prepareRuntime: async (model) => {
      const { needsQualcommRuntime } = require("../models/npu-compat") as typeof import("../models/npu-compat");
      if (!needsQualcommRuntime(model)) return;
      const { prepareNpuBackend } = require("../models/npu-ready") as typeof import("../models/npu-ready");
      await prepareNpuBackend();
    },
    payloadCheck: (row) =>
      (require("./fallback-ports") as typeof import("./fallback-ports")).devicePayloadCheck(row),
    loadPinned: (row, computeUnit) => loadRow(row, computeUnit),
    loadSelected: (row) => loadRow(row),
    selectedComputeUnit: async (row) => {
      if (row.backend === "qualcomm_npu") return "npu";
      if (row.backend === "llama_cpp" || row.backend === "bigmoe") {
        return (require("../compute/all-ways") as typeof import("../compute/all-ways")).ownUnit(row);
      }
      const { chosenGenieXUnit } =
        require("../models/geniex-compute") as typeof import("../models/geniex-compute");
      const unit = await chosenGenieXUnit(row);
      // Hybrid is not a profile lane, so it names none.
      return unit === "hybrid" ? null : unit;
    },
    holdsNothing: (backend) => (require("./holds-nothing") as typeof import("./holds-nothing")).holdsNothing(backend),
    modeChanged: (id) => (require("./mode-change") as typeof import("./mode-change")).modeChanged(id),
    markThreadSession: (claim) =>
      (require("./thread-session") as typeof import("./thread-session")).markThreadSession(claim),
    now: Date.now,
  };
}
