/**
 * Which configured fallback candidates a turn may consider when its primary
 * could not run, and why each one that cannot run is set aside.
 *
 * Pure: no I/O, no engine, no store. The executor walks what this returns and
 * admits each candidate through the contract's own fresh gate; nothing here
 * admits, ranks or substitutes anything.
 *
 * ## A skipped candidate is not an attempt
 *
 * A candidate is SKIPPED when it could not honestly be attempted — its runtime
 * is absent from this build, its exact artifact is not ready, or admission
 * refused it before anything was loaded. Nothing is loaded for it and no
 * session exists, so it gets no attempt number and spends none of
 * `FALLBACK_ATTEMPT_LIMIT`. An ATTEMPT is a load that was issued or a
 * generation that was dispatched.
 *
 * ## Temporarily unusable is not the same as stale
 *
 * A saved profile choice can fail to resolve to a runnable option in two ways:
 *
 * - **Temporarily unusable.** The exact saved identity is still installed, but
 *   the planner excludes it this turn (`choices.unavailable`, matched with
 *   `sameFallbackSelection`): runtime not in the APK, artifact not ready, a
 *   compatibility refusal. The saved thing is still the thing the user named,
 *   so it is skipped for this turn and the walk continues.
 * - **Stale.** The saved identity matches nothing installed: removed,
 *   replaced, re-imported. The walk STOPS there, unchanged from
 *   `oneHopFallbackTarget`: a choice the user made about a model that no
 *   longer exists is not permission to run whatever comes next.
 */

import type { AttemptFailure, ExecutionTarget, FallbackFailureClass } from "../models/fallback-execution-contract";
import {
  FALLBACK_LANES,
  FALLBACK_LANE_LABELS,
  resolveFallbackSelection,
  sameFallbackSelection,
  type FallbackChoices,
  type FallbackLane,
  type FallbackOption,
  type FallbackProfile,
} from "../models/fallback-profile";

/** Where a skipped candidate was stopped. */
export type SkipStage = "runtime" | "artifact" | "admission";

/** A candidate that was considered and set aside without being attempted. */
export interface SkippedCandidate {
  role: "primary" | "fallback";
  modelId: string;
  modelName: string;
  lane: FallbackLane;
  stage: SkipStage;
  /** The typed code it was skipped on: a planner exclusion or a fresh-check field. */
  code: string;
  reason: string;
}

/** Planner exclusion codes that are facts about the runtime or the artifact. */
const RUNTIME_CODES = new Set(["runtime-missing", "runtime-unprobed"]);
const ARTIFACT_CODES = new Set([
  "downloading",
  "not-ready",
  "wrong-role",
  "artifact-mismatch",
  "manager-name-missing",
]);

/** The stage a planner exclusion code belongs to. Anything else is admission. */
export function skipStageForExclusion(code: string): SkipStage {
  if (RUNTIME_CODES.has(code)) return "runtime";
  if (ARTIFACT_CODES.has(code)) return "artifact";
  return "admission";
}

/**
 * Whether a PRIMARY that the planner excludes with this code is skipped
 * without a load.
 *
 * Narrower than the fallback walk on purpose. A fallback candidate must pass
 * the contract's fresh gate, which refuses every exclusion. The primary is the
 * user's own choice and has always been loaded as it stands, including on
 * lanes the planner is merely unsure about (`compute-unknown`, `soc-mismatch`
 * with a recorded override). Only the hard facts here — the runtime is not in
 * this build or did not start, the artifact is not ready — make a load
 * pointless, and only these skip it.
 */
export function primarySkipsOnExclusion(code: string): boolean {
  return code === "runtime-missing" || ARTIFACT_CODES.has(code);
}

/**
 * The contract failure class a skipped primary enters the fallback gate with.
 *
 * Assigned from the typed stage, never from a message. Both are classes the
 * contract already treats as "this target cannot run here; another may".
 */
