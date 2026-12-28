// The one line a collapsed section shows instead of its body.
//
// The rule under test is not "it says something short": it is that collapsing
// a section loses DETAIL and never a verdict, and that a failure is never what
// gets lost. Every headline carrying `attention` is derived from the same field
// the body prints, so these assertions are about the field, not the wording.

import type { RunRecord } from "../../llm/run-record";
import type { BackendDiagnostics } from "../../llm/backends/types";
import type { BuildProvenance, GeneratedFeatureState } from "../../build/provenance";
import {
  assistHeadline,
  backendsHeadline,
  buildHeadline,
  describeAgo,
  extractionHeadline,
  hubHeadline,
  probeHeadline,
  qualcommRuntimeHeadline,
  runHeadline,
  spikeHeadline,
  startupHeadline,
  storageHeadline,
} from "../section-summaries";
import type { HubDiag } from "../sections";

const now = new Date("2026-10-08T12:00:00Z");

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    purpose: "foreground", at: now.getTime() - 4000, backend: "llama_cpp",
    backendLabel: "llama.cpp", computeLabel: "CPU", modelName: "Qwen3-4B-Instruct-2507",
    artifactLabel: "GGUF Q4_K_M", ...over,
  } as RunRecord;
}

function backend(over: Partial<BackendDiagnostics> = {}): BackendDiagnostics {
  return {
    id: "llama_cpp", displayName: "llama.cpp", available: true, loaded: false,
    unavailableReason: null, details: {}, ...over,
  };
}

const build: BuildProvenance = {
  versionName: "0.4.0", versionCode: 1042, commit: "a".repeat(40), commitShort: "aaaaaaa",
  dirty: false, builtAtMs: now.getTime(), builtAt: now.toISOString(),
  gitUnavailableReason: null, stamped: true,
  features: { npu: "on", router: "on", schedulingOnly: "off", recorded: true, treeFound: true },
  signing: { mode: "official", buildType: "release", certSha256: null },
};

const hub: HubDiag = {
  checkedAt: now.getTime() - 60_000, cached: false, total: 42, compatible: 7, visionModels: 2,
  otherChipsets: 30, excluded: [], pullability: null, canonicalSoc: "SM8850", error: null,
  activeNpuModel: null,
};

describe("describeAgo", () => {
  it("answers in the unit that distinguishes this turn from the last one", () => {
    expect(describeAgo(now.getTime() - 4_000, now)).toBe("4s ago");
    expect(describeAgo(now.getTime() - 120_000, now)).toBe("2m ago");
    expect(describeAgo(now.getTime() - 7_200_000, now)).toBe("2h ago");
    // A record stamped after the read is "now", never a negative age.
    expect(describeAgo(now.getTime() + 5_000, now)).toBe("0s ago");
  });
});

