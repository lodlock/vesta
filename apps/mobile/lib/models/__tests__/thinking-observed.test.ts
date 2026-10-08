// The one producer of runtime thinking evidence, and everything it refuses.
//
// An observation is the strongest claim in this area, so each refusal here is
// a claim that would otherwise be made falsely.

import { recordThinkingObservation } from "../thinking-observed";
import { getModelById } from "../model-registry";
import { saveThinkingObservation } from "../../storage/thinking-evidence-store";
import { thinkingScopeKey } from "../thinking-capability";
import type { InstalledModel } from "../types";

jest.mock("../model-registry", () => ({ getModelById: jest.fn() }));
jest.mock("../../storage/thinking-evidence-store", () => ({
  saveThinkingObservation: jest.fn(async () => {}),
}));

const lookup = getModelById as jest.MockedFunction<typeof getModelById>;
const save = saveThinkingObservation as jest.MockedFunction<typeof saveThinkingObservation>;

function model(over: Partial<InstalledModel> = {}): InstalledModel {
  return {
    id: "m1", displayName: "Qwen3 1.7B", hfRepo: "unsloth/Qwen3-1.7B-GGUF",
    hfFile: "Qwen3-1.7B-Q4_K_M.gguf", filePath: "file:///models/Qwen3-1.7B-Q4_K_M.gguf",
    quant: "Q4_K_M", sizeBytes: 1_110_000_000, minRamMb: 3072, chatTemplate: null,
    contextSize: 4096, role: "primary", state: "ready", resumeToken: null,
    sha256: "a".repeat(64), trust: "verified_upstream", backend: "llama_cpp",
    artifact: "gguf", targetSoc: null, runtimeVersion: null, runtimeModelName: null,
    tokenizerPath: null, bundleFiles: [], chipsetOverride: false, thinking: null, thinkingPreference: null,
    isActive: true, createdAt: 1, ...over,
  };
}

const context = {
  modelId: "m1", backend: "llama_cpp", backendLabel: "llama.cpp",
  computeLabel: "CPU", generatedAt: 1_790_000_000_000,
};

beforeEach(() => {
  jest.clearAllMocks();
  lookup.mockResolvedValue(model());
});

// The physical observation this work was built on: Qwen3 1.7B on ordinary
// llama.cpp CPU rendered a distinct Thinking section before its answer.
const QWEN3_1_7B_CPU_TURN =
  "<think>\nThe user asked for an alarm at seven. They said \"7am\", so 07:00.\n</think>\n" +
  '{"tool":"set_alarm","parameters":{"time":"07:00"},"message":"Alarm set for 07:00."}';

it("records the physical Qwen3 1.7B CPU observation, scoped to that exact artifact", async () => {
  const observed = await recordThinkingObservation(QWEN3_1_7B_CPU_TURN, context);
  expect(observed).not.toBeNull();
  expect(observed!.scopeKey).toBe(thinkingScopeKey(model()));
  expect(observed!.marker).toBe("<think>");
  expect(observed!.thinkingChars).toBeGreaterThan(0);
  // The run's own instant, not the clock at write time: the write is
  // asynchronous and may land well after the turn.
  expect(observed!.observedAt).toBe(context.generatedAt);
  expect(observed!.backendLabel).toBe("llama.cpp");
  expect(save).toHaveBeenCalledTimes(1);
});

it("is evidence about ONE installation and carries nothing family-wide", async () => {
  // The scope is this artifact. A second Qwen3 — a different quant, a different
  // backend, a bundle — gets a different scope key and is therefore untouched
  // by this row.
  const observed = (await recordThinkingObservation(QWEN3_1_7B_CPU_TURN, context))!;
  const otherQwen3 = model({
    id: "m2", filePath: "file:///models/Qwen3-1.7B-Q8_0.gguf",
    quant: "Q8_0", sha256: "b".repeat(64), sizeBytes: 1_900_000_000,
  });
  expect(observed.scopeKey).not.toBe(thinkingScopeKey(otherQwen3));
});

it("refuses a turn with no reasoning block", async () => {
  expect(await recordThinkingObservation("Alarm set for 07:00.", context)).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it("refuses the empty block a suppressed template emits", async () => {
  expect(await recordThinkingObservation("<think>\n\n</think>\n\nDone.", context)).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it("refuses a run with no model id — a bare-path caller has no installation", async () => {
  expect(await recordThinkingObservation(QWEN3_1_7B_CPU_TURN, { ...context, modelId: undefined }))
    .toBeNull();
  expect(await recordThinkingObservation(QWEN3_1_7B_CPU_TURN, undefined)).toBeNull();
  expect(lookup).not.toHaveBeenCalled();
});

it("refuses when the row is gone or has no establishable scope", async () => {
  lookup.mockResolvedValue(null);
  expect(await recordThinkingObservation(QWEN3_1_7B_CPU_TURN, context)).toBeNull();
  lookup.mockResolvedValue(model({ filePath: "" }));
  expect(await recordThinkingObservation(QWEN3_1_7B_CPU_TURN, context)).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it("swallows a write failure — a message the user is reading must still persist", async () => {
  save.mockRejectedValue(new Error("database is locked"));
  await expect(recordThinkingObservation(QWEN3_1_7B_CPU_TURN, context)).resolves.toBeNull();
});
