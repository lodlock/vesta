// The router session: which model the `:router` process is running for chat, and
// whether that is still true.
//
// THE GAP THIS CLOSES
//
// The lifecycle could install, verify and activate a router model, and the chat
// path could ask a router for a proposal, and nothing joined them. Chat called the
// selected backend's `propose` against whatever the host held. An activated slot
// is a durable fact about the DEVICE; it says nothing about what is resident in a
// process that may have died, been restarted, or been re-initialized by the
// developer screen with a toy tool surface since. This module is the join, and it
// is deliberately the only one:
//
//     selected backend → active verified compatible slot → bind → load → canonical
//     init → observed host state → READY (process-local) → admit / settle per turn
//
// WHAT IT REUSES, AND DOES NOT REDO
//
// Readiness is `routerBackendReadiness` (availability.ts) — runtime, active model,
// verification, compatibility and the inference-contract digests — the same
// conjunction a Settings row will show. Bind/load/init is the `RouterEngineLoader`
// port, on a device `deviceRouterEngineLoader`, which sends the registry's
// canonical prompt and the canonical tool surface and refuses an engine with none.
// Nothing here hashes an artifact, parses a manifest, screens a proposal or talks
// to the native module directly.
//
// READY MEANS OBSERVED
//
// A session is ready only after this coordinator, in this JS runtime, completed
// restart → load → init itself and then READ the host back: the pid that answered,
// the engine it reports resident, the model path it loaded, `initialized`. A host
// that already reports a loaded, initialized model when this runtime starts is not
// adopted — nothing here can tell which prompt it was initialized with. The state
// lives in memory only, so a reload or a new app process starts at `not-ready`.
//
// INVALIDATION
//
// Every turn `admit`s against fresh evidence before anything is sent: the selected
// backend, the active slot (version, digest, path, verification), the readiness
// screen, the inference-contract digests this build supplies, the host's pid and
// state, and the count of host-changing calls made by anyone else (the developer
// screen, an activation). Any disagreement invalidates the session and the turn
// escalates to the chat model. `settle` checks the pid the answering process
// reported. No branch picks another backend or another model.
//
// CONCURRENCY
//
// Native preparation is serialized on one chain. Every attempt carries a
// generation; starting another attempt or invalidating bumps it, and an attempt
// that finds itself superseded stops issuing native calls and never writes state.
// A second `prepare` for the same backend while one is in flight joins it rather
// than loading twice. `admit` never waits for a preparation: a turn that arrives
// while one runs is refused at once.

import { ROUTER_ERRORS } from "../router-spike/errors";
import type { PreferredRouterBackend } from "../router/preference";
import { routerBackendDescriptor } from "../router/registry";
import type {
  RouterCallEvidence,
  RouterSessionAdmission,
  RouterSessionGate,
  RouterSessionSettlement,
  RouterSessionTicket,
} from "../router/session-gate";
import type { RouterBackendAvailability, RouterBackendId } from "../router/types";
import type { InstalledRouterModel, RouterHost } from "../router-model/types";
import { routerBackendReadiness, type RouterReadinessCode } from "./availability";
import type { RouterEngineLoader, RouterSlotStore } from "./ports";

export type RouterSessionPhase = "unavailable" | "not-ready" | "preparing" | "ready" | "failed";

export type RouterSessionCode =
  | RouterReadinessCode
  /** Nothing has prepared a session in this JS runtime. */
  | "not-prepared"
  /** The stored router preference names a backend this build does not carry. */
  | "unknown-selection"
  /** A preparation is running; turns do not wait for it. */
  | "preparing"
  /** The host did not answer a status request. */
  | "status-unavailable"
  /** The host answered without a usable process id. */
  | "runtime-identity-missing"
  | "bind-failed"
  | "load-failed"
  | "init-failed"
  /** The host's reported engine, model path, loaded or initialized state is not the session's. */
  | "host-state-mismatch"
  /** Something other than this coordinator changed the host. */
  | "foreign-mutation"
  /** The `:router` process is not the one that was prepared. */
  | "process-changed"
  /** The selected backend is not the session's. */
  | "backend-changed"
  /** The active slot no longer names the prepared artifact. */
  | "model-changed"
  /** The prompt or tool-surface digests this build supplies changed. */
  | "contract-changed"
  /** A newer preparation or an invalidation replaced this one. */
  | "superseded"
  | "invalidated"
  /** A port threw while preparing. */
  | "prepare-error";

/** What was prepared and observed. Every field is either the active slot's or the host's. */
export interface RouterSessionIdentity {
  backend: RouterBackendId;
  engine: string;
  modelVersion: string;
  artifactSha256: string;
  filePath: string;
  systemPromptSha256: string | null;
  toolSurfaceSha256: string | null;
  /** As the `:router` process reported itself after init. */
  routerPid: number;
  generation: number;
  preparedAt: string;
}

