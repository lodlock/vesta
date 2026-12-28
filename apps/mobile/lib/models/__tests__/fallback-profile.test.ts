import { FALLBACK_LANES, buildFallbackChoices, defaultFallbackProfile, emptyFallbackSlots, fallbackSteps,
  selectionKey, stepsAfter, fallbackSelectionLabel, fallbackProvenance,
  resolveFallbackSelection, sameFallbackSelection, type FallbackSelection } from "../fallback-profile";
import { getFallbackProfile, setFallbackProfile, parseFallbackProfile, FALLBACK_PROFILE_KEY } from "../fallback-profile-settings";
import { model, runtime, evidence, environment } from "../../diagnostics/__tests__/execution-plan-fixtures";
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

it("confirms the exact HiFi HTP execution, without transferring name/family evidence", () => {
  const i = input();
  const hifi = i.installed[1];
  hifi.displayName = "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0";
  hifi.runtimeModelName = "local/exact-hifi";
  i.geniexEnvironment = environment;
  i.geniexCompute = [{ modelId: hifi.id, computeUnit: "npu", status: "available", reason: "Exact successful pinned HTP0 generation",
    execution: evidence(hifi) }];
  const c = buildFallbackChoices(i);
  expect(c.options.htp.find((o) => o.selection.model.id === hifi.id)?.capability).toBe("CONFIRMED");
  expect(c.options.htp.find((o) => o.selection.model.id === "gpu1.7")?.capability).toBe("EXPERIMENTAL");
  expect(c.recommended.htp).toBeNull(); // HiFi is not equivalent to the QAIRT base.
  for (const changed of [{ ...i, geniexEnvironment: { ...environment, soc: "other" } },
    { ...i, geniexEnvironment: { ...environment, runtimeVersion: "other" } },
    { ...i, installed: i.installed.map((m) => m.id === hifi.id ? { ...m, sha256: "changed" } : m) }]) {
    expect(buildFallbackChoices(changed).options.htp.find((o) => o.selection.model.id === hifi.id)?.capability).toBe("SUPPORTED");
  }
});

it("recommends the same model first, a confirmed smaller one behind it, and never an experimental one", () => {
  const i = input();
  const smaller = i.installed[2];
  i.geniexEnvironment = environment;
  i.geniexCompute = [...i.geniexCompute!, { modelId: smaller.id, computeUnit: "npu", status: "available", reason: "Exact execution",
    execution: evidence(smaller) }];
  expect(buildFallbackChoices(i).recommendedSteps.filter((s) => s.lane === "htp").map((s) => s.selection.model.id)).toEqual(["htp4", smaller.id]);
  const untested = buildFallbackChoices({ ...i, geniexCompute: [] });
  expect(untested.recommended.gpu).toBeNull();
  expect(untested.recommended.htp).toBeNull();
  expect(untested.options.gpu).toHaveLength(2);
});

it("preserves a saved choice across confirmation loss and explicit incompatibility", () => {
  const i = input(); const saved = buildFallbackChoices(i).recommended.htp!;
  expect(resolveFallbackSelection("htp", saved, buildFallbackChoices({ ...i, geniexCompute: [] }))?.capability).toBe("EXPERIMENTAL");
  const refused = buildFallbackChoices({ ...i, geniexCompute: [{ modelId: saved.model.id, computeUnit: "npu", status: "unavailable", reason: "Known unsupported quantization" }] });
  expect(resolveFallbackSelection("htp", saved, refused)).toBeNull();
  expect(refused.unavailable.htp.find((o) => o.selection.model.id === saved.model.id)?.capability).toBe("UNAVAILABLE");
  expect(saved.model.id).toBe("htp4");
});

it("uses separate installed pairings and sizes for four independent lanes", () => {
  const choices = buildFallbackChoices(input());
  expect(Object.fromEntries(Object.entries(choices.recommended).map(([k, v]) => [k, v?.model.id])))
    .toEqual({ qairt: "qairt4", htp: "htp4", gpu: "gpu1.7", cpu: "cpu1.7" });
  expect(choices.options.cpu.map((o) => o.selection.model.id)).toEqual(["cpu1.7", "gpu1.7", "htp4"]);
  expect(choices.options.htp[0].selection).toMatchObject({ computeUnit: "npu", model: { backend: "geniex_llama_cpp", artifact: "gguf" } });
  expect(fallbackSelectionLabel(choices.recommended.qairt!)).toContain("QAIRT / NPU");
});

it("has every lane and labels untested GPU and other-model HTP experimental", () => {
  const choices = buildFallbackChoices(input({ geniexCompute: [{ modelId: "htp4", computeUnit: "npu", status: "available", reason: "pinned HTP0" }] }));
  expect(choices.options.gpu.map((o) => o.capability)).toEqual(["EXPERIMENTAL", "EXPERIMENTAL"]);
  expect(choices.recommended.gpu).toBeNull();
  expect(choices.options.htp.map((o) => [o.selection.model.id, o.capability])).toEqual([
    ["htp4", "SUPPORTED"], ["gpu1.7", "EXPERIMENTAL"]]);
  expect(Object.keys(choices.options)).toEqual([...FALLBACK_LANES]);
});

