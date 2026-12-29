import fs from "fs";
import path from "path";
import {
  DIAGNOSTICS_SECTIONS,
  INITIAL_COLLAPSE,
  collapseAllSections,
  diagnosticsSection,
  expandAllSections,
  isSectionExpanded,
  toggleSection,
  type DiagnosticsSectionId,
} from "../collapse";
import { executionPlanGroups } from "../execution-plan-groups";
import { executionPlanBlocks, executionPlanSection } from "../execution-plan-report";
import type { ModelExecutionSnapshot } from "../execution-plan-snapshot";
import { planModelExecution, type PlannerInput } from "../../models/execution-planner";
import { device, installed, runtime } from "./execution-plan-fixtures";
import {
  cleanupReceipt,
  issueSessionSerial,
  __resetSessionSerialsForTests,
  type LoadedSessionIdentity,
} from "../../llm/cleanup-receipt";
import { releasedTeardown, unprovenTeardown } from "../../llm/__tests__/teardown-fixtures";

const root = path.resolve(__dirname, "../../..");

function snapshot(): ModelExecutionSnapshot {
  const state = runtime();
  const input: PlannerInput = {
    installed: installed(), device, npu: state.npu, requestedModelId: "generic",
  };
  return {
    requested: { modelId: "generic", displayName: "Qwen3-4B-Instruct-2507", source: "active" },
    input, plan: planModelExecution(input), device, runtime: state, unavailableReason: null,
    evidenceNotes: [],
  };
}

describe("diagnostics section defaults", () => {
  it("opens only the high-level status sections", () => {
    const open = DIAGNOSTICS_SECTIONS.filter((s) => s.defaultExpanded).map((s) => s.id);
    // Which APK this is, what the last turn cost, whether there is a Qualcomm
    // runtime at all, and what is resident now. Everything else earns its space
    // by being asked for.
    expect(open).toEqual(["build", "foreground-turn", "qualcomm-runtime", "current-model"]);
  });

  it("closes every detail-heavy section", () => {
    const closed: DiagnosticsSectionId[] = [
      "extraction-run", "qualcomm-hub", "hub-probe", "geniex-spike",
      "backends", "startup", "assist-turn", "storage",
    ];
    for (const id of closed) expect(diagnosticsSection(id).defaultExpanded).toBe(false);
  });

  it("gives every section a unique id and a title", () => {
    const ids = DIAGNOSTICS_SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const spec of DIAGNOSTICS_SECTIONS) {
      expect(spec.title.length).toBeGreaterThan(0);
      expect(diagnosticsSection(spec.id)).toBe(spec);
    }
  });
});

describe("collapse state", () => {
  it("resolves override, then the last bulk answer, then the section default", () => {
    expect(isSectionExpanded(INITIAL_COLLAPSE, "backends", false)).toBe(false);
    expect(isSectionExpanded(INITIAL_COLLAPSE, "build", true)).toBe(true);

    const expanded = expandAllSections();
    expect(isSectionExpanded(expanded, "backends", false)).toBe(true);
    const collapsed = collapseAllSections();
    expect(isSectionExpanded(collapsed, "build", true)).toBe(false);

    // An override outranks the bulk answer, which is what makes closing one
    // card after "Expand all" possible.
    const one = toggleSection(expanded, "backends", false);
    expect(isSectionExpanded(one, "backends", false)).toBe(false);
    expect(isSectionExpanded(one, "startup", false)).toBe(true);
  });

  it("reaches ids it has never seen, which is why it is not a map of every section", () => {
    // The execution plan's groups come from the snapshot — a candidate group
    // exists only once a candidate does. "Collapse all" must close one that
    // appears on the next refresh.
    expect(isSectionExpanded(collapseAllSections(), "plan/candidate-group-added-later", true))
      .toBe(false);
    expect(isSectionExpanded(expandAllSections(), "plan/candidate-group-added-later", false))
      .toBe(true);
  });

  it("is pure: toggling returns a new state and mutates nothing", () => {
    const before = expandAllSections();
    const snapshotOfBefore = JSON.stringify(before);
    const after = toggleSection(before, "storage", false);
    expect(JSON.stringify(before)).toBe(snapshotOfBefore);
    expect(after).not.toBe(before);
    expect(after.all).toBe(before.all);
    expect(toggleSection(after, "storage", false).overrides.storage).toBe(true);
  });
});

