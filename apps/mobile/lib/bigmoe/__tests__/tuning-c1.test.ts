// Regression test for Brief 061 C1: when freeBytes is null, cacheMib must still
// be capped by modelBytes (never emit --cache-mb 10000000).

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, val: string) => {
    mockConfig[key] = val;
  }),
}));

import { loadLimits } from "../../limits";
import { engineTuning } from "../tuning";

describe("Brief 061 C1: cache limit capped by model size when freeBytes is null", () => {
  it("caps cacheMib by modelBytes even when freeBytes is unknown and npuCacheMib is at max", async () => {
    mockConfig.limits = JSON.stringify({ npuCacheMib: 10_000_000 });
    await loadLimits();

    const tuning = engineTuning({
      coreKhz: [3_000_000],
      freeBytes: null,
      modelBytes: 1800 * 1024 * 1024,
      contextSize: 4096,
      contextExtraBytes: 0,
      compute: "npu_reads",
      dense: false,
    });

    expect(tuning.fast).toBe(true);
    expect(tuning.cacheMib).toBeLessThanOrEqual(1800);
    expect(tuning.cacheMib).toBe(1800);
  });
});
