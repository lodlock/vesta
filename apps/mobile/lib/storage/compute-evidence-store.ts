import { getDatabase, getInitializedDatabase } from "./database";
import { computeEvidenceKey, parseComputeEvidence, type ComputeEvidence } from "../models/compute-evidence";

/** Only the successful generation path writes. Retain the latest success per exact scope. */
export async function saveComputeEvidence(evidence: ComputeEvidence): Promise<void> {
  const e = parseComputeEvidence(evidence);
  if (!e) throw new Error("Incomplete compute evidence scope");
  const db = await getDatabase();
  await db.runAsync(`INSERT INTO compute_evidence
    (scope_key, model_id, installation_key, backend, compute_unit, device_key, device_name, soc,
     runtime, runtime_version, runtime_plugin_version, success_at, source, binding,
     context_size, generated_tokens, device_lines)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_key) DO UPDATE SET success_at=excluded.success_at,
      context_size=excluded.context_size, generated_tokens=excluded.generated_tokens,
      device_lines=excluded.device_lines WHERE excluded.success_at >= compute_evidence.success_at`,
    computeEvidenceKey(e), e.modelId, e.installationKey, e.backend, e.computeUnit,
    e.deviceKey, e.deviceName, e.soc, e.runtime, e.runtimeVersion, e.runtimePluginVersion,
    e.successAt, e.source, e.binding, e.contextSize, e.generatedTokens, e.deviceLines);
}

/** SELECT only. An unestablished database stays unestablished. No read-time repairs. */
export async function listComputeEvidenceForDiagnostics(): Promise<ComputeEvidence[] | null> {
  const db = getInitializedDatabase();
  if (!db) return null;
  const rows = await db.getAllAsync<ComputeEvidence>(`SELECT model_id AS modelId,
    installation_key AS installationKey, backend, compute_unit AS computeUnit,
    device_key AS deviceKey, device_name AS deviceName, soc, runtime,
    runtime_version AS runtimeVersion, runtime_plugin_version AS runtimePluginVersion,
    success_at AS successAt, source, binding, context_size AS contextSize,
    generated_tokens AS generatedTokens, device_lines AS deviceLines
    FROM compute_evidence ORDER BY success_at DESC, scope_key ASC`);
  return rows.flatMap((row) => { const e = parseComputeEvidence(row); return e ? [e] : []; });
}
