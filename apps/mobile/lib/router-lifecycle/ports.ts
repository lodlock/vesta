// The three things the lifecycle needs from the outside world, as interfaces.
//
// WHY PORTS AND NOT DIRECT CALLS
//
// The lifecycle's whole job is to be correct about failure: an interrupted
// install must leave the working model untouched, a failed activation must roll
// back, a digest that does not match must quarantine rather than delete. Every
// one of those is a statement about what happens when an operation fails PART
// WAY THROUGH - which is exactly the case a test cannot produce against
// expo-file-system, a real SQLite database or a resident `:router` process.
//
// So the state machine talks to three narrow interfaces and the device
// implementations live behind them (`device-artifacts.ts`, `sqlite-store.ts`).
// A test supplies fakes that fail on command, and the interesting behaviour is
// asserted in milliseconds with no device.
//
// This is the same split `lib/router/` already makes between `decide.ts` (pure,
// where the rules are) and `route.ts` (the part that has to reach a host).
//
// WHAT IS NOT A PORT
//
// The network. There is no download port here and that is deliberate: fetching is
// `update-policy.ts`'s side of the world and is gated by `RouterNetworkTrigger`,
// whose only values are things a person did. This module installs a candidate
// that is ALREADY on the device - downloaded by that path, side-loaded by a
// developer, or extracted from the APK's assets. Giving the lifecycle a fetch
// port would put a network call one refactor away from an automatic install.

import type { InstalledRouterModel, RouterModelSlots } from "../router-model/types";

/**
 * File operations, and the one hash.
 *
 * Every method reports failure by REJECTING. The state machine catches and turns
 * the rejection into a `storage-failed`, so no caller of the lifecycle has to
 * know that a file operation can throw.
 */
export interface RouterArtifactStore {
  /** Bytes at that path, or null when there is nothing there. */
  sizeOf(path: string): Promise<number | null>;
  /** Creates a directory and its parents. Succeeds when it already exists. */
  ensureDir(path: string): Promise<void>;
  /** Copies `from` to `to`, overwriting. Used to stage a candidate. */
  copy(from: string, to: string): Promise<void>;
  /**
   * Moves `from` onto `to`.
   *
   * The promotion step, and the reason activation is safe: a rename within one
   * filesystem either happened or did not. The implementation falls back to
   * copy-then-delete where a rename is impossible, and says so.
   */
  move(from: string, to: string): Promise<void>;
  /** Removes a file or a directory tree. Succeeds when there was nothing there. */
  remove(path: string): Promise<void>;
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
  /**
   * SHA-256 of a file, lowercase hex, or null when this device cannot hash.
   *
   * Null is a THIRD ANSWER and is never read as a mismatch or as a pass. It maps
   * to `digest-unavailable`, which refuses the install: a device that cannot
   * establish anything about the bytes must not load them. Mirrors
   * `lib/native/file-hash.ts`, which draws the same distinction for chat models.
   */
  sha256(path: string): Promise<string | null>;
}

/**
 * The persisted inventory - one set of slots per engine.
 *
 * PER ENGINE, and that is the single design decision this file carries. Needle
 * and FunctionGemma each have their own active model, their own rollback target
 * and their own candidate; they are not competing for one pointer. A single
 * global `active` would mean switching backend in Settings silently changed which
 * model was active for the other one, or worse, pointed one engine at the other's
 * artifact.
 *
 * `lib/router-model/slots.ts` is reused UNCHANGED for each engine's triple: the
 * invariants, the promotion rule and the rollback semantics are per engine and
 * are exactly the ones already written and tested.
 */
export interface RouterSlotStore {
  /** The slots for one engine. Never null - an engine with nothing installed has empty slots. */
  read(engine: string): Promise<RouterModelSlots>;
  /**
   * Replaces one engine's slots ATOMICALLY.
   *
   * Atomic is load-bearing, not aspirational: the activation writes `active`,
   * `previous` and `candidate` together, and a partial write is the one state
   * that can strand the router with a pointer to a model it did not verify. The
   * SQLite implementation does it in one transaction.
   */
  write(engine: string, slots: RouterModelSlots): Promise<void>;
  /** Every model installed for this engine, whatever slot it is in or is not. */
  list(engine: string): Promise<InstalledRouterModel[]>;
  /** Forgets one installed model. The file is removed separately. */
  forget(engine: string, modelVersion: string): Promise<void>;
  /** Every engine that has anything installed, for a diagnostics summary. */
  engines(): Promise<string[]>;
}

/**
 * How the activation asks the engine to actually run the artifact.
 *
 * TWO STAGES, KEPT APART. `load` is "the runtime opened the file" and `init` is
 * "the runtime accepted LODNARB's tool surface". They fail for unrelated reasons -
 * a corrupt artifact versus a tool schema that overflows the context window - and
 * `ActivationFailure` in `slots.ts` already distinguishes them, so the port does
 * too rather than collapsing both into a boolean.
 *
 * `restart` is the unload primitive. Needle has none, so activation in the
 * running system means killing `:router` and letting it respawn against the new
 * pointer - which the spike verified on device. It is a port method rather than
 * an implicit step so that a caller who skips it is visible in the type.
 */
export interface RouterEngineLoader {
  /**
   * Kills and respawns the router host so the next load starts from nothing.
   *
   * Returns nothing and is allowed to be a no-op for a host that can unload.
   * `planActivation`'s `requiresRouterRestart` is what says whether it is needed.
   */
  restart(engine: string): Promise<void>;
  /** Opens the artifact. Resolves with the failure rather than throwing. */
  load(engine: string, artifactPath: string): Promise<EngineStepResult>;
  /** Declares LODNARB's tool surface. Resolves with the failure rather than throwing. */
  init(engine: string): Promise<EngineStepResult>;
}

/**
 * How one engine step ended.
 *
 * `error` carries the RUNTIME's message - `needle_load returned -3`, `the
 * LiteRT-LM engine could not open ...`. It is a runtime diagnostic and never a
 * completion; see the header of `codes.ts`.
 */
export type EngineStepResult = { ok: true } | { ok: false; error: string };

/** Everything the lifecycle needs, in one object a caller assembles once. */
export interface RouterLifecycleEnv {
  artifacts: RouterArtifactStore;
  store: RouterSlotStore;
  loader: RouterEngineLoader;
  /** App-internal files root - `FileSystem.documentDirectory` on device. */
  filesRoot: string;
  /** Wall clock, injected so an activation timestamp is assertable. */
  now(): string;
}