it("allows bundled CPU GGUF without session proof and respects an explicit runtime refusal", () => {
  expect(buildFallbackChoices(input({ llamaCpp: undefined, geniexCompute: [] })).options.cpu)
    .toContainEqual(expect.objectContaining({ capability: "SUPPORTED", selection: expect.objectContaining({ model: expect.objectContaining({ id: "cpu1.7" }) }) }));
  const c = buildFallbackChoices(input({ llamaCpp: { available: false, reason: "unavailable" } }));
  expect(c.options.cpu.some((o) => o.selection.model.id === "cpu1.7")).toBe(false);
  expect(c.unavailable.cpu).toContainEqual(expect.objectContaining({ capability: "UNAVAILABLE" }));
});

it.each(["unknown", "unavailable"] as const)("does not recommend conflicting %s evidence", (status) => {
  const i = input();
  i.geniexCompute = [...i.geniexCompute!, { modelId: "htp4", computeUnit: "npu", status, reason: "conflicting report" }];
  const c = buildFallbackChoices(i);
  expect(c.recommended.htp).toBeNull();
  expect(c[status === "unknown" ? "options" : "unavailable"].htp.find((o) => o.selection.model.id === "htp4")?.capability)
    .toBe(status === "unknown" ? "EXPERIMENTAL" : "UNAVAILABLE");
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
  expect(Object.values(buildFallbackChoices({ ...i, requestedModelId: null }).recommended).every((s) => s === null)).toBe(true);
  const htp = i.installed.find((m) => m.id === "htp4")!;
  htp.displayName = "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0";
  htp.runtimeModelName = "local/Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0";
  const c = buildFallbackChoices(i);
  expect(c.options.htp).toHaveLength(2);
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
  expect(buildFallbackChoices(i).options.cpu.map((o) => o.selection.model.id)).toEqual(["cpu1.7", "gpu1.7", "htp4"]);
  expect(buildFallbackChoices({ ...i, npu: { ...i.npu, available: false } }).options.qairt).toEqual([]);
  // Unprobed is not unavailable: the lane is offered as unevaluated rather
  // than removed, and it is still never recommended.
  const unprobed = buildFallbackChoices({ ...i, npu: { ...i.npu, probed: false } });
  expect(unprobed.options.htp.map((o) => o.capability)).toEqual(["PENDING", "PENDING"]);
  expect(unprobed.unavailable.htp).toEqual([]);
  expect(unprobed.recommended.htp).toBeNull();
  expect(unprobed.recommended.qairt).toBeNull();
  expect(unprobed.options.qairt.every((o) => o.capability === "PENDING")).toBe(true);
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
  expect(buildFallbackChoices(i).options.htp.map((o) => o.selection.model.id)).toEqual(["htp4", "gpu1.7"]);
  expect(buildFallbackChoices(i).options.cpu.map((o) => o.selection.model.id)).toEqual(["cpu1.7", "gpu1.7", "htp4"]);
});

it("retains exact identity independently of duplicate names, removal, provenance or evidence drift", () => {
  const i = input();
  const c = buildFallbackChoices(i);
  const selection = c.recommended.htp!;
  const original = JSON.stringify(selection);
  expect(resolveFallbackSelection("htp", selection, buildFallbackChoices({ ...i, geniexCompute: [] }))?.capability).toBe("EXPERIMENTAL");
  expect(resolveFallbackSelection("htp", selection, buildFallbackChoices({ ...i, installed: i.installed.filter((m) => m.id !== "htp4") }))).toBeNull();
  i.installed = i.installed.map((m) => m.id === "htp4" ? { ...m, sha256: "replacement" } : m);
  expect(resolveFallbackSelection("htp", selection, buildFallbackChoices(i))).toBeNull();
  expect(JSON.stringify(selection)).toBe(original);
});

it("keeps two installed rows with the same display name distinct", () => {
  const i = input(); i.installed = [...i.installed, { ...i.installed[3], id: "second", filePath: "/different.gguf", sha256: "different" }];
  expect(buildFallbackChoices(i).options.cpu).toHaveLength(4);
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
  expect(buildFallbackChoices(null).recommended).toEqual(emptyFallbackSlots());
});

