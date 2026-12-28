/**
 * A conversation's own model choice — the THREAD ROUTING OVERRIDE — as data.
 *
 * Pure. No engine, no registry, no store, no I/O. It defines what is persisted
 * on a conversation, how that is read back, and how it is resolved against the
 * device as it is NOW. It loads nothing and decides no turn: that is
 * `lib/llm/conversation-routing.ts` (which model a turn requests) and
 * `lib/llm/thread-target.ts` (making it so).
 *
 * ## Five concepts that must stay apart
 *
 *   global primary     `models.is_active` — the user's global preference
 *   fallback profile   `config.fallback_profile` — persistent fallback POLICY
 *   thread override    `conversations.routing_override` — durable routing
 *                      INTENT for one conversation (this module)
 *   sticky fallback    `lib/llm/fallback-session.ts` — process/session
 *                      EXECUTION state, serial-keyed, never persisted
 *   loaded model       `llm-engine.loadedSession()` — physical runtime state
 *
 * A thread override is not a sticky fallback written down. It is what the user
 * said this conversation should run on, and it may name any runnable installed
 * model — one no fallback profile would ever have proposed. Setting one never
 * touches the global selection or the profile; removing one ("return to
 * default") puts the conversation back on primary + profile policy and touches
 * neither of those either.
 *
 * ## Identity: the planner's own, not a new one
 *
 * The override persists an {@link ExecutionTarget} — the exact installed
 * provenance (`FallbackSelection.model`: id, backend, artifact, path, digest,
 * manager key, SoC, runtime, tokenizer, bundle files, trust, chipset override,
 * created-at), the pinned compute unit, and the profile lane that pair maps
 * to. It is the identity the fallback profile already persists and the
 * fallback execution contract already gates, compared with the same strict
 * `sameFallbackSelection`. Never a label like "GPU" or "Qwen 4B".
 *
 * ## Resolution never substitutes
 *
 * {@link resolveThreadTarget} looks the saved selection up among the options a
 * FRESH planner input produces. A row that was replaced, re-downloaded,
 * re-imported, deleted, or whose lane has become ineligible does not match,
 * and the answer is `unavailable` with the reason — never "the nearest thing
 * that looks like it". The same rule `resolveFallbackSelection` applies to a
 * saved profile choice.
 */

import {
  FALLBACK_LANES,
  FALLBACK_LANE_LABELS,
  fallbackLane,
  resolveFallbackSelection,
  sameFallbackSelection,
  type FallbackChoices,
  type FallbackLane,
  type FallbackOption,
} from "./fallback-profile";
import type {
  ExecutionTarget,
  FallbackFailureClass,
} from "./fallback-execution-contract";
import type { ModelBackendId } from "./types";

/** How the override came to exist. Provenance only; nothing routes on it. */
export type ThreadRoutingOrigin =
  /** Chosen directly from the conversation's model picker. */
  | { kind: "thread-picker" }
  /**
   * Chosen at a fallback confirmation, after the primary failed.
   *
   * `proposed` is what the fallback PROFILE suggested and is kept verbatim, so
   * a choice of a different target can never be mistaken for the profile's own
   * proposal.
   */
  | {
      kind: "fallback-consent";
      choice: ThreadFallbackChoice;
      runId: string;
      failed: { modelName: string; lane: FallbackLane; failureClass: FallbackFailureClass };
      proposed: { modelName: string; lane: FallbackLane };
    };

/** Which button at the fallback confirmation set the override. */
export type ThreadFallbackChoice = "suggested" | "alternate" | "other-model";

/** What is persisted on a conversation row. */
export interface ThreadRoutingOverride {
  version: 1;
  /** Exact installed provenance + owning backend + pinned compute + lane. */
  target: ExecutionTarget;
  setAt: number;
  origin: ThreadRoutingOrigin;
}

/**
 * A conversation routed to a ChatGPT-plan model: a REMOTE target, persisted as version 2.
 *
 * Identity is the LODNARB profile id (one issued client registration) plus the account-scoped
 * model slug. The profile id is authoritative for this conversation: switching the active
 * ChatGPT account elsewhere never retargets it, a signed-out or removed profile is reported as
 * such, and a slug the account no longer lists is reported unavailable — nothing is substituted.
 * `modelDisplayName` is the label the account gave the slug when it was chosen; display only.
 *
 * Version 1 (local) rows are read exactly as before. A build that predates this reads version 2
 * as `unreadable` and refuses the turn, which is the safe direction.
 */
export interface ChatGptPlanThreadOverride {
  version: 2;
  kind: "chatgpt_plan";
  target: ChatGptPlanThreadTarget;
  setAt: number;
  origin: { kind: "thread-picker" };
}

export interface ChatGptPlanThreadTarget {
  profileId: string;
  modelSlug: string;
  modelDisplayName: string;
}

/** Anything a conversation row may hold. */
export type StoredThreadOverride = ThreadRoutingOverride | ChatGptPlanThreadOverride;

/**
 * A conversation's routing, as read back.
 *
 * Three answers, because a value that could not be read is neither "no
 * override" nor an override: treating it as default would silently move the
 * conversation onto a model the user did not choose for it, and guessing at
 * what it meant would be worse.
 */
