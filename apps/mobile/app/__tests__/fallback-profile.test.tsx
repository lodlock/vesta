import React from "react";
import { Alert } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text, TouchableOpacity, StyleSheet } from "react-native";
import FallbackProfileScreen from "../fallback-profile";
import { gatherModelExecutionSnapshot, type ModelExecutionSnapshot } from "../../lib/diagnostics/execution-plan-snapshot";
import { model, device, runtime, evidence, environment } from "../../lib/diagnostics/__tests__/execution-plan-fixtures";
import { planModelExecution, type PlannerInput } from "../../lib/models/execution-planner";
import { buildFallbackChoices, defaultFallbackProfile } from "../../lib/models/fallback-profile";
import { getFallbackProfile, FALLBACK_PROFILE_KEY } from "../../lib/models/fallback-profile-settings";
import { setConfig } from "../../lib/storage/database";
import { prepareNpuBackend } from "../../lib/models/npu-ready";
import { thinkingScopeKey } from "../../lib/models/thinking-capability";

jest.mock("../../lib/models/npu-fit-prompt", () => ({
  confirmNpuUse: jest.fn(async () => true),
  confirmNpuTarget: jest.fn(async () => true),
  confirmNpuActivation: jest.fn(async () => true),
}));
jest.mock("../../lib/diagnostics/execution-plan-snapshot", () => ({ gatherModelExecutionSnapshot: jest.fn() }));
jest.mock("../../lib/models/npu-ready", () => ({ prepareNpuBackend: jest.fn(async () => undefined) }));
const mockConfig: Record<string, string> = {};
jest.mock("../../lib/storage/database", () => ({ getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => { mockConfig[k] = v; }) }));
jest.mock("../../lib/store/model-store", () => ({ useModelStore: { getState: jest.fn(), setState: jest.fn() } }));
jest.mock("../../lib/llm/llm-engine", () => ({ loadModel: jest.fn(), unloadModel: jest.fn(), generate: jest.fn() }));
jest.mock("../../lib/native/npu", () => ({ npuLoad: jest.fn(), npuGenerate: jest.fn(), npuLoadLlamaCpp: jest.fn(),
  npuSetComputeUnit: jest.fn(), probeNpuRuntime: jest.fn() }));
jest.mock("../../lib/models/model-registry", () => ({ setActiveModel: jest.fn(), setModelState: jest.fn() }));

function snapshot(): ModelExecutionSnapshot {
  const input: PlannerInput = { installed: [
    model("primary", { isActive: true, backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850", quant: "w4a16" }),
    model("hifi", { displayName: "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0", backend: "geniex_llama_cpp", runtimeModelName: "local/exact-hifi" }),
    model("cpu", { displayName: "Qwen3-1.7B", minRamMb: 2048 }),
    model("broken", { state: "error" }),
  ], requestedModelId: "primary", device, npu: runtime().npu, llamaCpp: { available: true, reason: null },
    geniexCompute: [{ modelId: "hifi", computeUnit: "npu", status: "available", reason: "Matching scoped HTP0, pinned npu" }] };
  return { input, plan: planModelExecution(input), requested: { modelId: "primary", displayName: input.installed[0].displayName, source: "active" },
    device, runtime: runtime(), unavailableReason: null, evidenceNotes: [] };
}
const trees: ReactTestRenderer[] = [];
const labels = (tree: ReactTestRenderer) => tree.root.findAllByType(Text).map((t) => {
  const walk = (v: unknown): string => Array.isArray(v) ? v.map(walk).join("") : typeof v === "string" || typeof v === "number" ? String(v) : "";
  return walk(t.props.children);
});
const button = (tree: ReactTestRenderer, label: string) => tree.root.findAllByType(TouchableOpacity)
  .find((b) => b.props.accessibilityLabel === label || b.findAllByType(Text).some((t) => t.props.children === label))!;
async function mount() {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = renderer.create(<FallbackProfileScreen />); });
  trees.push(tree); return tree;
}
async function press(tree: ReactTestRenderer, label: string) {
  await act(async () => { await button(tree, label).props.onPress(); });
}
/** Every Text inside one lane card, in render order, so block boundaries hold. */
function cardLines(tree: ReactTestRenderer, lane: "qairt" | "htp" | "gpu" | "cpu"): string[] {
  const card = tree.root.findAllByProps({ testID: `fallback-lane-${lane}` })[0];
  return card.findAllByType(Text).map((t) => {
    const walk = (v: unknown): string => Array.isArray(v) ? v.map(walk).join("")
      : typeof v === "string" || typeof v === "number" ? String(v) : "";
    return walk(t.props.children);
  });
}
async function select(tree: ReactTestRenderer, lane: "qairt" | "htp" | "gpu" | "cpu", id: string) {
  await act(async () => { tree.root.findByProps({ testID: `fallback-${lane}-${id}` }).props.onPress(); });
}
beforeEach(() => {
  jest.clearAllMocks(); for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue(snapshot());
});
afterEach(async () => {
  await act(async () => { while (trees.length) trees.pop()!.unmount(); });
  for (const module of ["../../lib/llm/llm-engine", "../../lib/native/npu", "../../lib/models/model-registry"]) {
    for (const fn of Object.values(require(module))) expect(fn).not.toHaveBeenCalled();
  }
  expect(require("../../lib/store/model-store").useModelStore.setState).not.toHaveBeenCalled();
});

