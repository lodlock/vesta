// Bridge to LodnarbBigMoeModule.kt: the BigMoE engine's process. Present only in a build made
// with LODNARB_ENABLE_BIGMOE (plugins/with-bigmoe-engine.js).

import { NativeModules, Platform } from "react-native";
import type { EngineTuning } from "../bigmoe/tuning";

export interface BigMoeProbe {
  engineFile: boolean;
  npuFile: boolean;
  /** The processor has what the engine's CPU part was built for. */
  cpuSupported: boolean;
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
  /** While it loads, the engine is ended at once when less than this stays free above Android's own limit. */
  spareMb: number;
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
  stop(): Promise<{ wasRunning: boolean; gone: boolean; forced: boolean; tookMs: number }>;
  status(): Promise<BigMoeStatus>;
  /** The model is in memory: from now on the guard uses Android's own limit. */
  markLoaded(): Promise<void>;
  setBusy(busy: boolean): Promise<void>;
  /** A pause that also ends while the app is in the background; JavaScript timers do not. */
  delay(ms: number): Promise<void>;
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