describe("execution plan grouping", () => {
  it("partitions the blocks into contiguous runs without reordering or dropping any", () => {
    const s = snapshot();
    const groups = executionPlanGroups(s);
    expect(groups.length).toBeGreaterThan(1);
    // Concatenating the groups reproduces the single sequence the full report
    // consumes — so expanding everything shows exactly the report's order.
    expect(groups.flatMap((g) => g.blocks)).toEqual(executionPlanBlocks(s));
    expect(new Set(groups.map((g) => g.id)).size).toBe(groups.length);
    for (const g of groups) expect(g.blocks.length).toBeGreaterThan(0);
  });

  it("keeps the cleanup verdict in the collapsed header and the ledger below it", () => {
    __resetSessionSerialsForTests();
    const session: LoadedSessionIdentity = {
      serial: issueSessionSerial(), backend: "geniex_llama_cpp", modelId: "geniex",
      installationKey: "key-1", filePath: "file:///m.gguf", computeUnit: "npu",
      loadFingerprint: "geniex:npu:4096", loadedAt: 1,
    };
    const released = cleanupReceipt({
      backend: session.backend, session, requestedAt: 1, completedAt: 2,
      jsStateCleared: true, native: releasedTeardown({ loadedModel: "local/m" }),
    });
    const s = snapshot();
    s.runtime.cleanup = { live: null, receipts: [released] };

    const groups = executionPlanGroups(s);
    const cleanup = groups.find((g) => g.id === "plan/cleanup")!;
    // The question this card was extended to answer stays answered with every
    // card shut: what is loaded, and whether the last teardown was proved.
    expect(cleanup.defaultExpanded).toBe(true);
    expect(cleanup.summary).toBe(
      "nothing loaded · last teardown (geniex_llama_cpp): authoritatively released",
    );
    expect(cleanup.attention).toBe(false);

    const ledger = groups.find((g) => g.id === "plan/cleanup-ledger")!;
    expect(ledger.defaultExpanded).toBe(false);
    expect(ledger.summary).toBe("1 receipt retained (newest first) · all proved or nothing-loaded");
    expect(ledger.attention).toBe(false);
  });

  it("flags an unproved teardown in both cleanup headlines", () => {
    __resetSessionSerialsForTests();
    const session: LoadedSessionIdentity = {
      serial: issueSessionSerial(), backend: "qualcomm_npu", modelId: "generic",
      installationKey: "key-2", filePath: "file:///bundle", computeUnit: "npu",
      loadFingerprint: "qairt:npu:0", loadedAt: 1,
    };
    const unproven = cleanupReceipt({
      backend: session.backend, session, requestedAt: 1, completedAt: 2,
      jsStateCleared: true, native: unprovenTeardown(),
    });
    const s = snapshot();
    s.runtime.cleanup = { live: null, receipts: [unproven] };

    const groups = executionPlanGroups(s);
    const cleanup = groups.find((g) => g.id === "plan/cleanup")!;
    expect(cleanup.attention).toBe(true);
    expect(cleanup.summary).toContain("NOT proved released (unconfirmed)");
    const ledger = groups.find((g) => g.id === "plan/cleanup-ledger")!;
    expect(ledger.attention).toBe(true);
    expect(ledger.summary).toContain("1 not proved released");
  });

  it("defaults the per-item dumps closed and summarizes them in one line", () => {
    const s = snapshot();
    const groups = executionPlanGroups(s);
    for (const id of ["plan/compute-scope", "plan/compute-evidence", "plan/candidates", "plan/excluded"]) {
      const group = groups.find((g) => g.id === id);
      if (!group) continue;
      expect(group.defaultExpanded).toBe(false);
      expect(group.summary).not.toBe("");
      expect(group.summary.includes("\n")).toBe(false);
    }
  });
});

describe("the exported reports do not depend on what is expanded", () => {
  it("carries every block of every group, including the ones that default closed", () => {
    const s = snapshot();
    const full = executionPlanSection(s).full!;
    for (const group of executionPlanGroups(s)) {
      expect(group.blocks.length).toBeGreaterThan(0);
      for (const block of group.blocks) expect(full).toContain(block.text);
    }
  });

  it("builds the report from the gathered state alone — reportSections takes no collapse state", () => {
    const screen = fs.readFileSync(path.join(root, "app/diagnostics.tsx"), "utf8");
    const collect = fs.readFileSync(path.join(root, "lib/diagnostics/collect.ts"), "utf8");
    const signature = collect.slice(collect.indexOf("function reportSections("));
    const params = signature.slice(0, signature.indexOf("): DiagnosticsSection[]"));
    expect(params).toContain("diag: Diag | null");
    expect(params).not.toMatch(/Collapse|expanded|collapsed/i);
    // And the memo that builds both artefacts depends on the snapshot, the
    // build, the capture instant and the probe parts. Not on `collapse`: a
    // closed card must not be able to shrink the shared full report.
    const memo = screen.slice(screen.indexOf("const reports: DiagnosticsReports | null"));
    const deps = memo.slice(0, memo.indexOf("  );"));
    expect(deps).toContain("[diag, build, capturedAt, probeParts]");
    expect(deps).not.toMatch(/collapse/i);
  });

  it("keeps the collapse and headline modules out of every report-building module", () => {
    const reporting = [
      "lib/diagnostics/report.ts",
      "lib/diagnostics/clipboard-safe.ts",
      "lib/diagnostics/deliver.ts",
      "lib/diagnostics/sections.ts",
      "lib/diagnostics/execution-plan-report.ts",
      "lib/diagnostics/cleanup-report.ts",
      "lib/diagnostics/execution-plan-snapshot.ts",
    ];
    for (const file of reporting) {
      const source = fs.readFileSync(path.join(root, file), "utf8");
      expect(source).not.toMatch(/['"][^'"]*(?:\/|^)collapse['"]/);
      expect(source).not.toMatch(/section-summaries/);
      expect(source).not.toMatch(/execution-plan-groups/);
    }
  });

  it("does not let the grouping touch the snapshot it reads", () => {
    const s = snapshot();
    const before = JSON.stringify(s);
    executionPlanGroups(s);
    executionPlanGroups(s);
    expect(JSON.stringify(s)).toBe(before);
    // Nothing in the module can activate, load, probe or persist: it imports
    // the block builder and a type, and nothing else.
    const source = fs.readFileSync(path.join(root, "lib/diagnostics/execution-plan-groups.ts"), "utf8");
    const imports = [...source.matchAll(/^import (?!type\b).*?from "([^"]+)";/gm)].map((m) => m[1]);
    expect(imports).toEqual(["./execution-plan-report"]);
  });
});
