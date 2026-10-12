/**
 * Who owns the engine right now, as one set of rows.
 *
 * The composition `lib/llm/engine-owner.ts` deliberately does not do: the
 * owner itself, the native session it acquired against, and the fallback
 * consent that may be parked on it. Each lives in its own module for a reason
 * — the claim is a pure leaf, the session belongs to the engine, the proposal
 * belongs to a store a screen can answer — and the two questions a reader
 * actually has ("can the Stop button on screen reach this work?", "is that
 * confirmation still worth anything?") can only be answered by putting them
 * side by side.
 *
 * One definition, read by both the screen and the text report, so the two
 * cannot describe ownership differently. Read-only throughout: nothing here
 * acquires, releases, transitions, cancels or generates.
 *
 * Everything in it is PROCESS-LOCAL and labelled as such. There is no live
 * owner after a restart however the registry's selection reads, which is why
 * none of it is persisted and why a persisted copy would be a busy state
 * nothing could clear.
 */

import {
  authorityMatches,
  currentEngineOwner,
  describeSurface,
  type EngineOwner,
  type EngineSurface,
} from "../llm/engine-owner";
import { loadedSession } from "../llm/llm-engine";
import {
  currentGenerationProgress,
  describeGenerationProgress,
  type GenerationProgress,
} from "../llm/generation-progress";
import type { LoadedSessionIdentity } from "../llm/cleanup-receipt";
import { useFallbackConsentStore } from "../store/fallback-consent-store";
import { useStallRecoveryStore } from "../store/stall-recovery-store";
import { runtimeBlock, type RuntimeBlock } from "../llm/runtime-block";

/** Everything these rows read, so a test can supply it. */
export interface EngineOwnershipSnapshot {
  owner: EngineOwner | null;
  /** The native session, which a turn may or may not have acquired against. */
  session: LoadedSessionIdentity | null;
  /** A fallback proposal on screen, by run id. */
  pendingConsentRunId: string | null;
  /**
   * A stall-recovery prompt on screen, by prompt instance.
   *
   * A separate field from the consent one and never merged with it: the two
   * say opposite things about the engine. A parked consent means nothing is
   * loaded and nothing is running; a parked stall prompt means a native call
   * is very probably still in flight and still holding the mutex while nobody
   * waits on it. `turnId` is carried so {@link stallRecoveryValidity} can say
   * whether the prompt still belongs to the turn that owns the engine.
   */
  pendingStallPrompt: { promptId: string; turnId: string; conversationId: string | null } | null;
  /**
   * The one state in which this process refuses to touch the runtime at all.
   *
   * Set when a stall-recovery cancellation never settled: an abandoned native
   * call still owns the engine's mutex, so every later generation, load and
   * unload is refused outright rather than queued behind it. Reported here
   * because it is a fact about the ENGINE and not about any owner — it
   * outlives the turn that caused it, and the turn after it needs to be told
   * why its message was refused. See `lib/llm/runtime-block.ts`.
   */
  runtimeBlocked: RuntimeBlock | null;
  /**
   * WHERE the engine's generation is, which the owner's state cannot say.
   *
   * `generating` stays `generating` for a turn decoding normally and for one
   * that entered `generate()` and never left. This is the row that tells them
   * apart: `lock-wait` means the call is queued behind another engine
   * operation and no lane has been asked for anything; `lane-dispatch` means
   * the lane was entered and the runtime has not answered. Null before the
   * first generation of the process. See `lib/llm/generation-progress.ts`.
   */
  generation: GenerationProgress | null;
}

export function gatherEngineOwnership(): EngineOwnershipSnapshot {
  return {
    owner: currentEngineOwner(),
    session: loadedSession(),
    pendingConsentRunId: useFallbackConsentStore.getState().pending?.runId ?? null,
    pendingStallPrompt: (() => {
      const pending = useStallRecoveryStore.getState().pending;
      return pending
        ? {
            promptId: pending.promptId,
            turnId: pending.turnId,
            conversationId: pending.conversationId,
          }
        : null;
    })(),
    runtimeBlocked: runtimeBlock(),
    generation: currentGenerationProgress(),
  };
}

