// The boundary between TypeScript and the :router process.
//
// Thin on purpose. Every function is a call into LodnarbRouterModule, which only
// exists in a build made with LODNARB_ENABLE_ROUTER=1. In every other build
// `NativeModules.LodnarbRouterModule` is undefined, `isRouterAvailable()` is
// false, and nothing else here is ever reached.
//
// This module is part of a FEASIBILITY SPIKE. Nothing in LODNARB's orchestrator,
// tool dispatcher or chat pipeline imports it, and there is a test asserting
// exactly that (lib/router-spike/__tests__/no-production-path.test.ts). Needle
// routes nothing today.

import type { DevelopmentArtifactEvidence } from "../router-spike/artifact-access";
import { NativeModules, Platform } from "react-native";

import { ROUTER_ERRORS } from "../router-spike/errors";
import type { RouterPrepareSessionRequest } from "../router/host-control";
import type { RouterTemporalContext } from "../router/types";
import { parseEnvelope, type RouterEnvelope } from "../router-spike/envelope";
import { summarizeConnectLog, type ConnectEvent, type ConnectTimings } from "../router-spike/connect";
import {
  resolveLiveness,
  type LivenessEvidence,
  type LivenessVerdict,
} from "../router-spike/liveness";

// Router protocol v3: every call that runs an engine names the engine, and every
// completion carries the turn's frozen temporal context.
//
// Both are parameters rather than state set once, because state can drift from what
// the caller believes and a parameter cannot. The host refuses an engine it does not
// host, by name, and loads nothing; it refuses a malformed temporal context with
// ERR_INVALID_REQUEST and runs nothing. See lib/router/protocol.ts.
interface RouterNativeModule {
  bind(): Promise<string>;
  unbind(): Promise<string>;
  status(): Promise<string>;
  loadModel(engine: string, modelPath: string | null): Promise<string>;
  initRouter(
    engine: string,
    systemPrompt: string,
    toolsJson: string,
    toolIndexPath: string | null,
  ): Promise<string>;
  complete(
    engine: string,
    input: string,
    referenceTime: string,
    timeZone: string,
    maxNewTokens: number,
    bufferCapacity: number,
  ): Promise<string>;
  reset(): Promise<string>;
  killRouter(): Promise<string>;
  simulateCrash(delayMs: number): Promise<string>;
  /** Host-control v1. Absent on a native build without it, which refuses preparation. */
  prepareSession?(requestJson: string): Promise<string>;
}

const Router = NativeModules.LodnarbRouterModule as RouterNativeModule | undefined;

export function isRouterAvailable(): boolean {
  return Platform.OS === "android" && !!Router;
}

/** What the main process knows, including its own side of the process comparison. */
export interface RouterStatus {
  mainPid: number | null;
  routerPid: number | null;
  bound: boolean;
  processSeparated: boolean;
  /**
   * Alive / dead / unknown, resolved here from the evidence Kotlin shipped.
   *
   * There is deliberately no `routerAlive: boolean` any more. The boolean it
   * replaced was computed from a /proc stat the main process is not permitted
   * to take, and rendered "no" about a router that was answering IPC.
   */
  liveness: LivenessVerdict;
  /** Bind latency and auto-reconnect recovery time, which are different numbers. */
  timings: ConnectTimings;
  lastDeathReason: string | null;
  /**
   * Every engine this host can run, or null when it did not say.
   *
   * Null is a third answer and is never read as "none" or as "the one we
   * expected". The host and this client ship in the same APK, so a host that
   * does not answer is a fault worth naming rather than a default worth
   * assuming — `lib/router/backends/*` refuse on null.
   */
  hostedEngines: string[] | null;
  /** The engine currently loaded in the host, or null when nothing is loaded. */
  engine: string | null;
  /** The router IPC contract the host speaks. Compared with ROUTER_PROTOCOL_VERSION. */
  protocolVersion: number | null;
  /**
   * The host-control version THIS CLIENT module was built with, or null when it did
   * not say (a native build without host-control). The service reports its own in
   * `router.hostControl`; the session coordinator requires both.
   */
  hostControlVersion: number | null;
  defaultModelPath: string | null;
  modelPresent: boolean;
  modelSizeBytes: number | null;
  /**
   * Raw stat/access evidence for both development artifact locations, or absent
   * from a native build that predates it. Classify with lib/router-spike/artifact-access.ts.
   */
  developmentArtifacts?: DevelopmentArtifactEvidence;
  mainMemory: ProcessMemory | null;
  /** The :router process's own report, or null when nothing is bound. */
  router: RouterProcessStatus | null;
  routerStatusError?: string;
}

