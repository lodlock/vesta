/**
 * "Current model & runtime" — the SELECTED model and the LOADED session, as two
 * facts rather than one.
 *
 * Pure. It takes what the screen has already gathered and renders rows; it
 * loads nothing, releases nothing and decides nothing.
 *
 * ## Why this module exists
 *
 * The card used to present one "current model", assembled out of two different
 * sources: the name came from the registry's selected row and the file, the
 * runtime and the compute came from the engine's live session. Those two agree
 * on almost every turn, so the card read correctly — and then a one-hop
 * fallback made them disagree by design (a fallback deliberately does not
 * change the user's selection), and the card showed:
 *
 *     Name:  QAIRT qwen3_4b_instruct_2507
 *     File:  HiFi GGUF on GenieX/HTP
 *     ⚠
 *
 * which is not a model. It is two halves of two models, with a warning badge
 * and no sentence saying what the warning was about. The fix is not better
 * wording: it is to stop claiming there is one answer. The selected model and
 * the loaded session are named separately, always, and a {@link
 * CurrentModelRelation} says what their relationship is — including the two
 * cases that are defects and the two that are not.
 *
 * ## The rules
 *
 * - **The engine answers "what is loaded", the registry answers "what is
 *   selected".** Never the other way round: asking the registry what is loaded
 *   is how a session gets built for a model nobody asked for (see CLAUDE.md →
 *   Models).
 * - **A mismatch is never left to be inferred.** Every relation but `selected`
 *   produces a sentence, and the one relation with a benign explanation
 *   (`fallback`) states the explanation instead of a bare contradiction.
 * - **Nothing is invented.** A field the session did not carry prints as not
 *   recorded. An unidentified session is its own answer, not a guess at either
 *   of the other two.
 */

import type { ModelBackendId } from "../models/types";
import type { LoadedSessionIdentity } from "../llm/cleanup-receipt";
import { claimFromThreadRouting, type FallbackSessionClaim } from "../llm/fallback-session";
import type { ThreadSessionClaim } from "../llm/thread-session";
import { FALLBACK_LANE_LABELS } from "../models/fallback-profile";
import {
  describeThreadOrigin,
  describeThreadRouting,
  threadTargetLabel,
  type ThreadRoutingState,
} from "../models/thread-routing";
import type { ThreadRoutingChange } from "../store/thread-routing-store";

/** How each runtime is named in this card. */
export const RUNTIME_LABELS: Record<ModelBackendId, string> = {
  llama_cpp: "llama.cpp",
  geniex_llama_cpp: "Qualcomm GenieX / llama.cpp",
  qualcomm_npu: "Qualcomm NPU (QAIRT)",
  bigmoe: "NPU engine (Bestagon)",
};

/** What a compute unit is called where a reader will see it. */
export const COMPUTE_LABELS: Record<LoadedSessionIdentity["computeUnit"], string> = {
  cpu: "CPU",
  gpu: "GPU",
  npu: "Hexagon HTP / NPU",
  hybrid: "Hexagon HTP + CPU (hybrid)",
};

/** llama.rn shares a model between GPU and CPU, the other engines between NPU and CPU. */
export const processorName = (live: Pick<LoadedSessionIdentity, "backend" | "computeUnit">): string =>
  live.backend === "llama_cpp" && live.computeUnit === "hybrid" ? "GPU + CPU (layers shared)" : COMPUTE_LABELS[live.computeUnit];

const NOT_RECORDED = "not recorded";

/** Everything this card reads. Supplied by the screen; a test can fake it. */
export interface CurrentModelState {
  /** The registry row the user selected, when there is a ready one. */
  selected: {
    modelId: string;
    displayName: string;
    /** The runtime the ROW declares — a fact about the file, not about now. */
    backend: ModelBackendId;
  } | null;
  /** The engine's live session. Null when nothing is loaded. */
  live: LoadedSessionIdentity | null;
  /**
   * The display name of the LIVE session's model, resolved from the registry by
   * its id. Null when the session carries no id, or when no row matches it —
   * which is itself worth seeing, so it is not filled in from the selection.
   */
  liveModelName: string | null;
  /** A still-valid fallback-session claim, or null. Already serial-checked. */
  fallback: FallbackSessionClaim | null;
  contextSize: number;
  kvType: string;
  /**
   * The conversation on screen and its own routing — the THREAD override,
   * durable routing intent, which is neither the selection above nor what is
   * loaded. Optional so a caller that predates it renders exactly as before.
   */
  thread?: { conversationId: string; routing: ThreadRoutingState } | null;
  /**
   * "The live session was loaded for a conversation's model choice."
   * Serial-checked by its owner. Absent/null when nothing claims that.
   */
  threadSession?: ThreadSessionClaim | null;
  /** The most recent thread override changes in this process, newest first. */
  threadChanges?: readonly ThreadRoutingChange[];
}

