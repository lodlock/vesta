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
  fallbackSteps,
  stepsAfter,
  type FallbackChoices,
  type FallbackLane,
  type FallbackOption,
  type FallbackProfile,
  type FallbackSelection,
} from "../models/fallback-profile";

/** Where a skipped candidate was stopped. */
export type SkipStage = "runtime" | "artifact" | "admission" | "load";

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
   * False: it was skipped, and nothing was loaded for it. True: its load failed
   * and it is certain that nothing is left of it (`./holds-nothing.ts`). A
   * rejected load alone is no proof of that, and then the turn ends.
   */
  attempted: boolean;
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

/** Why lanes below the failed one are not tried. Only those this phone has something for. */
export function emptyLaneNotes(from: FallbackLane, profile: FallbackProfile, choices: FallbackChoices): string[] {
  if (profile.mode === "off") return ["The list of fallbacks is switched off."];
  const named = new Set(fallbackSteps(profile, choices).map((s) => s.lane));
  return FALLBACK_LANES.slice(FALLBACK_LANES.indexOf(from) + 1)
    .filter((lane) => !named.has(lane) && (!OPTIONAL_LANES.has(lane) || choices.options[lane].length > 0))
    .map((lane) => `${FALLBACK_LANE_LABELS[lane]}: no ` +
      `${profile.mode === "custom" ? "saved choice" : "recommendation"} for this lane.`);
}
const OPTIONAL_LANES: ReadonlySet<FallbackLane> = new Set(["npu", "npu_cpu", "gpu_cpu"]);

/**
 * The profile's configured targets after the one that failed, in the list's order.
 *
 * Empty lanes contribute a note and nothing else. A saved choice whose exact
 * identity is installed but currently excluded is a `skip`. A saved choice that
 * matches nothing installed ends the walk with `stop`, and nothing after it is
 * returned.
 */
export function configuredFallbackWalk(
  primary: { lane: FallbackLane; selection?: FallbackSelection },
  profile: FallbackProfile,
  choices: FallbackChoices,
  tried?: ReadonlySet<string>,
): { candidates: ConfiguredCandidate[]; notes: string[]; stop: string | null } {
  const candidates: ConfiguredCandidate[] = [];
  const notes: string[] = [];
  notes.push(...emptyLaneNotes(primary.lane, profile, choices));
  for (const { lane, selection } of stepsAfter(primary, fallbackSteps(profile, choices), tried)) {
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
        : s.stage === "load"
          ? "load failed"
        : "not admitted";
  return `${s.modelName} · ${FALLBACK_LANE_LABELS[s.lane]} — skipped (${what}, ${s.code}): ${s.reason}`;
}
