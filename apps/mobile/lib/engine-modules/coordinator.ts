// Four-dimension engine resource coordinator for LODNARB native engines.
//
// Tracks four orthogonal concepts separately so none is conflated with another:
//   1. Accelerator ownership (AcceleratorLeaseArbiter: "htp" | "vulkan")
//   2. Model residency (weights / buffers currently in RAM)
//   3. Inference state (active, checkpointed in memory, saved to file, or none)
//   4. Total system memory (one shared budget across ALL engines regardless of accelerator)
//
// Switching policy reuses LODNARB's existing suspend/resume mechanism
// (lib/music/chat-suspender.ts + lib/llm/backends/bigmoe-backend.ts:
// POST /api/session/suspend and /api/session/resume with --state-dir).
// It does NOT introduce a second suspend mechanism.
//
// First validation policy sets `maxResidentLargeEngines: 1` as a configurable
// POLICY setting — NOT as a hardcoded ABI or state-model restriction.
// Bestagon's memory limit stays in force for every admission check.

import { AcceleratorLeaseArbiter, type AcceleratorKind, type HardwareProbeResult } from "./lease";

export type ModelResidency =
  | "unloaded"
  | "weights_resident"
  | "buffers_allocated"
  | "evicting";

export type InferenceStateKind =
  | "none"
  | "active"
  | "checkpointed_in_memory"
  | "saved_to_file";

/** What an engine genuinely supports during accelerator/engine switching. */
export interface EngineSwitchCapabilities {
  /** Can pause at a safe checkpoint and preserve inference state. */
  readonly checkpoint: boolean;
  /** Can keep model weights/buffers resident in RAM while NOT owning its accelerator. */
  readonly residentWithoutAccelerator: boolean;
  /** Can serialize inference state to disk (e.g. Bestagon POST /api/session/suspend). */
  readonly serialize: boolean;
  /** True when the accelerator session remains open until the engine process ends. */
  readonly acceleratorTiedToProcess: boolean;
  /** Counts toward `policy.maxResidentLargeEngines`. */
  readonly isLargeEngine: boolean;
}

/** Honest current capabilities for engines in this build. */
export const BIGMOE_CURRENT_CAPABILITIES: EngineSwitchCapabilities = {
  checkpoint: true,
  residentWithoutAccelerator: false, // Today's suspend saves state AND unloads the model.
  serialize: true,                   // POST /api/session/suspend & /resume (--state-dir).
  acceleratorTiedToProcess: true,    // NPU session stays open until process exit.
  isLargeEngine: true,
};

export const YUE2_CURRENT_CAPABILITIES: EngineSwitchCapabilities = {
  checkpoint: false,
  residentWithoutAccelerator: false,
  serialize: false,
  acceleratorTiedToProcess: true,
  isLargeEngine: true,
};

/**
 * Technical note: `requiresExclusiveHtp: false` means Vulkan does not acquire HTP.
 * It does NOT mean BigMoE stays loaded — shared RAM policy still governs admission.
 */
export const SDCPP_VULKAN_CAPABILITIES: EngineSwitchCapabilities = {
  checkpoint: false,
  residentWithoutAccelerator: false,
  serialize: false,
  acceleratorTiedToProcess: true,
  isLargeEngine: true,
};

export interface EngineResidencyPolicy {
  /** Configurable default (1 during first validation; emits a warning when exceeded, not a hard refusal). */
  readonly maxResidentLargeEngines: number;
  /** Soft RAM headroom target above an engine's estimate (emits a warning, never refuses on MemAvailable). */
  readonly minHeadroomBytes: number;
  /**
   * Running a second large engine beside a resident one (e.g. sd.cpp beside BigMoE)
   * counts as a memory-pressure scenario and emits a warning unless acknowledged in settings.
   */
  readonly allowCoResidencyMemoryPressureTest: boolean;
}

export const DEFAULT_VALIDATION_POLICY: EngineResidencyPolicy = {
  maxResidentLargeEngines: 1,
  minHeadroomBytes: 512 * 1024 * 1024,
  allowCoResidencyMemoryPressureTest: false,
};