/**
 * Exactly what Kotlin puts on the wire. Nothing here is a conclusion.
 *
 * The engine fields are typed loosely on purpose: they cross a JSON boundary from
 * a host that may be any build, so they are narrowed in `routerStatus()` rather
 * than asserted here.
 */
interface RawRouterStatus
  extends Omit<
    RouterStatus,
    "liveness" | "timings" | "hostedEngines" | "engine" | "protocolVersion" | "hostControlVersion"
  > {
  hostedEngines?: unknown;
  engine?: unknown;
  protocolVersion?: unknown;
  hostControlVersion?: unknown;
  routerLivenessEvidence?: Partial<LivenessEvidence>;
  connectLog?: ConnectEvent[];
  connectLogTruncated?: boolean;
}

export interface RouterProcessStatus {
  pid: number;
  modelLoaded: boolean;
  modelPath: string | null;
  initialized: boolean;
  prefixTokens: number | null;
  requestCount: number;
  nativeBusy: boolean;
  lastError: string | null;
  lastLatencyMs: number | null;
  lastQueuedMs: number | null;
  nativeAvailable: boolean;
  nativeLoadFailure: string | null;
  memory: ProcessMemory | null;
  /**
   * The service's host-control identity, exactly as it came over the wire. Read
   * with `readHostControl` (`lib/router/host-control.ts`); absent on a native
   * build without host-control v1.
   */
  hostControl?: unknown;
}

/**
 * A process's own footprint. Every field nullable.
 *
 * Nullable rather than defaulted to 0 because a memory reading that could not
 * be taken must not render as "uses no memory" — the same rule LODNARB applies
 * to token counts and tok/s figures throughout diagnostics.
 */
export interface ProcessMemory {
  pid: number;
  pssKb: number | null;
  rssKb: number | null;
  vmSizeKb: number | null;
  heapUsedKb: number | null;
  nativeHeapKb: number | null;
}

/**
 * Wraps a native call so a rejection becomes an envelope rather than a throw.
 *
 * The debug screen has to display failures as data — a crash test whose failure
 * path is an unhandled rejection cannot report on crashes. React Native puts
 * the promise rejection's code in `err.code`, which is how ERR_SERVICE_DIED and
 * ERR_TIMEOUT survive the bridge intact.
 */
async function envelope(fn: () => Promise<string>): Promise<RouterEnvelope> {
  if (!Router) {
    return {
      code: ROUTER_ERRORS.MODULE_ABSENT,
      error: "this build has no router module (LODNARB_ENABLE_ROUTER=1 required)",
    };
  }
  try {
    return parseEnvelope(await fn());
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return {
      code: err.code ?? ROUTER_ERRORS.BRIDGE,
      error: err.message ?? String(e),
    };
  }
}

/**
 * Who asked the host to change state: the router session coordinator, or anyone else.
 *
 * Every call that can change what `:router` has loaded or initialized — bind,
 * unbind, load, init, reset, kill, crash — is counted here, synchronously, at the
 * moment it is issued. A call made by anything other than the session coordinator
 * (`lib/router-lifecycle/session.ts`) advances `routerForeignMutationCount()`, and a
 * prepared session that sees the count move refuses to serve chat until it is
 * prepared again.
 *
 * That is how a developer-screen Load or Init — which initializes the host with the
 * spike's toy tool surface — stops a chat turn from being answered by a process the
 * session no longer describes. The native status cannot tell the two apart: the
 * same pid, the same model path and `initialized: true` either way. The count is
 * per JS runtime, which is the coordinator's lifetime too.
 *
 * The session's claim is a CAPABILITY, not a string (Phase 2A). A `"session"`
 * literal could be typed — or held in a variable — by any file; this object exists
 * once per JS runtime, is handed out by `claimRouterSessionCapability()` exactly
 * once, and is recognised by identity. `lib/router-lifecycle/session-device.ts`
 * claims it at module load and an AST boundary test holds that no other file names
 * the claim. That is an architecture restriction inside one app, not
 * authentication: code in the same JS runtime is trusted code. Native mutations
 * from a second JS runtime are caught by the host-control generation instead.
 *
 * The default is the conservative one.
 */