export function skipFailureClass(stage: SkipStage): FallbackFailureClass {
  return stage === "runtime" ? "backend-unavailable" : "compatibility-refused";
}

/**
 * A selected or thread primary that the planner refused before any load.
 *
 * Produced by conversation preparation (`lib/llm/thread-target.ts`) and handed
 * to the fallback executor in place of a primary generation failure. The
 * logical primary is unchanged: this records why it did not run.
 */
export interface PrimaryPreparationFailure {
  target: ExecutionTarget;
  modelId: string;
  modelName: string;
  /**
   * Always false: it was skipped, nothing was loaded for it and no generation
   * was dispatched. A primary whose load was actually issued and rejected is
   * never handed on — preparation ends that turn, because a rejected load is
   * not proof the native runtime is empty. Chaining past a real load failure
   * needs authoritative cleanup/release proof first, and is a later milestone.
   */
  attempted: false;
  stage: SkipStage;
  /** The planner exclusion code it was skipped on. */
  code: string;
  failure: AttemptFailure;
  /** The sentence the turn would have ended with before this fallback path. */
  error: string;
}

export type ConfiguredCandidate =
  | { kind: "candidate"; target: ExecutionTarget; option: FallbackOption }
  | { kind: "skip"; skipped: SkippedCandidate };

/**
 * The profile's configured targets below `primaryLane`, in lane order.
 *
 * Empty lanes contribute a note and nothing else. A saved choice whose exact
 * identity is installed but currently excluded is a `skip`. A saved choice that
 * matches nothing installed ends the walk with `stop`, and nothing after it is
 * returned.
 */
export function configuredFallbackWalk(
  primaryLane: FallbackLane,
  profile: FallbackProfile,
  choices: FallbackChoices,
): { candidates: ConfiguredCandidate[]; notes: string[]; stop: string | null } {
  const candidates: ConfiguredCandidate[] = [];
  const notes: string[] = [];
  const below = FALLBACK_LANES.slice(FALLBACK_LANES.indexOf(primaryLane) + 1);
  for (const lane of below) {
    const selection =
      profile.mode === "custom" ? profile.custom[lane] : choices.recommended[lane];
    if (!selection) {
      notes.push(
        `${FALLBACK_LANE_LABELS[lane]}: no ` +
          `${profile.mode === "custom" ? "saved choice" : "recommendation"} for this lane.`,
      );
      continue;
    }
    const option = resolveFallbackSelection(lane, selection, choices);
    if (option) {
      candidates.push({ kind: "candidate", target: { lane, selection: option.selection }, option });
      continue;
    }
    const excluded = choices.unavailable[lane].find((o) =>
      sameFallbackSelection(o.selection, selection),
    );
    if (excluded) {
      const code = excluded.exclusionCode ?? "excluded";
      candidates.push({
        kind: "skip",
        skipped: {
          role: "fallback",
          modelId: selection.model.id,
          modelName: selection.model.displayName,
          lane,
          stage: skipStageForExclusion(code),
          code,
          reason: excluded.capabilityReason,
        },
      });
      continue;
    }
    return {
      candidates,
      notes,
      stop:
        `${FALLBACK_LANE_LABELS[lane]}: the saved choice (${selection.model.displayName}) ` +
        "no longer matches an installed model — it was removed, replaced or its identity " +
        "changed. Stopping rather than choosing a different lane.",
    };
  }
  return { candidates, notes, stop: null };
}

/** One line for a skipped candidate, for the consent dialog and diagnostics. */
export function describeSkippedCandidate(s: SkippedCandidate): string {
  const what =
    s.stage === "runtime"
      ? "runtime unavailable"
      : s.stage === "artifact"
        ? "artifact not available"
        : "not admitted";
  return `${s.modelName} · ${FALLBACK_LANE_LABELS[s.lane]} — skipped (${what}, ${s.code}): ${s.reason}`;
}
