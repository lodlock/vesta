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
 * - **Treat a load failure as a fallback.** A thread target that fails to LOAD
 *   is reported as such, exactly as a global primary that fails to load at
 *   activation is — neither enters the fallback executor, which acts on a
 *   generation's failure on a loaded session. A target that loads and then
 *   fails to generate is a primary failure of THAT target, and fallback
 *   descends from it by the executor's existing rules.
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
import type { PlannerInput } from "../models/execution-planner";
import { buildFallbackChoices } from "../models/fallback-profile";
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
  });
  const threadTarget = routing.kind === "override" ? routing.override.target : null;
  const requestedBy = routing.kind === "default" ? "selected" : "thread-override";

  if (route.basis === "override-unreadable") {
    return { ok: false, route, error: `${route.sentence} ${RECOVERY}` };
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
    try {
      await ports.prepareRuntime(row);
      args.onLoading?.();
      await ports.loadSelected(row);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        route,
        error:
          route.basis === "other-thread-session"
            ? `The selected model (${row.displayName}) could not be loaded in place of the ` +
              `session another conversation's model choice left loaded: ${why}`
            : `The selected model (${row.displayName}) could not be loaded: ${why}`,
      };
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
  const resolved = resolveThreadTarget(override, buildFallbackChoices(input));
  if (resolved.status === "unavailable") {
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
    await ports.loadPinned(row, override.target.selection.computeUnit);
  } catch (err) {
    return {
      ok: false,
      route,
      error:
        `This conversation's model (${label}) failed to load: ` +
        `${err instanceof Error ? err.message : String(err)}. The thread's choice is unchanged — ` +
        "change it, or return this conversation to default routing.",
    };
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
    await engine().loadModel(row.filePath, {
      ...perf,
      contextSize: row.contextSize,
      gpuLayers: 0,
      chatTemplate: row.chatTemplate ?? undefined,
      ...(computeUnit ? { computeUnit } : {}),
      backendModel: backendModelRef(row),
    });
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
    markThreadSession: (claim) =>
      (require("./thread-session") as typeof import("./thread-session")).markThreadSession(claim),
    now: Date.now,
  };
}