// The CPU lane, with two candidates that differ in EVERY field a cross-binding
// could borrow: display name, installed ID, backend, artifact source, quant,
// capability and practicality. The recommended HiFi row carries no minRamMb, so
// its practicality is unknown, while the smaller llama.cpp row is practical -
// which is exactly the pair that made the bug legible on device.
function twoCpuCandidates(): ModelExecutionSnapshot {
  const hifi = model("188f5b6f-2579-4321-ad41-e315059beb4c", {
    displayName: "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0", isActive: true,
    backend: "geniex_llama_cpp", runtimeModelName: "local/exact-hifi", quant: "Q4_0",
    filePath: "file:///data/geniex/exact-hifi/model.gguf", minRamMb: null, hfRepo: null,
  });
  const small = model("8b7cb3f2-1111-4222-8333-444455556666", {
    displayName: "Qwen3-1.7B", minRamMb: 2048, quant: "Q4_K_M",
    hfRepo: "unsloth/Qwen3-1.7B-GGUF", hfFile: "Qwen3-1.7B-Q4_K_M.gguf",
    filePath: "file:///models/qwen3-1.7b.gguf",
  });
  const input: PlannerInput = { installed: [hifi, small], requestedModelId: hifi.id, device,
    npu: runtime().npu, llamaCpp: { available: true, reason: null }, geniexEnvironment: environment,
    geniexCompute: (["npu", "gpu", "cpu"] as const).map((computeUnit) => ({
      modelId: hifi.id, computeUnit, status: "available" as const,
      reason: `Successful generation for ${computeUnit}`,
      execution: evidence(hifi, computeUnit, { deviceKey: device.evidenceDeviceKey! }),
    })) };
  return { input, plan: planModelExecution(input), device, runtime: runtime(),
    requested: { modelId: hifi.id, displayName: hifi.displayName, source: "active" },
    unavailableReason: null, evidenceNotes: [] };
}

