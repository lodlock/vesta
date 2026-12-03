// The user's ON/OFF choice for a model whose reasoning channel can be switched.
//
// One column, `models.thinking_preference`, read and written here rather than
// through `model-registry.ts`. Two reasons, and the second one is the load-bearing
// one:
//
//   1. The registry maps a whole `InstalledModel`; this question needs one
//      column for one id, on the generation path, once per turn.
//   2. **The generation path must not depend on the installer's module graph.**
//      `model-registry.ts` pulls in `uuid` and `expo-file-system` because it
//      creates and deletes installations. The orchestrator asks this question
//      on every turn and has no business loading either — and a turn that
//      cannot answer it must still run.
//
// The registry still MAPS the column onto `InstalledModel.thinkingPreference`,
// which is what the Models screen renders from. Reads here and the mapping
// there go through the same `parseThinkingPreference`, so an unrecognised
// stored value is "no preference" in both and cannot mean one thing to the UI
// and another to a generation.

import { getDatabase } from "./database";
import {
  parseThinkingPreference,
  type ThinkingPreference,
} from "../models/thinking-capability";

/**
 * What the user chose for this model, or null for the model's own default.
 *
 * Null is also what an unreadable database, a missing row and an unrecognised
 * value all produce: every one of them means "nothing has been chosen that
 * LODNARB can honour", and none of them is a reason to fail a turn or to invent
 * a value. The caller passes null to the runtime as silence, so the model's
 * template default stands.
 */
export async function readThinkingPreference(modelId: string): Promise<ThinkingPreference> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ thinking_preference: string | null }>(
    "SELECT thinking_preference FROM models WHERE id = ?",
    modelId,
  );
  return parseThinkingPreference(row?.thinking_preference);
}

/**
 * Stores (or clears) the choice.
 *
 * Deliberately NOT part of `finalizeModel`'s clearing sweep: that clears the
 * DERIVED thinking record, because a re-download's bytes may say something
 * different about the artifact. A preference is a decision about a model, and
 * re-downloading the model does not retract it. A stale value is inert on its
 * own — it is only ever offered, or applied, where a switch was actually read
 * from the artifact's own chat template.
 */
export async function writeThinkingPreference(
  modelId: string,
  preference: ThinkingPreference,
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "UPDATE models SET thinking_preference = ? WHERE id = ?",
    preference ?? null,
    modelId,
  );
}
