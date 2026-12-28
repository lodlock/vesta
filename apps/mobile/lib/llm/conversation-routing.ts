/**
 * Which model a FOREGROUND CONVERSATION TURN requests, and whether honouring
 * that needs a load — with the thread routing override in the precedence.
 *
 * Pure: every input is supplied, nothing is fetched, nothing is loaded.
 *
 * ## Precedence
 *
 *     the conversation's thread override, if it has one
 *         else
 *     the global selected primary (and the stickiness policy around it)
 *
 * and the fallback executor then operates from whatever the turn actually ran
 * on, by its existing rules — so a failure of a thread's own model is a
 * failure of THAT model, and fallback descends from it.
 *
 * ## The override is a REQUEST, not a resident-session hint
 *
 * A thread with an override requests its exact target on every turn. If the
 * engine holds something else — the global primary another conversation
 * loaded, another thread's target, a sticky fallback from somewhere else — the
 * turn replaces it. That replacement is the point of the feature, and it is
 * the ordinary load path with its ordinary release (`llm-engine.loadModel`
 * releases whatever is resident); nothing here bypasses ownership: the turn
 * already holds the engine claim when the load runs.
 *
 * The ONE thing that keeps a thread on a session that is not its target is the
 * same thing that keeps the global primary off one: a sticky fallback claim
 * whose failed primary IS this thread's target. An override that failed and
 * fell back automatically stays on its fallback exactly as the global primary
 * does — no automatic retry of a model just observed to fail.
 *
 * ## A conversation WITHOUT an override
 *
 * Delegates to `nextTurnRoute`, unchanged, with one addition: a live session
 * that belongs to another conversation's routing (a thread target load, or a
 * fallback whose primary was a thread target or whose target the user picked
 * for a thread) is explained AND is not this conversation's, so the turn loads
 * the global primary — including when that session is the selected ROW on a
 * different compute unit, which `nextTurnRoute` (model ids only) would call
 * `selected-is-loaded`. Everything else — `nothing-loaded`, `selected-is-loaded`,
 * `sticky-fallback`, the two defect bases — means exactly what it meant.
 */

import { nextTurnRoute, type SessionRoute, type SessionRouteInput } from "./fallback-stickiness";
import { claimFromThreadRouting } from "./fallback-session";
import type { ThreadSessionClaim } from "./thread-session";
import type { LoadedSessionIdentity } from "./cleanup-receipt";
import {
  planTargetLabel,
  sessionIsThreadTarget,
  threadTargetLabel,
  type ThreadRoutingState,
} from "../models/thread-routing";

export interface ConversationRouteInput extends SessionRouteInput {
  /** As in `SessionRouteInput`, plus the compute unit: a target is a lane too. */
  live: Pick<LoadedSessionIdentity, "modelId" | "serial" | "backend" | "computeUnit"> | null;
  /** The conversation's routing, as read back from its row. */
  routing: ThreadRoutingState;
  /** A still-valid thread-session claim, already serial-checked. */
  threadSession: ThreadSessionClaim | null;
  /** The conversation this turn belongs to. Wording only; routes nothing. */
  conversationId?: string;
  /** The user has changed how the selected model runs since it was loaded. */
  modeChanged?: boolean;
}

export type ConversationRouteBasis =
  /** Overridden thread, nothing resident: load its target. */
  | "override-nothing-loaded"
  /** Overridden thread, its exact target is the live session. */
  | "override-is-loaded"
  /** Overridden thread whose target failed and fell back automatically. */
  | "override-sticky-fallback"
  /** Overridden thread, something else is resident: replace it. */
  | "override-not-loaded"
  /** The saved override could not be read. Nothing runs, nothing is guessed. */
  | "override-unreadable"
  /** The thread runs on a remote ChatGPT-plan model. Nothing local is loaded for it. */
  | "remote-plan"
  /** Default thread, the live session is another conversation's: load the primary. */
  | "other-thread-session"
  /** Default thread, and the selected model is to run in another mode than it was loaded with. */
  | "mode-changed"
  /** Default thread, everything else: the stickiness policy's own basis. */
  | `default:${SessionRoute["basis"]}`;

export interface ConversationRoute {
  /** What this turn asked for. */
  readonly requested: "selected" | "thread-override" | "none";
  /** What the caller must load to honour it, if anything. */
  readonly load: "none" | "selected" | "override";
  readonly basis: ConversationRouteBasis;
  /** A defect or an unreadable choice, rather than a state. */
  readonly attention: boolean;
  /** One sentence. Diagnostics and logs print it unchanged. */
  readonly sentence: string;
}