export interface SharedMemorySnapshot {
  readonly totalBytes: number;
  readonly availableBytes: number;
  /**
   * What Android can free by closing cached/background apps (e.g. free + cached PSS + cached kernel).
   * When omitted, falls back to `availableBytes`. Admission judges by this figure, never refusing
   * solely on current `MemAvailable`.
   */
  readonly reclaimableBytes?: number;
  /** Soft floor for warnings (Bestagon's own NPU limit is enforced separately by Bestagon itself). */
  readonly floorBytes: number;
}

export interface AdmissionOptions {
  /** Hard refusal reported directly by Bestagon itself when its own NPU memory limit is exceeded. */
  readonly bestagonNpuLimit?: { readonly exceeded: boolean; readonly detail: string };
}

export interface AdmissionWarning {
  readonly code: "low_reclaimable_memory" | "policy_max_resident" | "co_residency_memory_pressure";
  readonly detail: string;
  readonly conflictingEngines?: readonly string[];
  readonly figures?: {
    readonly availableBytes: number;
    readonly reclaimableBytes: number;
    readonly estimatedBytes: number;
    readonly projectedFreeBytes: number;
    readonly floorBytes: number;
    readonly minHeadroomBytes: number;
  };
}

export interface EngineSlotState {
  readonly id: string;
  readonly accelerator: AcceleratorKind;
  readonly capabilities: EngineSwitchCapabilities;
  readonly residency: ModelResidency;
  readonly inferenceState: InferenceStateKind;
  readonly residentBytes: number;
  readonly checkpointRef: string | null;
  readonly pid: number | null;
}

export type AdmissionResult =
  | {
      readonly allowed: true;
      readonly projectedFreeBytes: number;
      readonly effectiveAvailableBytes: number;
      readonly warnings: readonly AdmissionWarning[];
    }
  | {
      readonly allowed: false;
      readonly reason: "accelerator_held" | "bestagon_npu_limit";
      readonly detail: string;
      readonly conflictingEngines: readonly string[];
    };

export type SwitchStrategy =
  | "none"
  | "keep_resident_checkpoint"
  | "serialize_and_evict"
  | "cold_evict";

export interface SwitchPlan {
  readonly fromId: string | null;
  readonly toId: string;
  readonly strategy: SwitchStrategy;
  readonly requiresProcessExit: boolean;
  readonly requiresMemoryPressureApproval: boolean;
  readonly projectedFreeBytesAfterTarget: number;
}

export interface EngineRegistration {
  readonly id: string;
  readonly accelerator: AcceleratorKind;
  readonly capabilities: EngineSwitchCapabilities;
}

export class EngineResourceCoordinator {
  private readonly slots = new Map<string, EngineSlotState>();
  private readonly awaitingProbeByAccel = new Map<AcceleratorKind, string>();
  readonly leases: AcceleratorLeaseArbiter;
  private policy: EngineResidencyPolicy;

  constructor(opts: {
    leases?: AcceleratorLeaseArbiter;
    policy?: Partial<EngineResidencyPolicy>;
  } = {}) {
    this.leases = opts.leases ?? new AcceleratorLeaseArbiter();
    this.policy = { ...DEFAULT_VALIDATION_POLICY, ...opts.policy };
  }

  getPolicy(): EngineResidencyPolicy {
    return this.policy;
  }

  setPolicy(next: Partial<EngineResidencyPolicy>): void {
    this.policy = { ...this.policy, ...next };
  }

  register(reg: EngineRegistration): void {
    this.slots.set(reg.id, {
      id: reg.id,
      accelerator: reg.accelerator,
      capabilities: reg.capabilities,
      residency: "unloaded",
      inferenceState: "none",
      residentBytes: 0,
      checkpointRef: null,
      pid: null,
    });
  }

  getSlot(id: string): EngineSlotState | null {
    return this.slots.get(id) ?? null;
  }

  listSlots(): EngineSlotState[] {
    return Array.from(this.slots.values());
  }

  residentLargeEngineIds(excludeId?: string): string[] {
    const ids: string[] = [];
    for (const s of this.slots.values()) {
      if (s.id === excludeId) continue;
      if (s.capabilities.isLargeEngine && s.residency !== "unloaded") {
        ids.push(s.id);
      }
    }
    return ids;
  }

  /** Total bytes currently accounted across all resident engines (all accelerators). */
  totalResidentBytes(): number {
    let sum = 0;
    for (const s of this.slots.values()) {
      if (s.residency !== "unloaded") sum += s.residentBytes;
    }
    return sum;
  }

