/**
 * The one line a collapsed diagnostics section shows instead of its body.
 *
 * Pure, so the rule a headline has to obey is checkable: it must answer the
 * section's own question well enough that collapsing it loses no VERDICT, only
 * detail — and it must never hide a failure. A headline carrying `attention`
 * is rendered conspicuously by CollapsibleSection whether or not the section is
 * open, because a closed section is exactly where an error goes unseen.
 *
 * Nothing here is used to build either report. The summary and full reports are
 * assembled from `reportSections` out of the gathered snapshot; these strings
 * exist only on the screen.
 */

import type { RunRecord } from "../llm/run-record";
import type { BackendDiagnostics } from "../llm/backends/types";
import type { StartupTrace } from "../dev/startup-trace";
import type { AssistTurnTrace } from "../assist/assist-trace";
import type { SessionCacheInfo } from "../llm/session-cache";
import type { BuildProvenance, GeneratedFeatureState } from "../build/provenance";
import { composeVersionName } from "../build/version-name";
import type { HubIdentityProbe } from "../models/npu-hub-probe";
import { formatBytes } from "../models/format";
import {
  describeHubCheck,
  describeNpuCapability,
  npuCapabilityState,
  type HubDiag,
  type NpuCapability,
} from "./sections";

export interface SectionHeadline {
  /** One line. Empty when no useful one-liner exists for this state. */
  summary: string;
  /**
   * This section is reporting a failure.
   *
   * Set from the same fields the body prints — never from a heuristic over the
   * rendered text — so a conspicuous header and a silent body cannot disagree.
   */
  attention: boolean;
}

/**
 * How long before the screen was read a record was filed.
 *
 * Seconds matter here and dates do not: the question is whether a card is
 * describing the turn just taken or one from before a model swap, and "4s ago"
 * answers it at a glance where a wall-clock time would need arithmetic.
 */
