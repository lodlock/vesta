import React from "react";
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Text, TouchableOpacity } from "react-native";
import ModelsScreen from "../models";
import { ModelName } from "../../components/ModelName";
import { useModelStore } from "../../lib/store/model-store";
import { CATALOG } from "../../lib/models/catalog";
import { NPU_CATALOG, pullIdentifier } from "../../lib/models/npu-catalog";
import { hubModelLabel, type HubModel } from "../../lib/models/npu-hub";
import type { InstalledModel } from "../../lib/models/types";
import { genieXModelComputeKey } from "../../lib/models/geniex-compute";
import { setConfig } from "../../lib/storage/database";
import {
  THINKING_RECORD_VERSION,
  thinkingScopeKey,
  type ThinkingStructuralRecord,
} from "../../lib/models/thinking-capability";

// Only the store boundary is replaced: render the real Models screen, its
// compatibility breakdown, InstalledRow and all existing action controls.
// This suite describes a build that has GenieX.
jest.mock("../../lib/native/npu", () => ({
  ...jest.requireActual("../../lib/native/npu"),
  isNpuBuild: () => true,
}));
jest.mock("../../lib/models/npu-fit-prompt", () => ({
  confirmNpuUse: jest.fn(async () => true),
  confirmNpuTarget: jest.fn(async () => true),
  confirmNpuActivation: jest.fn(async () => true),
}));
jest.mock("../../lib/store/model-store", () => ({
  useModelStore: (selector: (state: typeof mockState) => unknown) => selector(mockState),
}));
jest.mock("expo-document-picker", () => ({ getDocumentAsync: jest.fn() }));
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async () => null),
  setConfig: jest.fn(async () => {}),
}));

let mockState: ReturnType<typeof useModelStore.getState>;
let tree: ReactTestRenderer;

function model(id: string, overrides: Partial<InstalledModel> = {}): InstalledModel {
  return {
    id, displayName: id, hfRepo: null, hfFile: null,
    filePath: `/models/${id}`, quant: "w4a16", sizeBytes: 100,
    minRamMb: 4096, chatTemplate: null, contextSize: 4096, role: "primary",
    state: "ready", resumeToken: null, sha256: null, trust: "unverified",
    backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850",
    runtimeVersion: "2.45", runtimeModelName: `qualcomm/${id}`,
    tokenizerPath: null, bundleFiles: [{ path: "weights.bin", sizeBytes: 100, sha256: null }],
    chipsetOverride: false, thinking: null, thinkingPreference: null, isActive: false, createdAt: 0,
    ...overrides,
  };
}

const QWEN = model("Qwen3-1.7B");
const IMPORTED = model("Qwen3-4B For Galaxy", {
  runtimeModelName: "imported/qwen3-4b-w4a16-sm8850-ad",
  targetSoc: "SM8850-AD", chipsetOverride: true, trust: "user_supplied_baseline",
});

function hub(models: HubModel[]) {
  mockState.npuHub = { snapshot: { models, checkedAt: 1, cached: true }, checking: false, error: null };
}

async function renderScreen(rows: InstalledModel[]) {
  mockState.installed = rows;
  await act(async () => { tree = renderer.create(<ModelsScreen />); });
}

function textLines(node: ReactTestInstance = tree.root): string[] {
  return node.findAllByType(Text).map((t) =>
    React.Children.toArray(t.props.children).filter((c) => typeof c === "string" || typeof c === "number").join(""),
  );
}

function installedRow(row: InstalledModel) {
  return tree.root.findAll((node) => typeof node.type === "function" &&
    node.type.name === "InstalledRow" && node.props.model.id === row.id);
}

function button(node: ReactTestInstance, label: string) {
  return node.findAllByType(TouchableOpacity).find((b) => textLines(b).includes(label))!;
}