it("binds one candidate per block when two CPU candidates differ in every field", async () => {
  const snap = twoCpuCandidates();
  const hifi = snap.input!.installed[0];
  const small = snap.input!.installed[1];
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue(snap);
  const choices = buildFallbackChoices(snap.input);

  // The planner's CPU recommendation, established before any rendering: the
  // requested row, confirmed on CPU, outranks the smaller supported one.
  expect(choices.recommended.cpu?.model.id).toBe(hifi.id);
  expect(choices.recommended.cpu?.model.displayName).toBe(hifi.displayName);
  // And it is the same object that carries the badge the screen reads.
  const badged = choices.options.cpu.filter((o) => o.recommended);
  expect(badged).toHaveLength(1);
  expect(badged[0].selection.model.id).toBe(hifi.id);
  expect(badged[0].candidate.practicality).toBe("unknown");
  expect(badged[0].capability).toBe("CONFIRMED");

  // Custom mode with the OTHER model saved in the CPU slot: the selected block
  // describes the small row and the recommended block the HiFi row, and neither
  // borrows a field from the other.
  const tree = await mount();
  await press(tree, "Custom");
  await select(tree, "cpu", small.id);
  const lines = cardLines(tree, "cpu");
  const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
  const selectedHeading = at("Selected:");
  const recommendedHeading = at("Recommended:");
  const choicesHeading = at("Available choices:");
  expect(selectedHeading).toBeGreaterThanOrEqual(0);
  expect(recommendedHeading).toBeGreaterThan(selectedHeading);
  expect(choicesHeading).toBeGreaterThan(recommendedHeading);
  const selectedBlock = lines.slice(selectedHeading, recommendedHeading).join("\n");
  const recommendedBlock = lines.slice(recommendedHeading, choicesHeading).join("\n");

  // The SELECTED block describes the small row, whole.
  expect(selectedBlock).toContain("Qwen3-1.7B");
  expect(selectedBlock).toContain(small.id);
  expect(selectedBlock).toContain("unsloth/Qwen3-1.7B-GGUF");
  expect(selectedBlock).toContain("Q4_K_M");
  expect(selectedBlock).toContain("Practicality: practical");
  expect(selectedBlock).toContain("Supported; not confirmed on this device");

  // The RECOMMENDED block describes the HiFi row, whole - including its own
  // practicality, which is unknown, and its own capability, which is confirmed.
  expect(recommendedBlock).toContain(hifi.displayName);
  expect(recommendedBlock).toContain(hifi.id);
  expect(recommendedBlock).toContain("local/exact-hifi");
  expect(recommendedBlock).toContain("Q4_0");
  expect(recommendedBlock).toContain("Practicality: unknown");
  expect(recommendedBlock).toContain("Confirmed on this device");

  // And neither block carries one field of the other. This is the assertion the
  // bug failed: the small row's installed ID, source, quant and practicality
  // were printed under the recommended HiFi name.
  expect(recommendedBlock).not.toContain(small.id);
  expect(recommendedBlock).not.toContain("unsloth/Qwen3-1.7B-GGUF");
  expect(recommendedBlock).not.toContain("Q4_K_M");
  expect(recommendedBlock).not.toContain("Practicality: practical");
  expect(selectedBlock).not.toContain(hifi.id);
  expect(selectedBlock).not.toContain("local/exact-hifi");
  expect(selectedBlock).not.toContain("Practicality: unknown");
  expect(selectedBlock).not.toContain(hifi.displayName);
});

it("resolves the Preview and the lane Recommended block to the same candidate in recommended mode", async () => {
  const snap = twoCpuCandidates();
  const hifi = snap.input!.installed[0];
  const small = snap.input!.installed[1];
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue(snap);
  const tree = await mount();
  const text = labels(tree).join("\n");
  // Recommended mode: the profile IS the recommendation, so the Preview names
  // the same model the lane's Recommended block does.
  expect(text).toContain(`${hifi.displayName} / CPU`);
  expect(text).not.toContain("Qwen3-1.7B / CPU");

  // Custom mode with the other row: the Preview follows the PROFILE, which is
  // the saved choice, while the Recommended block keeps naming the planner's.
  // They legitimately differ here, and each stays internally consistent.
  await press(tree, "Custom");
  await select(tree, "cpu", small.id);
  const custom = labels(tree).join("\n");
  expect(custom).toContain("Qwen3-1.7B / CPU");
  expect(buildFallbackChoices(snap.input).recommended.cpu?.model.id).toBe(hifi.id);
});

it("establishes runtime readiness before reading evidence, and reports a failure to establish it", async () => {
  // The cold-start defect: this screen read a snapshot that deliberately never
  // probes, so an unestablished readiness - which is all-false, meaning
  // "nobody has asked" - described every Qualcomm lane as ineligible.
  const order: string[] = [];
  jest.mocked(prepareNpuBackend).mockImplementation(async () => { order.push("readiness"); return undefined as never; });
  jest.mocked(gatherModelExecutionSnapshot).mockImplementation(async () => { order.push("snapshot"); return snapshot(); });
  const tree = await mount();
  expect(order).toEqual(["readiness", "snapshot"]);
  await press(tree, "Refresh model evidence");
  expect(order).toEqual(["readiness", "snapshot", "readiness", "snapshot"]);

  // A readiness failure is reported and never blocks the read: the planner
  // still refuses an unestablished scope, which is the honest answer.
  jest.mocked(prepareNpuBackend).mockRejectedValueOnce(new Error("probe exploded"));
  await press(tree, "Refresh model evidence");
  expect(labels(tree).some((s) => s.includes("Could not establish runtime readiness") && s.includes("probe exploded"))).toBe(true);
  expect(labels(tree)).toContain("Qwen3-4B-Instruct-2507 / QAIRT / NPU");
});

