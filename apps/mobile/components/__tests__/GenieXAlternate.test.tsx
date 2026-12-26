// G22-M1 UI: who is offered "Run with GenieX (experimental)", what the dialog
// offers, and how the compute selector treats a path registration — every mode
// labelled experimental, HTP/hybrid not offered for a K-quant (with the reason),
// and no inherited default.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Text, TouchableOpacity } from "react-native";
import {
  GenieXAlternateAction, GenieXAlternateFacts, genieXAlternateOffer, offersGenieXAlternate,
} from "../GenieXAlternateAction";
import { GenieXComputeSelector } from "../GenieXComputeSelector";
import { model } from "../../lib/diagnostics/__tests__/execution-plan-fixtures";
import type { InstalledModel } from "../../lib/models/types";

const mockConfig: Record<string, string> = {};
jest.mock("../../lib/models/npu-fit-prompt", () => ({
  confirmNpuUse: jest.fn(async () => true),
  confirmNpuTarget: jest.fn(async () => true),
  confirmNpuActivation: jest.fn(async () => true),
}));
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => { mockConfig[key] = value; }),
}));
const mockPreview = jest.fn();
const mockRegister = jest.fn(async () => "alt");
const mockState: Record<string, unknown> = {};
jest.mock("../../lib/store/model-store", () => ({
  useModelStore: (select: (s: Record<string, unknown>) => unknown) => select(mockState),
}));
jest.mock("../../lib/llm/llm-engine", () => ({
  getModelInfo: () => ({ loaded: false }),
  loadedBackendId: () => null,
  loadedSession: () => null,
}));
let mockInBuild = true;
jest.mock("../../lib/native/npu", () => ({
  ...jest.requireActual("../../lib/native/npu"),
  isNpuBuild: () => mockInBuild,
}));

const PATH = "file:///docs/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf";
const orig = (over: Partial<InstalledModel> = {}) => model("orig", { filePath: PATH, quant: "Q4_K_M", ...over });
const alt = (over: Partial<InstalledModel> = {}) => model("alt", {
  filePath: PATH, quant: "Q4_K_M", backend: "geniex_llama_cpp", runtimeModelName: null,
  sharedArtifactOf: "orig", ggufFileType: 15, displayName: "Qwen3 (GenieX)", ...over,
});

const trees: ReactTestRenderer[] = [];
async function mount(node: React.ReactElement) {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = renderer.create(node); });
  trees.push(tree);
  return tree;
}
const texts = (t: ReactTestRenderer) => t.root.findAllByType(Text).map((x) => React.Children.toArray(x.props.children).join(""));
const radio = (t: ReactTestRenderer, label: string) =>
  t.root.findAllByType(TouchableOpacity).find((n) => n.props.accessibilityLabel === label)!;

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockConfig.geniex_compute_unit = "hybrid";
  mockInBuild = true;
  Object.assign(mockState, {
    installed: [orig()], activating: null, unloading: false, reloadActive: jest.fn(), npu: undefined,
    previewGenieXAlternate: mockPreview, registerGenieXAlternate: mockRegister,
  });
});
afterEach(async () => {
  await act(async () => { while (trees.length) trees.pop()!.unmount(); });
});

describe("offersGenieXAlternate", () => {
  it("offers it on a ready llama.cpp GGUF in a GenieX build only", () => {
    expect(offersGenieXAlternate(orig(), [orig()], true)).toBe(true);
    expect(offersGenieXAlternate(orig(), [orig()], false)).toBe(false);
    expect(offersGenieXAlternate(orig({ state: "downloading" }), [], true)).toBe(false);
    expect(offersGenieXAlternate(alt(), [], true)).toBe(false);
    // Embeddings stay on llama.cpp; router models have their own lifecycle.
    expect(offersGenieXAlternate(orig({ role: "embedding" }), [], true)).toBe(false);
    expect(offersGenieXAlternate(orig({ role: "router" }), [], true)).toBe(false);
    expect(offersGenieXAlternate(orig({ backend: "qualcomm_npu", artifact: "qairt_context" }), [], true)).toBe(false);
  });

  it("does not offer a second registration", () => {
    expect(offersGenieXAlternate(orig(), [orig(), alt()], true)).toBe(false);
  });
});

