let mockEngine: object | null = null;
let mockSession: object | null = null;
let mockGpu: object = { device: "Adreno" };
let mockGenieX = { built: false, asked: false, available: false };
jest.mock("../../native/bigmoe", () => ({ bigMoeNative: () => mockEngine }));
jest.mock("../../llm/llm-engine", () => ({ loadedSession: () => mockSession }));
jest.mock("../../compute/device", () => ({ gpuState: async () => mockGpu }));
jest.mock("../../native/npu", () => ({ isNpuBuild: () => mockGenieX.built, npuProbeHasRun: () => mockGenieX.asked,
  npuRuntimeInfo: () => ({ available: mockGenieX.available }), npuUnavailableReason: () => "no driver" }));

import { enginesText, readEngines } from "../engines";

const phone = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
const engine = (probe: object, running: boolean) => ({ probe: async () => probe, status: async () => ({ running }) });
beforeEach(() => { mockEngine = null; mockSession = null; mockGpu = { device: "Adreno" }; mockGenieX = { built: false, asked: false, available: false }; });

it("the app's NPU engine runs in a build without GenieX", async () => {
  mockEngine = engine(phone, true);
  mockSession = { backend: "bigmoe", computeUnit: "npu" };
  expect(enginesText(await readEngines()).split("\n")).toEqual([
    "NPU engine (Bestagon): built in, usable here, running now", "GenieX: not in this app",
    "GPU (llama.cpp): built in, usable here, not running", "CPU (llama.cpp): built in, usable here, not running"]);
});

it("says why, and what is not known", async () => {
  mockEngine = engine({ ...phone, soc: "SM8650" }, false);
  mockGpu = { device: null, why: "no OpenCL" };
  mockGenieX.built = true;
  mockSession = { backend: "llama_cpp", computeUnit: "cpu" };
  const text = enginesText(await readEngines());
  expect(text).toMatch(/NPU engine \(Bestagon\): built in, not usable here, not running \(.*SM8650/);
  expect(text).toContain("GenieX: built in, usable: not known, not running");
  expect(text).toContain("GPU (llama.cpp): built in, not usable here, not running (no OpenCL)");
  expect(text).toContain("CPU (llama.cpp): built in, usable here, running now");
  mockGenieX.asked = true;
  expect(enginesText(await readEngines())).toContain("not usable here, not running (no driver)");
});