export function describeAgo(at: number, now: Date): string {
  const seconds = Math.max(0, Math.round((now.getTime() - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

export function buildHeadline(build: BuildProvenance): SectionHeadline {
  if (!build.stamped) {
    return { summary: "no provenance stamp — this build cannot name itself", attention: true };
  }
  const parts = [
    composeVersionName(build.versionName, build.versionCode) ?? build.versionName ?? "version not recorded",
    build.versionCode === null ? "build not recorded" : `build ${build.versionCode}`,
    build.commitShort ?? "commit not recorded",
  ];
  // Dirty is carried into the headline because it is the field that decides
  // whether anything below can be pinned to a commit at all, and a third
  // answer ("not recorded") is not the same as a clean tree.
  parts.push(build.dirty === null ? "tree state not recorded" : build.dirty ? "DIRTY" : "clean");
  // The generated features, because one SHA has named two different APKs —
  // one with the Qualcomm bridge and one without. Compact; the rows say each
  // one in full.
  parts.push(generatedFeaturesHeadline(build));
  return { summary: parts.join(" · "), attention: false };
}

function generatedFeaturesHeadline(build: BuildProvenance): string {
  const f = build.features;
  if (!f.recorded) return "features not recorded";
  const word = (s: GeneratedFeatureState) => (s === "not-recorded" ? "not recorded" : s);
  const parts = [`GenieX ${word(f.npu)}`, `Router ${word(f.router)}`];
  // Scheduling-only is the unusual answer, so it is named only when it is not
  // plainly off.
  if (f.schedulingOnly !== "off") parts.push(`scheduling-only ${word(f.schedulingOnly)}`);
  return parts.join(", ");
}

export function runHeadline(run: RunRecord | null, now: Date): SectionHeadline {
  if (!run) return { summary: "none this session", attention: false };
  return {
    summary: [
      run.backendLabel,
      run.computeLabel,
      run.modelName || "no model name",
      describeAgo(run.at, now),
    ].join(" · "),
    attention: false,
  };
}

export function extractionHeadline(run: RunRecord | null, now: Date): SectionHeadline {
  if (!run) return { summary: "none this session", attention: false };
  return {
    summary: [run.backendLabel, run.modelName || "no model name", describeAgo(run.at, now)].join(
      " · ",
    ),
    attention: false,
  };
}

/**
 * Loaded/available/unavailable counts, plus the first backend error verbatim.
 *
 * The error is in the HEADLINE rather than only in the body because this
 * section defaults closed: `lastError` is the single most important string on
 * this screen when it is non-empty, and a collapsed card that said only
 * "3 backends" would bury it.
 */
export function backendsHeadline(backends: readonly BackendDiagnostics[]): SectionHeadline {
  if (!backends.length) return { summary: "no backends reported", attention: false };
  const loaded = backends.filter((b) => b.loaded).length;
  const available = backends.filter((b) => b.available && !b.loaded).length;
  const unavailable = backends.filter((b) => !b.available).length;
  const errors = backends.filter((b) => String(b.details.lastError ?? "") !== "");
  const counts =
    `${backends.length} backends — ${loaded} loaded, ${available} available, ` +
    `${unavailable} unavailable`;
  if (!errors.length) return { summary: counts, attention: false };
  const first = errors[0];
  return {
    summary: `${counts} · ${errors.length === 1 ? "error" : `${errors.length} errors, first`} (${first.id}): ${String(first.details.lastError)}`,
    attention: true,
  };
}

export function qualcommRuntimeHeadline(npu: NpuCapability): SectionHeadline {
  return {
    summary: describeNpuCapability(npu),
    // "Not probed yet" is not a failure and must not be dressed as one — the
    // probe runs on the first thing that needs it. "Probed and failed" is.
    attention: npuCapabilityState(npu) === "failed",
  };
}

export function hubHeadline(hub: HubDiag, at: (ms: number) => string): SectionHeadline {
  return {
    summary: `${hub.compatible} of ${hub.total} compatible here · last check: ${describeHubCheck(hub, at)}`,
    attention: hub.error !== null,
  };
}

export function probeHeadline(probe: HubIdentityProbe | null): SectionHeadline {
  if (!probe) return { summary: "not run this session", attention: false };
  return {
    summary: `${probe.rows.length} candidate spelling${probe.rows.length === 1 ? "" : "s"} probed · pull name: ${probe.pullName}`,
    attention: false,
  };
}

export function spikeHeadline(compute: string): SectionHeadline {
  return { summary: `default compute unit for the next load: ${compute}`, attention: false };
}

export function startupHeadline(startup: StartupTrace): SectionHeadline {
  const total = startup.phases.total;
  return {
    summary: [
      total === undefined ? "total to ready not reported" : `total to ready: ${total} ms`,
      startup.skippedModel ? "model load skipped (assistant launch)" : null,
    ]
      .filter(Boolean)
      .join(" · "),
    attention: false,
  };
}

// `currentModelHeadline` used to live here. It now lives in
// ./current-model.ts, with the rows and the explanatory note, because the
// headline cannot be written correctly in isolation: it has to name the
// SELECTED model and the LOADED session separately, and this module had only
// the selection's name plus two backend ids. See that module's header for the
// fallback card it produced.

export function assistHeadline(
  assist: AssistTurnTrace | null,
  turns: number,
): SectionHeadline {
  if (!assist) return { summary: "no model-backed assistant turn yet", attention: false };
  return {
    summary: `${assist.totalMs} ms total · ${turns} model turn${turns === 1 ? "" : "s"} this process`,
    attention: false,
  };
}

export function storageHeadline(
  dbBytes: number,
  cache: SessionCacheInfo,
): SectionHeadline {
  return {
    summary: `database ${formatBytes(dbBytes)} · prefix cache ${cache.exists ? formatBytes(cache.sizeBytes) : "none"}`,
    attention: false,
  };
}
