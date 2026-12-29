import { engineTuning, fastFailure, fittedCacheMib, threadCount, type TuningInput } from "../tuning";

const cores = (...groups: [number, number][]) => groups.flatMap(([n, mhz]) => Array<number>(n).fill(mhz * 1000));
const GIB = 1024 ** 3;

it.each([
  ["2 + 6 fast cores", cores([6, 3630], [2, 4610]), 4],
  ["1 + 3 fast, 4 slow", cores([4, 1800], [3, 2420], [1, 2840]), 4],
  ["1 + 3 fast, 4 nearly as fast", cores([4, 2200], [3, 2810], [1, 2910]), 4],
  ["2 fast, 6 slow", cores([6, 2000], [2, 2800]), 2],
  ["4 equal cores", cores([4, 2000]), 3],
  ["one core", cores([1, 2000]), 1],
  ["one not readable", [0, ...cores([7, 2000])], 4],
  ["none", [], 4],
  ["not asked", undefined, 4],
])("threads: %s", (_name, khz, threads) => {
  expect(threadCount(khz)).toBe(threads);
});

describe("cache and batch", () => {
  const input: TuningInput = { coreKhz: null, freeBytes: 12 * GIB, modelBytes: 20e9, contextSize: 4096, contextExtraBytes: 0, compute: "npu_reads", dense: false };
  const values = (over: Partial<TuningInput>) => {
    const { fast, cacheMib, microBatch } = engineTuning({ ...input, ...over });
    return [fast, cacheMib, microBatch];
  };

  it("follows the free memory up to the cache that was tried on the phone", () => {
    expect(values({})).toEqual([true, 2500, 2048]);
    expect(values({ freeBytes: 5.5 * GIB })).toEqual([true, 2500, 2048]);
    expect(values({ freeBytes: 3.5 * GIB })).toEqual([true, 3584 - 1536, 512]);
    expect(values({ freeBytes: 2.5 * GIB })).toEqual([false, 1500, 512]);
    expect(values({ freeBytes: null })).toEqual([true, 2500, 512]);
  });

  it("leaves the memory of a larger context to the context", () => {
    expect(values({ freeBytes: 4.5 * GIB, contextSize: 16_384, contextExtraBytes: GIB })).toEqual([true, 3584 - 1536, 512]);
    expect(values({ freeBytes: 4 * GIB, contextSize: 65_536, contextExtraBytes: 3 * GIB })).toEqual([false, 1500, 512]);
  });

  it("never leaves the cache to the engine, gives one it refuses, or one larger than the model", () => {
    for (let gib = 0; gib < 24; gib += 0.1) {
      const { cacheMib, fast } = engineTuning({ ...input, freeBytes: gib * GIB });
      expect(cacheMib >= 1500 && cacheMib <= 2500).toBe(true);
      expect(fast).toBe(gib * 1024 - 1536 >= 1500);
      if (fast) expect(cacheMib <= gib * 1024 - 1536).toBe(true);
    }
    expect(values({ modelBytes: 2 * GIB })[1]).toBe(2048);
    expect(values({ modelBytes: null })[1]).toBe(2500);
  });

  it("the wide batch needs a context as large, and the NPU", () => {
    expect(values({ contextSize: 2048 })[2]).toBe(2048);
    expect(values({ contextSize: 2047 })[2]).toBe(512);
    expect(values({ contextSize: 256 })[2]).toBe(256);
    expect(values({ compute: "cpu_only" })).toEqual([true, 2500, 512]);
  });

  it("an ordinary model has no experts to stream", () => {
    expect(values({ dense: true, compute: "npu_only" })).toEqual([false, 1500, 512]);
  });
});

it.each([
  ["", 9, [], "memory"],
  ["failed to allocate buffer", null, [], "memory"],
  ["std::bad_alloc", null, [], "memory"],
  ["expert stream source init failed", null, ["slot alloc 9000 failed"], "memory"],
  ["expert stream source init failed", null, ["pinned needs reclaim-exempt memory, which this phone lacks"], "options"],
  ["not a MoE this engine streams: x", null, [], "options"],
  ["", 6, [], "options"],
  ["", 6, ["dense buffer alloc 12 failed"], "memory"],
  ["", 11, [], null],
  ["unknown architecture", null, ["slot alloc 9000 failed"], null],
])("a failed load: %j, signal %s, log %j is %s", (message, signal, log, reason) => {
  expect(fastFailure({ message, signal, log })).toBe(reason);
});

it("reads the cache the engine settled on", () => {
  expect(fittedCacheMib(["x", "cache fit: 1 MiB of the cache would not fit in what is free now; cache 7000 -> 5200 MiB", "y"])).toBe(5200);
  expect(fittedCacheMib(["cache auto"])).toBeNull();
});