it("says a lane is unevaluated rather than unavailable when readiness is not established", async () => {
  const base = snapshot();
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue({ ...base, computeScope: {
    environment: { deviceKey: "k", deviceName: "OnePlus 15", soc: "SM8850",
      runtimeVersion: null, runtimePluginVersion: null },
    fields: [], unobservable: ["llama_cpp plugin version (cached GenieX runtime probe)"],
    readiness: { inBuild: true, probed: false, available: false, nativeInBuild: true,
      nativeProbed: false, established: false },
    durableRows: 2,
  } });
  const tree = await mount();
  expect(labels(tree).some((s) => s.includes("Qualcomm runtime readiness is not established"))).toBe(true);
  expect(labels(tree).some((s) => s.includes("Current confirmation pending")
    && s.includes("llama_cpp plugin version"))).toBe(true);
  expect(labels(tree).some((s) => s.includes("not treated as incompatible"))).toBe(true);
});

it("defaults to recommended, previews the real primary, and never writes or executes on mount", async () => {
  const tree = await mount();
  expect(labels(tree)).toContain("LODNARB recommended");
  expect(labels(tree)).toContain("Qwen3-4B-Instruct-2507 / QAIRT / NPU");
  expect(labels(tree)).toContain("Qwen3-1.7B / CPU");
  expect(labels(tree)).toContain("GPU: No recommendation");
  expect(labels(tree)).toContain("llama / HTP NPU: No recommendation");
  expect(labels(tree).filter((s) => s === "Qwen3-4B-Instruct-2507 / QAIRT / NPU")).toHaveLength(1);
  expect(labels(tree).some((s) => s.includes("What LODNARB tries when a model fails"))).toBe(true);
  expect(setConfig).not.toHaveBeenCalled();
});

it("hides the groups of GenieX where it is not in the app, but keeps a saved choice", async () => {
  const snap = snapshot();
  snap.input!.npu = { ...snap.input!.npu, inBuild: false, available: false };
  (gatherModelExecutionSnapshot as jest.Mock).mockResolvedValue(snap);
  const tree = await mount();
  expect(tree.root.findAllByProps({ testID: "fallback-lane-qairt" })).toHaveLength(0);
  expect(tree.root.findAllByProps({ testID: "fallback-lane-htp" })).toHaveLength(0);
  expect(tree.root.findAllByProps({ testID: "fallback-lane-cpu" }).length).toBeGreaterThan(0);
});

it("shows choices independently of recommendations, with Experimental warnings and explicit None", async () => {
  const tree = await mount(); await press(tree, "Custom");
  expect(labels(tree)).toContain("Qwen3-1.7B — Recommended");
  expect(tree.root.findAllByProps({ testID: "fallback-cpu-broken" })).toHaveLength(0);
  await select(tree, "htp", "hifi");
  expect(labels(tree)).toContain("Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0 / llama / HTP NPU");
  expect(labels(tree).some((s) => s.includes("Manager key: local/exact-hifi"))).toBe(true);
  expect(tree.root.findByProps({ testID: "fallback-gpu-hifi" }).props.disabled).toBe(false);
  expect(labels(tree)).toContain("Experimental / YMMV — may fail or perform poorly");
  expect(labels(tree)).toContain("No recommendation");
  expect(labels(tree)).not.toContain("No available models");
  await act(async () => { tree.root.findByProps({ testID: "fallback-gpu-none" }).props.onPress(); });
  expect(setConfig).not.toHaveBeenCalled();
});

it("saves independent selections once, restores them, and keeps custom choices through mode changes", async () => {
  const tree = await mount(); await press(tree, "Custom");
  await select(tree, "qairt", "primary"); await select(tree, "htp", "hifi"); await select(tree, "cpu", "cpu");
  await press(tree, "Save profile");
  expect(setConfig).toHaveBeenCalledTimes(1);
  expect(await getFallbackProfile()).toMatchObject({ mode: "custom", askBeforeFallback: true, custom: {
    qairt: { model: { id: "primary", artifact: "qairt_context" } }, htp: { model: { id: "hifi", backend: "geniex_llama_cpp" } },
    gpu: null, cpu: { model: { id: "cpu" } } } });
  await press(tree, "LODNARB recommended"); await press(tree, "Save profile");
  expect((await getFallbackProfile()).custom.htp?.model.id).toBe("hifi");
  const restored = await mount(); await press(restored, "Custom");
  expect(labels(restored)).toContain("Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0 / llama / HTP NPU");
});

