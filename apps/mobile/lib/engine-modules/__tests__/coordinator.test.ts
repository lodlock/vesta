import {
  BIGMOE_CURRENT_CAPABILITIES,
  DEFAULT_VALIDATION_POLICY,
  EngineResourceCoordinator,
  SDCPP_VULKAN_CAPABILITIES,
  YUE2_CURRENT_CAPABILITIES,
  type SharedMemorySnapshot,
} from "../coordinator";

const GIB = 1024 * 1024 * 1024;

function mem(availableGiB: number, floorGiB = 1.5, totalGiB = 16): SharedMemorySnapshot {
  return {
    totalBytes: totalGiB * GIB,
    availableBytes: availableGiB * GIB,
    floorBytes: floorGiB * GIB,
  };
}

function makeCoordinator(policy = {}) {
  const c = new EngineResourceCoordinator({ policy });
  c.register({ id: "bigmoe", accelerator: "htp", capabilities: BIGMOE_CURRENT_CAPABILITIES });
  c.register({ id: "yue2", accelerator: "htp", capabilities: YUE2_CURRENT_CAPABILITIES });
  c.register({ id: "sdcpp", accelerator: "vulkan", capabilities: SDCPP_VULKAN_CAPABILITIES });
  return c;
}

describe("EngineResourceCoordinator (4 orthogonal dimensions + shared RAM budget)", () => {
  it("tracks ownership, residency, inference state, and shared memory separately", async () => {
    const c = makeCoordinator();
    expect(c.getPolicy()).toEqual(DEFAULT_VALIDATION_POLICY);

    c.markActive("bigmoe", 1001, 6 * GIB);
    expect(c.leases.state("htp")).toBe("held");
    expect(c.leases.state("vulkan")).toBe("idle");
    expect(c.getSlot("bigmoe")).toMatchObject({
      residency: "weights_resident",
      inferenceState: "active",
      residentBytes: 6 * GIB,
    });
    expect(c.totalResidentBytes()).toBe(6 * GIB);

    // Vulkan lease is idle: under the updated policy, maxResidentLargeEngines / co-residency
    // emit warnings rather than hard-refusing (Android reclaims background apps on demand).
    const admittedWithWarnings = c.canAdmit("sdcpp", 3 * GIB, mem(6));
    expect(admittedWithWarnings.allowed).toBe(true);
    if (admittedWithWarnings.allowed) {
      const codes = admittedWithWarnings.warnings.map((w) => w.code);
      expect(codes).toContain("policy_max_resident");
      expect(codes).toContain("co_residency_memory_pressure");
    }

    // Hard refusal still applies when the accelerator is actually held by another engine
    const htpHeld = c.canAdmit("yue2", 3 * GIB, mem(10));
    expect(htpHeld.allowed).toBe(false);
    if (!htpHeld.allowed) {
      expect(htpHeld.reason).toBe("accelerator_held");
      expect(htpHeld.conflictingEngines).toEqual(["bigmoe"]);
    }

    // Preferred switch plan still reuses serialize_and_evict (POST /api/session/suspend + exit)
    const plan = c.planSwitch("sdcpp", 3 * GIB, mem(6));
    expect(plan).toMatchObject({
      fromId: "bigmoe",
      toId: "sdcpp",
      strategy: "serialize_and_evict",
      requiresProcessExit: true,
      requiresMemoryPressureApproval: false,
    });

    // Serialize state & evict weights, keeping `saved_to_file` independent of `unloaded`
    c.markSerializedAndEvicted("bigmoe", "image-job-1.bckp");
    expect(await c.confirmProcessStoppedAndRelease("bigmoe", () => true, async () => ({ available: true }))).toBe(false);
    expect(c.leases.state("htp")).toBe("blocked_worker_alive");

    expect(await c.confirmProcessStoppedAndRelease("bigmoe", () => false, async () => ({ available: true }))).toBe(true);
    expect(c.leases.state("htp")).toBe("idle");
    expect(c.getSlot("bigmoe")).toMatchObject({
      residency: "unloaded",
      inferenceState: "saved_to_file",
      checkpointRef: "image-job-1.bckp",
      residentBytes: 0,
      pid: null,
    });

    // Now sd.cpp is admitted cleanly with zero warnings when reclaimable RAM fits
    const allowed = c.canAdmit("sdcpp", 3 * GIB, mem(10));
    expect(allowed.allowed).toBe(true);
    if (allowed.allowed) {
      expect(allowed.warnings).toEqual([]);
    }
  });

  it("never refuses on MemAvailable, floorBytes, or minHeadroomBytes; warns with figures and judges by reclaimableBytes", () => {
    const c = makeCoordinator();
    // Low MemAvailable=1.5 GiB, floor=1.5 GiB, headroom=0.5 GiB, no reclaimable override -> allowed with warning + figures
    const lowAvail = c.canAdmit("sdcpp", 2 * GIB, mem(1.5, 1.5));
    expect(lowAvail.allowed).toBe(true);
    if (lowAvail.allowed) {
      expect(lowAvail.warnings).toHaveLength(1);
      expect(lowAvail.warnings[0].code).toBe("low_reclaimable_memory");
      expect(lowAvail.warnings[0].figures).toMatchObject({
        availableBytes: 1.5 * GIB,
        reclaimableBytes: 1.5 * GIB,
        estimatedBytes: 2 * GIB,
        projectedFreeBytes: -0.5 * GIB,
        floorBytes: 1.5 * GIB,
        minHeadroomBytes: 0.5 * GIB,
      });
    }

    // Same low MemAvailable=1.5 GiB, but Android reports 6 GiB reclaimable -> allowed with NO warning
    const withReclaim = c.canAdmit("sdcpp", 2 * GIB, {
      ...mem(1.5, 1.5),
      reclaimableBytes: 6 * GIB,
    });
    expect(withReclaim.allowed).toBe(true);
    if (withReclaim.allowed) {
      expect(withReclaim.effectiveAvailableBytes).toBe(6 * GIB);
      expect(withReclaim.warnings).toEqual([]);
    }
  });

  it("hard-refuses only for an accelerator really in use or Bestagon's own NPU limit", () => {
    const c = makeCoordinator();
    const refused = c.canAdmit("bigmoe", 4 * GIB, mem(10), {
      bestagonNpuLimit: { exceeded: true, detail: "Bestagon NPU budget exceeded (5.2 > 4.0 GiB)" },
    });
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) {
      expect(refused.reason).toBe("bestagon_npu_limit");
      expect(refused.detail).toContain("Bestagon NPU budget exceeded");
    }
  });

  it("warns on co-residency by default and clears warnings when allowed in settings", () => {
    const c = makeCoordinator({
      maxResidentLargeEngines: 2,
      allowCoResidencyMemoryPressureTest: false,
    });
    c.markActive("bigmoe", 1001, 5 * GIB);
    const warned = c.canAdmit("sdcpp", 2.5 * GIB, mem(8));
    expect(warned.allowed).toBe(true);
    if (warned.allowed) {
      expect(warned.warnings.map((w) => w.code)).toEqual(["co_residency_memory_pressure"]);
    }

    c.setPolicy({ allowCoResidencyMemoryPressureTest: true });
    const cleared = c.canAdmit("sdcpp", 2.5 * GIB, mem(8));
    expect(cleared.allowed).toBe(true);
    if (cleared.allowed) {
      expect(cleared.warnings).toEqual([]);
    }
  });

  it("falls back to cold_evict when an active engine lacks checkpoint/serialize (e.g. YuE2)", () => {
    const c = makeCoordinator();
    c.markActive("yue2", 2001, 5 * GIB);
    const plan = c.planSwitch("bigmoe", 6 * GIB, mem(5));
    expect(plan).toMatchObject({
      fromId: "yue2",
      toId: "bigmoe",
      strategy: "cold_evict",
      requiresProcessExit: true,
    });
  });

  it("supports keep_resident_checkpoint for a future capable engine when policy & RAM allow", async () => {
    const c = new EngineResourceCoordinator({
      policy: {
        maxResidentLargeEngines: 2,
        minHeadroomBytes: 0.5 * GIB,
        allowCoResidencyMemoryPressureTest: true,
      },
    });
    c.register({
      id: "bestagon-future",
      accelerator: "htp",
      capabilities: {
        checkpoint: true,
        residentWithoutAccelerator: true,
        serialize: true,
        acceleratorTiedToProcess: false,
        isLargeEngine: true,
      },
    });
    c.register({ id: "yue2", accelerator: "htp", capabilities: YUE2_CURRENT_CAPABILITIES });

    c.markActive("bestagon-future", 3001, 5 * GIB);
    const plan = c.planSwitch("yue2", 4 * GIB, mem(7));
    expect(plan).toMatchObject({
      fromId: "bestagon-future",
      toId: "yue2",
      strategy: "keep_resident_checkpoint",
      requiresProcessExit: false,
      requiresMemoryPressureApproval: false,
    });

    c.markCheckpointedInMemory("bestagon-future", "mem-kv-slot-0");
    const exitSpy = jest.spyOn(c.leases, "confirmProcessExited");
    const coopSpy = jest.spyOn(c.leases, "releaseCooperatively");
    expect(await c.releaseAcceleratorKeepingResident("bestagon-future", async () => ({ available: true }))).toBe(true);
    expect(coopSpy).toHaveBeenCalledWith("htp", "bestagon-future");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(c.leases.state("htp")).toBe("idle");
    expect(c.getSlot("bestagon-future")).toMatchObject({
      residency: "weights_resident",
      inferenceState: "checkpointed_in_memory",
      residentBytes: 5 * GIB,
      pid: 3001,
    });
    // YuE2 can now acquire HTP while bestagon-future keeps weights resident
    expect(c.canAdmit("yue2", 4 * GIB, mem(7)).allowed).toBe(true);
  });

  it("retries failed hardware probe on a second confirmProcessStoppedAndRelease call", async () => {
    const c = makeCoordinator();
    c.markActive("bigmoe", 1001, 6 * GIB);
    c.markSerializedAndEvicted("bigmoe", "job.bckp");

    // First call: process exited, probe fails -> lease stays hardware_unavailable, weights already unloaded
    expect(
      await c.confirmProcessStoppedAndRelease("bigmoe", () => false, async () => ({ available: false, reason: "dsp busy" })),
    ).toBe(false);
    expect(c.leases.state("htp")).toBe("hardware_unavailable");
    expect(c.getSlot("bigmoe")).toMatchObject({
      residency: "unloaded",
      residentBytes: 0,
      inferenceState: "saved_to_file",
      checkpointRef: "job.bckp",
      pid: null,
    });

    // Unrelated slot cannot clear bigmoe's failed probe
    expect(
      await c.confirmProcessStoppedAndRelease("yue2", () => false, async () => ({ available: true })),
    ).toBe(false);
    expect(c.leases.state("htp")).toBe("hardware_unavailable");

    // Second call for bigmoe: later passing probe frees the lease
    expect(
      await c.confirmProcessStoppedAndRelease("bigmoe", () => false, async () => ({ available: true })),
    ).toBe(true);
    expect(c.leases.state("htp")).toBe("idle");
    expect(c.canAdmit("sdcpp", 3 * GIB, mem(10)).allowed).toBe(true);
  });

  it("clears weights, residentBytes, and in-memory checkpoint on confirmed process exit", async () => {
    const c = new EngineResourceCoordinator({
      policy: {
        maxResidentLargeEngines: 2,
        minHeadroomBytes: 0.5 * GIB,
        allowCoResidencyMemoryPressureTest: true,
      },
    });
    c.register({
      id: "bestagon-future",
      accelerator: "htp",
      capabilities: {
        checkpoint: true,
        residentWithoutAccelerator: true,
        serialize: true,
        acceleratorTiedToProcess: false,
        isLargeEngine: true,
      },
    });

    c.markActive("bestagon-future", 4001, 5 * GIB);
    c.markCheckpointedInMemory("bestagon-future", "mem-kv-0");

    // Process actually exits -> NO weights and NO in-memory checkpoint can survive
    expect(
      await c.confirmProcessStoppedAndRelease("bestagon-future", () => false, async () => ({ available: true })),
    ).toBe(true);
    expect(c.getSlot("bestagon-future")).toMatchObject({
      residency: "unloaded",
      residentBytes: 0,
      inferenceState: "none",
      checkpointRef: null,
      pid: null,
    });
  });

  it("sets inferenceState to none when a process exits while active", async () => {
    const c = makeCoordinator();
    c.markActive("sdcpp", 5001, 3 * GIB);

    expect(
      await c.confirmProcessStoppedAndRelease("sdcpp", () => false, async () => ({ available: true })),
    ).toBe(true);
    expect(c.leases.state("vulkan")).toBe("idle");
    expect(c.getSlot("sdcpp")).toMatchObject({
      residency: "unloaded",
      residentBytes: 0,
      inferenceState: "none",
      checkpointRef: null,
      pid: null,
    });
  });

  it("retries failed hardware probe after cooperative release without faking process exit", async () => {
    const c = new EngineResourceCoordinator({
      policy: {
        maxResidentLargeEngines: 2,
        minHeadroomBytes: 0.5 * GIB,
        allowCoResidencyMemoryPressureTest: true,
      },
    });
    c.register({
      id: "bestagon-future",
      accelerator: "htp",
      capabilities: {
        checkpoint: true,
        residentWithoutAccelerator: true,
        serialize: true,
        acceleratorTiedToProcess: false,
        isLargeEngine: true,
      },
    });
    c.markActive("bestagon-future", 6001, 5 * GIB);
    c.markCheckpointedInMemory("bestagon-future", "mem-kv-1");

    expect(
      await c.releaseAcceleratorKeepingResident("bestagon-future", async () => ({ available: false, reason: "still busy" })),
    ).toBe(false);
    expect(c.leases.state("htp")).toBe("hardware_unavailable");

    expect(
      await c.releaseAcceleratorKeepingResident("bestagon-future", async () => ({ available: true })),
    ).toBe(true);
    expect(c.leases.state("htp")).toBe("idle");
    expect(c.getSlot("bestagon-future")).toMatchObject({
      residency: "weights_resident",
      inferenceState: "checkpointed_in_memory",
      residentBytes: 5 * GIB,
      pid: 6001,
    });
  });

  it("clears resident weights and in-memory checkpoint if a process exits after cooperative release", async () => {
    const c = new EngineResourceCoordinator({
      policy: {
        maxResidentLargeEngines: 2,
        minHeadroomBytes: 0.5 * GIB,
        allowCoResidencyMemoryPressureTest: true,
      },
    });
    c.register({
      id: "bestagon-future",
      accelerator: "htp",
      capabilities: {
        checkpoint: true,
        residentWithoutAccelerator: true,
        serialize: true,
        acceleratorTiedToProcess: false,
        isLargeEngine: true,
      },
    });
    c.register({ id: "yue2", accelerator: "htp", capabilities: YUE2_CURRENT_CAPABILITIES });

    c.markActive("bestagon-future", 7001, 5 * GIB);
    c.markCheckpointedInMemory("bestagon-future", "mem-kv-2");
    expect(await c.releaseAcceleratorKeepingResident("bestagon-future", async () => ({ available: true }))).toBe(true);

    // Suppose yue2 has now acquired HTP while bestagon-future still has weights resident
    c.markActive("yue2", 7002, 4 * GIB);
    expect(c.leases.holder("htp")?.owner).toBe("yue2");

    // If bestagon-future's process is still alive, do not clear its slot
    expect(await c.confirmProcessStoppedAndRelease("bestagon-future", () => true, async () => ({ available: true }))).toBe(false);
    expect(c.getSlot("bestagon-future")?.residency).toBe("weights_resident");

    // Once bestagon-future's process actually ends, clear weights/state WITHOUT disturbing yue2's lease!
    expect(await c.confirmProcessStoppedAndRelease("bestagon-future", () => false, async () => ({ available: true }))).toBe(true);
    expect(c.getSlot("bestagon-future")).toMatchObject({
      residency: "unloaded",
      residentBytes: 0,
      inferenceState: "none",
      checkpointRef: null,
      pid: null,
    });
    expect(c.leases.state("htp")).toBe("held");
    expect(c.leases.holder("htp")?.owner).toBe("yue2");
  });

  it("refuses keep_resident_checkpoint and releaseAcceleratorKeepingResident for current Bestagon", async () => {
    const c = makeCoordinator({
      maxResidentLargeEngines: 2,
      allowCoResidencyMemoryPressureTest: true,
    });
    c.markActive("bigmoe", 1001, 5 * GIB);
    expect(() => c.markCheckpointedInMemory("bigmoe", "mem")).toThrow(/does not support/);
    await expect(
      c.releaseAcceleratorKeepingResident("bigmoe", async () => ({ available: true })),
    ).rejects.toThrow(/without exiting its process/);
    // Still plans serialize_and_evict because current Bestagon cannot keep weights without HTP
    expect(c.planSwitch("sdcpp", 3 * GIB, mem(8)).strategy).toBe("serialize_and_evict");
  });
});
