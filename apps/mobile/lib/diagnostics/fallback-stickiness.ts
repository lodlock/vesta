/**
 * "Fallback stickiness" — is the next turn going to run on a fallback, and why.
 *
 * Pure. It takes what the screen has already gathered and renders rows; it
 * loads nothing, releases nothing and decides nothing. The decision itself is
 * `lib/llm/fallback-stickiness.ts` and is called here rather than re-derived,
 * so the screen and the router cannot disagree about where the next turn goes.
 *
 * ## Why this is its own section
 *
 * Three sections already describe something nearby and none of them can answer
 * this:
 *
 *   - **Current model & runtime** names the selected row and the live session
 *     and says how they relate (`CurrentModelRelation`). That is a statement
 *     about NOW. It cannot say what the next turn will do about it, and the
 *     whole content of a stickiness policy is what the next turn does.
 *   - **Last fallback execution** is the run record: one mutable slot, written
 *     by whichever run finished last, on any surface. A later refused run
 *     overwrites it while the sticky session it is read beside is still the
 *     one an earlier run opened — which is exactly why the claim carries its
 *     own `runId`, and why this section prints whether the two still match.
 *   - **Engine ownership** says whose turn holds the engine right now. A
 *     sticky session outlives every turn, by design.
 *
 * ## The two things it must distinguish, and the reason it exists at all
 *
 * "Policy says use the fallback" and "a fallback model happens to be loaded"
 * produce the same screen if the only thing reported is what is loaded. Before
 * the policy existed they were the same STATEMENT, because the rule was
 * `!isLoaded()` and there was nothing else to read. So the basis row is the
 * point of this section: `sticky-fallback` is a decision, and
 * `unexplained-session` is the same physical situation with nothing accounting
 * for it. One carries `attention` and the other does not.
 *
 * Everything here is PROCESS-LOCAL and labelled as such: the claim is keyed by
 * a session serial, so a restart has no sticky fallback whatever the registry
 * still has selected.
 */

import {
  STICKY_FALLBACK_INVALIDATORS,
  nextTurnRoute,
  type SessionRoute,
  type SessionRouteInput,
} from "../llm/fallback-stickiness";
import { FALLBACK_LANE_LABELS } from "../models/fallback-profile";
import type { FallbackSessionClaim } from "../llm/fallback-session";
import type { LoadedSessionIdentity } from "../llm/cleanup-receipt";

/** Everything these rows read, so a test can supply it. */
export interface FallbackStickinessSnapshot extends SessionRouteInput {
  /**
   * The run id of the record in `lastFallbackExecution()`, or null.
   *
   * Only so the section can say whether the slot still describes the run that
   * made this session sticky. Not used to decide anything: a record that has
   * been overwritten does not make a claim less valid, it just means the
   * failure evidence for THIS session is no longer on screen.
   */
  lastRecordRunId: string | null;
}

export const EMPTY_FALLBACK_STICKINESS: FallbackStickinessSnapshot = {
  selected: null,
  resident: false,
  live: null,
  claim: null,
  lastRecordRunId: null,
};

/** The route, decided by the policy itself rather than described again here. */
export function stickinessRoute(snapshot: FallbackStickinessSnapshot): SessionRoute {
  return nextTurnRoute(snapshot);
}

/** Whether this state is a defect rather than a state. */
export function fallbackStickinessAttention(snapshot: FallbackStickinessSnapshot): boolean {
  return stickinessRoute(snapshot).attention;
}

const ago = (then: number, now: number): string =>
  `${Math.max(0, (now - then) / 1000).toFixed(1)}s ago`;

/**
 * How the claim's serial stands against the engine's.
 *
 * Printed as a RELATION rather than as two numbers, because the relation is
 * the whole of the validity rule and a reader comparing two serials by eye is
 * being asked to re-implement it.
 */
function serialRelation(
  claim: FallbackSessionClaim,
  live: Pick<LoadedSessionIdentity, "serial"> | null,
  resident: boolean,
): string {
  if (!live) {
    return resident
      ? `claim serial ${claim.sessionSerial}, and the resident session names no serial — ` +
        "nothing can be compared"
      : `claim serial ${claim.sessionSerial}, nothing loaded — the claim no longer applies`;
  }
  return claim.sessionSerial === live.serial
    ? `claim serial ${claim.sessionSerial} === live serial ${live.serial} — still the same session`
    : `claim serial ${claim.sessionSerial} ≠ live serial ${live.serial} — superseded`;
}

