// The engine's options for speed, worked out for the phone at hand and never fixed to one phone.
// The fast options themselves are in BigMoeTuning (BigMoeEngineProcess.kt).
//
// Measured on one phone (SM8850, Qwen3.6-35B-A3B): reading 61 -> 130 to 190 tokens/s, writing about
// 4 -> about 6. With 8 threads writing fell to 0.8.

import { limit } from "../limits";
import { t } from "../strings";
import type { BigMoeCompute } from "./compute";

/** The engine's own default. More were not faster in the measurement (4 and 5 were alike). */
export const MAX_THREADS = 4;
/** A core counts as fast from this part of the fastest core's clock. */
const FAST_CORE = 0.77;

/**
 * As many threads as there are fast cores, at most {@link MAX_THREADS} and never every core: the
 * slowest thread holds up all others, and the app needs a core as well. The user's own number wins.
 */
export function threadCount(coreKhz: readonly number[] | null | undefined): number {
  if (limit("npuThreads") > 0) return limit("npuThreads");
  if (!coreKhz?.length || coreKhz.some((khz) => !(khz > 0))) return MAX_THREADS;
  const top = Math.max(...coreKhz);
  const fast = coreKhz.filter((khz) => khz >= top * FAST_CORE).length;
  return Math.max(1, Math.min(fast, MAX_THREADS, coreKhz.length - 1));
}

const MIB = 1024 * 1024;
/** What stays for Android and the app. */
const RESERVE_MIB = 1536;
/** With less the engine reads the same experts again and again, and refuses the figure. */
const MIN_CACHE_MIB = 1500;
export const WIDE_BATCH = 2048;
/** Without a limit the work buffer of an ordinary model grows tenfold and can push it off the NPU. */
export const NARROW_BATCH = 512;
/** Work buffers of the wide batch: 0.8 GB in the engine's own measurement. */
const WIDE_BATCH_MIB = 820;

export interface EngineTuning {
  /** Streams the experts, pins the other weights and reads ahead. Only for expert models. */
  fast: boolean;
  threads: number;
  /** Always a figure. The engine's own "auto" takes the cache before the NPU's work buffers and leaves too little. */
  cacheMib: number;
  microBatch: number;
}

export interface TuningInput {
  coreKhz: readonly number[] | null | undefined;
  /** What Android can give a new process right before the start, or null. */
  freeBytes: number | null;
  modelBytes: number | null;
  contextSize: number;
  /** Memory of the context beyond the smallest one, with which the reserve was measured. */
  contextExtraBytes: number;
  compute: BigMoeCompute;
  /** An ordinary model: it has no experts to stream. */
  dense: boolean;
}

/** The engine refuses a cache below its smallest one, so a lower limit cannot be kept to. */
const cacheWithin = (mib: number) => Math.max(MIN_CACHE_MIB, Math.min(limit("npuCacheMib"), mib));

/** The most the cache may take: the user's limit for it, and for the whole model. */
const cacheLimit = () => cacheWithin(limit("modelMemoryMib") || Infinity);

/** Without the fast options, for ordinary models and for too little memory: the smallest cache. */
export function carefulTuning(input: Pick<TuningInput, "coreKhz" | "contextSize">): EngineTuning {
  return { fast: false, threads: threadCount(input.coreKhz), cacheMib: MIN_CACHE_MIB, microBatch: Math.min(NARROW_BATCH, input.contextSize) };
}

/**
 * The fast options as far as this phone's memory carries them. The cache is a limit: the engine fits
 * it to what is free again once the model is open, after its other weights and buffers.
 */
export function engineTuning(input: TuningInput): EngineTuning {
  const careful = carefulTuning(input);
  if (input.dense) return careful;
  const whole = input.modelBytes === null ? Infinity : Math.max(MIN_CACHE_MIB, Math.ceil(input.modelBytes / MIB));
  if (input.freeBytes === null) return { ...careful, fast: true, cacheMib: Math.min(cacheLimit(), whole) };
  const room = Math.floor((input.freeBytes - input.contextExtraBytes) / MIB) - RESERVE_MIB;
  if (room < MIN_CACHE_MIB) return careful;
  // The CPU gains nothing from the wide batch, and a batch wider than the context is refused. It
  // must also leave twice the smallest cache, or writing pays for faster reading.
  const wide = input.compute === "npu_reads" && input.contextSize >= WIDE_BATCH &&
    room - WIDE_BATCH_MIB >= 2 * MIN_CACHE_MIB;
  return {
    ...careful, fast: true, microBatch: wide ? WIDE_BATCH : careful.microBatch,
    cacheMib: Math.min(cacheLimit(), room - (wide ? WIDE_BATCH_MIB : 0), whole),
  };
}

/** Why the fast options failed: too little memory, or they do not work with this model or phone. */
export type FastFailure = "memory" | "options";

const NO_MEMORY = /out of memory|not enough memory|memory refused|(cannot|failed to|unable to|could not) (allocate|reserve)|(alloc|reserve|allocation)( \d+)? failed|bad_alloc|ENOMEM/i;
/** Failures of the fast options. The first says no reason; the engine's log may have it. */
const OPTIONS = /expert stream source init failed|not a MoE this engine streams|no MoE expert tensors|expert-ready hook|moe-stream|dense-weights|failed to create context/i;

/**
 * Whether a failed load may work with the careful options, and what to call the reason. Null: the
 * failure has nothing to do with them.
 */
export function fastFailure(failure: { signal: number | null; message: string; log: readonly string[] }): FastFailure | null {
  // 9: Android ended it, which it does to free memory.
  if (failure.signal === 9 || NO_MEMORY.test(failure.message)) return "memory";
  // 6: the engine gave up by itself, for example on a failed allocation.
  if (failure.signal !== 6 && !OPTIONS.test(failure.message)) return null;
  return failure.log.some((line) => NO_MEMORY.test(line)) ? "memory" : "options";
}

/** The engine makes the cache smaller when less is free than it was given. Null: it did not. */
export function fittedCacheMib(log: readonly string[]): number | null {
  for (const line of [...log].reverse()) {
    const m = /cache fit:.*cache \d+ -> (\d+) MiB/.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

/** One line for Diagnostics and bug reports. */
export function describeTuning(tuning: EngineTuning, fittedMib: number | null, fellBack: FastFailure | null): string {
  const cache = `${tuning.cacheMib} MiB`;
  return t("bigmoe.tuning.line", {
    kind: t(fellBack ? `bigmoe.tuning.fellBack.${fellBack}` : tuning.fast ? "bigmoe.tuning.fast" : "bigmoe.tuning.careful"),
    threads: tuning.threads, batch: tuning.microBatch,
    cache: fittedMib === null ? cache : t("bigmoe.tuning.fitted", { cache, fitted: fittedMib }),
  });
}
