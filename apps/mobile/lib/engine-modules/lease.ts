// Fail-closed accelerator lease arbiter for native engine workers (HTP / GPU).
//
// Core safety invariant (Requirements #6/#7):
//   1. If a worker crashes, disconnects, or throws, the lease MUST NOT return to
//      `idle` until OS process exit is positively confirmed.
//   2. OS PID exit alone is NOT sufficient evidence of completed hardware resource
//      recovery. The lease moves to `probing_hardware` and stays blocked until an
//      actual hardware-availability probe succeeds (e.g. FastRPC open/hwinfo/close
//      or Vulkan physical device check).

export type AcceleratorKind = "htp" | "vulkan";

export type LeaseState =
  | "idle"
  | "held"
  | "releasing"
  | "blocked_worker_alive"
  | "probing_hardware"
  | "hardware_unavailable";

export interface LeaseHolder {
  readonly owner: string; // e.g. "bigmoe", "yue2", "module:org.lodnarb.sdcpp"
  readonly pid: number;
  readonly acquiredAt: number;
}

export class AcceleratorLeaseError extends Error {
  constructor(
    readonly kind: AcceleratorKind,
    readonly holder: LeaseHolder | null,
    message: string,
  ) {
    super(message);
    this.name = "AcceleratorLeaseError";
  }
}

export interface HardwareProbeResult {
  readonly available: boolean;
  readonly reason?: string;
}

export class AcceleratorLeaseArbiter {
  private readonly states = new Map<AcceleratorKind, { state: LeaseState; holder: LeaseHolder | null; lastProbeError: string | null }>();

  private slot(kind: AcceleratorKind) {
    let s = this.states.get(kind);
    if (!s) {
      s = { state: "idle", holder: null, lastProbeError: null };
      this.states.set(kind, s);
    }
    return s;
  }

  state(kind: AcceleratorKind): LeaseState {
    return this.slot(kind).state;
  }

  holder(kind: AcceleratorKind): LeaseHolder | null {
    return this.slot(kind).holder;
  }

  lastProbeError(kind: AcceleratorKind): string | null {
    return this.slot(kind).lastProbeError;
  }

  acquire(kind: AcceleratorKind, owner: string, pid: number, now = Date.now()): LeaseHolder {
    const s = this.slot(kind);
    if (s.state !== "idle") {
      const who = s.holder ? ` by ${s.holder.owner} (pid=${s.holder.pid})` : "";
      const why = s.lastProbeError ? ` (${s.lastProbeError})` : "";
      throw new AcceleratorLeaseError(
        kind,
        s.holder,
        `Cannot acquire ${kind} for ${owner}: lease is ${s.state}${who}${why}.`,
      );
    }
    const next: LeaseHolder = { owner, pid, acquiredAt: now };
    s.state = "held";
    s.holder = next;
    s.lastProbeError = null;
    return next;
  }

  markWorkerTerminating(kind: AcceleratorKind, pid: number): void {
    const s = this.slot(kind);
    if (!s.holder || s.holder.pid !== pid) return;
    s.state = "releasing";
  }

  /**
   * Step 1 of release: confirm OS PID exit.
   * Transitions to `probing_hardware` (NOT `idle`) when exit is confirmed so
   * hardware recovery must still be verified before the next lease is granted.
   */
  confirmProcessExited(kind: AcceleratorKind, pid: number, isPidAlive: (p: number) => boolean): boolean {
    const s = this.slot(kind);
    if (!s.holder || s.holder.pid !== pid) return false;
    if (isPidAlive(pid)) {
      s.state = "blocked_worker_alive";
      return false;
    }
    s.state = "probing_hardware";
    s.holder = null;
    return true;
  }

  /**
   * Cooperative accelerator release for engines that close their accelerator session
   * while keeping the host process (and resident weights) alive.
   * Does NOT claim the process exited; still transitions to `probing_hardware` so a
   * real hardware-availability probe must pass before the next lease is granted.
   */
  releaseCooperatively(kind: AcceleratorKind, owner: string): boolean {
    const s = this.slot(kind);
    if (!s.holder || s.holder.owner !== owner) return false;
    s.state = "probing_hardware";
    s.holder = null;
    return true;
  }

  /**
   * Step 2 of release: run a real hardware-availability probe after PID exit or cooperative release.
   * Only transitions to `idle` if the probe reports `available: true`.
   */
  async confirmHardwareAvailable(
    kind: AcceleratorKind,
    probe: () => Promise<HardwareProbeResult>,
  ): Promise<boolean> {
    const s = this.slot(kind);
    if (s.state !== "probing_hardware" && s.state !== "hardware_unavailable") {
      return s.state === "idle";
    }
    let result: HardwareProbeResult;
    try {
      result = await probe();
    } catch (err) {
      result = { available: false, reason: String(err) };
    }
    if (result.available) {
      s.state = "idle";
      s.lastProbeError = null;
      return true;
    }
    s.state = "hardware_unavailable";
    s.lastProbeError = result.reason ?? "hardware probe failed";
    return false;
  }
}

export interface AtomicInstallResult {
  readonly id: string;
  readonly currentVersion: string | null;
  readonly previousVersion: string | null;
  readonly rolledBack: boolean;
  readonly error?: string;
}

export interface AtomicInstallFs {
  promoteStaging(id: string, version: string): Promise<void>;
  probeHealth(id: string, version: string): Promise<{ ok: boolean; error?: string }>;
  writePointerAtomic(id: string, current: string | null, previous: string | null): Promise<void>;
  readPointer(id: string): Promise<{ current: string | null; previous: string | null }>;
  removeStaging(id: string, version: string): Promise<void>;
  removeVersion?(id: string, version: string): Promise<void>;
  hasVersion?(id: string, version: string): Promise<boolean>;
}

export async function activateModuleVersion(
  fs: AtomicInstallFs,
  id: string,
  newVersion: string,
): Promise<AtomicInstallResult> {
  const prev = await fs.readPointer(id);
  const existedBefore = fs.hasVersion ? await fs.hasVersion(id, newVersion) : false;
  await fs.promoteStaging(id, newVersion);
  let probe: { ok: boolean; error?: string };
  try {
    probe = await fs.probeHealth(id, newVersion);
  } catch (err) {
    probe = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!probe.ok) {
    await fs.writePointerAtomic(id, prev.current, prev.previous);
    // Brief 103 #1: Remove the broken version just promoted, NEVER one that was already
    // there before, is currently in use, or is the rollback target.
    const safeToRemove =
      !existedBefore &&
      newVersion !== prev.current &&
      newVersion !== prev.previous;
    if (safeToRemove && fs.removeVersion) {
      await fs.removeVersion(id, newVersion);
    }
    await fs.removeStaging(id, newVersion);
    return {
      id,
      currentVersion: prev.current,
      previousVersion: prev.previous,
      rolledBack: true,
      ...(probe.error !== undefined ? { error: probe.error } : {}),
    };
  }
  await fs.writePointerAtomic(id, newVersion, prev.current);
  return {
    id,
    currentVersion: newVersion,
    previousVersion: prev.current,
    rolledBack: false,
  };
}
