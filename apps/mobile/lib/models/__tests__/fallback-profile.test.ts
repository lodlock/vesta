import { buildFallbackChoices, defaultFallbackProfile, fallbackSelectionLabel, fallbackProvenance,
  resolveFallbackSelection, sameFallbackSelection, type FallbackSelection } from "../fallback-profile";
import { getFallbackProfile, setFallbackProfile, parseFallbackProfile, FALLBACK_PROFILE_KEY } from "../fallback-profile-settings";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";
import type { PlannerInput } from "../execution-planner";
import { getConfig, setConfig } from "../../storage/database";

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => { mockConfig[k] = v; }) }));

function input(over: Partial<PlannerInput> = {}): PlannerInput {
  const rows = [model("qairt4", { isActive: true, backend: "qualcomm_npu", artifact: "qairt_context",
    targetSoc: "SM8850", runtimeModelName: "qualcomm/Qwen3-4B-Instruct-2507", quant: "w4a16" }),
  model("htp4", { backend: "geniex_llama_cpp", runtimeModelName: "local/Qwen3-4B-Instruct-2507" }),
  model("gpu1.7", { displayName: "Qwen3-1.7B", backend: "geniex_llama_cpp", runtimeModelName: "local/Qwen3-1.7B" }),
  model("cpu1.7", { displayName: "Qwen3-1.7B" })];
  return { installed: rows, requestedModelId: "qairt4", device: { totalRamMb: 16384 }, npu: runtime().npu,
    llamaCpp: { available: true, reason: null }, geniexCompute: [
      { modelId: "htp4", computeUnit: "npu", status: "available", reason: "Exact matching scoped pinned HTP0 binding" },
      { modelId: "gpu1.7", computeUnit: "gpu", status: "available", reason: "Synthetic positive GPU fixture; no production GPU report exists" },
    ], ...over };
}

beforeEach(() => { jest.clearAllMocks(); for (const k of Object.keys(mockConfig)) delete mockConfig[k]; });

it("uses separate installed pairings and sizes for four independent lanes", () => {
  const choices = buildFallbackChoices(input());
  expect(Object.fromEntries(Object.entries(choices.recommended).map(([k, v]) => [k, v?.model.id])))
    .toEqual({ qairt: "qairt4", htp: "htp4", gpu: "gpu1.7", cpu: "cpu1.7" });
  expect(choices.options.cpu.map((o) => o.selection.model.id)).toEqual(["cpu1.7"]);
  expect(choices.options.htp[0].selection).toMatchObject({ computeUnit: "npu", model: { backend: "geniex_llama_cpp", artifact: "gguf" } });
  expect(fallbackSelectionLabel(choices.recommended.qairt!)).toContain("QAIRT / NPU");
});

it("has no hybrid lane and never infers GPU or other-model HTP support", () => {
  const choices = buildFallbackChoices(input({ geniexCompute: [{ modelId: "htp4", computeUnit: "npu", status: "available", reason: "pinned HTP0" }] }));
  expect(choices.options.gpu).toEqual([]);
  expect(choices.recommended.gpu).toBeNull();
  expect(choices.options.htp.map((o) => o.selection.model.id)).toEqual(["htp4"]);
  expect(Object.keys(choices.options)).toEqual(["qairt", "htp", "gpu", "cpu"]);
});

it("requires positive CPU runtime evidence even where planner has a bundled default", () => {
  expect(buildFallbackChoices(input({ llamaCpp: undefined })).options.cpu).toEqual([]);
  expect(buildFallbackChoices(input({ llamaCpp: { available: false, reason: "unavailable" } })).options.cpu).toEqual([]);
});

it.each(["unknown", "unavailable"] as const)("rejects conflicting %s capability evidence", (status) => {
  const i = input();
  i.geniexCompute = [...i.geniexCompute!, { modelId: "htp4", computeUnit: "npu", status, reason: "conflicting report" }];
  expect(buildFallbackChoices(i).options.htp).toEqual([]);
});