it("discards drafts and leaves saved profiles untouched until explicit Save", async () => {
  const tree = await mount(); await press(tree, "Custom"); await select(tree, "cpu", "cpu");
  await press(tree, "Discard profile changes");
  expect((await getFallbackProfile()).mode).toBe("recommended");
  await press(tree, "Custom"); await select(tree, "cpu", "cpu");
  await act(async () => { tree.unmount(); }); trees.splice(trees.indexOf(tree), 1);
  const next = await mount();
  expect(button(next, "LODNARB recommended").props.accessibilityState.checked).toBe(true);
  expect(setConfig).not.toHaveBeenCalled();
});

it.each(["removed", "incompatible", "provenance-changed"])("preserves unavailable custom choices after %s without silent replacement", async (kind) => {
  const profile = defaultFallbackProfile(); profile.mode = "custom";
  profile.custom.htp = buildFallbackChoices(snapshot().input).options.htp[0].selection;
  mockConfig[FALLBACK_PROFILE_KEY] = JSON.stringify(profile);
  const tree = await mount();
  const next = snapshot();
  if (kind === "removed") next.input!.installed = next.input!.installed.filter((m) => m.id !== "hifi");
  if (kind === "incompatible") next.input!.geniexCompute = [{ modelId: "hifi", computeUnit: "npu", status: "unavailable", reason: "Known incompatible" }];
  if (kind === "provenance-changed") next.input!.installed.find((m) => m.id === "hifi")!.filePath = "/replacement.gguf";
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue(next);
  await press(tree, "Refresh model evidence");
  expect(labels(tree).some((s) => s.includes("Unavailable; not eligible"))).toBe(true);
  expect((await getFallbackProfile()).custom.htp).toEqual(profile.custom.htp);
  expect(setConfig).not.toHaveBeenCalled();
  await select(tree, "htp", "none"); await press(tree, "Save profile");
  expect((await getFallbackProfile()).custom.htp).toBeNull();
});

it("surfaces save failures and retains the unsaved draft for retry", async () => {
  const tree = await mount(); await press(tree, "Custom");
  jest.mocked(setConfig).mockRejectedValueOnce(new Error("database locked"));
  await press(tree, "Save profile");
  expect(labels(tree).some((s) => s.includes("Could not save profile") && s.includes("database locked"))).toBe(true);
  expect(button(tree, "Save profile")).toBeDefined();
  expect((await getFallbackProfile()).mode).toBe("recommended");
  await press(tree, "Save profile"); expect((await getFallbackProfile()).mode).toBe("custom");
});

it("does not overwrite unknown schema settings after a read failure", async () => {
  mockConfig[FALLBACK_PROFILE_KEY] = '{"version":2}';
  const tree = await mount();
  expect(button(tree, "Custom").props.disabled).toBe(true);
  expect(labels(tree).some((s) => s.includes("Could not read saved profile"))).toBe(true);
  expect(setConfig).not.toHaveBeenCalled();
  expect(mockConfig[FALLBACK_PROFILE_KEY]).toBe('{"version":2}');
  delete mockConfig[FALLBACK_PROFILE_KEY]; await press(tree, "Retry profile read");
  expect(button(tree, "Custom").props.disabled).toBe(false);
});

it("shows missing snapshot evidence without inventing primary or recommendations", async () => {
  jest.mocked(gatherModelExecutionSnapshot).mockRejectedValueOnce(new Error("reader unavailable"));
  const tree = await mount();
  expect(labels(tree)).toContain("Primary unavailable: model evidence not available");
  expect(labels(tree)).toContain("GPU: No recommendation");
  expect(labels(tree).some((s) => s.includes("Could not read model evidence"))).toBe(true);
  expect(setConfig).not.toHaveBeenCalled();
});

it.each([true, false])("shows and changes whether it asks before each step: %s", async (askBeforeFallback) => {
  const profile = defaultFallbackProfile(); profile.askBeforeFallback = askBeforeFallback;
  mockConfig[FALLBACK_PROFILE_KEY] = JSON.stringify(profile);
  const tree = await mount();
  const ask = () => tree.root.findByProps({ testID: "fallback-ask" }).props;
  expect(ask().accessibilityState.checked).toBe(askBeforeFallback);
  expect(labels(tree).some((s) => s.includes("not a confirmation of the currently loaded compute setting"))).toBe(true);
  expect(setConfig).not.toHaveBeenCalled();
  await act(async () => { ask().onPress(); });
  await press(tree, "Save profile");
  expect((await getFallbackProfile()).askBeforeFallback).toBe(!askBeforeFallback);
});

