import { mayStartByItself, tooLargeForMemory } from "../memory-fit";
import { CATALOG } from "../catalog";
import type { InstalledModel } from "../types";

const PHONE = 15_300; // MB, what a phone with 16 GB reports
const row = (over: Partial<InstalledModel>) => ({
  backend: "llama_cpp", artifact: "gguf", filePath: "/m/a.gguf", sizeBytes: 21.2e9, ...over,
}) as InstalledModel;
const part = (i: number, sizeBytes = 7e9) => row({ filePath: `/m/big-0000${i}-of-00003.gguf`, sizeBytes });

it("keeps a 21 GB model off the engines that hold it in memory, and only those", () => {
  expect(tooLargeForMemory(row({}), [], PHONE)).toBe(true);
  expect(tooLargeForMemory(row({ backend: "geniex_llama_cpp" }), [], PHONE)).toBe(true);
  expect(tooLargeForMemory(row({ backend: "bigmoe" }), [], PHONE)).toBe(false);
  expect(mayStartByItself(row({ sizeBytes: 5e9 }), [], PHONE)).toBe(true);
});

it("has no opinion when the phone's memory is not known", () => {
  expect(mayStartByItself(row({}), [], null)).toBe(true);
});

it("counts all parts of a split model, and starts only a complete one from its first part", () => {
  const all = [part(1), part(2), part(3)];
  expect(tooLargeForMemory(all[0], all, PHONE)).toBe(true);
  const small = [part(1, 1e9), part(2, 1e9), part(3, 1e9)];
  expect(mayStartByItself(small[0], small, PHONE)).toBe(true);
  expect(mayStartByItself(small[1], small, PHONE)).toBe(false);
  expect(mayStartByItself(small[0], small.slice(0, 2), PHONE)).toBe(false);
});

it("lets every catalog model start on a phone with the memory the catalog asks for", () => {
  for (const m of CATALOG) {
    expect([m.id, tooLargeForMemory(row({ sizeBytes: m.sizeBytesApprox }), [], m.minRamMb * 1.02)]).toEqual([m.id, false]);
  }
});