  private effectiveAvailable(mem: SharedMemorySnapshot): number {
    return mem.reclaimableBytes !== undefined ? mem.reclaimableBytes : mem.availableBytes;
  }

  private isMemoryWithinBudget(neededBytes: number, mem: SharedMemorySnapshot): boolean {
    const projectedFree = this.effectiveAvailable(mem) - neededBytes;
    return projectedFree >= mem.floorBytes + this.policy.minHeadroomBytes;
  }

  /**
   * Admission check before starting ANY engine (NPU or GPU).
   *
   * Hard refusals ONLY for:
   *   1. An accelerator lease that is really held/recovering for another owner.
   *   2. Bestagon's own NPU memory limit, decided by Bestagon itself.
   *
   * MemAvailable, floorBytes, minHeadroomBytes, maxResidentLargeEngines, and
   * co-residency NEVER hard-refuse: Android reclaims background apps on demand.
   * Instead, they return `allowed: true` with structured warnings and figures.
   */
  canAdmit(
    targetId: string,
    estimatedBytes: number,
    mem: SharedMemorySnapshot,
    opts: AdmissionOptions = {},
  ): AdmissionResult {
    const target = this.slots.get(targetId);
    if (!target) {
      throw new Error(`Unknown engine: ${targetId}`);
    }
    if (!Number.isFinite(estimatedBytes) || estimatedBytes < 0) {
      throw new Error(`Invalid estimatedBytes for ${targetId}: ${String(estimatedBytes)}`);
    }

    const leaseState = this.leases.state(target.accelerator);
    const holder = this.leases.holder(target.accelerator);
    if (leaseState !== "idle" && holder?.owner !== targetId) {
      return {
        allowed: false,
        reason: "accelerator_held",
        detail: `${target.accelerator} lease is ${leaseState}${holder ? ` by ${holder.owner}` : ""}.`,
        conflictingEngines: holder ? [holder.owner] : [],
      };
    }

    if (opts.bestagonNpuLimit?.exceeded) {
      return {
        allowed: false,
        reason: "bestagon_npu_limit",
        detail: opts.bestagonNpuLimit.detail,
        conflictingEngines: [],
      };
    }

    const warnings: AdmissionWarning[] = [];
    const otherLarge = this.residentLargeEngineIds(targetId);
    if (target.capabilities.isLargeEngine && otherLarge.length > 0) {
      if (otherLarge.length + 1 > this.policy.maxResidentLargeEngines) {
        warnings.push({
          code: "policy_max_resident",
          detail: `Policy default limits resident large engines to ${this.policy.maxResidentLargeEngines}; resident: ${otherLarge.join(", ")}.`,
          conflictingEngines: otherLarge,
        });
      }
      if (!this.policy.allowCoResidencyMemoryPressureTest) {
        warnings.push({
          code: "co_residency_memory_pressure",
          detail: `Co-residency of ${targetId} beside ${otherLarge.join(", ")} is a memory-pressure scenario.`,
          conflictingEngines: otherLarge,
        });
      }
    }

    const effectiveAvailableBytes = this.effectiveAvailable(mem);
    const projectedFreeBytes = effectiveAvailableBytes - estimatedBytes;
    if (!this.isMemoryWithinBudget(estimatedBytes, mem)) {
      warnings.push({
        code: "low_reclaimable_memory",
        detail: `Projected reclaimable free ${projectedFreeBytes} B below soft floor+headroom ${mem.floorBytes + this.policy.minHeadroomBytes} B (MemAvailable=${mem.availableBytes} B).`,
        figures: {
          availableBytes: mem.availableBytes,
          reclaimableBytes: effectiveAvailableBytes,
          estimatedBytes,
          projectedFreeBytes,
          floorBytes: mem.floorBytes,
          minHeadroomBytes: this.policy.minHeadroomBytes,
        },
      });
    }

    return { allowed: true, projectedFreeBytes, effectiveAvailableBytes, warnings };
  }