export type ThreadRoutingState =
  | { kind: "default" }
  | { kind: "override"; override: ThreadRoutingOverride }
  /** A remote ChatGPT-plan target. Never reaches the local engine path. */
  | { kind: "chatgpt_plan"; override: ChatGptPlanThreadOverride }
  | {
      kind: "unreadable";
      reason: string;
      /**
       * True when the STORAGE READ failed, as opposed to a value that was read
       * and is malformed. Either way nothing is substituted and the turn is
       * refused; this one is re-read on the next turn, because the override
       * the row may well still hold has not been seen to be wrong.
       */
      readFailed?: true;
    };

export const DEFAULT_THREAD_ROUTING: ThreadRoutingState = { kind: "default" };

export function serializeThreadOverride(override: StoredThreadOverride): string {
  return JSON.stringify(override);
}

/** The routing state a stored override reads back as. */
export function routingStateFor(override: StoredThreadOverride): ThreadRoutingState {
  return override.version === 2
    ? { kind: "chatgpt_plan", override }
    : { kind: "override", override };
}

const PLAN_ID = /^[A-Za-z0-9._:-]{1,200}$/;

function parsePlanOverride(o: Record<string, unknown>): ThreadRoutingState {
  const t = o.target as Partial<ChatGptPlanThreadTarget> | undefined;
  if (o.kind !== "chatgpt_plan") {
    return { kind: "unreadable", reason: `The saved thread model choice has an unknown kind (${String(o.kind)}).` };
  }
  if (
    !t ||
    typeof t.profileId !== "string" ||
    !PLAN_ID.test(t.profileId) ||
    typeof t.modelSlug !== "string" ||
    !PLAN_ID.test(t.modelSlug) ||
    typeof t.modelDisplayName !== "string"
  ) {
    return {
      kind: "unreadable",
      reason: "The saved ChatGPT plan choice is missing its profile or model identity.",
    };
  }
  const origin = o.origin as { kind?: unknown } | undefined;
  if (typeof o.setAt !== "number" || !origin || origin.kind !== "thread-picker") {
    return { kind: "unreadable", reason: "The saved thread model choice has no provenance." };
  }
  return {
    kind: "chatgpt_plan",
    override: {
      version: 2,
      kind: "chatgpt_plan",
      target: { profileId: t.profileId, modelSlug: t.modelSlug, modelDisplayName: t.modelDisplayName },
      setAt: o.setAt,
      origin: { kind: "thread-picker" },
    },
  };
}

/** "ChatGPT plan · GPT-6.1 Terra" — what a plan target is called in the chat and Diagnostics. */
export function planTargetLabel(target: ChatGptPlanThreadTarget): string {
  return `ChatGPT plan · ${target.modelDisplayName || target.modelSlug}`;
}

/** The label of whatever a row holds, local or remote. */
export function storedOverrideLabel(override: StoredThreadOverride): string {
  return override.version === 2 ? planTargetLabel(override.target) : threadTargetLabel(override.target);
}

const BACKENDS: readonly ModelBackendId[] = ["llama_cpp", "geniex_llama_cpp", "qualcomm_npu", "bigmoe"];
const COMPUTE = ["npu", "gpu", "cpu", "hybrid"] as const;

/**
 * Read a stored column back. NULL is `default`; anything malformed is
 * `unreadable` with the reason — never `default`.
 *
 * Validates the parts every reader depends on (the exact selection's identity
 * keys, a lane consistent with its backend/compute pair). It does not validate
 * that the target still EXISTS — that is a question about the device, asked by
 * {@link resolveThreadTarget} against a fresh planner input.
 */
export function parseThreadRouting(raw: string | null | undefined): ThreadRoutingState {
  if (raw === null || raw === undefined || raw === "") return DEFAULT_THREAD_ROUTING;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "unreadable", reason: "The saved thread model choice is not valid JSON." };
  }
  const o = parsed as Partial<ThreadRoutingOverride> | null;
  if (!o || typeof o !== "object") {
    return { kind: "unreadable", reason: "The saved thread model choice is not an object." };
  }
  if ((o as { version?: unknown }).version === 2) return parsePlanOverride(o as Record<string, unknown>);
  if (o.version !== 1) {
    return {
      kind: "unreadable",
      reason: `The saved thread model choice has version ${String(o.version)}, which this build does not read.`,
    };
  }
  const target = o.target as Partial<ExecutionTarget> | undefined;
  const selection = target?.selection;
  const model = selection?.model;
  if (
    !target ||
    !selection ||
    !model ||
    typeof model.id !== "string" ||
    typeof model.displayName !== "string" ||
    typeof model.filePath !== "string" ||
    !BACKENDS.includes(model.backend as ModelBackendId) ||
    !(COMPUTE as readonly string[]).includes(selection.computeUnit as string) ||
    !Array.isArray(model.bundleFiles) ||
    !(FALLBACK_LANES as readonly string[]).includes(target.lane as string)
  ) {
    return {
      kind: "unreadable",
      reason: "The saved thread model choice is missing part of its exact model identity.",
    };
  }
  if (fallbackLane({ backend: model.backend, computeUnit: selection.computeUnit! }) !== target.lane) {
    return {
      kind: "unreadable",
      reason: "The saved thread model choice names a lane that does not match its backend and compute unit.",
    };
  }
  if (typeof o.setAt !== "number" || !o.origin || typeof o.origin !== "object") {
    return { kind: "unreadable", reason: "The saved thread model choice has no provenance." };
  }
  return { kind: "override", override: o as ThreadRoutingOverride };
}

