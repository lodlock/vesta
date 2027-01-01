// R8: Shared single-owner NPU guard between image modules and music.
// Lives outside the Music page so music-parity can call it with a single line after merge.
// Does NOT touch any Music file.

export type NpuJobOwnerKind = "image" | "music";

export interface NpuOwnerClaim {
  readonly kind: NpuJobOwnerKind;
  readonly jobId: string;
  readonly acquiredAt: number;
}

let currentOwner: NpuOwnerClaim | null = null;

export function getNpuOwner(): NpuOwnerClaim | null {
  return currentOwner;
}

export function acquireNpuOwner(
  kind: NpuJobOwnerKind,
  jobId: string,
  now = Date.now(),
): { ok: true; claim: NpuOwnerClaim } | { ok: false; owner: NpuOwnerClaim } {
  if (currentOwner !== null) {
    return { ok: false, owner: currentOwner };
  }
  const claim: NpuOwnerClaim = { kind, jobId, acquiredAt: now };
  currentOwner = claim;
  return { ok: true, claim };
}

export function releaseNpuOwner(kind: NpuJobOwnerKind, jobId?: string): void {
  if (!currentOwner) return;
  if (currentOwner.kind !== kind) return;
  if (jobId !== undefined && currentOwner.jobId !== jobId) return;
  currentOwner = null;
}

export function canStartImage(): { allowed: true } | { allowed: false; reason: string } {
  if (currentOwner?.kind === "music") {
    return { allowed: false, reason: "music_running" };
  }
  if (currentOwner?.kind === "image") {
    return { allowed: false, reason: "image_running" };
  }
  return { allowed: true };
}

export function canStartMusic(): { allowed: true } | { allowed: false; reason: string } {
  if (currentOwner?.kind === "image") {
    return { allowed: false, reason: "image_running" };
  }
  if (currentOwner?.kind === "music") {
    return { allowed: false, reason: "music_running" };
  }
  return { allowed: true };
}

const BUSY_MUSIC_STATUSES = new Set(["running", "cancelling", "paused", "saving", "queued"]);

/** Treats active, cancelling, paused, saving, and queued songs as busy. */
export function isMusicStateBusy(state: {
  status?: string | null;
  queueLength?: number;
}): boolean {
  if (typeof state.status === "string" && BUSY_MUSIC_STATUSES.has(state.status)) {
    return true;
  }
  return typeof state.queueLength === "number" && state.queueLength > 0;
}

export function resetNpuGuardForTests(): void {
  currentOwner = null;
}
