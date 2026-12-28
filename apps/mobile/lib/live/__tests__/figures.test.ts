// What the overlay says: only what was measured, and "not available" for the rest.

import { csvLines, LINES, line, sampleOf, shortLine, type EngineTokens, type Raw } from "../figures";
import { DEFAULTS, parseSettings, SUGGESTED_LIMITS } from "../store";

jest.mock("../../storage/database", () => ({ getConfig: async () => null, setConfig: async () => undefined }));

const phone = {
  heat: "light", headroom: 0.5, batteryC: 36.5, batteryPercent: 80, batteryMa: -900, freeMemoryMb: 4096, appMemoryMb: 600,
  appCpuMs: 1000, cores: 8, gpuPct: null, freeStorageMb: 50_000,
};
const raw = (change: Partial<Raw> = {}): Raw => ({
  at: 100_000, phone, loading: false, progress: null, promptTokens: null, activity: null, run: null, tokens: null, processor: null, batterySince: null,
  session: { model: "Qwen3 4B", modelId: "a", engine: "BigMoE engine", processor: "CPU", backend: "bigmoe", bigMoe: true, contextSize: 4096, loadedAt: 50_000 },
  ...change,
});
const progress = (tokens: number, change: Partial<NonNullable<Raw["progress"]>> = {}): Raw["progress"] => ({
  sequence: 1, phase: "streaming", since: 92_000, startedAt: 90_000, tokens, thinking: false, purpose: "foreground", ...change,
});
const tokens = (change: Partial<EngineTokens> = {}): EngineTokens => ({
  wallMs: 0, cpuMs: 0, readMib: 0, memoryMib: 6000, cacheMib: 2048, cacheHitPct: 75, ...change,
});
const words = (s: ReturnType<typeof sampleOf>) => LINES.map((id) => line(id, s, SUGGESTED_LIMITS).text).join("\n");

it("invents nothing when nothing is known", () => {
  const s = sampleOf(raw({ phone: null, session: null }), []);
  const { at, phase, ...rest } = s;
  expect([at, phase]).toEqual([100_000, "none"]);
  expect(Object.values(rest).every((v) => v === null)).toBe(true);
  expect(words(s)).not.toMatch(/\d/);
  expect(csvLines([s])[1].replace(/^[^,]+/, "").replace('"none"', "")).toMatch(/^,+$/);
});

it("measures writing over the last looks, of the same answer only", () => {
  const before = [raw({ at: 90_000, progress: progress(1) }), raw({ at: 96_000, progress: progress(10) }), raw({ at: 99_000, progress: progress(28) })];
  const s = sampleOf(raw({ progress: progress(34), promptTokens: 1000 }), before);
  expect(s).toMatchObject({ phase: "writing", writePerSecond: 6, firstTokenMs: 2000, contextUsed: 1034 });
  expect(line("context", s, SUGGESTED_LIMITS).text).toBe("Context: 1034 of 4096 used, 3062 left");
  expect(sampleOf(raw({ progress: progress(34, { sequence: 2 }) }), before)).toMatchObject({ writePerSecond: null, contextUsed: null });
});

it("measures reading while the prompt is read", () => {
  const reading = (at: number, done: number) => raw({
    at, progress: progress(0, { phase: "lane-dispatch" }), promptTokens: 900, activity: { phase: "reading", promptTokens: { done, total: 900 } } as Raw["activity"],
  });
  expect(sampleOf(reading(100_000, 700), [reading(98_000, 500)])).toMatchObject({ phase: "reading", readPerSecond: 100, contextUsed: 900 });
});

it("names thinking, loading and background work", () => {
  expect(sampleOf(raw({ progress: progress(3, { thinking: true }) }), []).phase).toBe("thinking");
  expect(sampleOf(raw({ loading: true }), []).phase).toBe("loading");
  expect(sampleOf(raw({ progress: progress(0, { phase: "lane-dispatch", purpose: "extraction" }) }), []).phase).toBe("background");
  expect(sampleOf(raw({ progress: progress(9, { phase: "settled" }) }), []).phase).toBe("ready");
});

it("shows the last answer only for the model that wrote it", () => {
  const run = { at: 60_000, backend: "bigmoe" as const, modelId: "a", promptTokens: 100, generatedTokens: 50, prefillTokensPerSecond: 200, decodeTokensPerSecond: 7, ttftMs: 900 };
  expect(sampleOf(raw({ run }), [])).toMatchObject({ writePerSecond: 7, readPerSecond: 200, firstTokenMs: 900, contextUsed: 150 });
  expect(sampleOf(raw({ run: { ...run, modelId: "b" } }), [])).toMatchObject({ writePerSecond: null, readPerSecond: null, contextUsed: null });
  // The same model after a change of engine, or loaded again on another processor.
  expect(sampleOf(raw({ run: { ...run, backend: "llama_cpp" } }), []).writePerSecond).toBeNull();
  expect(sampleOf(raw({ run: { ...run, at: 40_000 } }), []).writePerSecond).toBeNull();
});