  /**
   * Computes the preferred transition plan from any currently resident large engine
   * to `toId`:
   *   1. keep_resident_checkpoint (if policy allows co-residency, capability exists, and RAM fits)
   *   2. serialize_and_evict (reuse POST /api/session/suspend + resume; reload weights later)
   *   3. cold_evict (last fallback)
   */
  planSwitch(toId: string, targetEstimatedBytes: number, mem: SharedMemorySnapshot): SwitchPlan {
    const target = this.slots.get(toId);
    if (!target) throw new Error(`Unknown engine: ${toId}`);
    const otherLarge = this.residentLargeEngineIds(toId);
    if (otherLarge.length === 0) {
      return {
        fromId: null,
        toId,
        strategy: "none",
        requiresProcessExit: false,
        requiresMemoryPressureApproval: false,
        projectedFreeBytesAfterTarget: mem.availableBytes - targetEstimatedBytes,
      };
    }

    const activeId = otherLarge[0];
    const active = this.slots.get(activeId)!;
    const canKeepResident =
      active.capabilities.residentWithoutAccelerator &&
      active.capabilities.checkpoint &&
      this.policy.maxResidentLargeEngines > otherLarge.length &&
      this.isMemoryWithinBudget(targetEstimatedBytes, mem);

    if (canKeepResident) {
      const needsApproval = !this.policy.allowCoResidencyMemoryPressureTest;
      return {
        fromId: activeId,
        toId,
        strategy: "keep_resident_checkpoint",
        requiresProcessExit: active.capabilities.acceleratorTiedToProcess,
        requiresMemoryPressureApproval: needsApproval,
        projectedFreeBytesAfterTarget: mem.availableBytes - targetEstimatedBytes,
      };
    }

    const reclaimed = active.residentBytes;
    const projectedAfterEvict = mem.availableBytes + reclaimed - targetEstimatedBytes;
    if (active.capabilities.checkpoint && active.capabilities.serialize) {
      return {
        fromId: activeId,
        toId,
        strategy: "serialize_and_evict",
        requiresProcessExit: active.capabilities.acceleratorTiedToProcess,
        requiresMemoryPressureApproval: false,
        projectedFreeBytesAfterTarget: projectedAfterEvict,
      };
    }

    return {
      fromId: activeId,
      toId,
      strategy: "cold_evict",
      requiresProcessExit: true,
      requiresMemoryPressureApproval: false,
      projectedFreeBytesAfterTarget: projectedAfterEvict,
    };
  }

  /** Records an engine starting with its weights resident and accelerator held. */
  markActive(id: string, pid: number, residentBytes: number, now = Date.now()): void {
    const s = this.slots.get(id);
    if (!s) throw new Error(`Unknown engine: ${id}`);
    this.leases.acquire(s.accelerator, id, pid, now);
    this.slots.set(id, {
      ...s,
      residency: "weights_resident",
      inferenceState: "active",
      residentBytes,
      checkpointRef: null,
      pid,
    });
  }

  /** Records an engine checkpointed in memory while keeping weights resident. */
  markCheckpointedInMemory(id: string, checkpointRef: string): void {
    const s = this.slots.get(id);
    if (!s) throw new Error(`Unknown engine: ${id}`);
    if (!s.capabilities.checkpoint || !s.capabilities.residentWithoutAccelerator) {
      throw new Error(`Engine ${id} does not support in-memory checkpoint with resident weights.`);
    }
    this.slots.set(id, {
      ...s,
      inferenceState: "checkpointed_in_memory",
      checkpointRef,
    });
  }

  /** Records an engine whose state was serialized to disk and weights evicted (e.g. Bestagon suspend). */
  markSerializedAndEvicted(id: string, checkpointRef: string): void {
    const s = this.slots.get(id);
    if (!s) throw new Error(`Unknown engine: ${id}`);
    this.slots.set(id, {
      ...s,
      residency: "evicting",
      inferenceState: "saved_to_file",
      checkpointRef,
    });
  }

  /** Marks an engine for cold eviction (no checkpoint preserved). */
  markColdEvicting(id: string): void {
    const s = this.slots.get(id);
    if (!s) throw new Error(`Unknown engine: ${id}`);
    this.slots.set(id, {
      ...s,
      residency: "evicting",
      inferenceState: "none",
      checkpointRef: null,
    });
  }