describe("GGUF models on the app's own engines", () => {
  const way = (backend: "bigmoe" | "llama_cpp", computeUnit: "npu" | "gpu" | "cpu" | "hybrid", over = {}) =>
    ({ backend, computeUnit, reason: null, ...over });
  const every = [way("bigmoe", "npu"), way("bigmoe", "hybrid"), way("llama_cpp", "gpu"), way("llama_cpp", "hybrid"), way("llama_cpp", "cpu")];
  const own = (over: Partial<PlannerInput> = {}): PlannerInput => ({
    installed: [model("big"), model("small", { displayName: "Qwen3-1.7B" })], requestedModelId: "big",
    device: { totalRamMb: 16384 }, npu: runtime().npu, llamaCpp: { available: true, reason: null },
    gguf: { big: { expert: false, ways: every, now: way("llama_cpp", "gpu") }, small: { expert: false, ways: every, now: null } }, ...over,
  });
  const list = (i: PlannerInput) => buildFallbackChoices(i).recommendedSteps.map((s) => `${s.round} ${s.selection.model.id} ${s.lane}`);

  it("offers every way, whichever engine the entry is on, and recommends them in order", () => {
    const c = buildFallbackChoices(own());
    expect(FALLBACK_LANES.map((lane) => c.options[lane].length)).toEqual([0, 0, 2, 2, 2, 2, 2]);
    expect([c.primary!.model.backend, c.primary!.computeUnit]).toEqual(["llama_cpp", "gpu"]);
    expect(list(own())).toEqual(["1 big npu", "1 big npu_cpu", "1 big gpu", "1 big cpu",
      "2 small npu", "2 small npu_cpu", "2 small gpu", "2 small cpu"]);
  });

  it("leaves large expert models and untested NPU models out, but offers them", () => {
    const i = own();
    i.gguf = { big: { expert: true, ways: every, now: null },
      small: { expert: false, now: null, ways: every.map((w) => ({ ...w, untested: w.backend === "bigmoe" })) } };
    expect(list(i)).toEqual(["2 small gpu", "2 small cpu"]);
    expect(buildFallbackChoices(i).options.npu.map((o) => o.selection.model.id).sort()).toEqual(["big", "small"]);
  });

  it("takes one smaller model of another family when the family has none, the largest of them", () => {
    const other = { expert: false, ways: every, now: null };
    const i = own({ installed: [model("huge", { displayName: "gpt-oss-20b", sizeBytes: 12e9 }), model("four", { sizeBytes: 2.5e9 }),
      model("two", { displayName: "LFM2-1.2B", sizeBytes: 0.8e9 }), model("larger", { displayName: "Llama-8B", sizeBytes: 13e9 })],
    requestedModelId: "huge", gguf: { huge: { ...other, expert: true }, four: other, two: other, larger: other } });
    expect(list(i)).toEqual(["2 four npu", "2 four npu_cpu", "2 four gpu", "2 four cpu"]);
  });

  it("says why a way is not possible, and keeps a saved choice when the entry changes its engine", () => {
    const i = own();
    const saved = buildFallbackChoices(i).options.npu.find((o) => o.selection.model.id === "big")!.selection;
    const moved = own({ installed: [model("big", { backend: "bigmoe", quant: "Q4_K_M" }), i.installed[1]] });
    expect(resolveFallbackSelection("npu", { ...saved, model: { ...saved.model, quant: null } }, buildFallbackChoices(moved))).not.toBeNull();
    i.gguf = { ...i.gguf, big: { expert: false, now: null, ways: [way("bigmoe", "npu", { reason: "No NPU here." })] } };
    expect(buildFallbackChoices(i).unavailable.npu.find((o) => o.selection.model.id === "big")!.capabilityReason).toContain("No NPU here.");
  });

  it("reads a list from before the new modes, and keeps a second round", () => {
    const old = JSON.stringify({ version: 1, mode: "custom", askBeforeFallback: true, custom: { qairt: null, htp: null, gpu: null, cpu: null } });
    expect(parseFallbackProfile(old).custom).toEqual(emptyFallbackSlots());
    const c = buildFallbackChoices(own());
    const profile = { ...defaultFallbackProfile(), mode: "custom" as const, customThen: { ...emptyFallbackSlots(), gpu_cpu: c.options.gpu_cpu[0].selection } };
    const back = parseFallbackProfile(JSON.stringify(profile));
    expect(back).toEqual(profile);
    expect(fallbackSteps(back, c).map((s) => [s.round, s.lane])).toEqual([[2, "gpu_cpu"]]);
  });

  it("goes on behind the step that failed", () => {
    const { recommendedSteps: all } = buildFallbackChoices(own());
    const after = (n: number, tried?: Set<string>) => stepsAfter(all[n], all, tried).map((s) => `${s.round} ${s.lane}`);
    expect(after(0)).toHaveLength(7);
    expect(after(1)[0]).toBe("1 npu");
    expect(after(1, new Set([selectionKey(all[0].selection)]))[0]).toBe("1 gpu");
    expect(after(3)[0]).toBe("2 npu");
    expect(after(7)).toEqual([]);
    expect(stepsAfter({ lane: "gpu" }, all).map((s) => s.round)).toEqual([1, 2, 2, 2, 2]);
  });
});
