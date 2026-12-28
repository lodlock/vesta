import { agreement, CHECK_NEEDED, CHECK_PLACES, CHECK_PROMPTS, parseChecks } from "../check";
import { gpuLayersOf, isLlamaCompute, llamaCompute, weightsIn } from "../llama-compute";
import { automaticMode, bigMoeOffers, bundleOffers, COMPUTE_MODES, llamaOffers, resolveMode, type ModeOffer } from "../modes";

const file = { layers: 36, fileType: 2, expert: false };
const can = (list: ModeOffer[]) => list.filter((o) => o.reason === null).map((o) => o.mode);
const probe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
const gpu = { device: "GPUOpenCL" };

it("every engine lists all six, and gives a reason for what it cannot do", () => {
  const lists = [llamaOffers(gpu, file), llamaOffers({ device: null }, null), bigMoeOffers(probe, null), bigMoeOffers(null, null), bundleOffers()];
  for (const list of lists) {
    expect(list.map((o) => o.mode)).toEqual([...COMPUTE_MODES]);
    for (const o of list) expect(o.reason === null || o.reason.length > 10).toBe(true);
  }
  expect(lists.map(can)).toEqual([["gpu_cpu", "gpu", "cpu"], ["cpu"], ["npu_cpu", "npu", "cpu"], [], ["npu"]]);
  expect(can(bigMoeOffers(probe, { layers: 32, sizeBytes: 2e9 }))).toEqual(["npu_cpu", "npu", "cpu"]);
});

it("the GPU is offered for every quantization, with a warning where it lacks code", () => {
  const ok = (fileType: number | null, expert = false) => {
    const offer = llamaOffers(gpu, { layers: 36, fileType, expert }).find((o) => o.mode === "gpu")!;
    expect(offer.reason).toBeNull();
    return !offer.warning;
  };
  expect([1, 2, 3, 7, 14, 15, 18].every((f) => ok(f))).toBe(true);
  expect([0, 10, 16, 17, 30, null].some((f) => ok(f))).toBe(false);
  expect([ok(2, true), ok(7, true), ok(15, true)]).toEqual([true, true, false]);
  expect(can(llamaOffers(gpu, { ...file, layers: null }))).toEqual(["gpu", "cpu"]);
});

it("the own choice comes first, then a possible default, then Automatic", () => {
  const list = llamaOffers(gpu, { ...file, fileType: 17 });
  expect(resolveMode("gpu", "cpu", list, "llama_cpp")).toEqual({ mode: "gpu", from: "model", skipped: null });
  expect(resolveMode(null, "gpu", list, "llama_cpp")).toMatchObject({ mode: "cpu", from: "automatic", skipped: { mode: "gpu" } });
  expect(resolveMode(null, "gpu", llamaOffers(gpu, file), "llama_cpp")).toMatchObject({ mode: "gpu", from: "default" });
  // BigMoE without an NPU: the CPU alone is never picked for the user.
  expect(automaticMode(bigMoeOffers({ ...probe, npuFile: false }, null), "bigmoe")).toBeNull();
});

it("reads the saved forms and nothing else", () => {
  expect(["cpu", "gpu", "gpu_layers:1", "gpu_layers:120"].every(isLlamaCompute)).toBe(true);
  expect(["", "npu", "gpu_layers:0", "gpu_layers:", "gpu_layers:x"].some(isLlamaCompute)).toBe(false);
  expect(gpuLayersOf(llamaCompute("gpu_cpu", { ...file, layers: 35 })!)).toBe(17);
  expect(llamaCompute("npu", file)).toBeNull();
  for (const bad of [null, "", "x", "[]", "null"]) expect(parseChecks(bad)).toEqual({});
});

it("the check asks at 40 places of one text, the first after a block of words", () => {
  expect(CHECK_PROMPTS).toHaveLength(CHECK_PLACES);
  expect(new Set(CHECK_PROMPTS).size).toBe(CHECK_PLACES);
  expect(CHECK_PROMPTS[0].split(" ")).toHaveLength(60);
  expect(CHECK_PROMPTS.every((p, i) => i === 0 || p.startsWith(`${CHECK_PROMPTS[i - 1]} `))).toBe(true);
  expect(agreement(["a", "b", "c"], ["a", "x", "c"])).toBe(2);
  expect(CHECK_NEEDED).toBeLessThan(CHECK_PLACES);
});

it("sums the weights by where llama.cpp put them", () => {
  expect(weightsIn(["a: OpenCL model buffer size =  10.50 MiB\n", "b: CPU_Mapped model buffer size = 2 MiB", "OpenCL KV buffer size = 9 MiB"]))
    .toEqual({ gpuMib: 10.5, cpuMib: 2 });
  expect(weightsIn(["nothing"])).toBeNull();
});