/** "Qwen3 4B · GPU" — the model and its profile lane, never a vague alias. */
export function threadTargetLabel(target: ExecutionTarget): string {
  return `${target.selection.model.displayName} · ${FALLBACK_LANE_LABELS[target.lane]}`;
}

/** One key per (installed row, backend, compute) — the planner's own tuple. */
export function threadTargetKey(target: ExecutionTarget): string {
  return `${target.selection.model.id}/${target.selection.model.backend}/${target.selection.computeUnit}`;
}

export function optionTarget(option: FallbackOption): ExecutionTarget {
  return { lane: fallbackLane(option.candidate)!, selection: option.selection };
}

/**
 * Every option a user may choose for a thread, across every lane.
 *
 * The profile's own advisory set (`FallbackChoices.options`): every installed
 * row the planner's strict admission accepts on some lane, plus the two
 * relaxations that are not statements about this device (`compute-unknown`,
 * `runtime-unprobed`), each carrying its capability label so a screen never
 * presents an untested lane as a confirmed one. `UNAVAILABLE` lanes are not
 * offered. No size, family or "fallback relation" restriction: a thread may
 * run a model no fallback profile would have proposed.
 */
export function threadTargetOptions(choices: FallbackChoices): FallbackOption[] {
  return FALLBACK_LANES.flatMap((lane) => choices.options[lane]);
}

export type ThreadTargetResolution =
  | { status: "available"; option: FallbackOption; target: ExecutionTarget }
  | { status: "unavailable"; reason: string };

/**
 * The saved target, resolved against the device as it is now — or the reason
 * it cannot be.
 *
 * Exact or nothing. The two "unavailable" sentences are kept apart because
 * they need different recoveries: an ineligible lane may come back (a probe, a
 * runtime), a row whose identity changed will not.
 */
export function resolveThreadTarget(
  override: ThreadRoutingOverride,
  choices: FallbackChoices,
): ThreadTargetResolution {
  const { target } = override;
  const option = resolveFallbackSelection(target.lane, target.selection, choices);
  if (option) return { status: "available", option, target: optionTarget(option) };
  const refused = choices.unavailable[target.lane].find((o) =>
    sameFallbackSelection(o.selection, target.selection),
  );
  if (refused) {
    return {
      status: "unavailable",
      reason:
        `${threadTargetLabel(target)} is not runnable on this device now: ` +
        `${refused.capabilityReason}`,
    };
  }
  return {
    status: "unavailable",
    reason:
      `${threadTargetLabel(target)} no longer matches an installed model — it was removed, ` +
      "replaced, or its identity changed since it was chosen for this thread.",
  };
}

/** Whether a live session IS this exact target (row, runtime, compute unit). */
export function sessionIsThreadTarget(
  live: { modelId: string | null; backend: ModelBackendId; computeUnit: string } | null,
  target: ExecutionTarget,
): boolean {
  return (
    !!live &&
    live.modelId === target.selection.model.id &&
    live.backend === target.selection.model.backend &&
    live.computeUnit === target.selection.computeUnit
  );
}

/** One readable line for diagnostics and the chat bar. */
export function describeThreadRouting(state: ThreadRoutingState): string {
  switch (state.kind) {
    case "default":
      return "default routing (global primary + fallback profile)";
    case "unreadable":
      return `saved choice unreadable — ${state.reason}`;
    case "override":
      return threadTargetLabel(state.override.target);
    case "chatgpt_plan":
      return `${planTargetLabel(state.override.target)} (profile ${state.override.target.profileId}, model ${state.override.target.modelSlug}) — remote`;
  }
}

/** Where the override came from, in words. */
export function describeThreadOrigin(origin: ThreadRoutingOrigin | ChatGptPlanThreadOverride["origin"]): string {
  if (origin.kind === "thread-picker") return "chosen from this conversation's model picker";
  const failed = `${origin.failed.modelName} on ${FALLBACK_LANE_LABELS[origin.failed.lane]} failed (${origin.failed.failureClass})`;
  const proposed = `${origin.proposed.modelName} · ${FALLBACK_LANE_LABELS[origin.proposed.lane]}`;
  switch (origin.choice) {
    case "suggested":
      return `${failed}; the user accepted the profile's proposal (${proposed}) for this thread`;
    case "alternate":
      return `${failed}; the profile proposed ${proposed} and the user chose a different eligible fallback for this thread`;
    case "other-model":
      return `${failed}; the profile proposed ${proposed} and the user picked another model for this thread`;
  }
}