/**
 * How the loaded session relates to the selected model.
 *
 * Seven answers, because each needs a different sentence and three of them are
 * defects while two are ordinary.
 *
 *   nothing-loaded        no session. Not an error: a row can be selected
 *                         while nothing is resident.
 *   selected              the live session is the selected row, on the runtime
 *                         that row declares. The ordinary state.
 *   different-lane        the selected model IS loaded, but on a runtime its
 *                         row is not registered for. A defect — this is the
 *                         shape of a GenieX-registered model silently restored
 *                         onto llama.rn.
 *   fallback              a different model is loaded and a fallback says why.
 *                         Abnormal and explained, which is the distinction the
 *                         card was missing.
 *   unexplained           a different model is loaded and nothing accounts for
 *                         it. The one case that is purely a defect.
 *   no-selection          something is loaded and no row is selected.
 *   unidentified-session  a session with no model id (a bare-path load), which
 *                         cannot be compared with a row either way.
 */
export type CurrentModelRelation =
  | "nothing-loaded"
  | "selected"
  | "different-lane"
  | "fallback"
  | "unexplained"
  | "no-selection"
  | "unidentified-session"
  /**
   * A different model is loaded because a conversation's thread override
   * asked for it. Explained, and not a change to the selection.
   */
  | "thread-session";

export function currentModelRelation(state: CurrentModelState): CurrentModelRelation {
  const { selected, live, fallback } = state;
  if (!live) return "nothing-loaded";
  if (!selected) return "no-selection";
  // A bare-path load carries no row, so "is this the selected model" has no
  // answer here. Reported as such rather than resolved by comparing file paths,
  // which the two GenieX lanes and llama.rn can share for the same bytes.
  if (live.modelId === null) return "unidentified-session";
  if (live.modelId !== selected.modelId) {
    return fallback ? "fallback" : state.threadSession ? "thread-session" : "unexplained";
  }
  // The selected ROW, but opened by a fallback to another way of it, or by thread
  // routing — another lane of it that a conversation chose. A target
  // is a row on a backend and a compute unit, so that is not "selected" even
  // though the ids agree; reported as what opened it.
  if (fallback) return "fallback";
  if (state.threadSession) return "thread-session";
  return live.backend === selected.backend ? "selected" : "different-lane";
}

/** Whether this state is a defect rather than a state. */
export function currentModelAttention(state: CurrentModelState): boolean {
  switch (currentModelRelation(state)) {
    case "nothing-loaded":
    case "selected":
    // Explained by the user's own per-conversation choice: not a defect.
    case "thread-session":
      return false;
    default:
      // `fallback` is included deliberately. It is explained, not harmless: the
      // conversation is running on a model the user did not pick, and the badge
      // is what gets the sentence read.
      return true;
  }
}

/**
 * The sentence under the rows: what the relationship is, in words.
 *
 * Null only for the two states that need no explaining. Everything else gets a
 * sentence, because the alternative — a badge over two rows that disagree — is
 * the defect this module was written for.
 */
