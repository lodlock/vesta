// Free memory before the BigMoE engine starts. The engine sizes its cache of experts once, from
// the memory that is free at that moment, so what the app still holds then costs speed until the
// next load.

/** Rounded down, so that a figure never reads as more than there is. */
export const gigabytes = (bytes: number) => (Math.floor(bytes / 1e8) / 10).toFixed(1);

/**
 * With less than this free, LODNARB says that the cache is small. A model that is smaller needs
 * only its own size. The value is a choice, not a limit of the engine: on the phone about 1.7 GB
 * free led to a cache of about 1.5 GB, against about 5 GB with the other model gone.
 */
export const WANTED_FREE_BYTES = 4e9;

const POLL_MS = 250;
/** Less growth than this between two readings is the ordinary ups and downs of a phone. */
const GROWTH_BYTES = 50e6;
/** So many readings in a row without growth: nothing more is coming. */
const STEADY_READINGS = 4;
export const SETTLE_LIMIT_MS = 10_000;

export function wantedBytes(modelBytes: number | null): number {
  return modelBytes ? Math.min(WANTED_FREE_BYTES, modelBytes) : WANTED_FREE_BYTES;
}

/**
 * The free memory once it has stopped growing. Android gives memory back a little after a release
 * has returned, and all of it counts, not only a sufficient part. Null: not readable.
 */
export async function settledFreeBytes(ports: {
  free: () => Promise<number | null>;
  delay: (ms: number) => Promise<void>;
}): Promise<number | null> {
  let free = await ports.free();
  let steady = 1;
  for (let waited = 0; free !== null && waited < SETTLE_LIMIT_MS; waited += POLL_MS) {
    if (steady >= STEADY_READINGS) return free;
    await ports.delay(POLL_MS);
    const now = await ports.free();
    if (now === null) return free;
    steady = now > free + GROWTH_BYTES ? 1 : steady + 1;
    // The last reading counts, not the highest: memory can also be taken again.
    free = now;
  }
  return free;
}