beforeEach(() => {
  mockState = {
    installed: [], caps: null, freeBytes: null, busy: false, error: null,
    thinkingObservations: {},
    progress: {}, importing: null, cancelImport: jest.fn(), activating: null, unloading: false, runtimeFault: null,
    activationErrors: {}, npuInstallErrors: {}, npuCanceling: {},
    npuCatalog: [], npuPullability: null,
    npu: {
      inBuild: true, probed: true, available: true, reason: null,
      soc: "SM8850", canonicalSoc: "SM8850", runtimeChipset: null,
      runtimeVersion: "2.45", chipsets: [],
    },
    npuHub: { snapshot: null, checking: false, error: null },
    refresh: jest.fn(), loadThinkingEvidence: jest.fn(async () => {}),
    setThinkingPreference: jest.fn(async () => {}),
    loadCachedNpuHub: jest.fn(), loadNpuHub: jest.fn(),
    downloadFromCatalog: jest.fn(), downloadFromRepo: jest.fn(),
    importLocalModel: jest.fn(), importNpuBundle: jest.fn(),
    installNpuModel: jest.fn(), installHubModel: jest.fn(),
    activate: jest.fn(), unload: jest.fn(), cancel: jest.fn(),
    continueDownload: jest.fn(async () => {}),
    remove: jest.fn(async () => {}), verifyIntegrity: jest.fn(),
    verifyNpuBundle: jest.fn(), clearError: jest.fn(),
  } as unknown as typeof mockState;
});

it("says why a model that is too large did not load, and asks before loading it", async () => {
  const row = model("Big", { backend: "llama_cpp", artifact: "gguf", runtimeModelName: null, bundleFiles: [], sizeBytes: 21.2e9 });
  mockState.caps = { totalRamMb: 15_300 } as never;
  await renderScreen([row]);
  const [card] = installedRow(row);
  expect(textLines(card).join(" ")).toMatch(/At 19\.7 GB, this model is too large .* A smaller version/);
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  await act(async () => { button(card, "Use this model").props.onPress(); });
  expect(mockState.activate).not.toHaveBeenCalled();
  await act(async () => { alert.mock.calls[0][2]![1].onPress!(); });
  expect(mockState.activate).toHaveBeenCalledWith("Big");
  alert.mockRestore();
});

it("shows a running import with Cancel", async () => {
  mockState.importing = { name: "big.gguf", phase: "copy", bytesWritten: 5e9, bytesTotal: 20e9, etaSeconds: 60 };
  await renderScreen([]);
  expect(textLines(tree.root)).toContain("Copying big.gguf");
  await act(async () => { button(tree.root, "Cancel").props.onPress(); });
  expect(mockState.cancelImport).toHaveBeenCalled();
});

it("offers Continue for a download that stopped, and no Verify", async () => {
  const row = model("Big", { backend: "llama_cpp", artifact: "gguf", runtimeModelName: null, bundleFiles: [],
    hfRepo: "org/repo", hfFile: "big.gguf", state: "error", resumeToken: "700", sha256: "a".repeat(64) });
  await renderScreen([row]);
  const [card] = installedRow(row);
  expect(textLines(card)).toContain("The download stopped before it was complete. What has arrived is kept.");
  expect(button(card, "Verify")).toBeUndefined();
  await act(async () => { button(card, "Continue").props.onPress(); });
  expect(mockState.continueDownload).toHaveBeenCalledWith("Big");
});

it("shows Canceling… on an installed row download when cancel is in flight", async () => {
  const row = model("Qwen3-1.7B", { state: "downloading" });
  mockState.progress = {
    [row.id]: {
      modelId: row.id,
      status: "downloading",
      bytesWritten: 50,
      bytesTotal: 100,
      bytesPerSec: 5,
      etaSeconds: 10,
    },
  };
  mockState.npuCanceling = { [row.id]: true };
  await renderScreen([row]);
  const [card] = installedRow(row);
  expect(textLines(card)).toContain("Canceling…");
});

it("disables Check hub while a hub check is already running", async () => {
  mockState.npuHub = { snapshot: null, checking: true, error: null };
  await renderScreen([]);
  const checkBtn = button(tree.root, "Check hub");
  expect(checkBtn).toBeDefined();
  expect(checkBtn.props.disabled).toBe(true);
});

afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  jest.restoreAllMocks();
});

it("renders the installed Qualcomm models when the cached Hub has zero compatible models", async () => {
  const rows = [QWEN, model("Qwen3-0.6B"), model("Intern3.5-VL-2B"), model("Gemma-4-E4B-it")];
  hub(rows.map((m) => ({ name: m.runtimeModelName!, modelType: "LLM",
    chipsets: ["qualcomm-snapdragon-8-elite-gen5"] })));
  await renderScreen(rows);
  expect(textLines()).toContain("0 compatible with SM8850 · 4 for other chipsets");
  expect(textLines()).toContain("Installed NPU models");
  rows.forEach((m) => {
    expect(installedRow(m)).toHaveLength(1);
    expect(button(installedRow(m)[0], "Use this model")).toBeDefined();
    expect(button(installedRow(m)[0], "Verify")).toBeDefined();
    expect(button(installedRow(m)[0], "Delete")).toBeDefined();
  });
});

