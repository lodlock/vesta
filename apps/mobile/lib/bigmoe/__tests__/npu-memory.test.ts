import { computeOffers, type DenseShape } from "../compute";
import { npuBytes, npuTight, npuTooLarge } from "../npu-memory";
import { bigMoeOffers, resolveMode, withFreeMemory } from "../../compute/modes";

const probe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
const phone = { totalBytes: 15.5e9, freeBytes: 7e9 };
/** The case of #167. */
const qwen = { modelBytes: 21.2e9, layers: null, contextBytes: 0.2e9, ...phone };
const middle = { modelBytes: 6.9e9, layers: 40, contextBytes: 0.5e9, ...phone };

it("counts the layers on the NPU with their part of the chat, and nothing where the CPU holds the model", () => {
  expect(npuBytes("npu_only", middle)).toBeCloseTo(7.7e9);
  expect(npuBytes("npu_layers:20", middle)).toBeCloseTo(4e9);
  // Without the number of layers, the whole model is assumed.
  expect(npuBytes("npu_layers:20", qwen)).toBeCloseTo(21.7e9);
  expect([npuBytes("npu_reads", qwen), npuBytes("cpu_only", qwen)]).toEqual([null, null]);
});

it("refuses what the phone cannot hold and only warns about what is not free now", () => {
  expect(npuTooLarge("npu_only", qwen)).toMatch(/21\.7 GB.*15\.5 GB.*11\.6 GB/);
  expect(npuTooLarge("npu_only", middle)).toBeNull();
  expect(npuTight("npu_only", middle)).toMatch(/7\.7 GB.*7\.0 GB/);
  expect(npuTight("npu_only", { ...middle, freeBytes: 9.3e9 })).toBeNull();
  // Not known is not refused here: the load and the guard have the last word.
  expect(npuTooLarge("npu_only", { ...qwen, totalBytes: null })).toBeNull();
});

it("is grey in the list, also as the default for all models, and leaves the other modes alone", () => {
  const offers = bigMoeOffers(probe, null, qwen);
  expect(offers.find((o) => o.mode === "npu")!.reason).toContain("21.7 GB");
  expect(offers.find((o) => o.mode === "npu_cpu")!.reason).toBeNull();
  const dense: DenseShape = { layers: 40, sizeBytes: 14e9 };
  const large = bigMoeOffers(probe, dense, { ...middle, modelBytes: 14e9 });
  expect(resolveMode(null, "npu", large, "bigmoe").mode).toBe("npu_cpu");
  expect(computeOffers(probe, null).find((o) => o.compute === "npu_only")!.reason).toBeNull();
});

it("adds the figures of the free memory to the warnings, not to a mode that is refused", () => {
  const npu = (list: ReturnType<typeof bigMoeOffers>) => list.find((o) => o.mode === "npu")!;
  expect(npu(withFreeMemory(bigMoeOffers(probe, { layers: 40, sizeBytes: 6.9e9 }, middle), middle)).warning).toContain("closes other apps");
  expect(npu(withFreeMemory(bigMoeOffers(probe, null, qwen), qwen)).warning).toBeUndefined();
});