export function currentModelNote(state: CurrentModelState): string | null {
  const { selected, live, fallback } = state;
  switch (currentModelRelation(state)) {
    case "nothing-loaded":
    case "selected":
      return null;
    case "different-lane":
      return (
        `The selected model is loaded, but on ${RUNTIME_LABELS[live!.backend]} — its ` +
        `registry row is registered for ${RUNTIME_LABELS[selected!.backend]}. A session ` +
        "on a runtime the row does not declare is a defect, not a setting: re-activate " +
        "the model from Manage Models to rebuild it on its own lane."
      );
    case "fallback":
      return (
        `A FALLBACK SESSION IS ACTIVE. ${fallback!.primaryModelName} on ` +
        `${FALLBACK_LANE_LABELS[fallback!.primaryLane]} failed ` +
        `(${fallback!.failureClass}: ${fallback!.reason}), so this session was opened on ` +
        "the lane below it. " +
        // A claim is made when the session is opened, so it can be read before
        // anything has generated on it. Saying so is the difference between a
        // working fallback and one that loaded and then went nowhere, which
        // this card is exactly where a reader looks for.
        (fallback!.generated
          ? ""
          : "Nothing has generated on it yet — the load finished and the fallback's own " +
            "generation was cancelled, failed or has not returned. ") +
        "The selection above is untouched on purpose — a fallback is " +
        "not a change to the user's choice — which is why the two rows differ. Every " +
        "turn in this conversation keeps running on the fallback until the model is " +
        "re-activated, reloaded or unloaded." +
        (claimFromThreadRouting(fallback)
          ? " This session belongs to ONE conversation's routing (its thread model failed, " +
            "or the user picked this target for that thread), so a conversation with no " +
            "thread model loads the global primary instead of inheriting it."
          : "")
      );
    case "thread-session":
      return (
        `A CONVERSATION'S OWN MODEL IS LOADED: ${threadTargetLabel(state.threadSession!.target)}, ` +
        `chosen for conversation ${state.threadSession!.conversationId}. The global selection ` +
        "above is unchanged — a thread model is per-conversation routing intent — and a " +
        "conversation without one loads the global primary on its next turn."
      );
    case "unexplained":
      return (
        "A DIFFERENT MODEL IS LOADED FROM THE ONE SELECTED, and nothing in this process " +
        "accounts for it: no fallback opened this session. Either the selection changed " +
        "without a reload, or a load was made for a model nobody asked for."
      );
    case "no-selection":
      return (
        "A session is loaded and no registry row is selected. Nothing on this screen can " +
        "say which model was intended."
      );
    case "unidentified-session":
      return (
        "The loaded session carries no registry id — it was loaded from a bare path — so " +
        "it cannot be compared with the selected row either way. Nothing is inferred " +
        "from the file name."
      );
  }
}

/**
 * The rows, in reading order.
 *
 * Selection first, then what is actually running, because that is the order the
 * two questions are asked in: "what did I choose" and "what am I getting".
 * Every row is always present — an absent one would make a missing answer look
 * like a question nobody asked.
 */
export function currentModelRows(
  state: CurrentModelState,
): { label: string; value: string }[] {
  const { selected, live, liveModelName, contextSize, kvType } = state;
  const relation = currentModelRelation(state);
  return [
    {
      label: "Selected primary",
      value: selected
        ? `${selected.displayName} — registered for ${RUNTIME_LABELS[selected.backend]}`
        : "none selected",
    },
    ...(state.thread
      ? [
          {
            label: "Thread routing (this conversation)",
            value:
              state.thread.routing.kind === "override"
                ? `${describeThreadRouting(state.thread.routing)} — ${describeThreadOrigin(state.thread.routing.override.origin)}`
                : describeThreadRouting(state.thread.routing),
          },
        ]
      : []),
    {
      label: "Currently loaded",
      value: !live
        ? "nothing loaded"
        : relation === "selected"
          ? `${liveModelName ?? selected?.displayName ?? NOT_RECORDED} (the selected model)`
          : `${liveModelName ?? "name not in the registry"}${
              live.modelId ? ` — row ${live.modelId}` : " — no registry row"
            }`,
    },
    { label: "Backend", value: live ? RUNTIME_LABELS[live.backend] : "—" },
    { label: "Compute", value: live ? processorName(live) : "—" },
    {
      label: "File / artifact",
      value: live ? (live.filePath.split("/").pop() || live.filePath) : "—",
    },
    { label: "Session serial", value: live ? String(live.serial) : "—" },
    { label: "Context", value: `${contextSize} tokens` },
    { label: "KV cache", value: kvType },
    {
      label: "Reason",
      value:
        relation === "selected"
          ? "the selected model is the loaded one"
          : relation === "nothing-loaded"
            ? "no session — a model is selected but not resident"
            : relation === "fallback"
              ? "fallback session active"
              : relation === "different-lane"
                ? "loaded on a runtime the row does not declare"
                : relation === "no-selection"
                  ? "no row is selected"
                  : relation === "unidentified-session"
                    ? "the session carries no registry id"
                    : relation === "thread-session"
                      ? "loaded for a conversation's own model choice"
                      : "unexplained — nothing in this process opened this session",
    },
    ...(state.threadSession
      ? [
          {
            label: "Loaded for",
            value:
              `conversation ${state.threadSession.conversationId}'s thread model ` +
              `(${threadTargetLabel(state.threadSession.target)})`,
          },
        ]
      : []),
    ...(state.threadChanges && state.threadChanges.length
      ? [
          {
            label: "Last thread routing change",
            value: (() => {
              const c = state.threadChanges![0];
              const when = new Date(c.at).toISOString();
              return c.kind === "set"
                ? `${when}: conversation ${c.conversationId} set to ${c.label}` +
                    (c.origin ? ` — ${describeThreadOrigin(c.origin)}` : "")
                : `${when}: conversation ${c.conversationId} returned to default routing` +
                    (c.label ? ` (was ${c.label})` : "");
            })(),
          },
        ]
      : []),
  ];
}