it("exposes primary compute choices on the installed HiFi GGUF row independently of the Hub", async () => {
  const hifi = model("hifi", {
    displayName: "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0", artifact: "gguf",
    backend: "geniex_llama_cpp", runtimeModelName: "local/hifi", targetSoc: null, quant: "Q4_0",
  });
  await renderScreen([hifi, QWEN]);
  const row = installedRow(hifi)[0];
  expect(button(row, "Automatic").props.accessibilityState.checked).toBe(true);
  await act(async () => { await button(row, "NPU only").props.onPress(); });
  expect(setConfig).toHaveBeenCalledWith(genieXModelComputeKey(hifi.id), "npu");
  expect(button(row, "NPU only").props.accessibilityState.checked).toBe(true);
  expect(button(installedRow(QWEN)[0], "NPU only").props.disabled).toBe(true);
  expect(mockState.activate).not.toHaveBeenCalled();
});

it("keeps imported Galaxy override and generic Qualcomm provenance distinct", async () => {
  await renderScreen([QWEN, IMPORTED]);
  expect(installedRow(IMPORTED)).toHaveLength(1);
  expect(textLines(installedRow(QWEN)[0])).toEqual(expect.arrayContaining([
    "Target: SM8850", "Manager key: qualcomm/Qwen3-1.7B", "Chipset override: none",
  ]));
  expect(textLines(installedRow(IMPORTED)[0])).toEqual(expect.arrayContaining([
    "Target: SM8850-AD", `Manager key: ${IMPORTED.runtimeModelName}`,
    "Chipset override: recorded for local import", "Source: Local file",
  ]));
});

it("includes other LODNARB-owned NPU rows without a runtime-key prefix requirement", async () => {
  const other = model("Other bundle", { artifact: "geniex_bundle", runtimeModelName: "custom/bundle" });
  const legacy = model("Legacy bundle", { runtimeModelName: null, state: "error" });
  await renderScreen([other, legacy]);
  expect(installedRow(other)).toHaveLength(1);
  expect(installedRow(legacy)).toHaveLength(1);
  expect(button(installedRow(legacy)[0], "Verify")).toBeDefined();
});

it("does not duplicate an installed row represented by a visible compatible Hub card", async () => {
  hub([{ name: QWEN.runtimeModelName!, modelType: "LLM", chipsets: ["SM8850"] }]);
  await renderScreen([QWEN]);
  expect(installedRow(QWEN)).toHaveLength(0);
  const section = tree.root.find((n) => typeof n.type === "function" && n.type.name === "HubCatalogSection");
  expect(section.findAllByType(ModelName).filter((n) => n.props.name === hubModelLabel(QWEN.runtimeModelName!))).toHaveLength(1);
  expect(textLines()).not.toContain("Installed NPU models");
  expect(button(section, "Use this model")).toBeDefined();
  expect(button(section, "Verify")).toBeDefined();
  expect(button(section, "Delete")).toBeDefined();
});

it.each(["catalog", "pull"])("keeps a delisted curated installation manageable by its %s key", async (key) => {
  const curated = NPU_CATALOG[0];
  const row = model("Generic Qwen", {
    runtimeModelName: key === "catalog" ? curated.modelName : pullIdentifier(curated),
  });
  mockState.npuCatalog = [curated];
  hub([]);
  const before = JSON.stringify([row, IMPORTED]);
  await renderScreen([row, IMPORTED]);
  const section = tree.root.find((n) => typeof n.type === "function" && n.type.name === "NpuSection");
  expect(installedRow(row)).toHaveLength(0);
  expect(installedRow(IMPORTED)).toHaveLength(1);
  expect(button(section, "Use this model")).toBeDefined();
  expect(button(section, "Verify")).toBeDefined();
  expect(button(section, "Delete")).toBeDefined();
  expect(button(section, "Install")).toBeUndefined();
  expect(JSON.stringify(mockState.installed)).toBe(before);
  await act(async () => button(section, "Use this model").props.onPress());
  expect(mockState.activate).toHaveBeenCalledWith(row.id);
  await act(async () => button(section, "Verify").props.onPress());
  expect(mockState.verifyNpuBundle).toHaveBeenCalledWith(row.id);
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  await act(async () => button(section, "Delete").props.onPress());
  await act(async () => alert.mock.calls[0][2]!.find((a) => a.style === "destructive")!.onPress!());
  expect(mockState.remove).toHaveBeenCalledWith(row.id);
  expect(mockState.installNpuModel).not.toHaveBeenCalled();
});

