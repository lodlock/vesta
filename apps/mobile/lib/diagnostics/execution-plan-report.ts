import type { ModelExecutionSnapshot } from "./execution-plan-snapshot";
import type { PlanCandidate } from "../models/execution-planner";
import type { DiagnosticsSection } from "./report";

export const EXECUTION_PLAN_TITLE = "Model execution plan (advisory)";
export const EXECUTION_PLAN_READ_ONLY = "Read-only: no activation, loading, downloads, fallback execution, database writes or repairs.";

function candidateText(c: PlanCandidate, snapshot: ModelExecutionSnapshot): string {
  const row = snapshot.input?.installed.find((m) => m.id === c.modelId);
  const relation = c.relation === "alternate-representation" || c.relation === "equivalent-model"
    ? `equivalent (${c.relation})` : c.relation;
  const strength = c.identity.paramsB === null ? "unknown" : `${c.identity.paramsB}B parameters`;
  const override = c.compatibilityOverride;
  return [
    `Model: ${c.displayName}\nID: ${c.modelId}`,
    `Relationship: ${relation}`,
    `Representation: ${c.artifact}${row?.quant ? ` / ${row.quant}` : ""}`,
    `Backend: ${c.backend}; compute: ${c.computeUnit}`,
    `Strength: ${strength}; source: ${c.identity.strengthSource}; relative: ${c.relativeStrength}`,
    `Logical identity: ${c.identity.logicalId ?? "unknown"}; source: ${c.identity.source} (name-based, not weights attestation)`,
    `Practicality: ${c.practicality}; min RAM: ${row?.minRamMb ?? "unknown"} MB`,
    `Override required: ${override.required ? "yes" : "no"}; recorded: ${override.recorded ? "yes" : "no"}`,
    ...(override.reason ? [`Override reason: ${override.reason}`] : []),
    // These are the original row values, never the normalized logical name.
    `Artifact target: ${row?.targetSoc ?? "none (portable/unspecified)"}`,
    `Runtime manager key: ${row?.runtimeModelName ?? "none"}`,
    `Row state: ${row?.state ?? "unknown"}; trust: ${row?.trust ?? "unknown"}`,
    ...(snapshot.runtime.activationErrors[c.modelId]
      ? [`Recorded activation error: ${snapshot.runtime.activationErrors[c.modelId]} (historical; not a fresh probe)`] : []),
    `Ranking reason: ${c.reasons.join("; ")}`,
  ].join("\n");
}