declare const sessionCapabilityBrand: unique symbol;

/** Held by the router session coordinator's device wiring, and by nothing else. */
export interface RouterSessionCapability {
  readonly [sessionCapabilityBrand]: true;
}

export type RouterHostMutationOrigin = RouterSessionCapability | "other";

const sessionCapabilities = new WeakSet<object>();
let sessionCapabilityClaimed = false;

/** The session capability for this JS runtime. A second claim throws. */
export function claimRouterSessionCapability(): RouterSessionCapability {
  if (sessionCapabilityClaimed) {
    throw new Error("the router session capability was already claimed in this JS runtime");
  }
  sessionCapabilityClaimed = true;
  const capability = Object.freeze({}) as RouterSessionCapability;
  sessionCapabilities.add(capability);
  return capability;
}

function isSessionCapability(origin: unknown): origin is RouterSessionCapability {
  return typeof origin === "object" && origin !== null && sessionCapabilities.has(origin);
}

let foreignMutations = 0;

function issued(origin: RouterHostMutationOrigin): void {
  if (!isSessionCapability(origin)) foreignMutations += 1;
}

/** Host-changing calls issued by anything other than the session coordinator. */
export function routerForeignMutationCount(): number {
  return foreignMutations;
}

export function bindRouter(origin: RouterHostMutationOrigin = "other"): Promise<RouterEnvelope> {
  issued(origin);
  return envelope(() => Router!.bind());
}

export function unbindRouter(origin: RouterHostMutationOrigin = "other"): Promise<RouterEnvelope> {
  issued(origin);
  return envelope(() => Router!.unbind());
}

/**
 * Loads an artifact into a named engine.
 *
 * `engine` is the `runtime.engine` string of the backend being used — the host
 * refuses one it does not host with ERR_ENGINE_UNSUPPORTED and loads nothing.
 * Passing null for the path uses the host's own default path in external app
 * storage.
 */
export function loadRouterModel(
  engine: string,
  modelPath: string | null = null,
  origin: RouterHostMutationOrigin = "other",
): Promise<RouterEnvelope> {
  issued(origin);
  return envelope(() => Router!.loadModel(engine, modelPath));
}

export function initRouter(
  engine: string,
  systemPrompt: string,
  toolsJson: string,
  toolIndexPath: string | null = null,
  origin: RouterHostMutationOrigin = "other",
): Promise<RouterEnvelope> {
  issued(origin);
  return envelope(() => Router!.initRouter(engine, systemPrompt, toolsJson, toolIndexPath));
}

/**
 * One completion, with the turn's frozen temporal context.
 *
 * `input` is the user's own words and nothing else. The context is NOT folded into
 * it here or anywhere else on this side: the host renders the block into the
 * per-turn prompt, so every engine it runs is given the identical one, and LODNARB's
 * grounding screen keeps searching a haystack that contains only what the user said.
 *
 * `context` is required because an optional reference clock is one a caller can
 * forget, and the failure mode of forgetting it is a host or an engine reading its
 * own.
 */
export function completeRouter(
  engine: string,
  input: string,
  context: RouterTemporalContext,
  maxNewTokens = 512,
  bufferCapacity = 65536,
): Promise<RouterEnvelope> {
  return envelope(() =>
    Router!.complete(
      engine,
      input,
      context.referenceTime,
      context.timeZone,
      maxNewTokens,
      bufferCapacity,
    ),
  );
}

