/**
 * A synthetic zero-output lane: the test seam that makes the 180 s stall
 * recovery prompt physically reachable without waiting for a real backend to
 * hang.
 *
 * A hidden release test seam: debug/test injection that the slash picker
 * offers only in a `__DEV__` bundle, and that stays manually invokable in a
 * release APK — like the failure injection it belongs to — because that is
 * where the recovery path is physically validated. Hiding it from the release
 * picker changes what is advertised, not what is accepted: the gate is origin
 * (typed composer input), never build type. It is armed by exactly one thing: `/fallback-inject
 * stall-fallback-before-output` (or `stall-fallback-never-settles`) typed into
 * the chat composer, which `fallback-failure-injection.ts` turns into a PRIME
 * for the run's fallback-attempt generation and nothing else. Nothing here is
 * persisted, so a restart clears every trace of it.
 *
 * ## Why the engine, and why nowhere else
 *
 * The stall detector is the executor's: a `Promise.race` between the attempt's
 * own generation promise and a 180 s timer, cancelled by the first token. To
 * exercise that detector rather than imitate it, the generation promise has to
 * be a REAL engine generation that is still outstanding — so the synthetic call
 * sits inside `llm-engine.generate`, behind everything a native stall sits
 * behind:
 *
 *   - the runtime-block refusal (a blocked runtime refuses it like any call);
 *   - the generation-progress cursor, opened as usual and advanced to
 *     `lane-dispatch` on the loaded lane, where a native stall leaves it;
 *   - the engine lock, which it HOLDS for as long as it is outstanding, so a
 *     teardown or a load queues behind it exactly as behind a native call;
 *   - `stopGeneration`'s authority check: only a Stop the engine accepted for
 *     the live owner reaches it, so a Stop from another conversation or surface
 *     is ignored here for the same reason it is ignored by a real lane.
 *
 * It is a substitute for ONE thing: the lane's own `generate` call. Nothing
 * above the engine — the executor, its timers, the prompt, the store, the
 * owner — is told it exists, and nothing there branches on it.
 *
 * ## What it does
 *
 * Emits nothing, ever. Its promise stays pending until a Stop the engine
 * accepted reaches it, and then:
 *
 *   settle-on-cancel   resolves the way a real lane resolves a cancelled
 *                      zero-output call (empty text, `stoppedByUser: true`, no
 *                      run record — none was produced), on a later macrotask
 *                      rather than synchronously, because a native cancellation
 *                      comes back across the bridge and never inside the
 *                      `stopGeneration` call that asked for it.
 *   never-settle       records the stop and stays pending for the life of the
 *                      process. This is the shape of a native call that ignores
 *                      cancellation, and it is what reaches the 30 s settle
 *                      grace, the runtime block and "restart required". The
 *                      engine lock stays held, as it would be; restarting the
 *                      app is the only way out, as it would be.
 *
 * "Wait" therefore needs nothing from here: the executor keeps awaiting the very
 * promise this returned, and `dispatches` stays at 1 to prove it.
 *
 * ## What it records
 *
 * {@link SyntheticStallProvenance} is created by the injection decorator, hung
 * on the consumed-injection record, and mutated here as the call is dispatched,
 * stopped and settled — so Diagnostics can say, in so many words, that the
 * silence was manufactured and what became of the call. The engine's cursor is
 * also stamped (`noteGenerationSynthetic`), so every sentence that quotes the
 * cursor — the prompt's Engine row, each interval row, Engine ownership — says
 * SYNTHETIC beside `lane-dispatch` rather than looking like a native hang.
 */

import type { CompletionResult, StopCause } from "./llm-engine";

export type SyntheticStallMode = "settle-on-cancel" | "never-settle";

/** One Stop the engine accepted and delivered to the synthetic call. */
export interface SyntheticStallStop {
  at: number;
  /** The cause the engine recorded — after its never-downgrade-a-user rule. */
  cause: StopCause;
}