it("takes load and storage speed from the engine over the same time as the speeds", () => {
  const before = [raw({ at: 96_000, tokens: tokens({ wallMs: 500, cpuMs: 2000, readMib: 999 }) }), raw({ at: 99_000, tokens: tokens({ wallMs: 500, cpuMs: 2000, readMib: 300 }) })];
  const s = sampleOf(raw({ phone: { ...phone, appCpuMs: 1800 }, tokens: tokens({ readMib: 100 }), processor: { celsius: 70, at: 100_000 } }), before);
  expect(s).toMatchObject({ engineCpuPct: 50, storageReadMbPerSecond: 100, appCpuPct: 10, engineMemoryMb: 6000, cacheHitPct: 75, cpuC: 70 });
  // Another engine's session never shows them.
  expect(sampleOf(raw({ session: { ...raw().session!, bigMoe: false }, tokens: tokens() }), before)).toMatchObject({ cacheHitPct: null, engineMemoryMb: null });
});

it("keeps the last temperature of the processor with its age, without a colour and out of the record", () => {
  const s = sampleOf(raw({ processor: { celsius: 97, at: 100_000 - 150_000 } }), []);
  expect(line("temperature", s, SUGGESTED_LIMITS)).toEqual({ text: "Battery 36.5 °C, processor 97 °C (2 min ago)", level: "normal" });
  expect(s.cpuC).toBeNull();
  expect(csvLines([s])[1]).not.toContain(",97,");
});

it("says how long the battery's temperature has been the same", () => {
  const text = (ms: number) => line("temperature", sampleOf(raw({ batterySince: 100_000 - ms }), []), SUGGESTED_LIMITS).text;
  expect(text(59_000)).toBe("Battery 36.5 °C, processor not available");
  expect(text(190_000)).toBe("Battery 36.5 °C (same for 3 min), processor not available");
});

it("keeps a headroom that Android refused to repeat, but not for long", () => {
  const refused = { phone: { ...phone, headroom: null } };
  expect(sampleOf(raw(refused), [raw({ at: 95_000 })]).headroom).toBe(0.5);
  expect(sampleOf(raw(refused), [raw({ at: 80_000 })]).headroom).toBeNull();
});

it("colours by the user's limits and by Android's own steps", () => {
  const at = (batteryC: number, heat = "none") => sampleOf(raw({ phone: { ...phone, batteryC, heat } }), []);
  expect([39.9, 40, 45].map((c) => line("temperature", at(c), SUGGESTED_LIMITS).level)).toEqual(["normal", "warm", "hot"]);
  expect(line("temperature", at(45), { ...SUGGESTED_LIMITS, batteryWarm: 50, batteryHot: 60 }).level).toBe("normal");
  expect(shortLine(at(30, "severe"), SUGGESTED_LIMITS).level).toBe("hot");
  expect(["none", "light", "moderate", "severe", "shutdown", "status 9"].map((h) => line("heat", at(30, h), SUGGESTED_LIMITS).level))
    .toEqual(["normal", "warm", "warm", "hot", "hot", "normal"]);
  expect(line("heat", at(30, "moderate"), SUGGESTED_LIMITS).text).toContain("moderate (2/6)");
  const memory = (freeMemoryMb: number) => line("memory", sampleOf(raw({ phone: { ...phone, freeMemoryMb } }), []), SUGGESTED_LIMITS).level;
  expect([2000, 1999, 999].map(memory)).toEqual(["normal", "warm", "hot"]);
  const context = (promptTokens: number) => line("context", sampleOf(raw({ progress: progress(0), promptTokens }), []), SUGGESTED_LIMITS).level;
  expect([3000, 3300, 3900].map(context)).toEqual(["normal", "warm", "hot"]);
  const load = (appCpuMs: number) => line("cpu", sampleOf(raw({ phone: { ...phone, appCpuMs } }), [raw({ at: 99_000 })]), SUGGESTED_LIMITS).level;
  expect([1000 + 7_900 * 0.5, 1000 + 8_000 * 0.8, 1000 + 8_000].map(load)).toEqual(["normal", "warm", "hot"]);
});

it("writes a table that a model's name cannot break", () => {
  const s = sampleOf(raw({ session: { ...raw().session!, model: 'a "b", c' } }), []);
  const [head, row] = csvLines([s]);
  expect(row).toContain('"a ""b"", c"');
  expect(row.replace(/"(?:[^"]|"")*"/g, "x").split(",")).toHaveLength(head.split(",").length);
});

it("reads broken settings as the defaults, and is off by default", () => {
  expect(DEFAULTS.shown || DEFAULTS.record).toBe(false);
  for (const text of [null, "", "{", "3", '{"seconds":0,"lines":4,"size":"huge","limits":null}']) expect(parseSettings(text)).toEqual(DEFAULTS);
  expect(parseSettings('{"shown":true,"seconds":30,"lines":["npu","x"],"limits":{"cpuHot":200}}'))
    .toMatchObject({ shown: true, seconds: 30, lines: ["npu"], limits: { batteryWarm: 40, cpuHot: 200 } });
});