/** The rows, in the order both readers print them. */
export function fallbackStickinessRows(
  snapshot: FallbackStickinessSnapshot,
  now: number = Date.now(),
): { label: string; value: string }[] {
  const { selected, live, claim, lastRecordRunId } = snapshot;
  const route = stickinessRoute(snapshot);
  const rows: { label: string; value: string }[] = [
    {
      label: "Selected primary",
      value: selected ? `${selected.displayName} (${selected.modelId})` : "none selected",
    },
    {
      label: "Sticky fallback active",
      value: route.basis === "sticky-fallback" ? "yes" : "no",
    },
  ];
  if (!claim) {
    rows.push(
      {
        label: "Next-turn routing",
        value: `${route.target} — ${route.basis}`,
      },
      { label: "Why", value: route.sentence },
      {
        label: "Scope",
        value:
          "n/a — no claim. A claim is scoped to the engine's session serial, hence to " +
          "this process; it is never persisted.",
      },
    );
    return rows;
  }
  rows.push(
    {
      label: "Scope",
      value:
        `session serial ${claim.sessionSerial} (process-local). Not the conversation: one ` +
        "native session serves every conversation and both foreground surfaces.",
    },
    {
      label: "Originating run",
      value:
        `${claim.runId}` +
        (lastRecordRunId === null
          ? " — no execution record in this process"
          : lastRecordRunId === claim.runId
            ? " — still the record in “Last fallback execution”"
            : ` — “Last fallback execution” now shows ${lastRecordRunId}, a later run`),
    },
    {
      label: "Originating failure",
      value:
        `${claim.primaryModelName} on ${FALLBACK_LANE_LABELS[claim.primaryLane]} — ` +
        `${claim.failureClass}: ${claim.reason}`,
    },
    {
      label: "Originating conversation",
      value:
        (claim.originConversationId ?? "none (the surface owns no conversation)") +
        " — provenance only; nothing compares it",
    },
    {
      label: "Fallback target",
      value:
        `${claim.fallbackModelName ?? claim.fallbackModelId ?? "not recorded"} on ` +
        `${claim.fallbackBackend}/${claim.fallbackComputeUnit}`,
    },
    { label: "Opened", value: ago(claim.openedAt, now) },
    {
      label: "Has answered on it",
      value: claim.generated
        ? "yes — a generation on this session produced text"
        : "NO — the session was opened for the fallback and has produced nothing on it " +
          "yet (the load finished; the generation was cancelled, failed, or has not " +
          "returned). It is claimed anyway: an unclaimed resident fallback reads as a " +
          "defect and spends no hop.",
    },
    { label: "Session serial relation", value: serialRelation(claim, live, snapshot.resident) },
    {
      label: "Still valid because",
      value:
        route.basis === "sticky-fallback"
          ? "the serial still matches and the claim names the model that is still selected"
          : route.basis === "superseded-selection"
            ? "the serial still matches, but the model it replaced is no longer the selection"
            : "it does not: see the routing row",
    },
    { label: "Next-turn routing", value: `${route.target} — ${route.basis}` },
    { label: "Why", value: route.sentence },
    {
      label: "Second hop",
      value:
        "refused — one hop per session. A failure on this session is terminal; it does not " +
        "descend another profile lane.",
    },
    { label: "Invalidated by", value: STICKY_FALLBACK_INVALIDATORS.join(" ") },
  );
  return rows;
}

/** The text report's section. */
export function fallbackStickinessReportBlock(
  snapshot: FallbackStickinessSnapshot,
  now: number = Date.now(),
): string {
  return [
    "FALLBACK STICKINESS",
    "Process-local: whether the NEXT turn runs on a fallback session, and on",
    "whose decision. Never persisted — after a restart there is no session and",
    "no claim, so the first turn uses the selected model.",
    "Policy: stay on a successful fallback, never retry the primary",
    "automatically, one hop per session, recovery by /fallback-retry-primary.",
    "",
    ...fallbackStickinessRows(snapshot, now).map((r) => `  ${r.label}: ${r.value}`),
  ].join("\n");
}

/** The one-line summary, for the summary report and the section list. */
export function fallbackStickinessSummary(snapshot: FallbackStickinessSnapshot): string {
  const route = stickinessRoute(snapshot);
  switch (route.basis) {
    case "sticky-fallback":
      return (
        `sticky fallback · ${snapshot.claim?.fallbackModelName ?? "fallback session"}` +
        (snapshot.claim?.generated === false ? " (nothing generated on it yet)" : "") +
        ` · primary ${snapshot.claim?.primaryModelName ?? "unknown"} not retried`
      );
    case "superseded-selection":
      return "SELECTION NOT LOADED · a stale fallback claim does not cover it";
    case "unexplained-session":
      return "SELECTION NOT LOADED · nothing explains it";
    case "nothing-loaded":
      return "no sticky fallback · the next turn loads the selected model";
    case "no-selection":
      return "no sticky fallback · no model selected";
    case "unidentified-session":
      return "no sticky fallback · the live session carries no registry row";
    case "selected-is-loaded":
      return "no sticky fallback · the selected model is loaded";
  }
}
