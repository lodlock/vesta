import { currentCompute, loadDenseShape, noteNpuWeights, saveDenseShape } from "../settings";
import { forgetFits, loadFits, noteSpeed, noteStart } from "../fits";

const mockConfig: Record<string, string> = {};
let mockContext: number | null = null;
let mockSystem = "s1";
jest.mock("../../storage/database", () => ({
  getConfig: async (key: string) => mockConfig[key] ?? null,
  setConfig: async (key: string, value: string) => { mockConfig[key] = value; },
}));
jest.mock("../../context/store", () => ({ loadContextChoice: async () => mockContext }));
jest.mock("../../compute/device", () => ({ checkScope: async () => ({ phone: "p", system: mockSystem, app: "a", file: "" }) }));
jest.mock("../../models/model-registry", () => ({ getModelById: async () => null }));

const probe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
const large = { layers: 40, sizeBytes: 6.9e9, architecture: "llama", width: 5120, fileType: 15, sizes: null };
beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockContext = null;
  mockSystem = "s1";
});

it("Automatic begins with what worked, until something changes or the user forgets it", async () => {
  await saveDenseShape("m", large);
  const now = async () => (await currentCompute("m", probe)).compute;
  expect(await now()).toBe("npu_layers:16");
  await noteStart("m", "npu_layers:12");
  expect(await now()).toBe("npu_layers:12");
  mockContext = 8192;
  expect(await now()).toBe("npu_layers:16");
  mockContext = null;
  mockSystem = "s2";
  expect(await now()).toBe("npu_layers:16");
  mockSystem = "s1";
  await forgetFits("m");
  expect(await now()).toBe("npu_layers:16");
});

it("keeps the figures of each way, also when two come at once", async () => {
  await Promise.all([noteSpeed("m", "npu_layers:12", { loadMs: 9000, contextSize: 4096 }), noteSpeed("m", "npu_layers:12", { write: 5.5 }),
    noteSpeed("m", "cpu_only", { write: 3 })]);
  const { ways } = await loadFits("m");
  expect(ways["npu_layers:12"]).toMatchObject({ loadMs: 9000, write: 5.5, contextSize: 4096 });
  expect(ways.cpu_only).toMatchObject({ write: 3 });
  mockConfig["bigmoe_fits:m"] = "{";
  expect(await loadFits("m")).toEqual({ ways: {} });
});

it("learns what the layers take on the NPU, and ignores a figure that cannot be theirs", async () => {
  await saveDenseShape("m", { ...large, sizes: { layers: Array(40).fill(1e8), output: 2e8 } });
  const factor = async () => (await loadDenseShape("m"))!.sizes!.factor;
  await noteNpuWeights("m", "npu_layers:9", 1.12e9);
  expect(await factor()).toBeCloseTo(1.12);
  await noteNpuWeights("m", "npu_layers:9", 5e9);
  expect(await factor()).toBeCloseTo(1.12);
});
