// Activation and rollback: one active model, one previous known-good.
//
// THE GUARANTEE
//
//   A bad update never costs the user a working router.
//
// Everything below exists to make that true with a depth of exactly one. A
// general multi-version manager is a different feature; it needs its own UI, its
// own storage budget and its own answers about what to evict, and none of that
// is needed to keep one good model reachable.
//
// WHAT "KNOWN-GOOD" MEANS, AND WHY IT IS NOT "VERIFIED"
//
// `verified` says the bytes hash to what the manifest declares. It says nothing
// about whether the engine accepts them — a correctly transferred artifact
// built by a broken exporter is verified and unloadable. So a model becomes a
// rollback target only once it has loaded AND initialized inside `:router` on
// this device (`provenLoadable`), which is a fact this device observed rather
// than a claim the release made.
//
// ACTIVATION IS NOT A FILE OPERATION
//
// Nothing here moves or deletes bytes. Activation is a pointer change: both
// artifacts stay on disk, and the switch is one write. That is what makes it
// atomic — there is no window in which the old model is gone and the new one is
// not yet working. A failed load rolls the pointer back; the file it rolled
// back to never went anywhere.
//
// The router has no unload, so activation in the running system also means
// killing `:router` and letting it respawn against the new pointer. Process
// death is the unload primitive (see the spike). That is the caller's job; this
// module decides WHAT should be active, and a caller that skips the restart has
// a pointer that disagrees with a resident process — which is why
// `RouterActivation` reports `requiresRouterRestart`.

import type { InstalledRouterModel, RouterHost, RouterModelSlots } from "./types";
import { screenForActivation, type RouterCompatResult } from "./compat";

/** A violated invariant, phrased as the thing that is wrong. */
export interface SlotProblem {
  slot: "active" | "previous" | "candidate" | "slots";
  reason: string;
}

const EMPTY_SLOTS: RouterModelSlots = { active: null, previous: null, candidate: null };

/** The empty inventory — before the bundled baseline is installed. */
export function emptySlots(): RouterModelSlots {
  return { ...EMPTY_SLOTS };
}

function version(model: InstalledRouterModel | null): string | null {
  return model ? model.manifest.modelVersion : null;
}

/**
 * Checks every invariant the pair of slots must satisfy.
 *
 * Returns a list rather than a boolean because these are read by tests and by a
 * diagnostics screen, and "the slots are invalid" is not a usable sentence.
 */
export function checkSlotInvariants(slots: RouterModelSlots): SlotProblem[] {
  const problems: SlotProblem[] = [];

  const versions = [
    ["active", slots.active] as const,
    ["previous", slots.previous] as const,
    ["candidate", slots.candidate] as const,
  ].filter(([, model]) => model !== null) as [SlotProblem["slot"], InstalledRouterModel][];

  // Distinctness. The same version in two slots makes a rollback a no-op that
  // reports success — the worst possible outcome for a recovery path.
  const seen = new Map<string, string>();
  for (const [slot, model] of versions) {
    const v = model.manifest.modelVersion;
    const other = seen.get(v);
    if (other) {
      problems.push({ slot: "slots", reason: `${other} and ${slot} are both ${v}` });
    } else {
      seen.set(v, slot);
    }
  }

  if (slots.active && slots.active.artifactState !== "verified") {
    problems.push({
      slot: "active",
      reason: `the active model is ${slots.active.artifactState}; only a verified artifact may be active`,
    });
  }

  if (slots.previous) {
    if (slots.previous.artifactState !== "verified") {
      problems.push({
        slot: "previous",
        reason: `the rollback target is ${slots.previous.artifactState}; a rollback target must be verified`,
      });
    }
    if (!slots.previous.provenLoadable) {
      problems.push({
        slot: "previous",
        reason: "the rollback target has never loaded on this device, so it is not known-good",
      });
    }
    if (!slots.active) {
      problems.push({
        slot: "slots",
        reason: "a previous model is held with nothing active; there is nothing it is previous to",
      });
    }
  }

  // The bundled baseline is the floor of the chain. If a downloaded model is
  // active with nothing behind it, a failed load has nowhere to go — which is
  // the exact situation the rollback contract exists to prevent, so it is an
  // invariant violation rather than a runtime surprise.
  if (slots.active && slots.active.source === "downloaded" && !slots.previous) {
    problems.push({
      slot: "slots",
      reason: "a downloaded model is active with no previous known-good model to fall back to",
    });
  }

  if (slots.candidate && slots.candidate.source !== "downloaded") {
    problems.push({ slot: "candidate", reason: "only a downloaded model can be a candidate" });
  }

  return problems;
}

export type ActivationPlan =
  | {
      ok: true;
      /** The slots as they will be once the new model loads successfully. */
      next: RouterModelSlots;
      /** The router process must be killed and respawned for this to take effect. */
      requiresRouterRestart: boolean;
    }
  | { ok: false; refusal: RouterCompatResult & { ok: false } };

/**
 * Plans an activation. Decides nothing about files and performs no I/O.
 *
 * The outgoing active model becomes `previous` only if it is known-good. An
 * active model that never proved loadable is not promoted into the rollback
 * slot on its way out — that would install an untested fallback at exactly the
 * moment a fallback is about to be needed. In that case the existing `previous`
 * is kept, because a known-good model two steps back is worth more than an
 * unproven one step back.
 */