/**
 * Which Stop gesture on which surface would reach this owner.
 *
 * Asked through `cancellableOwner`, not re-derived, so this line and the
 * cancellation rule itself cannot disagree. A second predicate here is how a
 * screen comes to promise a Stop that does nothing.
 */
function cancellableBy(owner: EngineOwner): string {
  const surfaces: EngineSurface[] = ["chat", "assist", "background", "system"];
  const reaching = surfaces.filter((surface) =>
    authorityMatches(owner, { surface, conversationId: owner.conversationId }),
  );
  if (reaching.length === 0) return "nothing (no surface's Stop matches this owner)";
  return reaching.join(", ");
}

/**
 * Whether a parked fallback confirmation can still be acted on.
 *
 * Three answers, and the third is the one worth having. A proposal with no
 * owner, or with an owner that is not waiting for it, is a dialog whose turn
 * has gone: the executor refuses such an approval (`ownerStillLive`), and this
 * says so BEFORE the user taps rather than after.
 */
export function consentValidity(
  snapshot: EngineOwnershipSnapshot,
): { pending: boolean; valid: boolean; reason: string } {
  if (snapshot.pendingConsentRunId === null) {
    return { pending: false, valid: true, reason: "No fallback confirmation is on screen." };
  }
  const owner = snapshot.owner;
  if (!owner) {
    return {
      pending: true,
      valid: false,
      reason:
        "STALE — a confirmation is on screen but no turn owns the engine. Approving " +
        "it cannot execute; the turn has to be sent again.",
    };
  }
  if (owner.state !== "awaiting-consent") {
    return {
      pending: true,
      valid: false,
      reason:
        `STALE — a confirmation is on screen but the owning turn is ${owner.state}, ` +
        "not waiting for it.",
    };
  }
  return {
    pending: true,
    valid: true,
    reason: `${describeSurface(owner.surface)} is parked on this confirmation.`,
  };
}

/**
 * Whether a parked stall-recovery prompt can still be acted on.
 *
 * The same three answers `consentValidity` gives, for a different wait, and it
 * has to be its own function because the two waits mean opposite things about
 * the engine. The match is on the TURN ID rather than on the surface or the
 * conversation: a prompt belongs to one logical turn, the executor re-checks
 * exactly that before honouring a choice, and a prompt left over from a turn
 * that has ended is a dialog whose four buttons would all resolve to `stop`.
 *
 * Read-only and pure, like everything else here.
 */
export function stallRecoveryValidity(
  snapshot: EngineOwnershipSnapshot,
): { pending: boolean; valid: boolean; reason: string } {
  const prompt = snapshot.pendingStallPrompt;
  if (!prompt) {
    return { pending: false, valid: true, reason: "No stall-recovery prompt is on screen." };
  }
  const owner = snapshot.owner;
  if (!owner) {
    return {
      pending: true,
      valid: false,
      reason:
        "STALE — a stall-recovery prompt is on screen but no turn owns the engine. " +
        "Every choice on it would resolve as Stop run; the turn has to be sent again.",
    };
  }
  if (owner.turnId !== prompt.turnId) {
    return {
      pending: true,
      valid: false,
      reason:
        `STALE — the prompt belongs to turn ${prompt.turnId} and the engine is owned by ` +
        `${owner.turnId}. The executor will not execute a choice on a turn's behalf ` +
        "once it has lost the engine.",
    };
  }
  if (owner.state !== "awaiting-stall-decision") {
    return {
      pending: true,
      valid: false,
      reason:
        `STALE — a stall-recovery prompt is on screen but the owning turn is ` +
        `${owner.state}, not waiting for it.`,
    };
  }
  return {
    pending: true,
    valid: true,
    reason:
      `${describeSurface(owner.surface)} is parked on this prompt. Its generation is very ` +
      "probably still in flight: the engine is NOT free while this is open.",
  };
}

