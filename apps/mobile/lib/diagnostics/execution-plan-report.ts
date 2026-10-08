import type { ModelExecutionSnapshot } from "./execution-plan-snapshot";
import type { PlanCandidate } from "../models/execution-planner";
import type { DiagnosticsSection } from "./report";
import { cleanupBlocks, cleanupSummaryLine } from "./cleanup-report";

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
    // Beside the store's copy, because a disagreement IS the diagnosis: the
    // store's readiness is all-false until somebody calls prepareNpuBackend,
    // and a reader that skipped it describes a phone that has a runtime as one
    // that does not.
    ...(runtime.nativeNpu ? [`Native bridge: linked=${runtime.nativeNpu.inBuild}, probe completed=${runtime.nativeNpu.probed}${
      runtime.nativeNpu.inBuild && !runtime.npu.inBuild ? "; store readiness NOT established in this process" : ""}`] : []),
    ...(runtime.npu.reason ? [`Runtime reason: ${runtime.npu.reason}`] : []),
    ...runtime.backends.map((b) => `Backend evidence: ${b.id}, available=${b.available}, loaded=${b.loaded}${b.unavailableReason ? `; ${b.unavailableReason}` : ""}`),
    ...runtime.backends.flatMap((b) => b.details.lastError ? [`Current backend error (${b.id}): ${b.details.lastError}; historical successes are retained.`] : []),
    ...runtime.backends.flatMap((b) => b.details.evidencePersistenceError ? [`Evidence persistence error (${b.id}): ${b.details.evidencePersistenceError}; current session proof may be transient.`] : []),
    // "No confirmation was recorded" with the condition that declined it,
    // which is a different fact from "a row exists and does not match".
    ...runtime.backends.flatMap((b) => b.details.evidenceDeclinedReason
      ? [`No compute observation recorded (${b.id}): ${b.details.evidenceDeclinedReason} The generation itself succeeded; this is about what could be recorded, not about the answer.`] : []),
    ...runtime.backends.flatMap((b) => b.details.nativeModelPath && b.details.nativeModelPath !== "n/a"
      ? [`Session artifact (${b.id}): runtime created over ${b.details.nativeModelPath}; row records ${b.details.modelPath}`] : []),
    ...(runtime.runtimeFault ? [`Activation blocked by current runtime fault: ${runtime.runtimeFault}. Planner order below does not model session cleanup.`] : []),
    ...(runtime.activating ? [`Activation in progress: ${runtime.activating}; this snapshot does not wait or intervene.`] : []),
    ...(runtime.unloading ? ["Unload in progress; this snapshot does not wait or intervene."] : []),
    plan ? `Ordered candidates: ${plan.candidates.length}; exclusions: ${plan.excluded.length}. Predicted admission, not successful execution.` : "",
    plan && requested ? `If requested unavailable, remaining candidates in planner order: ${next.length
      ? next.map((c) => `${c.modelId}/${c.backend}/${c.computeUnit}`).join(" → ") : "none established"}. No candidate is executed.` : "",
    ...snapshot.evidenceNotes,
  ].filter(Boolean).join("\n");
  const scope = snapshot.computeScope;
  return [
    { key: "state", title: "Request and evidence", text: state },
    // The scope every confirmation is compared against, printed whether or not
    // any row matched: "which field is unknown right now" is the question a
    // historical-but-unconfirmed lane cannot be diagnosed without.
    ...(scope ? [{ key: "compute-scope", title: "Current compute evidence scope", text: [
      `Durable rows read: ${scope.durableRows ?? "read unavailable"}`,
      `Store readiness: build=${scope.readiness.inBuild}, probed=${scope.readiness.probed}, available=${scope.readiness.available}`,
      `Native bridge: linked=${scope.readiness.nativeInBuild ?? "not reported"}, probe completed=${scope.readiness.nativeProbed ?? "not reported"}`,
      `Runtime probe completed (scope readable): ${scope.readiness.established ? "yes"
        : scope.readiness.inBuild || scope.readiness.nativeInBuild ? "NO — Qualcomm lanes unevaluated, plugin versions unreadable"
        : "no Qualcomm bridge in this build"}`,
      ...scope.fields.map((f) => `${f.label}: ${f.value === null ? "NOT OBSERVABLE YET"
        : f.field === "deviceKey" ? "recorded (hashed; not printed)" : f.value} — from ${f.source}`),
      scope.unobservable.length
        ? `Blocking current confirmation: ${scope.unobservable.join("; ")}. Exact equality cannot be evaluated against an unread field, so matching history stays historical rather than becoming confirmed or incompatible.`
        : "Every scope field is observable; confirmation is decided on exact equality alone.",
    ].join("\n") }] : []),
    ...(snapshot.computeEvidence ?? []).map(({ evidence: e, current, origin, status, mismatches, pending }, i) => ({
      key: `compute-evidence/${i}`, title: `Compute success — ${status === "confirmed" ? "current scope"
        : status === "pending" ? "historical; current runtime scope not yet observable" : "historical; scope mismatch"}`,
      text: [`Model ID: ${e.modelId}; backend: ${e.backend}; mode: ${e.computeUnit}`,
        `Source: ${e.source} (${origin}); success: ${new Date(e.successAt).toISOString()}`,
        `Device: ${e.deviceName}; SoC: ${e.soc}; device identity: ${current ? "matches local device" : "not currently matched"}`,
        `Runtime: ${e.runtime}; reported version (QAIRT): ${e.runtimeVersion}; llama plugin: ${e.runtimePluginVersion}`,
        ...(mismatches.length ? [`Scope mismatch: ${mismatches.join("; ")}`] : []),
        ...(pending.length ? [`Pending runtime validation: ${pending.join("; ")}. Not a difference: nothing has been able to read these yet.`] : []),
        ...(status === "confirmed" ? ["Confirmation scope: all exact identity fields match."] : []),
        `Binding: ${e.binding}; context: ${e.contextSize}; generated tokens: ${e.generatedTokens}`,
        `Recorded installation provenance: ${e.installationKey}`,
        ...(e.deviceLines ? [`Load binding lines: ${e.deviceLines}`] : []),
        "Scope match is successful execution evidence, subject to current admission/refusals. Hybrid does not confirm an HTP-only fallback. Per-operation placement is not attested.",
      ].join("\n"),
    })),
    // Before the candidate order, because a candidate's admission says nothing
    // about whether the slot it would load into is actually free.
    ...(runtime.cleanup ? cleanupBlocks({ live: runtime.cleanup.live,
      receipts: runtime.cleanup.receipts, runtimeFault: runtime.runtimeFault }) : []),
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
      ...(snapshot.runtime.cleanup ? [cleanupSummaryLine({ live: snapshot.runtime.cleanup.live,
        receipts: snapshot.runtime.cleanup.receipts, runtimeFault: snapshot.runtime.runtimeFault })] : []),
      "Complete ordering, evidence and exclusions appear in the advisory card and full report."].join("\n"),
    full: [EXECUTION_PLAN_TITLE, ...executionPlanBlocks(snapshot).map((b) => `${b.title}\n${b.text}`)].join("\n\n"),
  };
}