it("allows custom models larger than the primary and from another family without recommending them", () => {
  const i = input();
  i.installed = [...i.installed, model("big", { displayName: "Qwen3-8B" }), model("other", { displayName: "Gemma-2B" })];
  const c = buildFallbackChoices(i);
  expect(c.options.cpu.map((o) => o.selection.model.id)).toEqual(expect.arrayContaining(["big", "other", "cpu1.7"]));
  expect(c.recommended.cpu?.model.id).toBe("cpu1.7");
  expect(c.options.cpu.find((o) => o.selection.model.id === "big")!.recommended).toBe(false);
});

it("does not guess recommendations without a primary, or for unclassified fine-tunes", () => {
  const i = input();
  expect(Object.values(buildFallbackChoices({ ...i, requestedModelId: null }).recommended)).toEqual([null, null, null, null]);
  const htp = i.installed.find((m) => m.id === "htp4")!;
  htp.displayName = "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0";
  htp.runtimeModelName = "local/Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0";
  const c = buildFallbackChoices(i);
  expect(c.options.htp).toHaveLength(1);
  expect(c.recommended.htp).toBeNull();
});

it("uses planner practicality rather than a hardcoded smaller CPU cutoff", () => {
  const i = input();
  i.installed = [...i.installed, model("cpu4", { minRamMb: 8192 })];
  expect(buildFallbackChoices(i).recommended.cpu?.model.id).toBe("cpu4");
  expect(buildFallbackChoices({ ...i, device: { totalRamMb: 4096 } }).recommended.cpu?.model.id).toBe("cpu1.7");
  expect(buildFallbackChoices({ ...i, budgets: [{ backend: "llama_cpp", computeUnit: "cpu", maxParamsB: 1, reason: "measured caller budget" }] }).recommended.cpu).toBeNull();
});

it("preserves existing readiness/role/state and strict chipset admission", () => {
  const i = input();
  i.installed = [...i.installed, model("router", { role: "router" }), model("not-ready", { state: "error" })];
  expect(buildFallbackChoices(i).options.cpu.map((o) => o.selection.model.id)).toEqual(["cpu1.7"]);
  expect(buildFallbackChoices({ ...i, npu: { ...i.npu, available: false } }).options.qairt).toEqual([]);
  expect(buildFallbackChoices({ ...i, npu: { ...i.npu, probed: false } }).options.htp).toEqual([]);
  const qairt = i.installed[0]; qairt.targetSoc = "SM8850-AD";
  expect(buildFallbackChoices(i).options.qairt).toEqual([]);
  qairt.chipsetOverride = true;
  const s = buildFallbackChoices(i).recommended.qairt!;
  expect(s.model.targetSoc).toBe("SM8850-AD");
  expect(fallbackProvenance(s)).toContain("Recorded chipset override: yes");
});

it("does not transfer an artifact to another owner or admit missing manager keys", () => {
  const i = input();
  i.installed = [...i.installed, model("bad", { artifact: "qairt_context" }), model("missing", { backend: "geniex_llama_cpp" })];
  i.geniexCompute = [...i.geniexCompute!, { modelId: "missing", computeUnit: "npu", status: "available", reason: "optimistic" }];
  expect(buildFallbackChoices(i).options.htp.map((o) => o.selection.model.id)).toEqual(["htp4"]);
  expect(buildFallbackChoices(i).options.cpu.map((o) => o.selection.model.id)).toEqual(["cpu1.7"]);
});

it("retains exact identity independently of duplicate names, removal, provenance or evidence drift", () => {
  const i = input();
  const c = buildFallbackChoices(i);
  const selection = c.recommended.htp!;
  const original = JSON.stringify(selection);
  expect(resolveFallbackSelection("htp", selection, buildFallbackChoices({ ...i, geniexCompute: [] }))).toBeNull();
  expect(resolveFallbackSelection("htp", selection, buildFallbackChoices({ ...i, installed: i.installed.filter((m) => m.id !== "htp4") }))).toBeNull();
  i.installed = i.installed.map((m) => m.id === "htp4" ? { ...m, sha256: "replacement" } : m);
  expect(resolveFallbackSelection("htp", selection, buildFallbackChoices(i))).toBeNull();
  expect(JSON.stringify(selection)).toBe(original);
});