/** The rows, in the order both readers print them. */
export function engineOwnershipRows(
  snapshot: EngineOwnershipSnapshot,
  now: number = Date.now(),
): { label: string; value: string }[] {
  const { owner, session } = snapshot;
  const generation = {
    label: "Generation cursor",
    value: describeGenerationProgress(snapshot.generation, now),
  };
  // Printed in BOTH branches and ahead of nothing else, because it is the one
  // row that explains a refusal the user has already seen: by the time a
  // blocked runtime matters, the turn that abandoned the call has released the
  // engine and `owner` is null.
  const blocked = snapshot.runtimeBlocked;
  const runtime = {
    label: "Runtime",
    value: blocked
      ? `BLOCKED ${((now - blocked.at) / 1000).toFixed(1)}s ago — ${blocked.reason} ` +
        `(run ${blocked.runId}, turn ${blocked.turnId}, session ` +
        `${blocked.sessionSerial ?? "unnamed"}, cursor at the time: ${blocked.progress})`
      : "usable — no abandoned native call is unaccounted for",
  };
  if (!owner) {
    return [
      { label: "Engine owner", value: "none — no turn holds the engine" },
      {
        label: "Loaded session",
        value: session
          ? `${session.backend} · serial ${session.serial}`
          : "nothing loaded",
      },
      runtime,
      generation,
    ];
  }
  return [
    { label: "Engine owner", value: `${owner.surface} — ${describeSurface(owner.surface)}` },
    { label: "Logical turn", value: owner.turnId },
    {
      label: "Conversation",
      value: owner.conversationId ?? "none (this surface owns no conversation)",
    },
    { label: "State", value: owner.state },
    {
      label: "Acquired",
      value: `${((now - owner.acquiredAt) / 1000).toFixed(1)}s ago`,
    },
    {
      label: "Last transition",
      value:
        owner.lastTransitionAt === owner.acquiredAt
          ? "none since it was acquired"
          : `${((now - owner.lastTransitionAt) / 1000).toFixed(1)}s ago`,
    },
    {
      // The session the work is running against, named beside the owner rather
      // than merged into it. A turn can legitimately own the engine while
      // nothing is loaded — a fallback run between the cleanup of its primary
      // and the load of its target is exactly that — and reporting "no
      // session" as "no owner" is what made that window look idle.
      label: "Session",
      value: session
        ? `${session.backend} · serial ${session.serial}`
        : "none loaded (a load, a teardown or a fallback transition)",
    },
    { label: "Cancellable by", value: cancellableBy(owner) },
    runtime,
    generation,
  ];
}

/** The text report's section. */
export function engineOwnershipReportBlock(
  snapshot: EngineOwnershipSnapshot,
  now: number = Date.now(),
): string {
  const consent = consentValidity(snapshot);
  return [
    "ENGINE OWNERSHIP",
    "Process-local: which logical turn holds the inference engine in THIS",
    "process. Never persisted — after a restart nothing owns the engine,",
    "whatever model the registry still has selected.",
    "",
    ...engineOwnershipRows(snapshot, now).map((r) => `  ${r.label}: ${r.value}`),
    `  Fallback confirmation: ${consent.reason}`,
    `  Stall recovery prompt: ${stallRecoveryValidity(snapshot).reason}`,
  ].join("\n");
}

/** The one-line summary, for the summary report and the section list. */
export function engineOwnershipSummary(snapshot: EngineOwnershipSnapshot): string {
  const consent = consentValidity(snapshot);
  const owner = snapshot.owner;
  const stall = stallRecoveryValidity(snapshot);
  const head = snapshot.runtimeBlocked
    ? "RESTART REQUIRED (an abandoned native call never returned)"
    : owner
      ? `${owner.surface} · ${owner.state} · ${owner.turnId}`
      : "idle (no turn holds the engine)";
  // A live stall prompt is named even when it is valid, because it is the one
  // pending state in which the engine is occupied by a call nobody is waiting
  // on — a reader who sees only `awaiting-stall-decision` cannot tell whether
  // the prompt is still answerable.
  const stallClause = stall.pending
    ? stall.valid
      ? " · STALL PROMPT OPEN"
      : " · STALE STALL PROMPT"
    : "";
  return (
    head + (consent.pending && !consent.valid ? " · STALE CONFIRMATION" : "") + stallClause
  );
}