/** The screen and full report consume this same sequence; never sort/filter the plan. */
export function executionPlanBlocks(snapshot: ModelExecutionSnapshot): { key: string; title: string; text: string }[] {
  const { requested, plan, runtime } = snapshot;
  const next = plan?.candidates.filter((c) => c.modelId !== requested?.modelId) ?? [];
  const state = [
    EXECUTION_PLAN_READ_ONLY,
    snapshot.unavailableReason ?? (requested
      ? `Requested/preferred: ${requested.displayName}\nID: ${requested.modelId}\nSource: ${requested.source} installed row`
      : "Requested/preferred: none — no active or selected installed model."),
    `Device: ${snapshot.device?.deviceName ?? "unknown"}; SoC: ${runtime.npu.soc ?? "unknown"}; total RAM: ${snapshot.device?.totalRamMb ?? "unknown"} MB`,
    `GenieX readiness: build=${runtime.npu.inBuild}, probed=${runtime.npu.probed}, available=${runtime.npu.available}; version=${runtime.npu.runtimeVersion ?? "unknown"}`,
    ...(runtime.npu.reason ? [`Runtime reason: ${runtime.npu.reason}`] : []),
    ...runtime.backends.map((b) => `Backend evidence: ${b.id}, available=${b.available}, loaded=${b.loaded}${b.unavailableReason ? `; ${b.unavailableReason}` : ""}`),
    ...runtime.backends.flatMap((b) => b.details.lastError ? [`Current backend error (${b.id}): ${b.details.lastError}; historical successes are retained.`] : []),
    ...runtime.backends.flatMap((b) => b.details.evidencePersistenceError ? [`Evidence persistence error (${b.id}): ${b.details.evidencePersistenceError}; current session proof may be transient.`] : []),
    ...(runtime.runtimeFault ? [`Activation blocked by current runtime fault: ${runtime.runtimeFault}. Planner order below does not model session cleanup.`] : []),
    ...(runtime.activating ? [`Activation in progress: ${runtime.activating}; this snapshot does not wait or intervene.`] : []),
    ...(runtime.unloading ? ["Unload in progress; this snapshot does not wait or intervene."] : []),
    plan ? `Ordered candidates: ${plan.candidates.length}; exclusions: ${plan.excluded.length}. Predicted admission, not successful execution.` : "",
    plan && requested ? `If requested unavailable, remaining candidates in planner order: ${next.length
      ? next.map((c) => `${c.modelId}/${c.backend}/${c.computeUnit}`).join(" → ") : "none established"}. No candidate is executed.` : "",
    ...snapshot.evidenceNotes,
  ].filter(Boolean).join("\n");
  return [
    { key: "state", title: "Request and evidence", text: state },
    ...(snapshot.computeEvidence ?? []).map(({ evidence: e, current, origin, mismatches }, i) => ({
      key: `compute-evidence/${i}`, title: `Compute success — ${current ? "current scope" : "historical; scope mismatch or unknown"}`,
      text: [`Model ID: ${e.modelId}; backend: ${e.backend}; mode: ${e.computeUnit}`,
        `Source: ${e.source} (${origin}); success: ${new Date(e.successAt).toISOString()}`,
        `Device: ${e.deviceName}; SoC: ${e.soc}; device identity: ${current ? "matches local device" : "not currently matched"}`,
        `Runtime: ${e.runtime}; reported version (QAIRT): ${e.runtimeVersion}; llama plugin: ${e.runtimePluginVersion}`,
        ...(mismatches.length ? [`Historical because: ${mismatches.join("; ")}`] : ["Confirmation scope: all exact identity fields match."]),
        `Binding: ${e.binding}; context: ${e.contextSize}; generated tokens: ${e.generatedTokens}`,
        `Recorded installation provenance: ${e.installationKey}`,
        ...(e.deviceLines ? [`Load binding lines: ${e.deviceLines}`] : []),
        "Scope match is successful execution evidence, subject to current admission/refusals. Hybrid does not confirm an HTP-only fallback. Per-operation placement is not attested.",
      ].join("\n"),
    })),
    ...(plan?.candidates.map((c, i) => ({ key: `candidate/${c.modelId}/${c.backend}/${c.computeUnit}`,
      title: `Candidate ${i + 1}`, text: candidateText(c, snapshot) })) ?? []),
    ...(plan && !plan.candidates.length ? [{ key: "empty", title: "Candidates", text: "No candidates admitted by the current planner evidence." }] : []),
    ...(plan?.excluded.map((e, i) => ({ key: `excluded/${e.candidate.modelId}/${e.candidate.backend}/${e.candidate.computeUnit}`,
      title: `Excluded ${i + 1}`, text: `${candidateText(e.candidate, snapshot)}\nExclusion: ${e.code} — ${e.reason}` })) ?? []),
  ];
}

export function executionPlanSection(snapshot: ModelExecutionSnapshot): DiagnosticsSection {
  return {
    name: EXECUTION_PLAN_TITLE,
    summary: [EXECUTION_PLAN_TITLE, EXECUTION_PLAN_READ_ONLY,
      snapshot.unavailableReason ?? `Requested: ${snapshot.requested?.modelId ?? "none"}; candidates: ${snapshot.plan?.candidates.length ?? 0}; excluded: ${snapshot.plan?.excluded.length ?? 0}`,
      "Complete ordering, evidence and exclusions appear in the advisory card and full report."].join("\n"),
    full: [EXECUTION_PLAN_TITLE, ...executionPlanBlocks(snapshot).map((b) => `${b.title}\n${b.text}`)].join("\n\n"),
  };
}