export function resetRouter(origin: RouterHostMutationOrigin = "other"): Promise<RouterEnvelope> {
  issued(origin);
  return envelope(() => Router!.reset());
}

/**
 * Controlled unload: unbind, then kill the process.
 *
 * The envelope reports `livenessAfter` as "dead", "alive" or "unknown". Death
 * is confirmed from ActivityManager's list of this app's own processes, not
 * from /proc, which an app cannot read about another process on Android 10+.
 */
export function killRouter(origin: RouterHostMutationOrigin = "other"): Promise<RouterEnvelope> {
  issued(origin);
  return envelope(() => Router!.killRouter());
}

/** Uncontrolled death while still bound. Android may restart the service. */
export function crashRouter(delayMs = 250): Promise<RouterEnvelope> {
  issued("other");
  return envelope(() => Router!.simulateCrash(delayMs));
}

/** Does this native build carry host-control v1's atomic preparation at all. Synchronous. */
export function routerHostControlPresent(): boolean {
  return typeof Router?.prepareSession === "function";
}

/**
 * Host-control v1: verify, load and initialize as ONE operation in `:router`.
 *
 * The request is opaque here and goes over as JSON; the service parses and checks
 * all of it (`RouterHostCore.prepare` in Kotlin). It requires the session
 * capability, so nothing but the session coordinator's wiring can start one.
 *
 * A native build without the method answers `ERR_HOST_CONTROL_UNSUPPORTED`, and
 * there is deliberately no fallback to `loadRouterModel` + `initRouter`: those are
 * two worker tasks, and anything can run between them.
 */
export function prepareRouterSession(
  request: RouterPrepareSessionRequest,
  capability: RouterSessionCapability,
): Promise<RouterEnvelope> {
  if (!isSessionCapability(capability)) {
    throw new Error("prepareRouterSession requires the router session capability");
  }
  issued(capability);
  if (Router && typeof Router.prepareSession !== "function") {
    return Promise.resolve({
      code: ROUTER_ERRORS.HOST_CONTROL_UNSUPPORTED,
      error: "this native build has no host-control prepareSession",
    });
  }
  return envelope(() => Router!.prepareSession!(JSON.stringify(request)));
}

/**
 * The main process's view, with the two derived answers computed HERE.
 *
 * Kotlin ships evidence and events; liveness and the connection timings are
 * resolved in TypeScript so both can be tested without a device. Both were
 * previously decided in Kotlin, and both were wrong on device in ways no
 * host-side test could have caught.
 */
export async function routerStatus(): Promise<RouterStatus | null> {
  if (!Router) return null;
  try {
    const raw = JSON.parse(await Router.status()) as RawRouterStatus;
    const evidence: LivenessEvidence = {
      pid: raw.routerLivenessEvidence?.pid ?? null,
      binderAlive: raw.routerLivenessEvidence?.binderAlive ?? null,
      processListAvailable: raw.routerLivenessEvidence?.processListAvailable === true,
      processListed: raw.routerLivenessEvidence?.processListed ?? null,
      procEntryVisible: raw.routerLivenessEvidence?.procEntryVisible ?? null,
      observedDeath: raw.routerLivenessEvidence?.observedDeath ?? null,
    };
    return {
      ...raw,
      // Absent stays absent. A host that reports no engine list must not be read
      // as reporting an empty one — "hosts nothing" and "did not say" lead to
      // different refusal messages, and only one of them is a bug report.
      hostedEngines: Array.isArray(raw.hostedEngines)
        ? raw.hostedEngines.filter((name): name is string => typeof name === "string")
        : null,
      engine: typeof raw.engine === "string" ? raw.engine : null,
      protocolVersion: typeof raw.protocolVersion === "number" ? raw.protocolVersion : null,
      hostControlVersion: typeof raw.hostControlVersion === "number" ? raw.hostControlVersion : null,
      liveness: resolveLiveness(evidence),
      timings: summarizeConnectLog(raw.connectLog ?? [], raw.connectLogTruncated === true),
    };
  } catch {
    return null;
  }
}
