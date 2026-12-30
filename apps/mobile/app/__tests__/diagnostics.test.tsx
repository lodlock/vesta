import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert } from "react-native";
import { press, expectDisabled } from "./helpers/press";

const mockGather = jest.fn<Promise<unknown>, unknown[]>();
const mockReportSections = jest.fn<unknown[], unknown[]>(() => []);
const mockCopySummary = jest.fn<unknown, unknown[]>(() => ({ copied: true, bytes: 1024, truncated: false }));
const mockShareFullReport = jest.fn<Promise<unknown>, unknown[]>();
const mockSaveGenieXComputeUnit = jest.fn();
const mockSetComputeUnit = jest.fn();
const mockExternalImportDir = jest.fn();
const mockEnsureImportDir = jest.fn();
const mockImportGenieXGguf = jest.fn();
const mockReadDirectoryAsync = jest.fn();
const mockProbeHubIdentity = jest.fn();

jest.mock("uuid", () => ({ v4: () => "test-uuid" }));
jest.mock("expo-file-system/legacy", () => ({
  readDirectoryAsync: (...args: unknown[]) => mockReadDirectoryAsync(...args),
  getInfoAsync: jest.fn(async () => ({ exists: false })),
}));
jest.mock("../../lib/diagnostics/collect", () => {
  const actual = jest.requireActual("../../lib/diagnostics/collect");
  return {
    ...actual,
    gather: (...args: unknown[]) => mockGather(...args),
    reportSections: (...args: unknown[]) => mockReportSections(...args),
  };
});
jest.mock("../../lib/diagnostics/deliver", () => ({
  copySummary: (...args: unknown[]) => mockCopySummary(...args),
  shareFullReport: (...args: unknown[]) => mockShareFullReport(...args),
}));
jest.mock("../../lib/diagnostics/report", () => ({
  buildReports: () => ({
    summary: "summary",
    full: "full report",
    summaryBytes: 1024,
    fullBytes: 2048,
  }),
}));
jest.mock("../../lib/diagnostics/sections", () => ({
  probeSections: () => [],
  buildProvenanceRows: () => [],
  buildProvenanceNote: () => null,
  describeHubCheck: () => "Not checked",
  describeNpuCapability: () => "Available",
  npuCapabilityState: () => "ok",
}));
jest.mock("../../lib/diagnostics/current-model", () => ({
  currentModelHeadline: () => ({ summary: "none", attention: false }),
  currentModelNote: () => null,
  currentModelRows: () => [],
}));
jest.mock("../../lib/diagnostics/section-summaries", () => {
  const headline = () => ({ summary: "ok", attention: false });
  return {
    assistHeadline: headline,
    backendsHeadline: headline,
    buildHeadline: headline,
    describeAgo: () => "just now",
    extractionHeadline: headline,
    hubHeadline: headline,
    probeHeadline: headline,
    qualcommRuntimeHeadline: headline,
    runHeadline: headline,
    spikeHeadline: headline,
    startupHeadline: headline,
    storageHeadline: headline,
  };
});
jest.mock("../../lib/models/geniex-compute", () => ({
  saveGenieXComputeUnit: (...args: unknown[]) => mockSaveGenieXComputeUnit(...args),
}));
jest.mock("../../lib/llm/backends/registry", () => ({
  genieXLlamaCpp: () => ({
    getComputeUnit: () => "hybrid",
    setComputeUnit: mockSetComputeUnit,
  }),
}));
jest.mock("../../lib/native/npu", () => ({
  npuResolveAlias: jest.fn(async () => null),
  npuLogDiagnostic: jest.fn(),
  npuHubCacheReport: jest.fn(async () => ""),
  npuHubListProbe: jest.fn(async () => ""),
  npuGenieXLogReport: jest.fn(async () => ""),
  npuInstalledReport: jest.fn(async () => ""),
  npuExternalImportDir: (...args: unknown[]) => mockExternalImportDir(...args),
  npuEnsureImportDir: (...args: unknown[]) => mockEnsureImportDir(...args),
}));
jest.mock("../../lib/models/npu-hub-probe", () => ({
  probeHubIdentity: (...args: unknown[]) => mockProbeHubIdentity(...args),
  formatProbe: () => "",
  formatChipsetIdentity: () => "",
}));
jest.mock("../../lib/store/model-store", () => ({
  useModelStore: {
    getState: () => ({
      error: null,
      npu: { soc: "SM8850", chipsets: [] },
      npuHub: { snapshot: null },
      importGenieXGguf: mockImportGenieXGguf,
    }),
  },
}));
jest.mock("../../components/LiveSwitch", () => ({ LiveSwitch: () => null }));
jest.mock("../../components/DiagnosticEventLogControls", () => ({
  DiagnosticEventLogControls: () => null,
}));
jest.mock("../../components/ModelExecutionPlan", () => ({
  ModelExecutionPlan: () => null,
}));
jest.mock("../../components/PromptPartsList", () => ({
  PromptPartsList: () => null,
}));
jest.mock("../../components/CollapsibleSection", () => ({
  CollapsibleSection: ({ children }: { children: React.ReactNode | (() => React.ReactNode) }) => (
    <>{typeof children === "function" ? children() : children}</>
  ),
}));