it("offers no activation for a non-installed unavailable curated card", async () => {
  mockState.npuCatalog = [NPU_CATALOG[0]];
  hub([]);
  await renderScreen([]);
  const section = tree.root.find((n) => typeof n.type === "function" && n.type.name === "NpuSection");
  expect(textLines(section).some((t) => t.startsWith("Not currently available from Qualcomm Hub"))).toBe(true);
  ["Use this model", "Verify", "Delete", "Install"].forEach((label) => {
    expect(button(section, label)).toBeUndefined();
  });
});

it("provides management only once when both curated and Hub cards describe the installation", async () => {
  const curated = NPU_CATALOG[0];
  const row = model("Generic Qwen", { runtimeModelName: curated.modelName });
  mockState.npuCatalog = [curated];
  hub([{ name: curated.modelName, modelType: "LLM", chipsets: ["SM8850"] }]);
  await renderScreen([row]);
  expect(installedRow(row)).toHaveLength(0);
  ["Use this model", "Verify", "Delete"].forEach((label) => {
    expect(tree.root.findAllByType(TouchableOpacity).filter((b) => textLines(b).includes(label))).toHaveLength(1);
  });
  const section = tree.root.find((n) => typeof n.type === "function" && n.type.name === "HubCatalogSection");
  expect(textLines(section)).toContain("Manage this installed model in the Qualcomm NPU card above.");
  expect(button(section, "Install")).toBeUndefined();
});

it("keeps catalog-key and pull-key installations as separate rows when both exist", async () => {
  const curated = NPU_CATALOG[0];
  const generic = model("Generic Qwen", { runtimeModelName: curated.modelName });
  const pulled = model("Pulled Qwen", { runtimeModelName: pullIdentifier(curated) });
  mockState.npuCatalog = [curated];
  hub([]);
  await renderScreen([generic, pulled]);
  expect(installedRow(generic)).toHaveLength(1);
  expect(installedRow(pulled)).toHaveLength(0);
  const section = tree.root.find((n) => typeof n.type === "function" && n.type.name === "NpuSection");
  await act(async () => button(section, "Use this model").props.onPress());
  expect(mockState.activate).toHaveBeenLastCalledWith(pulled.id);
  await act(async () => button(installedRow(generic)[0], "Use this model").props.onPress());
  expect(mockState.activate).toHaveBeenLastCalledWith(generic.id);
});

it("does not attach a different target or artifact to the curated card", async () => {
  const curated = NPU_CATALOG[0];
  mockState.npuCatalog = [curated];
  const rows = [
    model("Galaxy same key", { runtimeModelName: pullIdentifier(curated), targetSoc: "SM8850-AD" }),
    model("Different artifact", { runtimeModelName: curated.modelName, artifact: "geniex_bundle" }),
  ];
  hub([]);
  await renderScreen(rows);
  rows.forEach((row) => {
    expect(installedRow(row)).toHaveLength(1);
    ["Use this model", "Verify", "Delete"].forEach((label) => expect(button(installedRow(row)[0], label)).toBeDefined());
  });
});

it("keeps the installed row when its curated card is hidden for this device", async () => {
  const row = model("Generic Qwen", { runtimeModelName: NPU_CATALOG[0].modelName });
  mockState.npuCatalog = [];
  hub([{ name: row.runtimeModelName!, modelType: "LLM", chipsets: ["SM8850-AD"] }]);
  await renderScreen([row]);
  expect(installedRow(row)).toHaveLength(1);
  ["Use this model", "Verify", "Delete"].forEach((label) => expect(button(installedRow(row)[0], label)).toBeDefined());
});

