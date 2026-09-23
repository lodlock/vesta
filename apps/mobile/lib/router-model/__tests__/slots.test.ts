// Activation and rollback.
//
// The guarantee under test: a bad update never costs the user a working router.

import {
  canDelete,
  checkSlotInvariants,
  confirmActivation,
  describeSlots,
  emptySlots,
  planActivation,
  planManualRollback,
  rollbackAfterFailure,
} from "../slots";
import { host, installed } from "./fixtures";
import type { RouterModelSlots } from "../types";

const baseline = () => installed({ source: "bundled" }, { modelVersion: "1.0.0" });
const downloaded = (version: string, overrides = {}) =>
  installed({ source: "downloaded", provenLoadable: false, lastActivatedAt: null, ...overrides }, {
    modelVersion: version,
  });

/** The normal steady state: the bundled baseline active, nothing else. */
function baselineOnly(): RouterModelSlots {
  return { active: baseline(), previous: null, candidate: null };
}

describe("invariants", () => {
  it("accepts an empty inventory", () => {
    expect(checkSlotInvariants(emptySlots())).toEqual([]);
  });

  it("accepts the bundled baseline alone", () => {
    expect(checkSlotInvariants(baselineOnly())).toEqual([]);
  });

  it("refuses the same version in two slots", () => {
    // A rollback to the version that is already active is a no-op that reports
    // success — the worst possible outcome on a recovery path.
    const problems = checkSlotInvariants({
      active: baseline(),
      previous: installed({ provenLoadable: true }, { modelVersion: "1.0.0" }),
      candidate: null,
    });
    expect(problems.map((p) => p.reason)).toEqual(["active and previous are both 1.0.0"]);
  });

  it("refuses an active model that is not verified", () => {
    const problems = checkSlotInvariants({
      active: installed({ artifactState: "unverified" }),
      previous: null,
      candidate: null,
    });
    expect(problems[0].slot).toBe("active");
  });

  it("refuses a rollback target that has never loaded on this device", () => {
    // "Verified" is about the bytes. A correctly transferred artifact from a
    // broken exporter is verified and unloadable, and is not a fallback.
    const problems = checkSlotInvariants({
      active: downloaded("1.1.0", { provenLoadable: true }),
      previous: installed({ provenLoadable: false }, { modelVersion: "1.0.0" }),
      candidate: null,
    });
    expect(problems.map((p) => p.reason)).toContain(
      "the rollback target has never loaded on this device, so it is not known-good",
    );
  });

  it("refuses a quarantined rollback target", () => {
    const problems = checkSlotInvariants({
      active: downloaded("1.1.0", { provenLoadable: true }),
      previous: installed({ artifactState: "quarantined" }, { modelVersion: "1.0.0" }),
      candidate: null,
    });
    expect(problems.some((p) => p.slot === "previous")).toBe(true);
  });

  it("refuses a previous with nothing active", () => {
    const problems = checkSlotInvariants({ active: null, previous: baseline(), candidate: null });
    expect(problems.map((p) => p.reason)).toContain(
      "a previous model is held with nothing active; there is nothing it is previous to",
    );
  });

  it("refuses a downloaded model active with nothing to fall back to", () => {
    // This is the guarantee stated as an invariant rather than left to runtime.
    const problems = checkSlotInvariants({
      active: downloaded("1.1.0", { provenLoadable: true }),
      previous: null,
      candidate: null,
    });
    expect(problems.map((p) => p.reason)).toContain(
      "a downloaded model is active with no previous known-good model to fall back to",
    );
  });

  it("refuses a bundled model in the candidate slot", () => {
    const problems = checkSlotInvariants({
      active: baseline(),
      previous: null,
      candidate: installed({ source: "bundled" }, { modelVersion: "1.1.0" }),
    });
    expect(problems.map((p) => p.slot)).toContain("candidate");
  });
});

describe("planActivation", () => {
  it("refuses an incompatible target and says why", () => {
    const plan = planActivation(
      baselineOnly(),
      downloaded("1.1.0"),
      host({ routerProtocolVersion: 2 }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.ok === false && plan.refusal.reason).toBe("protocol-unsupported");
  });

  it("refuses a target whose bytes are not verified", () => {
    const plan = planActivation(baselineOnly(), downloaded("1.1.0", { artifactState: "incomplete" }), host());
    expect(plan.ok === false && plan.refusal.reason).toBe("artifact-not-verified");
  });

  it("moves the outgoing known-good model into the rollback slot", () => {
    const plan = planActivation(baselineOnly(), downloaded("1.1.0"), host());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(describeSlots(plan.next)).toEqual({
      active: "1.1.0",
      previous: "1.0.0",
      candidate: null,
    });
    expect(plan.requiresRouterRestart).toBe(true);
    // The result must itself be a legal inventory — nothing here may produce a
    // state the invariants would reject.
    expect(checkSlotInvariants(plan.next)).toEqual([]);
  });

  it("clears the candidate slot when the candidate is what was activated", () => {
    const slots: RouterModelSlots = {
      active: baseline(),
      previous: null,
      candidate: downloaded("1.1.0"),
    };
    const plan = planActivation(slots, slots.candidate!, host());
    expect(plan.ok && describeSlots(plan.next).candidate).toBeNull();
  });

  it("does NOT promote an unproven outgoing model into the rollback slot", () => {
    // Installing an untested fallback at the exact moment a fallback is about
    // to be needed is the wrong trade. A known-good model two steps back is
    // worth more than an unproven one step back.
    const slots: RouterModelSlots = {
      active: downloaded("1.1.0", { provenLoadable: false }),
      previous: baseline(),
      candidate: null,
    };
    const plan = planActivation(slots, downloaded("1.2.0"), host());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(describeSlots(plan.next)).toEqual({
      active: "1.2.0",
      previous: "1.0.0",
      candidate: null,
    });
  });

  it("re-activating what is already active changes nothing and needs no restart", () => {
    const slots = baselineOnly();
    const plan = planActivation(slots, baseline(), host());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.next).toBe(slots);
    expect(plan.requiresRouterRestart).toBe(false);
  });
});