it("keeps two installed rows with the same display name distinct", () => {
  const i = input(); i.installed = [...i.installed, { ...i.installed[3], id: "second", filePath: "/different.gguf", sha256: "different" }];
  expect(buildFallbackChoices(i).options.cpu).toHaveLength(2);
});

it("persists mode, None, exact provenance and reserved consent in a single settings value", async () => {
  const profile = defaultFallbackProfile();
  profile.mode = "custom";
  profile.custom = buildFallbackChoices(input()).recommended;
  profile.custom.gpu = null;
  await setFallbackProfile(profile);
  expect(setConfig).toHaveBeenCalledTimes(1);
  expect(setConfig).toHaveBeenCalledWith(FALLBACK_PROFILE_KEY, expect.any(String));
  expect(await getFallbackProfile()).toEqual(profile);
  expect(sameFallbackSelection((await getFallbackProfile()).custom.htp!, profile.custom.htp!)).toBe(true);
  profile.mode = "recommended";
  await setFallbackProfile(profile);
  expect((await getFallbackProfile()).custom.htp).toEqual(profile.custom.htp);
});

it("defaults to recommended and ask-before without writing on read", async () => {
  expect(await getFallbackProfile()).toEqual(defaultFallbackProfile());
  expect(setConfig).not.toHaveBeenCalled();
});

it("surfaces read/write failures and preserves an unknown-version stored value", async () => {
  mockConfig[FALLBACK_PROFILE_KEY] = '{"version":2}';
  await expect(getFallbackProfile()).rejects.toThrow("Unsupported");
  expect(mockConfig[FALLBACK_PROFILE_KEY]).toBe('{"version":2}');
  expect(setConfig).not.toHaveBeenCalled();
  jest.mocked(getConfig).mockRejectedValueOnce(new Error("read failed"));
  await expect(getFallbackProfile()).rejects.toThrow("read failed");
  jest.mocked(setConfig).mockRejectedValueOnce(new Error("write failed"));
  await expect(setFallbackProfile(defaultFallbackProfile())).rejects.toThrow("write failed");
});

it.each(["hybrid", "lane", "missing-provenance", "missing-slot", "artifact", "consent"])("rejects malformed saved %s values", (kind) => {
  const profile = defaultFallbackProfile(); profile.custom = buildFallbackChoices(input()).recommended;
  const raw = JSON.parse(JSON.stringify(profile));
  if (kind === "hybrid") raw.custom.htp.computeUnit = "hybrid";
  if (kind === "lane") raw.custom.gpu = raw.custom.htp;
  if (kind === "missing-provenance") delete raw.custom.htp.model.filePath;
  if (kind === "missing-slot") delete raw.custom.cpu;
  if (kind === "artifact") raw.custom.htp.model.artifact = "invented";
  if (kind === "consent") delete raw.askBeforeFallback;
  expect(() => parseFallbackProfile(JSON.stringify(raw))).toThrow();
});

it("compares provenance independent of object field order and detaches bundle evidence", () => {
  const i = input();
  i.installed[0].bundleFiles = [{ sha256: "digest", path: "weights.bin", sizeBytes: 5 }];
  const selection = buildFallbackChoices(i).recommended.qairt!;
  const profile = defaultFallbackProfile(); profile.custom.qairt = selection;
  const restored = parseFallbackProfile(JSON.stringify(profile)).custom.qairt!;
  expect(sameFallbackSelection(selection, restored)).toBe(true);
  i.installed[0].bundleFiles[0].sha256 = "changed";
  expect(selection.model.bundleFiles[0].sha256).toBe("digest");
  expect(sameFallbackSelection(selection, { ...restored, computeUnit: "cpu" } as FallbackSelection)).toBe(false);
});

it("is deterministic under installed row order and does not mutate inputs", () => {
  const i = input(); const before = JSON.stringify(i);
  expect(buildFallbackChoices(i)).toEqual(buildFallbackChoices({ ...i, installed: [...i.installed].reverse() }));
  expect(JSON.stringify(i)).toBe(before);
  expect(buildFallbackChoices(null).recommended).toEqual({ qairt: null, htp: null, gpu: null, cpu: null });
});
