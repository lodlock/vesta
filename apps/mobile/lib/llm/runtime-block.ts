/**
 * The one state in which this process must refuse to touch the runtime at all.
 *
 * ## What it is for
 *
 * A stall-recovery cancellation is PROVED by the abandoned generation's own
 * promise coming back (`lib/llm/stall-recovery.ts` →
 * `STALL_CANCEL_SETTLE_GRACE_MS`). When that proof does not arrive, the
 * executor correctly refuses to tear anything down and says so — but the
 * native call is still out there, and `llm-engine`'s mutex is still its. Every
 * later engine operation is `withLock`ed, so the next message, the next load
 * and the next unload all QUEUE behind a call nobody can account for, and
 * queue forever: the user sends a message and watches a spinner whose
 * generation cursor never leaves `lock-wait`.
 *
 * This module is that condition, named. It is set once, by the executor, at
 * the moment a cancellation fails to settle, and while it is set the engine
 * REFUSES `generate`, `loadModel` and `unloadModel` immediately rather than
 * enqueueing them. A refusal with a sentence is a worse answer than a working
 * runtime and a far better one than an infinite spinner, and it is the honest
 * one: nothing in this process can say the runtime is free.
 *
 * ## Three properties it is built to have
 *
 * - **It never claims the runtime is clean.** The block says "an abandoned
 *   native call never came back"; it does not say the call is dead, and it
 *   does not release, reset or attest anything. Restarting the app is the
 *   escape hatch, and the message says so.
 * - **It lifts on EVIDENCE, not on a timer.** The executor keeps one handler
 *   on the abandoned promise (`noteLateSettlement`); if that call ever does
 *   come back, the mutex is free again and {@link clearRuntimeBlock} is called
 *   from the same place that records the late settlement. There is no
 *   grace-period retry and no "try anyway" path, because a second operation
 *   queued behind the first is exactly what this exists to prevent.
 * - **It is process-local and never persisted.** It describes a native call in
 *   THIS process, like `fallback-session` and the turn trace. A stored copy
 *   would outlive the condition and refuse a clean start.
 *
 * Pure state plus three total functions. Nothing here cancels, loads, releases
 * or generates: `llm-engine` reads it in three guards, the executor writes it,
 * and diagnostics prints it.
 */

/** Why the runtime is blocked, and what was abandoned when it happened. */
export interface RuntimeBlock {
  at: number;
  /** The run that abandoned the call, for the execution record it belongs to. */
  runId: string;
  /** The logical turn that owned the stalled generation. */
  turnId: string;
  /** The session the abandoned call was generating on, where the lane named one. */
  sessionSerial: number | null;
  /** How long the cancellation was given to settle before this was set. */
  graceMs: number;
  /** The engine's own generation cursor when the grace expired. */
  progress: string;
  /** One sentence, shown to the user by every operation that refuses. */
  reason: string;
}

let blocked: RuntimeBlock | null = null;

/**
 * The error every refused engine operation throws.
 *
 * Its own class so a caller can tell "the runtime is blocked" from "the lane
 * failed", and so `classifyAttemptFailure` cannot mistake it for a native
 * rejection it recognises. The message is the user-visible sentence.
 */
export class RuntimeBlockedError extends Error {
  readonly block: RuntimeBlock;
  /** Mirrored where every other bridge reader looks for a code. */
  readonly code = "ENGINE_RESTART_REQUIRED";

  constructor(block: RuntimeBlock) {
    super(block.reason);
    this.name = "RuntimeBlockedError";
    this.block = block;
  }
}

/** Whether a thrown value is the refusal this module produces. */
export function isRuntimeBlockedError(value: unknown): value is RuntimeBlockedError {
  return value instanceof RuntimeBlockedError;
}

/**
 * Record that an abandoned native call never came back.
 *
 * Idempotent on purpose: the FIRST block is the one that explains the
 * condition, and a later operation that also refuses must not restamp it with
 * its own time and lose when it began.
 */
export function markRuntimeBlocked(block: RuntimeBlock): void {
  if (blocked) return;
  blocked = block;
}

/**
 * Lift the block, because the abandoned call came back after all.
 *
 * The one caller is the late-settlement handler the executor leaves on the
 * abandoned promise. Called unconditionally there — clearing a block that was
 * never set is a no-op, and the alternative is a reader deciding for itself
 * whether the settlement it just observed is the one that mattered.
 */
export function clearRuntimeBlock(): void {
  blocked = null;
}

/** The block in force, or null. Read-only. */
export function runtimeBlock(): RuntimeBlock | null {
  return blocked;
}

/**
 * The refusal to RETURN when the engine must not be touched, or null.
 *
 * A rejected promise and deliberately not a synchronous throw: `generate`,
 * `loadModel` and `unloadModel` are promise-returning functions, and a guard
 * that threw synchronously would make them throw on some paths and reject on
 * others — so `engine.generate(...).catch(…)` would blow up at the call rather
 * than in the handler written for exactly this case.
 *
 * Called BEFORE the lock, which is the whole point: inside the lock it would be
 * the very wait it exists to prevent.
 */
export function refuseIfRuntimeBlocked<T>(): Promise<T> | null {
  if (!blocked) return null;
  return Promise.reject(new RuntimeBlockedError(blocked));
}

/** Tests only. */
export function __resetRuntimeBlockForTests(): void {
  blocked = null;
}