describe("genieXAlternateOffer (A1, 0.4.1.1218)", () => {
  it("offers the action on an active, pre-migration-21 row", () => {
    expect(genieXAlternateOffer(orig({ isActive: true, sharedArtifactOf: null, ggufFileType: null }), [], true))
      .toEqual({ show: "action" });
  });

  it("gives a reason, not silence, for a chat GGUF that cannot be registered now", () => {
    expect(genieXAlternateOffer(orig(), [orig(), alt()], true)).toEqual({
      show: "reason", reason: 'GenieX: already registered as "Qwen3 (GenieX)" (listed under Installed).' });
    expect(genieXAlternateOffer(orig({ state: "verifying" }), [], true)).toEqual({
      show: "reason", reason: "Run with GenieX (experimental) is offered once this model is ready." });
  });

  it("draws nothing where the action does not apply", () => {
    expect(genieXAlternateOffer(orig(), [], false)).toEqual({ show: "none" });
    expect(genieXAlternateOffer(alt(), [], true)).toEqual({ show: "none" });
    expect(genieXAlternateOffer(orig({ role: "embedding" }), [], true)).toEqual({ show: "none" });
    expect(genieXAlternateOffer(orig({ backend: "qualcomm_npu", artifact: "qairt_context" }), [], true)).toEqual({ show: "none" });
  });

  it("renders the reason line in place of the button", async () => {
    Object.assign(mockState, { installed: [orig(), alt()] });
    const t = await mount(<GenieXAlternateAction model={orig()} />);
    expect(t.root.findAllByType(TouchableOpacity)).toHaveLength(0);
    expect(texts(t)).toEqual(['GenieX: already registered as "Qwen3 (GenieX)" (listed under Installed).']);
  });
});

// G22-M2 (D-M2-5): the registration asks in the shared compute chooser, which
// lists all four units, rather than a three-button Alert that held CPU and GPU.
const option = (t: ReactTestRenderer, key: string) =>
  t.root.findAll((n) => n.type === TouchableOpacity && n.props.testID === `chooser-option-${key}`)[0];
const confirm = (t: ReactTestRenderer) =>
  t.root.findAll((n) => n.type === TouchableOpacity && n.props.testID === "chooser-confirm")[0];

describe("the registration chooser", () => {
  it("states the metadata quantization, offers four units with HTP/hybrid disabled for Q4_K_M, and preselects nothing", async () => {
    mockPreview.mockResolvedValueOnce({ ok: true, quant: "Q4_K_M", fileType: 15, warnings: [] });
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const t = await mount(<GenieXAlternateAction model={orig()} />);
    await act(async () => { await radio(t, "Run with GenieX (experimental)").props.onPress(); });
    expect(alert).not.toHaveBeenCalled();
    const body = texts(t).join(" | ");
    expect(body).toMatch(/GGUF metadata\): Q4_K_M/);
    expect(body).toMatch(/not copied or moved/);
    expect(body).toMatch(/HTP and hybrid are not offered/);
    expect(body).toMatch(/Nothing falls back to llama\.cpp CPU automatically/);
    for (const unit of ["cpu", "gpu"]) expect(option(t, `geniex:${unit}`).props.disabled).toBe(false);
    for (const unit of ["npu", "hybrid"]) expect(option(t, `geniex:${unit}`).props.disabled).toBe(true);
    expect(texts(t).filter((x) => /^Not offered: Q4_K_M has no Hexagon/.test(x))).toHaveLength(2);
    // Nothing chosen yet: the confirm button cannot register anything.
    expect(confirm(t).props.disabled).toBe(true);
    // A disabled unit cannot be picked.
    await act(async () => { option(t, "geniex:npu").props.onPress?.(); });
    expect(confirm(t).props.disabled).toBe(true);
    await act(async () => { option(t, "geniex:gpu").props.onPress(); });
    expect(mockRegister).not.toHaveBeenCalled();
    await act(async () => { confirm(t).props.onPress(); });
    expect(mockRegister).toHaveBeenCalledWith("orig", "gpu");
  });

  it("offers HTP and HTP + CPU hybrid directly for a Q4_0 file", async () => {
    mockPreview.mockResolvedValueOnce({ ok: true, quant: "Q4_0", fileType: 2, warnings: [] });
    const t = await mount(<GenieXAlternateAction model={orig({ hfFile: "x-Q4_0.gguf" })} />);
    await act(async () => { await radio(t, "Run with GenieX (experimental)").props.onPress(); });
    for (const unit of ["cpu", "gpu", "npu", "hybrid"]) expect(option(t, `geniex:${unit}`).props.disabled).toBe(false);
    await act(async () => { option(t, "geniex:hybrid").props.onPress(); });
    await act(async () => { confirm(t).props.onPress(); });
    expect(mockRegister).toHaveBeenCalledWith("orig", "hybrid");
  });

  it("disables every unit, with the runtime's reason, when GenieX did not start on this device", async () => {
    Object.assign(mockState, { npu: { inBuild: true, probed: true, available: false, reason: "no HTP session" } });
    mockPreview.mockResolvedValueOnce({ ok: true, quant: "Q4_0", fileType: 2, warnings: [] });
    const t = await mount(<GenieXAlternateAction model={orig()} />);
    await act(async () => { await radio(t, "Run with GenieX (experimental)").props.onPress(); });
    for (const unit of ["cpu", "gpu", "npu", "hybrid"]) expect(option(t, `geniex:${unit}`).props.disabled).toBe(true);
    expect(texts(t)).toContain("Not offered: The GenieX runtime did not start on this device: no HTP session");
  });

  it("Cancel registers nothing", async () => {
    mockPreview.mockResolvedValueOnce({ ok: true, quant: "Q4_0", fileType: 2, warnings: [] });
    const t = await mount(<GenieXAlternateAction model={orig()} />);
    await act(async () => { await radio(t, "Run with GenieX (experimental)").props.onPress(); });
    await act(async () => { option(t, "geniex:npu").props.onPress(); });
    await act(async () => {
      t.root.findAll((n) => n.type === TouchableOpacity && n.props.testID === "chooser-cancel")[0].props.onPress();
    });
    expect(mockRegister).not.toHaveBeenCalled();
    expect(option(t, "geniex:npu")).toBeUndefined();
  });

  it("shows a refusal and registers nothing", async () => {
    mockPreview.mockResolvedValueOnce({ ok: false, reason: "The file name says Q4_K_M but its metadata declares Q4_0. Not registered." });
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const t = await mount(<GenieXAlternateAction model={orig()} />);
    await act(async () => { await radio(t, "Run with GenieX (experimental)").props.onPress(); });
    expect(alert).toHaveBeenCalledWith("Cannot run with GenieX", expect.stringMatching(/metadata declares Q4_0/));
    expect(mockRegister).not.toHaveBeenCalled();
  });
});

