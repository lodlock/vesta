import { scopeKey, type CheckScope } from "../check";
import { whyNoGpu } from "../hardware";
import { hardwareReport, type HardwareFacts } from "../hardware-report";

const adreno = { gpu: "Adreno (TM) 660", driver: "OpenGL ES 3.2 V@0502.0", dotprod: true, i8mm: true };

it.each([
  ["a CPU without i8mm", { ...adreno, i8mm: false }, "SM8350", "i8mm"],
  ["another maker's GPU comes first", { ...adreno, gpu: "Mali-G710", i8mm: false }, "GS201", "Mali-G710"],
  ["a chip llama.rn does not know", adreno, "SM7675", "SM7675"],
  ["a known chip whose driver finds nothing", adreno, "SM8550", "driver"],
  ["nothing known", null, null, "newer Snapdragon 8"],
  ["the chip is not known", adreno, null, "newer Snapdragon 8"],
])("no graphics part: %s", (_name, hardware, soc, word) => {
  expect(whyNoGpu(hardware, soc)).toContain(word);
});

const scope: CheckScope = { phone: "SM8550", system: "A1", app: "1/2", file: "My private model.gguf/5" };
const facts: HardwareFacts = {
  app: "0.4.0.1", llamaBuild: "9", chip: "SM8550", memoryMb: 11500.4, android: "15 (API 35)", hardware: adreno,
  gpu: { device: "GPUOpenCL" },
  last: { backendLabel: "llama.cpp", computeLabel: "GPU", artifactLabel: "GGUF Q4_0", promptTokens: 812,
    prefillTokensPerSecond: 101.26, generatedTokens: 64, decodeTokensPerSecond: 9 },
  models: [{ format: "Q4_0", unfinished: "gpu_layers:12", scope,
    checks: {
      gpu: { verdict: "passed", agreed: 39, places: 40, scope: scopeKey(scope), at: 1 },
      "gpu_layers:8": { verdict: "failed", agreed: 3, places: 40, scope: "old", at: 1 },
    } }],
};

it("holds the phone, the last answer and every check in one block", () => {
  expect(hardwareReport(facts).split("\n")).toEqual([
    "LODNARB hardware report", "App: 0.4.0.1", "llama.cpp build: 9", "Chip: SM8550", "CPU: dotprod yes, i8mm yes",
    "GPU: Adreno (TM) 660", "GPU driver: OpenGL ES 3.2 V@0502.0", "Android: 15 (API 35)", "Memory: 11500 MB",
    "Graphics part (llama.cpp): GPUOpenCL",
    "Last answer: llama.cpp, GPU, GGUF Q4_0", "Reading (speed, tokens): 101.3 tokens/s, 812", "Writing (speed, tokens): 9.0 tokens/s, 64",
    "Checks against the CPU:",
    "- GPU only, Q4_0: passed, 39 of 40 words the same",
    "- 8 layers on the GPU, the rest on the CPU, Q4_0: failed, 3 of 40 words the same (made with another version of the app, Android or the file)",
    "- 12 layers on the GPU, the rest on the CPU, Q4_0: the app ended while it was starting",
  ]);
  expect(hardwareReport(facts)).not.toContain("private");
});

it("says what is not known", () => {
  const text = hardwareReport({ app: null, llamaBuild: null, chip: null, memoryMb: null, android: null, hardware: null,
    gpu: { device: null, why: "No i8mm." }, last: null, models: [] });
  expect(text).toContain("GPU driver: not known");
  expect(text).toContain("CPU: dotprod not known, i8mm not known");
  expect(text).toContain("Graphics part (llama.cpp): No i8mm.");
  expect(text).toContain("Last answer: none");
  expect(text).toContain("Checks against the CPU: none");
});