  /**
   * Future path (requires Bestagon separating HTP session lifecycle from process lifetime):
   * cooperatively yields the accelerator lease (without reporting a process exit) and runs
   * a hardware probe while keeping model weights and in-memory checkpoint resident.
   * Refuses engines whose accelerator is tied to the process.
   */
  async releaseAcceleratorKeepingResident(
    id: string,
    probe: () => Promise<HardwareProbeResult>,
  ): Promise<boolean> {
    const s = this.slots.get(id);
    if (!s) throw new Error(`Unknown engine: ${id}`);
    if (!s.capabilities.residentWithoutAccelerator || s.capabilities.acceleratorTiedToProcess) {
      throw new Error(`Engine ${id} cannot release ${s.accelerator} without exiting its process.`);
    }
    if (s.inferenceState !== "checkpointed_in_memory") {
      throw new Error(`Engine ${id} must reach checkpointed_in_memory before yielding ${s.accelerator}.`);
    }

    const leaseState = this.leases.state(s.accelerator);
    const alreadyAwaiting =
      this.awaitingProbeByAccel.get(s.accelerator) === id &&
      (leaseState === "probing_hardware" || leaseState === "hardware_unavailable");

    if (!alreadyAwaiting) {
      if (s.pid === null) return false;
      if (!this.leases.releaseCooperatively(s.accelerator, id)) return false;
      this.awaitingProbeByAccel.set(s.accelerator, id);
    }

    const ok = await this.leases.confirmHardwareAvailable(s.accelerator, probe);
    if (!ok) return false;
    this.awaitingProbeByAccel.delete(s.accelerator);
    this.slots.set(id, {
      ...s,
      residency: "weights_resident",
    });
    return true;
  }

  /**
   * Completes cleanup & accelerator handoff after OS process exit:
   *   1. Handles both lease-holding processes AND processes that previously released
   *      their accelerator cooperatively (where the lease no longer has this slot as holder).
   *   2. Confirms OS PID exit (unless this slot already exited and is retrying a failed probe).
   *   3. Immediately clears residency, residentBytes, pid, and any non-file inference state
   *      (`active` and `checkpointed_in_memory` cannot survive process exit; only `saved_to_file` survives).
   *   4. If this slot owns the pending hardware probe, runs `confirmHardwareAvailable`;
   *      otherwise leaves any idle or reassigned accelerator lease untouched.
   */
  async confirmProcessStoppedAndRelease(
    id: string,
    isPidAlive: (pid: number) => boolean,
    probe: () => Promise<HardwareProbeResult>,
  ): Promise<boolean> {
    const s = this.slots.get(id);
    if (!s) throw new Error(`Unknown engine: ${id}`);

    const leaseState = this.leases.state(s.accelerator);
    const leaseHolder = this.leases.holder(s.accelerator);
    const holdsLease = leaseHolder?.owner === id;
    const retryingProbe =
      this.awaitingProbeByAccel.get(s.accelerator) === id &&
      (leaseState === "probing_hardware" || leaseState === "hardware_unavailable");

    let current = s;
    let shouldProbe = retryingProbe;

    if (!retryingProbe || s.pid !== null) {
      if (s.pid === null) return false;
      if (holdsLease) {
        this.leases.markWorkerTerminating(s.accelerator, s.pid);
        const exited = this.leases.confirmProcessExited(s.accelerator, s.pid, isPidAlive);
        if (!exited) return false;
        this.awaitingProbeByAccel.set(s.accelerator, id);
        shouldProbe = true;
      } else {
        // Process previously released its accelerator cooperatively (or another engine now owns it).
        if (isPidAlive(s.pid)) return false;
      }

      // Process is confirmed gone: no weights, no resident bytes, and no in-memory state can remain.
      // Only `saved_to_file` survives process exit.
      const keepFileCheckpoint = s.inferenceState === "saved_to_file";
      current = {
        ...s,
        residency: "unloaded",
        residentBytes: 0,
        pid: null,
        inferenceState: keepFileCheckpoint ? "saved_to_file" : "none",
        checkpointRef: keepFileCheckpoint ? s.checkpointRef : null,
      };
      this.slots.set(id, current);
    }

    if (!shouldProbe) {
      return true;
    }

    const ok = await this.leases.confirmHardwareAvailable(current.accelerator, probe);
    if (!ok) return false;
    this.awaitingProbeByAccel.delete(current.accelerator);
    return true;
  }
}
