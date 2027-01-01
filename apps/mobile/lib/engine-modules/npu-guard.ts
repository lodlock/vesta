// Shared single-owner NPU guard between image modules and music: whoever makes something claims it before
// the chat is put away, and gives it back when the chat is back.

export type NpuJobOwnerKind = "image" | "music";

export interface NpuOwnerClaim {
  readonly kind: NpuJobOwnerKind;
  readonly jobId: string;
  readonly acquiredAt: number;
}

let currentOwner: NpuOwnerClaim | null = null;
const listeners = new Set<(owner: NpuOwnerClaim | null, before: NpuOwnerClaim | null) => void>();

function setOwner(next: NpuOwnerClaim | null): void {
  const before = currentOwner;
  currentOwner = next;
  for (const listener of listeners) {
    try {
      listener(next, before);
    } catch {
      // A listener must never keep the NPU from being claimed or given back.
    }
  }
}

/** Told of every claim and every release, at once. */
export function onNpuOwnerChange(listener: (owner: NpuOwnerClaim | null, before: NpuOwnerClaim | null) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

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
  setOwner(claim);
  return { ok: true, claim };
}

export function releaseNpuOwner(kind: NpuJobOwnerKind, jobId?: string): void {
  if (!currentOwner) return;
  if (currentOwner.kind !== kind) return;
  if (jobId !== undefined && currentOwner.jobId !== jobId) return;
  setOwner(null);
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

/**
 * Whether a song runs, or the queue is about to start its next one. Saving is covered by the claim.
 * A paused or finished song does not use the NPU, and neither does a queue that is held or waits for the phone to cool.
 */
export function isMusicStateBusy(state: {
  status?: string | null;
  queue?: { items: readonly unknown[]; held: boolean; cool: boolean };
}): boolean {
  if (state.status === "running" || state.status === "cancelling") return true;
  return !!state.queue && state.queue.items.length > 0 && !state.queue.held && state.queue.cool;
}

export function resetNpuGuardForTests(): void {
  currentOwner = null;
}