import DiagnosticsScreen from "../diagnostics";
import { EMPTY_FALLBACK, EMPTY_OWNERSHIP, EMPTY_TURN_TRACE } from "../../lib/diagnostics/collect";

function fakeDiag() {
  return {
    engines: [],
    backends: [],
    eventLog: { enabled: false, bytes: 0, entries: 0 },
    currentModel: { selected: null, loaded: null },
    model: null,
    npu: { inBuild: true, probed: true, available: true, reason: null, soc: "SM8850", runtimeVersion: "2.45" },
    hub: { checked: false, models: [], error: null, snapshot: null },
    fallback: EMPTY_FALLBACK,
    ownership: EMPTY_OWNERSHIP,
    turnTrace: EMPTY_TURN_TRACE,
    lowMemory: null,
    appEnds: null,
    dbBytes: 0,
    cache: { fileCount: 0, totalBytes: 0, entries: [] },
    sampling: null,
    run: null,
    extractionRun: null,
    executionPlan: { input: null, plan: null, requested: null, device: null, runtime: null, unavailableReason: null, evidenceNotes: [] },
    startup: {
      phases: { nativeToJs: null, database: null, restore: null, firstScreen: null, total: null },
      moments: { firstScreen: null, responsive: null, firstTouch: null, modelLoadBegin: null, modelLoadEnd: null },
      longestPause: null,
      events: [],
      warm: null,
    },
    assist: null,
    assistTurns: 0,
  };
}

describe("DiagnosticsScreen", () => {
  let tree: ReactTestRenderer;
  let alertSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockGather.mockResolvedValue(fakeDiag());
    mockExternalImportDir.mockResolvedValue("/storage/emulated/0/Android/data/app/files");
    mockEnsureImportDir.mockResolvedValue({ state: "ready" });
    mockSaveGenieXComputeUnit.mockResolvedValue(undefined);
    mockShareFullReport.mockResolvedValue({ shared: true, fileName: "diag.txt", bytes: 2048 });
    mockReadDirectoryAsync.mockResolvedValue(["model-q4_0.gguf"]);
    mockImportGenieXGguf.mockResolvedValue(undefined);
    mockProbeHubIdentity.mockResolvedValue({ pullName: "p", hub: "AIHUB", rows: [] });
    alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  });

  afterEach(async () => {
    alertSpy.mockRestore();
    jest.useRealTimers();
    if (tree) await act(async () => { tree.unmount(); });
  });

  it("shows error with retry on gather failure and displays import directory failure", async () => {
    mockGather.mockRejectedValueOnce(new Error("gather boom"));
    mockExternalImportDir.mockRejectedValueOnce(new Error("no dir"));
    await act(async () => { tree = renderer.create(<DiagnosticsScreen />); });

    expect(tree.root.findAll((n) => n.props.testID === "diagnostics-error").length).toBeGreaterThan(0);

    mockGather.mockResolvedValueOnce(fakeDiag());
    await press(tree, "diagnostics-retry");
    expect(tree.root.findAll((n) => n.props.testID === "diagnostics-error")).toHaveLength(0);
    expectDisabled(tree, "diag-import-gguf");
    const dirText = tree.root.findAll((n) => n.props.testID === "diag-spike-dir")[0];
    expect(String(dirText.props.children)).toContain("no dir");
  });

  it("reverts compute unit and reports failures for probe, share, and import", async () => {
    mockSaveGenieXComputeUnit.mockRejectedValueOnce(new Error("pref fail"));
    mockShareFullReport.mockRejectedValueOnce(new Error("share boom"));
    mockProbeHubIdentity.mockRejectedValueOnce(new Error("probe boom"));
    mockImportGenieXGguf.mockRejectedValueOnce(new Error("import boom"));

    await act(async () => { tree = renderer.create(<DiagnosticsScreen />); });

    await press(tree, "diag-expand-all");
    await press(tree, "diag-collapse-all");
    await press(tree, "diag-copy-summary");
    await press(tree, "diag-share-full");
    await press(tree, "diag-run-probe");
    await press(tree, "diag-spike-npu");
    await press(tree, "diag-import-gguf");

    expect(mockSetComputeUnit).toHaveBeenNthCalledWith(1, "npu");
    expect(mockSetComputeUnit).toHaveBeenNthCalledWith(2, "hybrid");
    expect(alertSpy).toHaveBeenCalledWith(
      "Could not save setting",
      "The previous value was restored. pref fail",
    );
    expect(tree.root.findAll((n) => n.props.testID === "diag-probe-error").length).toBeGreaterThan(0);
  });
});
