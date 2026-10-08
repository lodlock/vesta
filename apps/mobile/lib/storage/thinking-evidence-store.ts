// Reasoning blocks real generations have produced on this device.
//
// The non-re-derivable half of thinking capability. A chat template can be read
// again at any time; a turn that actually emitted `<think>…</think>` cannot, so
// it is durable and it lives apart from the registry row, where a re-derivation
// of the row's structural record cannot overwrite it. Same split, and the same
// reasoning, as `compute-evidence-store.ts`.
//
// Only POSITIVE observations are written. A turn with no reasoning block is not
// evidence of a non-thinking model — it may have been asked not to think
// (`enableThinking: false` on the assist surface), it may have had nothing to
// reason about, or the runtime may not have emitted a closing tag. So there is
// no row shape that means "did not think", and a reader finding nothing learns
// only that nothing has been seen.

import { getDatabase, getInitializedDatabase } from "./database";
import {
  parseThinkingObservation,
  type ThinkingObservation,
} from "../models/thinking-capability";

/**
 * Retain the newest observation per artifact scope.
 *
 * One row per scope rather than a log: the question a reader asks is "has this
 * artifact ever produced a reasoning block here", which one row answers, and a
 * per-turn log of every thinking reply would grow without bound for no extra
 * answer. The `observed_at` guard keeps a late-arriving older write from
 * replacing a newer one.
 */
export async function saveThinkingObservation(observation: ThinkingObservation): Promise<void> {
  const o = parseThinkingObservation(observation);
  if (!o) throw new Error("Incomplete thinking observation");
  const db = await getDatabase();
  await db.runAsync(
    `INSERT INTO thinking_evidence
       (scope_key, model_id, installation_key, backend, backend_label, compute_label,
        observed_at, marker, thinking_chars)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope_key) DO UPDATE SET
       model_id = excluded.model_id,
       installation_key = excluded.installation_key,
       backend = excluded.backend,
       backend_label = excluded.backend_label,
       compute_label = excluded.compute_label,
       observed_at = excluded.observed_at,
       marker = excluded.marker,
       thinking_chars = excluded.thinking_chars
     WHERE excluded.observed_at >= thinking_evidence.observed_at`,
    o.scopeKey, o.modelId, o.installationKey, o.backend, o.backendLabel,
    o.computeLabel, o.observedAt, o.marker, o.thinkingChars,
  );
}

const SELECT = `SELECT scope_key AS scopeKey, model_id AS modelId,
  installation_key AS installationKey, backend, backend_label AS backendLabel,
  compute_label AS computeLabel, observed_at AS observedAt, marker,
  thinking_chars AS thinkingChars
  FROM thinking_evidence ORDER BY observed_at DESC, scope_key ASC`;

export async function listThinkingObservations(): Promise<ThinkingObservation[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<ThinkingObservation>(SELECT);
  return rows.flatMap((row) => {
    const o = parseThinkingObservation(row);
    return o ? [o] : [];
  });
}

/** SELECT only. An unestablished database stays unestablished; null says so. */
export async function listThinkingObservationsForDiagnostics(): Promise<ThinkingObservation[] | null> {
  const db = getInitializedDatabase();
  if (!db) return null;
  const rows = await db.getAllAsync<ThinkingObservation>(SELECT);
  return rows.flatMap((row) => {
    const o = parseThinkingObservation(row);
    return o ? [o] : [];
  });
}

/**
 * The newest observation per artifact scope, as a lookup.
 *
 * Keyed by scope rather than by model id, because the scope is what a report
 * is allowed to use: a row whose artifact has been replaced must not pick up
 * an observation made about the bytes that are gone.
 */
export function byScope(
  observations: readonly ThinkingObservation[],
): Map<string, ThinkingObservation> {
  const map = new Map<string, ThinkingObservation>();
  for (const o of observations) {
    const existing = map.get(o.scopeKey);
    if (!existing || o.observedAt > existing.observedAt) map.set(o.scopeKey, o);
  }
  return map;
}