describe("confirmActivation", () => {
  it("is the only thing that marks a model known-good", () => {
    const plan = planActivation(baselineOnly(), downloaded("1.1.0"), host());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    // Before the engine has seen the file, it has not loaded.
    expect(plan.next.active!.provenLoadable).toBe(false);

    const outcome = confirmActivation(plan.next, "2026-10-06T12:00:00Z");
    expect(outcome.kind).toBe("activated");
    expect(outcome.slots.active!.provenLoadable).toBe(true);
    expect(outcome.slots.active!.lastActivatedAt).toBe("2026-10-06T12:00:00Z");
    expect(outcome.slots.active!.lastLoadError).toBeNull();
    expect(checkSlotInvariants(outcome.slots)).toEqual([]);
  });
});

describe("rollbackAfterFailure", () => {
  const failed: RouterModelSlots = {
    active: downloaded("1.1.0"),
    previous: baseline(),
    candidate: null,
  };

  it("falls back to the previous known-good model", () => {
    const outcome = rollbackAfterFailure(failed, "init-failed", "needle_init returned -3");
    expect(outcome.kind).toBe("rolled-back");
    if (outcome.kind !== "rolled-back") return;
    expect(outcome.activeVersion).toBe("1.0.0");
    expect(outcome.failedVersion).toBe("1.1.0");
    expect(outcome.failure).toBe("init-failed");
    expect(checkSlotInvariants(outcome.slots)).toEqual([]);
  });

  it("keeps the failed model, with its error, instead of deleting it", () => {
    // Deleting it would destroy the only evidence about the failure.
    const outcome = rollbackAfterFailure(failed, "load-failed", "needle_load returned -1");
    expect(outcome.kind).toBe("rolled-back");
    if (outcome.kind !== "rolled-back") return;
    expect(outcome.slots.candidate?.manifest.modelVersion).toBe("1.1.0");
    expect(outcome.slots.candidate?.lastLoadError).toBe("needle_load returned -1");
    expect(outcome.slots.candidate?.provenLoadable).toBe(false);
  });

  it("reports no-fallback rather than pretending the model was uninstalled", () => {
    const outcome = rollbackAfterFailure(
      { active: baseline(), previous: null, candidate: null },
      "load-failed",
      "the bundled baseline will not load",
    );
    expect(outcome.kind).toBe("no-fallback");
    if (outcome.kind !== "no-fallback") return;
    // The failed model stays in `active` because it is still what the pointer
    // names. `active: null` would say a model was uninstalled, and none was.
    expect(outcome.slots.active?.manifest.modelVersion).toBe("1.0.0");
    expect(outcome.slots.active?.lastLoadError).toBe("the bundled baseline will not load");
  });

  it("needs no network and no manifest to do any of it", () => {
    // The whole recovery is a pointer already known and a file already present.
    // The signature is the evidence: nothing async, nothing fetched.
    expect(rollbackAfterFailure(failed, "init-failed", "x")).not.toBeInstanceOf(Promise);
  });
});

describe("manual rollback", () => {
  it("returns to the previous known-good model", () => {
    const slots: RouterModelSlots = {
      active: downloaded("1.1.0", { provenLoadable: true }),
      previous: baseline(),
      candidate: null,
    };
    const plan = planManualRollback(slots, host());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(describeSlots(plan.next).active).toBe("1.0.0");
    expect(plan.requiresRouterRestart).toBe(true);
  });

  it("is refused, not approximated, when there is nothing to roll back to", () => {
    const plan = planManualRollback(baselineOnly(), host());
    expect(plan.ok).toBe(false);
    expect(plan.ok === false && plan.refusal.message).toContain(
      "no previous known-good router model",
    );
  });
});

describe("deletion", () => {
  const slots: RouterModelSlots = {
    active: downloaded("1.1.0", { provenLoadable: true }),
    previous: baseline(),
    candidate: downloaded("1.2.0"),
  };

  it("never deletes the bundled baseline", () => {
    // An app that can delete its own floor has invented an offline failure mode.
    expect(canDelete(baseline(), slots)).toBe(false);
  });

  it("never deletes the active model", () => {
    expect(canDelete(slots.active!, slots)).toBe(false);
  });

  it("allows deleting a downloaded candidate", () => {
    expect(canDelete(slots.candidate!, slots)).toBe(true);
  });
});