it("dedupes a visible curated card by its pull identifier, preserving a separate import", async () => {
  const curated = NPU_CATALOG[0];
  const row = model("Curated Qwen", { runtimeModelName: pullIdentifier(curated) });
  mockState.npuCatalog = [curated];
  await renderScreen([row, IMPORTED]);
  expect(installedRow(row)).toHaveLength(0);
  expect(installedRow(IMPORTED)).toHaveLength(1);
  const section = tree.root.find((n) => typeof n.type === "function" && n.type.name === "NpuSection");
  expect(section.findAllByType(ModelName).filter((n) => n.props.name === curated.displayName)).toHaveLength(1);
});

it.each([true, false])("runtime unavailable (inBuild=%s) does not hide installed management rows", async (inBuild) => {
  mockState.npu = { ...mockState.npu, inBuild, available: false, reason: "Runtime unavailable" };
  // Even stale matching Hub/curated data must not suppress a row when those
  // sections render no model cards.
  const curated = NPU_CATALOG[0];
  const row = model("Curated Qwen", { runtimeModelName: pullIdentifier(curated) });
  mockState.npuCatalog = [curated];
  hub([QWEN, row].map((m) => ({ name: m.runtimeModelName!, modelType: "LLM", chipsets: ["SM8850"] })));
  await renderScreen([QWEN, row, IMPORTED]);
  [QWEN, row, IMPORTED].forEach((m) => {
    expect(installedRow(m)).toHaveLength(1);
    expect(button(installedRow(m)[0], "Delete")).toBeDefined();
  });
});

it("dedupes only the actual row attached to a card, not every row with the same key", async () => {
  const second = { ...QWEN, id: "second", targetSoc: "SM8850-AD" };
  hub([{ name: QWEN.runtimeModelName!, modelType: "LLM", chipsets: ["SM8850"] }]);
  await renderScreen([QWEN, second]);
  expect(installedRow(QWEN)).toHaveLength(0);
  expect(installedRow(second)).toHaveLength(1);
});

it("preserves non-NPU Installed and Recommended behavior", async () => {
  const local = model("Local GGUF", { backend: "llama_cpp", artifact: "gguf", runtimeModelName: null });
  // A real catalog download (G22-M2 keys a card by repository AND file).
  const catalog = model("Catalog GGUF", {
    backend: "llama_cpp", artifact: "gguf", runtimeModelName: null,
    hfRepo: CATALOG[0].hfRepo, hfFile: CATALOG[0].preferredFile,
  });
  await renderScreen([local, catalog]);
  expect(installedRow(local)).toHaveLength(1);
  expect(installedRow(catalog)).toHaveLength(0);
  expect(textLines()).toContain("Installed");
  expect(textLines()).not.toContain("Installed NPU models");
  expect(textLines(installedRow(local)[0]).some((t) => t.startsWith("Manager key:"))).toBe(false);
});

it("does not execute actions or mutate rows on render; existing handlers run only on taps", async () => {
  const before = JSON.stringify([QWEN, IMPORTED]);
  await renderScreen([QWEN, IMPORTED]);
  expect(JSON.stringify(mockState.installed)).toBe(before);
  [mockState.activate, mockState.remove, mockState.verifyNpuBundle, mockState.verifyIntegrity,
    mockState.installHubModel, mockState.installNpuModel, mockState.loadNpuHub].forEach((action) => {
    expect(action).not.toHaveBeenCalled();
  });
  const row = installedRow(QWEN)[0];
  await act(async () => button(row, "Use this model").props.onPress());
  expect(mockState.activate).toHaveBeenCalledWith(QWEN.id);
  await act(async () => button(row, "Verify").props.onPress());
  expect(mockState.verifyNpuBundle).toHaveBeenCalledWith(QWEN.id);
  expect(mockState.verifyIntegrity).not.toHaveBeenCalled();
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  await act(async () => button(row, "Delete").props.onPress());
  expect(mockState.remove).not.toHaveBeenCalled();
  const actions = alert.mock.calls[0][2]!;
  await act(async () => actions.find((a) => a.style === "destructive")!.onPress!());
  expect(mockState.remove).toHaveBeenCalledWith(QWEN.id);
});

