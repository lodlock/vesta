// How long this phone took to load a model in a mode, to say it before the next time.

import { getConfig, setConfig } from "../storage/database";
import type { LoadedSessionIdentity } from "./cleanup-receipt";
import type { InstalledModel, ModelBackendId } from "../models/types";
import { modeSettled } from "./mode-change";
import { beginModelLoad, endModelLoad, expectModelLoad, useLoadProgress } from "./load-progress";

const key = (id: string, backend: ModelBackendId, unit: string) => `load_ms:${id}:${backend}:${unit}`;

/** Milliseconds of the last load, or null when there was none. */
export async function lastLoadMs(id: string, backend: ModelBackendId, unit: string): Promise<number | null> {
  const ms = Number(await getConfig(key(id, backend, unit)).catch(() => null));
  return ms > 0 ? ms : null;
}

/** Measuring never makes a load fail. */
function held(): LoadedSessionIdentity | null {
  try {
    return (require("./llm-engine") as typeof import("./llm-engine")).loadedSession();
  } catch {
    return null;
  }
}

async function expected(model: Pick<InstalledModel, "id" | "backend" | "filePath">, unit: string | null): Promise<number | null> {
  const { ownUnit } = require("../compute/all-ways") as typeof import("../compute/all-ways");
  const mode = unit ?? (await ownUnit(model));
  return !mode ? null : lastLoadMs(model.id, model.backend, mode);
}

/**
 * Runs a load, shows it with the time it took before, and keeps its time under what the engine then
 * holds. Nothing loaded: no time. `unit` is what a pinned load names; else the entry's own mode.
 */
export async function timedLoad(
  model: Pick<InstalledModel, "id" | "backend" | "filePath">, unit: string | null, load: () => Promise<void>,
): Promise<void> {
  const before = held()?.serial;
  const shownByCaller = useLoadProgress.getState().startedAt !== null;
  if (!shownByCaller) beginModelLoad();
  const started = Date.now();
  // Before the load, so that a change during it counts for the next one.
  if (!unit) modeSettled(model.id);
  try {
    const loading = load();
    void expected(model, unit).then(expectModelLoad, () => undefined);
    await loading;
  } finally {
    if (!shownByCaller) endModelLoad();
  }
  const session = held();
  if (!session?.modelId || session.serial === before) return;
  await setConfig(key(session.modelId, session.backend, session.computeUnit), String(Date.now() - started)).catch(() => undefined);
}