describe("headlines keep the verdict and lose only the detail", () => {
  it("names the lane, the compute and the age of the last turn", () => {
    expect(runHeadline(run(), now)).toEqual({
      summary: "llama.cpp · CPU · Qwen3-4B-Instruct-2507 · 4s ago",
      attention: false,
    });
    // "None this session" is a state, not a failure: a deterministic timer
    // reaches no model and leaves nothing here.
    expect(runHeadline(null, now)).toEqual({ summary: "none this session", attention: false });
    expect(extractionHeadline(null, now).attention).toBe(false);
    expect(extractionHeadline(run({ purpose: "extraction" }), now).summary)
      .toBe("llama.cpp · Qwen3-4B-Instruct-2507 · 4s ago");
  });

  it("carries a backend error verbatim into the collapsed header", () => {
    const clean = backendsHeadline([backend({ loaded: true }), backend({ id: "qualcomm_npu", available: false })]);
    expect(clean).toEqual({
      summary: "2 backends — 1 loaded, 0 available, 1 unavailable",
      attention: false,
    });

    const failing = backendsHeadline([
      backend({ loaded: true }),
      backend({ id: "qualcomm_npu", available: false, details: { lastError: "context load failed: -100000" } }),
    ]);
    expect(failing.attention).toBe(true);
    // Verbatim, because a paraphrased runtime error is not evidence — and this
    // section defaults closed, so the header is where it has to appear.
    expect(failing.summary).toContain("error (qualcomm_npu): context load failed: -100000");

    const two = backendsHeadline([
      backend({ details: { lastError: "first" } }),
      backend({ id: "qualcomm_npu", details: { lastError: "second" } }),
    ]);
    expect(two.summary).toContain("2 errors, first (llama_cpp): first");
  });

  it("treats an unprobed Qualcomm runtime as a state and a failed probe as a failure", () => {
    expect(qualcommRuntimeHeadline({ inBuild: true, probed: false, available: false, reason: null }))
      .toEqual({ summary: "compiled in, not probed yet", attention: false });
    const failed = qualcommRuntimeHeadline({
      inBuild: true, probed: true, available: false, reason: "libGenieX.so not found",
    });
    expect(failed.attention).toBe(true);
    expect(failed.summary).toContain("libGenieX.so not found");
    expect(qualcommRuntimeHeadline({ inBuild: true, probed: true, available: true, reason: null }).attention)
      .toBe(false);
  });

  it("counts what the hub offers here and flags a hub error", () => {
    const at = (ms: number) => new Date(ms).toISOString();
    expect(hubHeadline(hub, at).attention).toBe(false);
    expect(hubHeadline(hub, at).summary).toContain("7 of 42 compatible here");
    const failed = hubHeadline({ ...hub, checkedAt: null, error: "no network" }, at);
    expect(failed.attention).toBe(true);
    expect(failed.summary).toContain("no network");
  });

  it("says which APK this is, and says so loudly when it cannot", () => {
    expect(buildHeadline(build)).toEqual({
      summary: "0.4.0.1042 · build 1042 · aaaaaaa · clean · GenieX on, Router on",
      attention: false,
    });
    expect(buildHeadline({ ...build, dirty: true }).summary).toContain("DIRTY");
    // A third answer, never a quiet "clean".
    expect(buildHeadline({ ...build, dirty: null }).summary).toContain("tree state not recorded");
    expect(buildHeadline({ ...build, stamped: false }).attention).toBe(true);
  });

  it("summarizes the remaining detail sections without inventing a measurement", () => {
    expect(startupHeadline({ phases: {}, skippedModel: false, at: null, moments: {}, longestPause: null }).summary)
      .toBe("total to ready not reported");
    expect(startupHeadline({ phases: { total: 912 }, skippedModel: true, at: 1, moments: {}, longestPause: null }).summary)
      .toBe("total to ready: 912 ms · model load skipped (assistant launch)");

    expect(assistHeadline(null, 0).summary).toBe("no model-backed assistant turn yet");
    expect(assistHeadline({ sessionId: 1, loadedAtStart: true, loadMs: 0, restoreMs: 0,
      generateMs: 800, promptTokens: 120, cachedTokens: 100, totalMs: 820, at: 1 }, 1).summary)
      .toBe("820 ms total · 1 model turn this process");

    expect(storageHeadline(2_000_000, { exists: false, sizeBytes: 0, tokenCount: null,
      savedAt: null, primed: false }).summary).toContain("prefix cache none");

    expect(probeHeadline(null).summary).toBe("not run this session");
    expect(probeHeadline({ rows: [{ candidate: "a", resolved: null, source: "resolveAlias" }],
      pullName: "qualcomm/Qwen3", hub: "AIHUB" }).summary)
      .toBe("1 candidate spelling probed · pull name: qualcomm/Qwen3");

    expect(spikeHeadline("hybrid").summary).toBe("default compute unit for the next load: hybrid");
  });
});

describe("buildHeadline — generated features", () => {
  const f = (npu: GeneratedFeatureState, router: GeneratedFeatureState, schedulingOnly: GeneratedFeatureState, recorded = true) => ({
    ...build,
    features: { npu, router, schedulingOnly, recorded, treeFound: recorded ? true : null },
  });

  it("tells a full build from an NPU-less one of the same commit", () => {
    expect(buildHeadline(f("on", "on", "off")).summary).toContain("GenieX on, Router on");
    expect(buildHeadline(f("off", "off", "off")).summary).toContain("GenieX off, Router off");
  });

  it("names scheduling-only only when it is not plainly off", () => {
    expect(buildHeadline(f("on", "off", "on")).summary).toContain("scheduling-only on");
    expect(buildHeadline(f("on", "on", "off")).summary).not.toContain("scheduling-only");
  });

  it("says features not recorded for a legacy build, never off", () => {
    const s = buildHeadline(f("not-recorded", "not-recorded", "not-recorded", false)).summary;
    expect(s).toContain("features not recorded");
    expect(s).not.toContain("GenieX off");
  });

  it("spells a single unrecorded feature out", () => {
    expect(buildHeadline(f("on", "not-recorded", "off")).summary).toContain("Router not recorded");
  });
});
