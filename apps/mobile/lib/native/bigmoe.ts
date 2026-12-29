// Bridge to LodnarbBigMoeModule.kt: the BigMoE engine's process. Present only in a build made
// with LODNARB_ENABLE_BIGMOE (plugins/with-bigmoe-engine.js).

import { NativeEventEmitter, NativeModules, Platform } from "react-native";
import type { EngineTuning } from "../bigmoe/tuning";

export interface BigMoeProbe {
  engineFile: boolean;
  npuFile: boolean;
  /** The processor has what the engine's CPU part was built for. */
  cpuSupported: boolean;
  /** True only when the packaged Bestagon engine was pinned with `"suspend": true`. */
  supportsSuspend?: boolean;
  soc: string | null;
  /** The highest clock of every core; 0 where Android does not say. */
  coreKhz?: number[];
}

export interface BigMoeStartOptions {
  /** Plain paths of every part of the model, inside LODNARB's model folder. */
  modelPaths: string[];
  contextSize: number;
  /** A `BigMoeCompute` (lib/bigmoe/compute.ts). */
  compute: string;
  tuning: EngineTuning;
  /** Seconds without an answer from the NPU before the engine ends itself; 0 for no limit. */
  npuWaitSeconds: number;
  /** The most the engine may hold for the NPU, in MiB; 0 for its own limit alone. */
  limitMib: number;
  /** The one saved chat filename in `--state-dir` to keep on startup; null deletes all saved chats. */
  stateKeep?: string | null;
}

export interface BigMoeExit {
  code: number;
  signal: number | null;
  requested: boolean;
  atMs: number;
  /** Set when LODNARB's guard ended the engine because memory ran short. */
  shortage?: { availableMb: number; floorMb: number } | null;
}

export interface BigMoeStatus {
  running: boolean;
  exit: BigMoeExit | null;
  /** The last output of the engine. */
  log: string[];
  /** Every line about the NPU, kept apart because loading prints far more after them. */
  npuLog: string[];
}

export interface BigMoeNative {
  probe(): Promise<BigMoeProbe>;
  start(options: BigMoeStartOptions): Promise<{ port: number; key: string; startMs: number }>;
  /**
   * Measures the NPU's window in a process of its own, for at most 45 seconds. 0: measured; 1: too
   * little memory; 2: time limit; 3: the driver refused. `record` names the phone: never log it.
   */
  measureWindow(): Promise<{ code: number; record: string | null }>;
  stop(): Promise<{ wasRunning: boolean; gone: boolean; forced: boolean; tookMs: number }>;
  status(): Promise<BigMoeStatus>;
  /** The model is in memory: the guard may look less often. */
  markLoaded(): Promise<void>;
  setBusy(busy: boolean): Promise<void>;
  /** A pause that also ends while the app is in the background; JavaScript timers do not. */
  delay(ms: number): Promise<void>;
  /** Real SHA-256 hashes of the packaged server executable and NPU library. */
  serverIdentity?(): Promise<{ serverSha256: string | null; dspLibSha256: string | null }>;
  /** Real SHA-256 hash of a model file inside the app's models folder. */
  hashFile?(path: string): Promise<string>;
  /** Cancels an in-flight `hashFile` call. */
  cancelHash?(): Promise<void>;
  /** Size and last-modified time for each model part inside the app's models folder. */
  statFiles?(paths: string[]): Promise<Array<{ path: string; sizeBytes: number; mtimeMs: number }>>;
}

export const BIGMOE_HASH_PROGRESS_EVENT = "LodnarbBigMoeHashProgress";

export interface BigMoeHashProgressEvent {
  path: string;
  bytesDone: number;
  bytesTotal: number;
}

/** Subscribes to native single-file hash progress events from `LodnarbBigMoeModule`. */
export function subscribeBigMoeHashProgress(
  listener: (event: BigMoeHashProgressEvent) => void,
): () => void {
  const mod = bigMoeNative();
  if (!mod) return () => {};
  const emitter = new NativeEventEmitter(mod as unknown as ConstructorParameters<typeof NativeEventEmitter>[0]);
  const sub = emitter.addListener(BIGMOE_HASH_PROGRESS_EVENT, (payload: unknown) => {
    const ev = payload as Partial<BigMoeHashProgressEvent> | null;
    if (!ev || typeof ev.bytesDone !== "number" || typeof ev.bytesTotal !== "number") return;
    listener({
      path: typeof ev.path === "string" ? ev.path : "",
      bytesDone: ev.bytesDone,
      bytesTotal: ev.bytesTotal,
    });
  });
  return () => sub.remove();
}

/** Null in a build without the engine. */
export function bigMoeNative(): BigMoeNative | null {
  if (Platform.OS !== "android") return null;
  return (NativeModules.LodnarbBigMoe as BigMoeNative | undefined) ?? null;
}

export function isBigMoeBuild(): boolean {
  return bigMoeNative() !== null;
}

/** The model registry stores `file://` addresses; the engine wants paths. */
export function plainPath(uri: string): string {
  return uri.startsWith("file://") ? decodeURIComponent(uri.slice("file://".length)) : uri;
}