// ── The per-model reasoning control ─────────────────────────────────────────
//
// Three rows, three different answers, one screen. The row that got this wrong
// on the device is the third: a QAIRT package of Qwen3-4B-Instruct-2507, read
// as "Thinking" from a template that only parses reasoning out of history.

/** A GGUF whose OWN template carries Qwen3's `enable_thinking`. */
const OPTIONAL_TEMPLATE =
  "{%- if add_generation_prompt %}{{- '<|im_start|>assistant\\n' }}" +
  "{%- if enable_thinking is defined and enable_thinking is false %}" +
  "{{- '<think>\\n\\n</think>\\n\\n' }}{%- endif %}{%- endif %}";

function templateRecord(m: InstalledModel, template: string): ThinkingStructuralRecord {
  return {
    v: THINKING_RECORD_VERSION, scopeKey: thinkingScopeKey(m)!, derivedAt: 1,
    provenance: null, probeError: null,
    evidence: [{
      source: "gguf-chat-template",
      capability: "OPTIONAL_THINKING",
      detail: `GGUF metadata key \`tokenizer.chat_template\` carries the reasoning switch enable_thinking.`,
      weak: false,
      switchNames: ["enable_thinking"],
    }],
  };
}

it("offers the reasoning control on a switchable GGUF row, and persists the choice", async () => {
  const base = model("qwen-1.7b-gguf", {
    displayName: "Qwen3 1.7B", artifact: "gguf", backend: "llama_cpp",
    targetSoc: null, quant: "Q4_K_M", runtimeModelName: null, bundleFiles: [],
  });
  const row = { ...base, thinking: templateRecord(base, OPTIONAL_TEMPLATE) };
  await renderScreen([row]);
  const card = installedRow(row)[0];
  expect(textLines(card)).toEqual(expect.arrayContaining(["Thinking optional"]));

  const pill = (label: string) => card.findAllByType(TouchableOpacity)
    .find((b) => b.props.accessibilityLabel === `Reasoning: ${label}`)!;
  expect(pill("Model default").props.accessibilityState.checked).toBe(true);
  await act(async () => { pill("Thinking off").props.onPress(); });
  expect(mockState.setThinkingPreference).toHaveBeenCalledWith(row.id, "off");
  // And back to the model's own default, which is a choice of its own.
  await act(async () => { pill("Model default").props.onPress(); });
  expect(mockState.setThinkingPreference).toHaveBeenLastCalledWith(row.id, null);
  // Nothing about a reasoning setting activates or unloads anything.
  expect(mockState.activate).not.toHaveBeenCalled();
  expect(mockState.unload).not.toHaveBeenCalled();
});

it("marks the stored choice on the row it belongs to", async () => {
  const base = model("qwen-1.7b-gguf", {
    displayName: "Qwen3 1.7B", artifact: "gguf", backend: "llama_cpp",
    targetSoc: null, runtimeModelName: null, bundleFiles: [],
  });
  const row = { ...base, thinking: templateRecord(base, OPTIONAL_TEMPLATE),
    thinkingPreference: "on" as const };
  await renderScreen([row]);
  const card = installedRow(row)[0];
  const checked = card.findAllByType(TouchableOpacity)
    .filter((b) => String(b.props.accessibilityLabel ?? "").startsWith("Reasoning: "))
    .filter((b) => b.props.accessibilityState.checked)
    .map((b) => b.props.accessibilityLabel);
  expect(checked).toEqual(["Reasoning: Thinking on"]);
});

it("offers no control for a QAIRT package of a non-thinking model, and no Thinking badge", async () => {
  // The exact device case: identified as Qwen3-4B-Instruct-2507 by the model
  // manager's own key, with no readable chat template anywhere in the bundle.
  const row = model("qairt-2507", {
    displayName: "Qwen3 4B Instruct (2507)",
    runtimeModelName: "ai-hub-models/Qwen3-4B-Instruct-2507",
  });
  await renderScreen([row]);
  const card = installedRow(row)[0];
  const lines = textLines(card);
  expect(lines).not.toContain("Thinking");
  expect(lines).not.toContain("Thinking optional");
  expect(lines.join(" ")).toContain("Qwen/Qwen3-4B-Instruct-2507");
  expect(card.findAllByType(TouchableOpacity)
    .filter((b) => String(b.props.accessibilityLabel ?? "").startsWith("Reasoning: "))).toEqual([]);
});
