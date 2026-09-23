// The boundary between TypeScript and the :router process.
//
// Thin on purpose. Every function is a call into VestaRouterModule, which only
// exists in a build made with VESTA_ENABLE_ROUTER=1. In every other build
// `NativeModules.VestaRouterModule` is undefined, `isRouterAvailable()` is
// false, and nothing else here is ever reached.
//
// This module is part of a FEASIBILITY SPIKE. Nothing in Vesta's orchestrator,
// tool dispatcher or chat pipeline imports it, and there is a test asserting
// exactly that (lib/router-spike/__tests__/no-production-path.test.ts). Needle
// routes nothing today.

import { NativeModules, Platform } from "react-native";

import { ROUTER_ERRORS } from "../router-spike/errors";
import { parseEnvelope, type RouterEnvelope } from "../router-spike/envelope";
import { summarizeConnectLog, type ConnectEvent, type ConnectTimings } from "../router-spike/connect";
import {
  resolveLiveness,
  type LivenessEvidence,
  type LivenessVerdict,
} from "../router-spike/liveness";

interface RouterNativeModule {
  bind(): Promise<string>;
  unbind(): Promise<string>;
  status(): Promise<string>;
  loadModel(modelPath: string | null): Promise<string>;
  initRouter(
    systemPrompt: string,
    toolsJson: string,
    toolIndexPath: string | null,
  ): Promise<string>;
  complete(input: string, maxNewTokens: number, bufferCapacity: number): Promise<string>;
  reset(): Promise<string>;
  killRouter(): Promise<string>;
  simulateCrash(delayMs: number): Promise<string>;
}

const Router = NativeModules.VestaRouterModule as RouterNativeModule | undefined;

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
  defaultModelPath: string | null;
  modelPresent: boolean;
  modelSizeBytes: number | null;
  mainMemory: ProcessMemory | null;
  /** The :router process's own report, or null when nothing is bound. */
  router: RouterProcessStatus | null;
  routerStatusError?: string;
}

/** Exactly what Kotlin puts on the wire. Nothing here is a conclusion. */
interface RawRouterStatus extends Omit<RouterStatus, "liveness" | "timings"> {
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
}

/**
 * A process's own footprint. Every field nullable.
 *
 * Nullable rather than defaulted to 0 because a memory reading that could not
 * be taken must not render as "uses no memory" — the same rule Vesta applies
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
      error: "this build has no router module (VESTA_ENABLE_ROUTER=1 required)",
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

export function bindRouter(): Promise<RouterEnvelope> {
  return envelope(() => Router!.bind());
}

export function unbindRouter(): Promise<RouterEnvelope> {
  return envelope(() => Router!.unbind());
}

/** Passing null uses the router's own default path in external app storage. */
export function loadRouterModel(modelPath: string | null = null): Promise<RouterEnvelope> {
  return envelope(() => Router!.loadModel(modelPath));
}

export function initRouter(
  systemPrompt: string,
  toolsJson: string,
  toolIndexPath: string | null = null,
): Promise<RouterEnvelope> {
  return envelope(() => Router!.initRouter(systemPrompt, toolsJson, toolIndexPath));
}

export function completeRouter(
  input: string,
  maxNewTokens = 512,
  bufferCapacity = 65536,
): Promise<RouterEnvelope> {
  return envelope(() => Router!.complete(input, maxNewTokens, bufferCapacity));
}

export function resetRouter(): Promise<RouterEnvelope> {
  return envelope(() => Router!.reset());
}

/**
 * Controlled unload: unbind, then kill the process.
 *
 * The envelope reports `livenessAfter` as "dead", "alive" or "unknown". Death
 * is confirmed from ActivityManager's list of this app's own processes, not
 * from /proc, which an app cannot read about another process on Android 10+.
 */
export function killRouter(): Promise<RouterEnvelope> {
  return envelope(() => Router!.killRouter());
}

/** Uncontrolled death while still bound. Android may restart the service. */
export function crashRouter(delayMs = 250): Promise<RouterEnvelope> {
  return envelope(() => Router!.simulateCrash(delayMs));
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
      liveness: resolveLiveness(evidence),
      timings: summarizeConnectLog(raw.connectLog ?? [], raw.connectLogTruncated === true),
    };
  } catch {
    return null;
  }
}