it("switches the list off, and starts the user's own from LODNARB's", async () => {
  const tree = await mount();
  await press(tree, "Off");
  expect(tree.root.findAllByProps({ testID: "fallback-lane-cpu" })).toHaveLength(0);
  await press(tree, "Save profile");
  expect((await getFallbackProfile()).mode).toBe("off");
  await press(tree, "Custom");
  await press(tree, "Start from LODNARB's list");
  await act(async () => { tree.root.findByProps({ testID: "fallback-qairt-none" }).props.onPress(); });
  await press(tree, "Save profile");
  const saved = await getFallbackProfile();
  // The smaller model is the second round, and the CPU of the first one can be left out.
  expect([saved.mode, saved.custom.qairt, saved.custom.cpu, saved.customThen!.cpu!.model.id]).toEqual(["custom", null, null, "cpu"]);
  await act(async () => { tree.root.findByProps({ testID: "fallback-then-cpu-none" }).props.onPress(); });
  await press(tree, "Save profile");
  expect((await getFallbackProfile()).customThen!.cpu).toBeNull();
});

it("keeps full long names/targets, marks radio selection and None, and exposes usable touch sizing", async () => {
  const next = snapshot();
  const row = next.input!.installed.find((m) => m.id === "hifi")!;
  row.displayName += "-with-a-very-long-installed-revision-and-quantization-name";
  row.targetSoc = "SM8850-AD"; row.chipsetOverride = true;
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue(next);
  const tree = await mount(); await press(tree, "Custom");
  const none = tree.root.findByProps({ testID: "fallback-htp-none" });
  expect(none.props.accessibilityState.selected).toBe(true);
  expect(StyleSheet.flatten(none.props.style).minHeight).toBeGreaterThanOrEqual(48);
  await act(async () => { tree.root.findByProps({ testID: "fallback-htp-hifi" }).props.onPress(); });
  const option = tree.root.findByProps({ testID: "fallback-htp-hifi" });
  expect(option.props.accessibilityState.selected).toBe(true);
  expect(tree.root.findByProps({ testID: "fallback-htp-none" }).props.accessibilityState.selected).toBe(false);
  expect(labels(tree)).toContain(row.displayName);
  const fullName = option.findAllByType(Text).find((t) => t.props.children[0] === row.displayName)!;
  expect(fullName.props.numberOfLines).toBeUndefined();
  expect(labels(tree).some((s) => s.includes("Target: SM8850-AD") && s.includes("Recorded chipset override: yes"))).toBe(true);
  expect(option.props.accessibilityRole).toBe("radio");
  expect(option.props.accessibilityState.checked).toBe(true);
  expect(labels(tree).some((s) => s.includes("Selecting a lane choice edits this profile"))).toBe(true);
});

it("renders No recommendation separately from No available models", async () => {
  const next = snapshot(); next.input!.installed = next.input!.installed.filter((m) => m.backend !== "geniex_llama_cpp");
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue(next);
  const tree = await mount();
  expect(labels(tree)).toContain("No recommendation");
  expect(labels(tree)).toContain("No available models");
  expect(labels(tree)).toContain("Selected:");
  expect(labels(tree)).toContain("Recommended:");
  expect(labels(tree)).toContain("Available choices:");
});

it("retains a saved choice on loss of session evidence, downgrading to Experimental", async () => {
  const profile = defaultFallbackProfile(); profile.mode = "custom";
  profile.custom.htp = buildFallbackChoices(snapshot().input).options.htp[0].selection;
  mockConfig[FALLBACK_PROFILE_KEY] = JSON.stringify(profile);
  const tree = await mount(); const next = snapshot(); next.input!.geniexCompute = [];
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue(next);
  await press(tree, "Refresh model evidence");
  expect(tree.root.findByProps({ testID: "fallback-htp-hifi" }).props.accessibilityState.checked).toBe(true);
  expect(labels(tree)).toContain("Experimental / YMMV — may fail or perform poorly");
  expect(labels(tree).some((s) => s.includes("Unavailable; not eligible"))).toBe(false);
  expect((await getFallbackProfile()).custom.htp).toEqual(profile.custom.htp);
  expect(setConfig).not.toHaveBeenCalled();
});

