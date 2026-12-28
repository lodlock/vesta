import { automaticContext, contextIsFixed, contextMemory, contextSteps, contextWarnings, largerContext, parseContext } from "../size";
import { contextLabel, noteContextChoice } from "../wanted";
import type { GgufShape } from "../../models/gguf-header";

const MIB = 1024 * 1024;
/** Qwen3.6 35B-A3B: 40 layers, of which 10 keep the chat and 30 only a state. */
const qwen: GgufShape = {
  architecture: "qwen35moe", blockCount: 40, headCount: 16, headCountKv: 2, embeddingLength: 2048,
  keyLength: 256, valueLength: 256, expertCount: 256, contextLength: 262_144,
  recurrent: { layers: 30, bytesPerLayer: 2_195_456 },
};
const small: GgufShape = { ...qwen, architecture: "llama", blockCount: 30, expertCount: 0, recurrent: undefined, contextLength: 8192 };

it("counts the memory of the chat only for the layers that keep it", () => {
  for (const [tokens, mib] of [[4096, 80], [16_384, 320], [32_768, 640]]) {
    const memory = contextMemory(qwen, tokens)!;
    expect(memory.chat / MIB).toBe(mib);
    expect(memory.state / MIB).toBeCloseTo(62.8, 1);
  }
  expect(contextMemory(null, 4096)).toBeNull();
});

it("automatic gives BigMoE 16,384 where memory allows, and less where it does not", () => {
  const at = (freeBytes: number | null, more = {}) =>
    automaticContext({ backend: "bigmoe", shape: qwen, freeBytes, modelBytes: 20e9, ...more });
  expect(at(7e9)).toBe(16_384);
  expect(at(2.6e9)).toBe(8192);
  expect(at(1.7e9)).toBe(4096);
  expect(at(null)).toBe(4096);
});

it("a model that is loaded whole leaves only what is free beside it", () => {
  const at = (freeBytes: number) => automaticContext({ backend: "llama_cpp", shape: small, freeBytes, modelBytes: 2e9 });
  expect(at(8e9)).toBe(8192); // made for no more
  expect(at(3.7e9)).toBe(4096);
});

it("GenieX stays at the smallest size, and a Qualcomm bundle has no choice", () => {
  expect(automaticContext({ backend: "geniex_llama_cpp", shape: qwen, freeBytes: 12e9, modelBytes: 1e9 })).toBe(4096);
  expect(contextIsFixed("qualcomm_npu")).toBe(true);
});

it("offers no size the model was not made for", () => {
  expect(contextSteps(small)).toEqual([4096, 8192]);
  expect(contextSteps({ ...small, contextLength: 2048 })).toEqual([2048]);
  expect(largerContext(small, 4096)).toBe(8192);
  expect(largerContext(small, 8192)).toBeNull();
});

it("warns about a size of the user's own, and takes it", () => {
  expect(contextWarnings(small, 12_345, 12e9)).toEqual(["made"]);
  expect(contextWarnings(small, 131_072, 2e9)).toEqual(["made", "memory"]);
  expect(contextWarnings(qwen, 1000, 12e9)).toEqual(["small"]);
  expect(contextWarnings(null, 65_536, null)).toEqual([]);
  expect(parseContext("12345")).toBe(12_345);
});

it("reads only sensible stored values", () => {
  expect(parseContext("16384")).toBe(16_384);
  for (const raw of [null, "", "12", "abc", "100", "999999999"]) expect(parseContext(raw)).toBeNull();
});

it("a session is compared by the choice, and the old 4,096 of a row is none", () => {
  const model = { id: "m", backend: "bigmoe" as const, contextSize: 4096 };
  expect(contextLabel(model)).toBe("automatic");
  noteContextChoice("m", 32_768);
  expect(contextLabel(model)).toBe("32768");
  noteContextChoice("m", null);
  expect(contextLabel(model)).toBe("automatic");
  expect(contextLabel({ id: "q", backend: "qualcomm_npu", contextSize: 4096 })).toBe("4096");
});
