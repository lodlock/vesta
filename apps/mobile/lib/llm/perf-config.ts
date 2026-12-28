// User-tunable inference performance settings, persisted in the config table and
// applied at model load. Defaults preserve current behavior — users opt into
// tweaks, and the model reloads to apply them.

import { getConfig, setConfig } from "../storage/database";
import type { LlmOptions } from "./types";

export interface PerfSettings {
  threads: number;
  useMlock: boolean;
  kvQuant: boolean; // q8_0 KV cache when true (halves KV RAM)
}

export const DEFAULT_PERF: PerfSettings = {
  threads: 4,
  useMlock: false,
  kvQuant: false,
};

const KEY = "perf_settings";

export async function getPerfSettings(): Promise<PerfSettings> {
  try {
    const raw = await getConfig(KEY);
    if (!raw) return { ...DEFAULT_PERF };
    return { ...DEFAULT_PERF, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_PERF };
  }
}

export async function setPerfSettings(s: PerfSettings): Promise<void> {
  await setConfig(KEY, JSON.stringify(s));
}

// Map perf settings to the LlmOptions subset the engine reads at load time.
export function perfToLlmOptions(s: PerfSettings): Partial<LlmOptions> {
  return {
    threads: s.threads,
    useMlock: s.useMlock,
    kvCacheType: s.kvQuant ? "q8_0" : undefined,
  };
}

// --- Which backend a perf setting actually reaches. ------------------------
//
// One runtime lane reads these settings, and only one. `perfToLlmOptions`
// produces `threads`, `useMlock` and `kvCacheType`, and in the engine those
// three are consumed in exactly one place: the `initLlama(...)` call at the
// bottom of `loadModel()` — the llama.rn lane. The `qualcomm_npu` and
// `geniex_llama_cpp` branches above it `return` before ever reaching it: QAIRT
// pins its compute unit in Kotlin, and GenieX's `load()` takes a
// BackendModelRef and nothing else. Neither has a CPU thread count, an mlock
// flag or a KV cache type to change.
//
// So reloading a QAIRT or GenieX session because the user moved "CPU threads"
// costs a full model load and cannot change a single thing about the session
// it rebuilds. The table is what stops that.
export type PerfBackend = "llama_cpp" | "geniex_llama_cpp" | "qualcomm_npu" | "bigmoe";

export type PerfKey = keyof PerfSettings;

const AFFECTED_BACKENDS: Record<PerfKey, readonly PerfBackend[]> = {
  threads: ["llama_cpp"],
  useMlock: ["llama_cpp"],
  kvQuant: ["llama_cpp"],
};

export const PERF_KEYS = Object.keys(AFFECTED_BACKENDS) as PerfKey[];

/** Which settings differ between what is saved and what the user has drafted. */
export function changedPerfKeys(
  saved: PerfSettings,
  draft: PerfSettings,
): PerfKey[] {
  return PERF_KEYS.filter((k) => saved[k] !== draft[k]);
}

/**
 * Does this set of changes require rebuilding the session that is loaded NOW?
 *
 * `loaded` is the engine's answer (`loadedBackendId()`), not the registry's
 * `is_active` row. The distinction is the whole point: null means no session
 * exists, and a change made with no session is simply saved for the next load.
 * Rebuilding nothing is not a reload — it is a first load, and nobody asked
 * for one.
 */
export function perfReloadRequired(
  changed: readonly PerfKey[],
  loaded: PerfBackend | null,
): boolean {
  if (!loaded) return false;
  return changed.some((k) => AFFECTED_BACKENDS[k].includes(loaded));
}