/**
 * The one line a collapsed section shows.
 *
 * It names BOTH models whenever they differ, because the previous headline
 * named one and then flagged a mismatch the reader had to open the card to
 * understand — and a collapsed card is where that happens most.
 */
export function currentModelHeadline(state: CurrentModelState | null): {
  summary: string;
  attention: boolean;
} {
  if (!state) return { summary: "state not gathered", attention: false };
  const { selected, live, liveModelName, fallback } = state;
  const selectedName = selected?.displayName ?? "no model selected";
  switch (currentModelRelation(state)) {
    case "nothing-loaded":
      return { summary: `${selectedName} — nothing loaded`, attention: false };
    case "selected":
      return {
        summary: `${selectedName} — loaded on ${RUNTIME_LABELS[live!.backend]}`,
        attention: false,
      };
    case "different-lane":
      return {
        summary:
          `${selectedName} — loaded on ${RUNTIME_LABELS[live!.backend]}, but its row ` +
          `declares ${RUNTIME_LABELS[selected!.backend]} (BACKEND MISMATCH)`,
        attention: true,
      };
    case "fallback":
      return {
        summary:
          `FALLBACK SESSION: selected ${selectedName}, ` +
          (fallback!.generated ? "running " : "loaded but nothing generated on ") +
          `${liveModelName ?? "another model"} on ${RUNTIME_LABELS[live!.backend]} ` +
          `after ${fallback!.primaryModelName} failed`,
        attention: true,
      };
    case "unexplained":
      return {
        summary:
          `selected ${selectedName}, but ${liveModelName ?? "another model"} is loaded ` +
          `on ${RUNTIME_LABELS[live!.backend]} and nothing explains it`,
        attention: true,
      };
    case "no-selection":
      return {
        summary:
          `no model selected, but ${liveModelName ?? "a session"} is loaded on ` +
          `${RUNTIME_LABELS[live!.backend]}`,
        attention: true,
      };
    case "unidentified-session":
      return {
        summary:
          `${selectedName} selected; the loaded session on ` +
          `${RUNTIME_LABELS[live!.backend]} carries no registry id`,
        attention: true,
      };
    case "thread-session":
      return {
        summary:
          `selected ${selectedName}; a conversation's thread model is loaded ` +
          `(${threadTargetLabel(state.threadSession!.target)})`,
        attention: false,
      };
  }
}

/** The same facts as lines, for both text reports. */
export function currentModelReportLines(state: CurrentModelState | null): string[] {
  if (!state) {
    return ["current model: unavailable — the screen had not finished gathering"];
  }
  const lines = currentModelRows(state).map(
    (row) => `${row.label.toLowerCase()}: ${row.value}`,
  );
  const note = currentModelNote(state);
  return note ? [...lines, `note: ${note}`] : lines;
}