it("saves an experimental GPU choice only to the profile, leaving primary compute untouched", async () => {
  mockConfig["geniex_compute_unit:hifi"] = "npu";
  const tree = await mount(); await press(tree, "Custom"); 
  jest.spyOn(Alert, "alert").mockImplementationOnce((_t, _b, buttons) => buttons![0].onPress!());
  await select(tree, "gpu", "hifi");
  expect(mockConfig[FALLBACK_PROFILE_KEY]).toBeUndefined();
  jest.spyOn(Alert, "alert").mockImplementationOnce((_t, _b, buttons) => buttons!.at(-1)!.onPress!());
  await select(tree, "gpu", "hifi");
  await press(tree, "Save profile");
  expect((await getFallbackProfile()).custom.gpu?.computeUnit).toBe("gpu");
  expect(mockConfig["geniex_compute_unit:hifi"]).toBe("npu");
  expect(setConfig).toHaveBeenCalledTimes(1);
  expect(setConfig).toHaveBeenCalledWith(FALLBACK_PROFILE_KEY, expect.any(String));
});

// ── The Preview carries the thinking decision ──────────────────────────────
//
// The candidate rows showed a model's reasoning state; the saved Preview — the
// part a reader checks the profile against — printed a name and a lane only,
// dropping the one decision-relevant property the rows spell out.

/** Everything rendered from the "Preview (read only)" heading onwards. */
function previewLines(tree: ReactTestRenderer): string[] {
  const all = labels(tree);
  const at = all.findIndex((line) => line.startsWith("Preview (read only)"));
  expect(at).toBeGreaterThanOrEqual(0);
  return all.slice(at);
}

/** The snapshot above, with the CPU row made switchable and switched off. */
function switchableCpu(): ModelExecutionSnapshot {
  const snap = snapshot();
  const installed = [...snap.input!.installed];
  const cpu = installed[2];
  const template = {
    v: 2, scopeKey: thinkingScopeKey(cpu)!, derivedAt: 1, provenance: null, probeError: null,
    evidence: [{ source: "gguf-chat-template" as const, capability: "OPTIONAL_THINKING" as const,
      detail: "carries the reasoning switch enable_thinking", weak: false,
      switchNames: ["enable_thinking"] }],
  };
  installed[2] = { ...cpu, thinking: template, thinkingPreference: "off" };
  return { ...snap, input: { ...snap.input!, installed } };
}

it("names each Preview entry's thinking state, and the stored choice where it is in effect", async () => {
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue(switchableCpu());
  const tree = await mount();
  const preview = previewLines(tree).join("\n");
  // The CPU row: switchable by its own template, and switched off.
  expect(preview).toContain("Qwen3-1.7B / CPU");
  expect(preview).toContain("Thinking optional · Thinking off");
  // The QAIRT primary: identified as Qwen3-4B-Instruct-2507 by the model
  // manager's key, so the Preview says what it is rather than nothing.
  expect(preview).toContain("No thinking mode");
  // And the lane cards still say the same thing, from the same formatter.
  expect(cardLines(tree, "cpu")).toEqual(expect.arrayContaining(["Thinking off"]));
});

it("says nothing about thinking for a lane with no saved or recommended model", async () => {
  jest.mocked(gatherModelExecutionSnapshot).mockResolvedValue(switchableCpu());
  const tree = await mount();
  await press(tree, "Custom");
  const preview = previewLines(tree).join("\n");
  // Custom mode starts with empty slots: four "None" lines and no claim about
  // a model's reasoning channel, because no model is chosen to have one.
  expect(preview).toContain("None");
  expect(preview).not.toContain("Thinking optional · Thinking off");
});

it("shows an error instead of an unhandled rejection when confirming a target fails", async () => {
  const { confirmNpuTarget } = require("../../lib/models/npu-fit-prompt") as {
    confirmNpuTarget: jest.Mock;
  };
  confirmNpuTarget.mockRejectedValueOnce(new Error("confirm crashed"));
  const tree = await mount();
  await press(tree, "Custom");
  await select(tree, "cpu", "cpu");
  expect(labels(tree).join("|")).toContain("confirm crashed");
});