/** What became of the one synthetic call. Mutated in place; read by Diagnostics. */
export interface SyntheticStallProvenance {
  /** The injection case that asked for it, verbatim. */
  case: string;
  mode: SyntheticStallMode;
  /**
   * Which attempt of the run it stands in for. Always the automatic fallback:
   * the decorator fails the primary and primes exactly the next generation.
   */
  attemptNumber: 2;
  /** When the decorator primed the fallback attempt's generation, or null. */
  primedAt: number | null;
  /** When the engine entered the synthetic call (lock held, lane-dispatch). */
  dispatchedAt: number | null;
  /** Synthetic calls dispatched. 1 by construction; a "Wait" never adds one. */
  dispatches: number;
  /** Every Stop that reached it, in order. */
  stops: SyntheticStallStop[];
  /** When its promise settled, or null while it is still held. */
  settledAt: number | null;
  /** The cause of the Stop that settled it. */
  settledBy: StopCause | null;
}

export function syntheticStallProvenance(
  injectedCase: string,
  mode: SyntheticStallMode,
): SyntheticStallProvenance {
  return {
    case: injectedCase,
    mode,
    attemptNumber: 2,
    primedAt: null,
    dispatchedAt: null,
    dispatches: 0,
    stops: [],
    settledAt: null,
    settledBy: null,
  };
}

interface ActiveStall {
  provenance: SyntheticStallProvenance;
  settle: (result: CompletionResult) => void;
}

// Process-local, never persisted: a restart clears both.
let primed: SyntheticStallProvenance | null = null;
let active: ActiveStall | null = null;

/**
 * Prime the NEXT engine generation to be synthetic. The decorator calls this
 * immediately before the fallback attempt's `generate` and clears it
 * immediately after, in the same synchronous step, so no other call can take it.
 */
export function primeSyntheticLaneStall(provenance: SyntheticStallProvenance): void {
  provenance.primedAt = Date.now();
  primed = provenance;
}

/** Drop a prime nothing took. Idempotent. */
export function clearPrimedSyntheticLaneStall(): void {
  primed = null;
}

/**
 * Take the prime, or null. Called by `llm-engine.generate` alone, synchronously
 * at entry — the same synchronous step the decorator primed it in.
 */
export function takePrimedSyntheticLaneStall(): SyntheticStallProvenance | null {
  const taken = primed;
  primed = null;
  return taken;
}

/** The result a real lane hands back for a cancelled zero-output call. */
function cancelledZeroOutputResult(): CompletionResult {
  return {
    // No run record: no lane ran, so nothing was filed — which is what
    // `CompletionResult.run` being undefined means.
    text: "",
    content: "",
    reasoningContent: "",
    tokensPredicted: 0,
    tokensEvaluated: 0,
    timings: { promptMs: 0, predictedMs: 0, predictedPerSecond: 0 },
    stoppedByLimit: false,
    stoppedByUser: true,
  };
}

/**
 * The synthetic call itself. Called by `llm-engine.generate` inside the lock,
 * after the cursor reached `lane-dispatch`, in place of the lane's `generate`.
 * Never emits a token.
 */
export function runSyntheticLaneStall(
  provenance: SyntheticStallProvenance,
): Promise<CompletionResult> {
  provenance.dispatchedAt = Date.now();
  provenance.dispatches++;
  return new Promise<CompletionResult>((resolve) => {
    active = { provenance, settle: resolve };
  });
}

/**
 * A Stop the engine accepted for the live owner. Called by `stopGeneration`
 * after its authority check, with the cause it recorded; does nothing when no
 * synthetic call is outstanding, which is every ordinary Stop.
 */
export function signalSyntheticLaneStop(cause: StopCause): void {
  const stall = active;
  if (!stall) return;
  stall.provenance.stops.push({ at: Date.now(), cause });
  if (stall.provenance.mode === "never-settle") return;
  active = null;
  // A later macrotask, as a native cancellation comes back across the bridge.
  setTimeout(() => {
    stall.provenance.settledAt = Date.now();
    stall.provenance.settledBy = cause;
    stall.settle(cancelledZeroOutputResult());
  }, 0);
}

/** The synthetic call still outstanding, or null. Diagnostics only. */
export function activeSyntheticLaneStall(): SyntheticStallProvenance | null {
  return active?.provenance ?? null;
}

/** Tests only. A never-settle call is abandoned, as a restart would abandon it. */
export function __resetSyntheticLaneStallForTests(): void {
  primed = null;
  active = null;
}