describe("the selector on a path registration", () => {
  it("labels every mode experimental, disables HTP and hybrid for Q4_K_M with the reason, and inherits no default", async () => {
    const t = await mount(<GenieXComputeSelector model={alt()} />);
    const all = texts(t);
    expect(all).toContain("Selected: None chosen yet: choose one before loading");
    expect(all.filter((x) => x.endsWith(" · experimental"))).toHaveLength(4);
    expect(all.filter((x) => /^Not offered: Q4_K_M has no Hexagon/.test(x))).toHaveLength(2);
    expect(radio(t, "HTP / NPU only (experimental)").props.disabled).toBe(true);
    expect(radio(t, "HTP + CPU hybrid (experimental)").props.disabled).toBe(true);
    expect(radio(t, "Adreno GPU (OpenCL) (experimental)").props.disabled).toBe(false);
    await act(async () => { await radio(t, "Adreno GPU (OpenCL) (experimental)").props.onPress(); });
    expect(mockConfig["geniex_compute_unit:alt"]).toBe("gpu");
  });

  it("offers HTP and hybrid for a Q4_0 path registration", async () => {
    const t = await mount(<GenieXComputeSelector model={alt({ quant: "Q4_0", ggufFileType: 2 })} />);
    expect(radio(t, "HTP / NPU only (experimental)").props.disabled).toBe(false);
    expect(radio(t, "HTP + CPU hybrid (experimental)").props.disabled).toBe(false);
  });

  it("is still not shown for an ordinary llama.cpp GGUF", async () => {
    const t = await mount(<GenieXComputeSelector model={orig()} />);
    expect(t.toJSON()).toBeNull();
  });

  it("shows the facts line naming the shared file's owner", async () => {
    Object.assign(mockState, { installed: [orig({ displayName: "Qwen3 4B" }), alt()] });
    const t = await mount(<GenieXAlternateFacts model={alt()} />);
    expect(texts(t)).toEqual(expect.arrayContaining([
      "Backend: GenieX llama.cpp · EXPERIMENTAL",
      "Quantization (GGUF metadata): Q4_K_M (file_type 15)",
      "Shares its file with: Qwen3 4B",
    ]));
  });
});