export type RouterSessionState =
  | { phase: "unavailable" | "not-ready" | "failed"; backend: RouterBackendId | null; code: RouterSessionCode; reason: string }
  | { phase: "preparing"; backend: RouterBackendId; generation: number }
  | { phase: "ready"; session: RouterSessionIdentity };

/** The host's own view of itself, from one status call. Null fields were not reported. */
export interface RouterHostSnapshot {
  hostedEngines: readonly string[] | null;
  routerPid: number | null;
  engine: string | null;
  modelLoaded: boolean;
  modelPath: string | null;
  initialized: boolean;
}

export interface RouterSessionPorts {
  /** Does this build carry a router module at all. Synchronous. */
  present(): boolean;
  slots: Pick<RouterSlotStore, "read">;
  /** Must attribute its host calls to the session (`origin: "session"` on a device). */
  loader: RouterEngineLoader;
  status(): Promise<RouterHostSnapshot | null>;
  /** Host-changing calls issued by anything other than `loader`. */
  foreignMutations(): number;
  /** This build's host description, for the compatibility and contract screen. */
  host(engine: string, hostedEngines: readonly string[]): RouterHost;
  /** The stored preference, resolved three ways (`lib/router/preference.ts`). */
  selected(): Promise<PreferredRouterBackend>;
  now(): string;
}

export interface RouterSessionCoordinator extends RouterSessionGate {
  state(): RouterSessionState;
  /** Prepares a session for exactly this backend. Expensive: binds, loads, initializes. */
  prepare(backend: RouterBackendId): Promise<RouterSessionState>;
  /** Prepares the stored selection. An unknown stored id is refused, never substituted. */
  prepareSelected(): Promise<RouterSessionState>;
  /** Drops the session; nothing is sent until it is prepared again. */
  invalidate(code?: RouterSessionCode, reason?: string): void;
}

/** Codes from the host that mean the process no longer holds what was prepared. */
const LOST_STATE_CODES: ReadonlySet<string> = new Set([
  ROUTER_ERRORS.SERVICE_DIED,
  ROUTER_ERRORS.SERVICE_UNAVAILABLE,
  ROUTER_ERRORS.NOT_LOADED,
  ROUTER_ERRORS.NOT_INITIALIZED,
  ROUTER_ERRORS.ENGINE_UNSUPPORTED,
]);

function validPid(pid: number | null | undefined): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

/** The runtime half of readiness, from the same snapshot every other check reads. */
function runtimeFrom(present: boolean, status: RouterHostSnapshot | null, engine: string): RouterBackendAvailability {
  if (!present) {
    return { available: false, reason: "this build has no router module (VESTA_ENABLE_ROUTER=1 required)" };
  }
  if (!status) return { available: false, reason: "the router host did not answer a status request" };
  if (status.hostedEngines === null) {
    return { available: false, reason: "the router host did not report which engines it hosts" };
  }
  if (!status.hostedEngines.includes(engine)) {
    return { available: false, reason: `the router host does not host ${engine}` };
  }
  return { available: true, reason: null };
}

/** Is `active` still exactly the artifact the session loaded? */
function sameModel(active: InstalledRouterModel | null, session: RouterSessionIdentity): boolean {
  return (
    active !== null &&
    active.artifactState === "verified" &&
    active.manifest.modelVersion === session.modelVersion &&
    active.manifest.artifact.sha256 === session.artifactSha256 &&
    active.filePath === session.filePath
  );
}

/** Does the host report exactly the state the session put it in? Null when it does. */
function hostMismatch(status: RouterHostSnapshot, engine: string, filePath: string): string | null {
  if (status.engine !== engine) return `the host reports engine ${status.engine ?? "none"} resident, not ${engine}`;
  if (!status.modelLoaded) return "the host reports no model loaded";
  if (status.modelPath !== filePath) return "the host reports a different model path loaded";
  if (!status.initialized) return "the host reports it is not initialized";
  return null;
}

