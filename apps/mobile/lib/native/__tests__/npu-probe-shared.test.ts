// Two callers at start-up: the second must wait for the running probe (#147). It used to be told
// "did not start", and a conversation on an NPU model then said "No model loaded".

const mockNpu = { probe: jest.fn(), deviceChipset: jest.fn() };
jest.mock("react-native", () => ({
  Platform: { OS: "android" },
  NativeModules: { LodnarbNpuModule: mockNpu },
  NativeEventEmitter: jest.fn(),
}));

// Required, not imported: the module reads `NativeModules` once, at load.
const { npuProbeHasRun, probeNpuRuntime, resetNpuProbeForTests } =
  require("../npu") as typeof import("../npu");

beforeEach(() => {
  resetNpuProbeForTests();
  mockNpu.probe.mockReset();
});

it("a caller during the probe gets its answer, from one native probe", async () => {
  let finish!: (value: unknown) => void;
  mockNpu.probe.mockReturnValue(new Promise((r) => { finish = r; }));
  const first = probeNpuRuntime();
  const second = probeNpuRuntime();
  expect(npuProbeHasRun()).toBe(false);
  finish({ available: true, version: "1" });
  expect(await first).toMatchObject({ available: true });
  expect(await second).toMatchObject({ available: true });
  expect(await probeNpuRuntime()).toMatchObject({ available: true });
  expect(mockNpu.probe).toHaveBeenCalledTimes(1);
});

it("a failed probe is also shared and not repeated", async () => {
  mockNpu.probe.mockRejectedValue(new Error("no"));
  expect(await Promise.all([probeNpuRuntime(), probeNpuRuntime()])).toEqual([null, null]);
  expect(npuProbeHasRun()).toBe(true);
  expect(await probeNpuRuntime()).toBeNull();
  expect(mockNpu.probe).toHaveBeenCalledTimes(1);
});