export function planActivation(
  slots: RouterModelSlots,
  target: InstalledRouterModel,
  host: RouterHost,
): ActivationPlan {
  const screen = screenForActivation(target, host);
  if (!screen.ok) return { ok: false, refusal: screen };

  const outgoing = slots.active;
  if (outgoing && outgoing.manifest.modelVersion === target.manifest.modelVersion) {
    // Re-activating what is already active is not an error; it is also not a
    // reason to move anything into the rollback slot.
    return { ok: true, next: slots, requiresRouterRestart: false };
  }

  const previous = outgoing && outgoing.provenLoadable ? outgoing : slots.previous;

  return {
    ok: true,
    next: {
      active: target,
      previous: previous && previous.manifest.modelVersion !== target.manifest.modelVersion ? previous : null,
      candidate:
        slots.candidate && slots.candidate.manifest.modelVersion === target.manifest.modelVersion
          ? null
          : slots.candidate,
    },
    requiresRouterRestart: true,
  };
}

export type ActivationFailure =
  /** The engine refused the file. */
  | "load-failed"
  /** It loaded, and `needle_init` refused it. */
  | "init-failed";

export type ActivationOutcome =
  | { kind: "activated"; slots: RouterModelSlots; activeVersion: string }
  | {
      kind: "rolled-back";
      slots: RouterModelSlots;
      failure: ActivationFailure;
      failedVersion: string;
      activeVersion: string;
      message: string;
    }
  | {
      /** It failed and there was nothing to fall back to. The router has no model. */
      kind: "no-fallback";
      slots: RouterModelSlots;
      failure: ActivationFailure;
      failedVersion: string;
      message: string;
    };

/**
 * Records that the newly activated model actually loaded.
 *
 * This is the only place `provenLoadable` becomes true, and it is deliberately
 * a separate step from `planActivation`: the plan is made before the engine has
 * seen the file, and a model that has not yet loaded must not be marked as
 * having loaded on the strength of an intention.
 */
export function confirmActivation(
  slots: RouterModelSlots,
  activatedAt: string,
): ActivationOutcome {
  if (!slots.active) {
    throw new Error("confirmActivation called with no active model");
  }
  const active: InstalledRouterModel = {
    ...slots.active,
    provenLoadable: true,
    lastActivatedAt: activatedAt,
    lastLoadError: null,
  };
  return {
    kind: "activated",
    slots: { ...slots, active },
    activeVersion: active.manifest.modelVersion,
  };
}

/**
 * Handles a model that was activated and would not run.
 *
 * Automatic, and offline: the fallback is a file already on this device and a
 * pointer already known. Nothing is fetched, nothing is re-verified over the
 * network, and the failure is reported rather than retried — a model that
 * failed to initialize will fail again, and a silent retry loop around a
 * resident process is how a phone gets warm in a pocket.
 *
 * The failed model is NOT deleted. It keeps its recorded error so the Settings
 * screen can say what happened, and deleting it here would make the one piece
 * of evidence about the failure disappear with it.
 */
export function rollbackAfterFailure(
  slots: RouterModelSlots,
  failure: ActivationFailure,
  message: string,
): ActivationOutcome {
  const failed = slots.active;
  if (!failed) {
    throw new Error("rollbackAfterFailure called with no active model");
  }

  const marked: InstalledRouterModel = { ...failed, provenLoadable: false, lastLoadError: message };
  const fallback = slots.previous;

  if (!fallback) {
    return {
      kind: "no-fallback",
      // The failed model stays in `active` because it is still what the pointer
      // names. Reporting `active: null` would say a model was uninstalled, and
      // nothing was.
      slots: { ...slots, active: marked },
      failure,
      failedVersion: failed.manifest.modelVersion,
      message,
    };
  }

  return {
    kind: "rolled-back",
    slots: {
      active: fallback,
      previous: null,
      // The model that failed becomes the candidate again: present, downloaded,
      // and not active. It stays visible and deletable rather than vanishing.
      candidate: marked.source === "downloaded" ? marked : slots.candidate,
    },
    failure,
    failedVersion: failed.manifest.modelVersion,
    activeVersion: fallback.manifest.modelVersion,
    message,
  };
}

/**
 * A rollback the user asked for, with nothing having failed.
 *
 * Refuses when there is no known-good target, rather than activating whatever
 * is around. "Roll back" with no previous model is a request that cannot be
 * honoured, and honouring it approximately is worse than saying so.
 */
export function planManualRollback(
  slots: RouterModelSlots,
  host: RouterHost,
): ActivationPlan {
  if (!slots.previous) {
    return {
      ok: false,
      refusal: {
        ok: false,
        reason: "artifact-not-verified",
        message: "there is no previous known-good router model to roll back to",
      },
    };
  }
  return planActivation(slots, slots.previous, host);
}

/**
 * Whether a downloaded candidate may be deleted.
 *
 * The bundled baseline never can: it is the floor that makes the router work
 * with no network, and an app that can delete its own floor has an offline
 * failure mode it created itself. The active model cannot be deleted either —
 * deactivate first.
 */
export function canDelete(model: InstalledRouterModel, slots: RouterModelSlots): boolean {
  if (model.source === "bundled") return false;
  if (slots.active && slots.active.manifest.modelVersion === model.manifest.modelVersion) return false;
  return true;
}

/** The version strings the Settings screen shows, in one place. */
export function describeSlots(slots: RouterModelSlots): {
  active: string | null;
  previous: string | null;
  candidate: string | null;
} {
  return {
    active: version(slots.active),
    previous: version(slots.previous),
    candidate: version(slots.candidate),
  };
}