export function createRouterSessionCoordinator(ports: RouterSessionPorts): RouterSessionCoordinator {
  let state: RouterSessionState = {
    phase: "not-ready",
    backend: null,
    code: "not-prepared",
    reason: "no router session has been prepared in this process",
  };
  let generation = 0;
  /** `foreignMutations()` when the ready session's own preparation started. */
  let foreignMark = 0;
  let chain: Promise<unknown> = Promise.resolve();
  let inflight: { backend: RouterBackendId; generation: number; promise: Promise<RouterSessionState> } | null = null;

  const notReady = (
    phase: "unavailable" | "not-ready" | "failed",
    backend: RouterBackendId | null,
    code: RouterSessionCode,
    reason: string,
  ): RouterSessionState => ({ phase, backend, code, reason });

  function invalidate(code: RouterSessionCode = "invalidated", reason = "the router session was invalidated"): void {
    const backend = state.phase === "ready" ? state.session.backend : state.backend;
    generation += 1;
    state = notReady("not-ready", backend, code, reason);
  }

  /** Invalidates only if nothing else has moved the generation since `gen` was read. */
  function invalidateAt(gen: number, code: RouterSessionCode, reason: string): RouterSessionAdmission {
    if (gen === generation) invalidate(code, reason);
    return { ok: false, code, reason };
  }

  async function attempt(gen: number, backend: RouterBackendId): Promise<RouterSessionState> {
    const superseded = () =>
      notReady("not-ready", backend, "superseded", "a newer preparation or an invalidation replaced this one");
    const finish = (next: RouterSessionState): RouterSessionState => {
      if (gen !== generation) return superseded();
      state = next;
      return next;
    };
    if (gen !== generation) return superseded();

    const descriptor = routerBackendDescriptor(backend);
    if (!descriptor) {
      return finish(notReady("unavailable", backend, "unknown-backend", `"${backend}" is not a routing backend in this build`));
    }
    const engine = descriptor.engine;

    try {
      const present = ports.present();
      const before = present ? await ports.status() : null;
      if (gen !== generation) return superseded();
      const { active } = await ports.slots.read(engine);
      if (gen !== generation) return superseded();
      const host = ports.host(engine, before?.hostedEngines ?? []);
      const readiness = routerBackendReadiness({
        backend,
        runtime: runtimeFrom(present, before, engine),
        active,
        host,
      });
      if (!readiness.available || !active) {
        const code = readiness.code ?? "no-model-installed";
        const phase = code === "unknown-backend" || code === "runtime-unavailable" ? "unavailable" : "not-ready";
        return finish(notReady(phase, backend, code, readiness.reason ?? "the router backend is not ready"));
      }

      const foreignAtStart = ports.foreignMutations();
      try {
        await ports.loader.restart(engine);
      } catch (e) {
        return finish(notReady("failed", backend, "bind-failed", e instanceof Error ? e.message : String(e)));
      }
      if (gen !== generation) return superseded();
      const loaded = await ports.loader.load(engine, active.filePath);
      if (!loaded.ok) return finish(notReady("failed", backend, "load-failed", loaded.error));
      if (gen !== generation) return superseded();
      const initialized = await ports.loader.init(engine);
      if (!initialized.ok) return finish(notReady("failed", backend, "init-failed", initialized.error));
      if (gen !== generation) return superseded();

      const after = await ports.status();
      if (gen !== generation) return superseded();
      if (!after) return finish(notReady("failed", backend, "status-unavailable", "the router host did not answer after init"));
      if (!validPid(after.routerPid)) {
        return finish(notReady("failed", backend, "runtime-identity-missing", "the router host reported no usable process id"));
      }
      const mismatch = hostMismatch(after, engine, active.filePath);
      if (mismatch) return finish(notReady("failed", backend, "host-state-mismatch", mismatch));
      if (ports.foreignMutations() !== foreignAtStart) {
        return finish(
          notReady("failed", backend, "foreign-mutation", "the router host was changed by another caller while it was being prepared"),
        );
      }

      // An activation or rollback may have landed while the model loaded.
      const { active: activeAfter } = await ports.slots.read(engine);
      if (gen !== generation) return superseded();
      const session: RouterSessionIdentity = {
        backend,
        engine,
        modelVersion: active.manifest.modelVersion,
        artifactSha256: active.manifest.artifact.sha256,
        filePath: active.filePath,
        systemPromptSha256: host.inferenceIdentity.systemPromptSha256,
        toolSurfaceSha256: host.inferenceIdentity.toolSurfaceSha256,
        routerPid: after.routerPid,
        generation: gen,
        preparedAt: ports.now(),
      };
      if (!sameModel(activeAfter, session)) {
        return finish(notReady("not-ready", backend, "model-changed", "the active router model changed while it was being prepared"));
      }
      foreignMark = foreignAtStart;
      return finish({ phase: "ready", session });
    } catch (e) {
      return finish(notReady("failed", backend, "prepare-error", e instanceof Error ? e.message : String(e)));
    }
  }

  async function admit(backend: RouterBackendId): Promise<RouterSessionAdmission> {
    const current = state;
    if (current.phase === "preparing") {
      return { ok: false, code: "preparing", reason: "a router session is being prepared; this turn does not wait for it" };
    }
    if (current.phase !== "ready") return { ok: false, code: current.code, reason: current.reason };
    const gen = generation;
    const session = current.session;

    if (session.backend !== backend) {
      return invalidateAt(gen, "backend-changed", `the selected router backend is ${backend}, the prepared session is ${session.backend}`);
    }
    if (ports.foreignMutations() !== foreignMark) {
      return invalidateAt(gen, "foreign-mutation", "the router host was changed by another caller after the session was prepared");
    }

    let status: RouterHostSnapshot | null;
    let active: InstalledRouterModel | null;
    try {
      status = await ports.status();
      active = (await ports.slots.read(session.engine)).active;
    } catch (e) {
      return invalidateAt(gen, "status-unavailable", e instanceof Error ? e.message : String(e));
    }
    if (gen !== generation) return { ok: false, code: "superseded", reason: "the session changed while this turn checked it" };

    const host = ports.host(session.engine, status?.hostedEngines ?? []);
    const readiness = routerBackendReadiness({
      backend,
      runtime: runtimeFrom(ports.present(), status, session.engine),
      active,
      host,
    });
    if (!readiness.available) {
      return invalidateAt(gen, readiness.code ?? "invalidated", readiness.reason ?? "the router backend is no longer ready");
    }
    if (!sameModel(active, session)) {
      return invalidateAt(gen, "model-changed", "the active router model is not the one the session loaded");
    }
    if (
      host.inferenceIdentity.systemPromptSha256 !== session.systemPromptSha256 ||
      host.inferenceIdentity.toolSurfaceSha256 !== session.toolSurfaceSha256
    ) {
      return invalidateAt(gen, "contract-changed", "the router prompt or tool surface this build supplies changed");
    }
    if (!status) return invalidateAt(gen, "status-unavailable", "the router host did not answer a status request");
    if (!validPid(status.routerPid)) {
      return invalidateAt(gen, "runtime-identity-missing", "the router host reported no usable process id");
    }
    if (status.routerPid !== session.routerPid) {
      return invalidateAt(gen, "process-changed", "the router process is not the one the session prepared");
    }
    const mismatch = hostMismatch(status, session.engine, session.filePath);
    if (mismatch) return invalidateAt(gen, "host-state-mismatch", mismatch);
    if (ports.foreignMutations() !== foreignMark) {
      return invalidateAt(gen, "foreign-mutation", "the router host was changed by another caller after the session was prepared");
    }
    const ticket: RouterSessionTicket = { backend, generation: gen };
    return { ok: true, ticket };
  }

  function settle(ticket: RouterSessionTicket, evidence: RouterCallEvidence): RouterSessionSettlement {
    if (state.phase !== "ready" || ticket.generation !== generation) {
      return { ok: false, code: "superseded", reason: "the session was replaced or invalidated while the router answered" };
    }
    const session = state.session;
    const gen = generation;
    if (ports.foreignMutations() !== foreignMark) {
      return invalidateAt(gen, "foreign-mutation", "the router host was changed by another caller while it answered");
    }
    if (evidence.code !== ROUTER_ERRORS.OK) {
      // A failed call has no proposal to discard, and its own code is the truthful
      // record. Only the session is affected: one that the host says lost its model
      // is not ready any more.
      if (evidence.code !== null && LOST_STATE_CODES.has(evidence.code)) {
        invalidateAt(gen, "host-state-mismatch", `the router host answered ${evidence.code}`);
      }
      return { ok: true };
    }
    if (!validPid(evidence.routerPid)) {
      return invalidateAt(gen, "runtime-identity-missing", "the router answered without reporting its process id");
    }
    if (evidence.routerPid !== session.routerPid) {
      return invalidateAt(gen, "process-changed", "a router process other than the prepared one answered");
    }
    return { ok: true };
  }

  function prepare(backend: RouterBackendId): Promise<RouterSessionState> {
    if (inflight && inflight.backend === backend && inflight.generation === generation) {
      return inflight.promise;
    }
    const gen = ++generation;
    state = { phase: "preparing", backend, generation: gen };
    const promise = chain.then(() => attempt(gen, backend));
    chain = promise.catch(() => undefined);
    const entry = { backend, generation: gen, promise };
    inflight = entry;
    void promise.finally(() => {
      if (inflight === entry) inflight = null;
    });
    return promise;
  }

  async function prepareSelected(): Promise<RouterSessionState> {
    const selection = await ports.selected();
    if (selection.kind === "unknown") {
      // Not answered by the default and not by any other backend: the user picked
      // something this build cannot run, and that is what is reported.
      invalidate(
        "unknown-selection",
        `the selected router backend "${selection.stored}" is not available in this build`,
      );
      return state;
    }
    if (state.phase === "ready" && state.session.backend === selection.id) {
      const still = await admit(selection.id);
      if (still.ok) return state;
    }
    return prepare(selection.id);
  }

  return {
    state: () => state,
    prepare,
    prepareSelected,
    invalidate,
    admit,
    settle,
  };
}