export function conversationTurnRoute(input: ConversationRouteInput): ConversationRoute {
  const { routing, resident, live, claim, threadSession, selected } = input;

  if (routing.kind === "unreadable") {
    return {
      requested: "thread-override",
      load: "none",
      basis: "override-unreadable",
      attention: true,
      sentence:
        `This conversation's saved model choice cannot be read (${routing.reason}). ` +
        "Nothing was substituted for it.",
    };
  }

  if (routing.kind === "chatgpt_plan") {
    // Never the default route: a remote thread treated as "no override" would load the global
    // primary for a conversation that asked for something else. The chat turn branches to the
    // remote lane before the engine; this answer exists so nothing local acts on it either.
    return {
      requested: "thread-override",
      load: "none",
      basis: "remote-plan",
      attention: false,
      sentence:
        `This conversation runs on ${planTargetLabel(routing.override.target)} (remote); ` +
        "no local model is loaded for it.",
    };
  }

  if (routing.kind === "override") {
    const target = routing.override.target;
    const label = threadTargetLabel(target);
    if (!resident) {
      return {
        requested: "thread-override",
        load: "override",
        basis: "override-nothing-loaded",
        attention: false,
        sentence: `Nothing is loaded, so this turn loads the thread's model (${label}).`,
      };
    }
    if (sessionIsThreadTarget(live, target)) {
      return {
        requested: "thread-override",
        load: "none",
        basis: "override-is-loaded",
        attention: false,
        sentence: `The thread's model (${label}) is the live session.`,
      };
    }
    if (
      claim &&
      live &&
      claim.sessionSerial === live.serial &&
      claim.primaryModelId === target.selection.model.id &&
      claim.primaryLane === target.lane
    ) {
      return {
        requested: "thread-override",
        load: "none",
        basis: "override-sticky-fallback",
        attention: false,
        sentence:
          `The thread's model (${label}) failed (${claim.failureClass}) and a fallback ` +
          `session (serial ${claim.sessionSerial}) replaced it. Policy: stay on it — the ` +
          "thread's choice is unchanged and is not retried automatically.",
      };
    }
    return {
      requested: "thread-override",
      load: "override",
      basis: "override-not-loaded",
      attention: false,
      sentence:
        `Another session is resident${live ? ` (serial ${live.serial}, ${live.backend}/${live.computeUnit})` : ""}, ` +
        `so this turn loads the thread's model (${label}) in its place.`,
    };
  }

  // No override. A session thread routing opened explains the live session but
  // does not make it this conversation's — even when it is the SELECTED ROW:
  // a target is a row on a backend and a compute unit, so the same row on
  // another lane is another conversation's choice, not the global primary.
  // Asked without comparing model ids for exactly that reason. When the
  // thread's target happens to equal the selection's own load, the load below
  // is the engine's same-model no-op.
  if (resident && live && selected && (threadSession !== null || claimFromThreadRouting(claim))) {
    const ownPrevious =
      threadSession !== null &&
      input.conversationId !== undefined &&
      threadSession.conversationId === input.conversationId;
    return {
      requested: "selected",
      load: "selected",
      basis: "other-thread-session",
      attention: false,
      sentence:
        `The live session (serial ${live.serial}) was opened for ` +
        (threadSession
          ? ownPrevious
            ? `this conversation's previous model choice (${threadTargetLabel(threadSession.target)}), ` +
              "which has since been returned to default routing"
            : `another conversation's model choice (${threadTargetLabel(threadSession.target)})`
          : "another conversation's routing") +
        `, and this conversation now uses default routing, so this turn loads the selected ` +
        `model (${selected.displayName}).`,
    };
  }

  const route = nextTurnRoute(input);
  // Also in place of a fallback: a new mode is a wish to try the selected model again.
  if (resident && selected && input.modeChanged && !route.load) {
    return {
      requested: "selected",
      load: "selected",
      basis: "mode-changed",
      attention: false,
      sentence: `The mode of the selected model (${selected.displayName}) was changed, so this turn loads it with the new one.`,
    };
  }
  return {
    requested: route.target === "none" ? "none" : "selected",
    load: route.load ? "selected" : "none",
    basis: `default:${route.basis}`,
    attention: route.attention,
    sentence: route.sentence,
  };
}
