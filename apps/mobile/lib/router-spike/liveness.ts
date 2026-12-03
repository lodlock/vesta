// Is the :router process alive?
//
// This module exists because the first answer the spike shipped was wrong on a
// device, and wrong in the direction that matters. The debug screen reported
//
//     Router alive: no
//
// while the router was bound, reporting a pid over Binder, holding the model in
// memory and completing Needle calls. The check behind that row was
//
//     File("/proc/<pid>").exists()
//
// read from the MAIN process about ANOTHER process. On Android 10 and later
// /proc is mounted hidepid=2, so an app cannot stat the /proc entry of a
// process it is not, and the call returns false. `exists()` has no third
// answer: "that process is gone" and "you are not permitted to look" come back
// as the same `false`.
//
// That is precisely the failure LODNARB forbids everywhere else — absent is a
// value, `false`/`0` is a claim — so the fix is not a better probe, it is a
// THIRD ANSWER. Liveness here is alive / dead / unknown, resolved from evidence
// the main process can actually obtain, and a source string saying which piece
// of evidence decided it.
//
// The resolution lives in TypeScript rather than Kotlin on purpose: the Kotlin
// side ships raw evidence (a binder ping, an ActivityManager lookup, a /proc
// stat) and this function decides. That keeps the decision testable off-device,
// which is the whole reason the wrong one survived to a device in the first place.

/** Alive, dead, or not determinable. `unknown` is never rendered as "no". */
export type RouterLiveness = "alive" | "dead" | "unknown";

/**
 * What the main process was able to observe, each field independently absent.
 *
 * Every `null` means "could not be obtained", never "false".
 */
export interface LivenessEvidence {
  /** The pid we believe the router has, or null when we have never had one. */
  pid: number | null;
  /**
   * `IBinder.isBinderAlive()` on the live proxy, or null when nothing is bound.
   *
   * The strongest positive available: a live binder proxy cannot outlive its
   * hosting process, and it needs no permission to consult.
   */
  binderAlive: boolean | null;
  /** Whether `getRunningAppProcesses()` answered at all. */
  processListAvailable: boolean;
  /** Whether the pid was in that list; null when the list did not answer. */
  processListed: boolean | null;
  /**
   * Whether `/proc/<pid>` could be stat'd.
   *
   * TRUE is proof of life. FALSE IS NOT EVIDENCE OF DEATH — see the header.
   * It is carried anyway because a positive is still worth having on a device
   * or ABI where the entry happens to be visible.
   */
  procEntryVisible: boolean | null;
  /**
   * A death this process actually watched happen: a binder death notification,
   * a service disconnect, or a kill it issued and confirmed.
   */
  observedDeath: string | null;
}

export interface LivenessVerdict {
  state: RouterLiveness;
  /** Which piece of evidence decided it, for display next to the row. */
  source: string;
}

/**
 * Resolves liveness from evidence.
 *
 * Positives first, because every positive here is conclusive — a pid cannot be
 * bound, listed or visible in /proc without existing. Negatives are consulted
 * only afterwards, and only the ones that can actually mean "dead":
 * `processListed === false` from a list that ANSWERED, and a death we watched.
 * A `/proc` miss never decides anything.
 */
export function resolveLiveness(evidence: LivenessEvidence): LivenessVerdict {
  const { pid } = evidence;

  if (pid !== null && pid > 0) {
    if (evidence.binderAlive === true) return { state: "alive", source: "binder is alive" };
    if (evidence.processListed === true) {
      return { state: "alive", source: "listed by ActivityManager" };
    }
    if (evidence.procEntryVisible === true) return { state: "alive", source: "/proc entry present" };
  }

  if (evidence.observedDeath) {
    return { state: "dead", source: `observed: ${evidence.observedDeath}` };
  }

  if (pid === null || pid <= 0) {
    return { state: "unknown", source: "no router pid has been seen" };
  }

  if (evidence.processListAvailable && evidence.processListed === false) {
    return { state: "dead", source: "not listed by ActivityManager" };
  }

  // Everything left is an absence, and an absence of evidence is not evidence.
  // In particular a /proc miss lands here rather than in `dead`.
  return { state: "unknown", source: "no usable evidence (a /proc miss is not death)" };
}

/** The row's value. `unknown` stays "unknown" — it must never collapse to "no". */
export function livenessLabel(state: RouterLiveness): string {
  switch (state) {
    case "alive":
      return "yes";
    case "dead":
      return "no";
    case "unknown":
      return "unknown";
  }
}

/**
 * Whether a death claim may be made from this verdict alone.
 *
 * Named as a question rather than exposed as `!alive`, because `!alive` is the
 * exact expression that produced the original bug.
 */
export function isConfirmedDead(verdict: LivenessVerdict): boolean {
  return verdict.state === "dead";
}
