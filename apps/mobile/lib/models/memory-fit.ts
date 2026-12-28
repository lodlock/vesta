// Whether an engine that holds the whole model in memory can run it on this phone. Pure: read by
// the Models screen, by the planner and by whatever starts a model without being asked.

import { partName } from "../bigmoe/parts";
import type { InstalledModel } from "./types";

/**
 * The part of the phone's memory a model may take. Android, the other apps and the model's own
 * working memory need the rest. It is a choice, not a measurement; the catalog's figures for the
 * memory each model needs come to about the same share.
 */
export const MODEL_SHARE = 0.6;

type Row = Pick<InstalledModel, "backend" | "artifact" | "filePath" | "sizeBytes">;

/** All parts together, or null while parts are missing. */
export function wholeModelBytes(model: Row, installed: readonly Row[]): number | null {
  const part = partName(model.filePath);
  if (!part || part.count < 2) return model.sizeBytes;
  const sizes = new Map<number, number>();
  for (const row of [...installed, model]) {
    const other = partName(row.filePath);
    if (other?.prefix === part.prefix && other.count === part.count) sizes.set(other.index, row.sizeBytes);
  }
  return sizes.size === part.count ? [...sizes.values()].reduce((a, b) => a + b, 0) : null;
}

/** False also when the phone's memory is not known. BigMoE reads experts from storage as needed. */
export function tooLargeForMemory(model: Row, installed: readonly Row[], totalRamMb: number | null | undefined): boolean {
  if (model.artifact !== "gguf" || model.backend === "bigmoe" || !totalRamMb) return false;
  const bytes = wholeModelBytes(model, installed) ?? model.sizeBytes;
  return bytes > totalRamMb * 1024 * 1024 * MODEL_SHARE;
}

/** Whether LODNARB may load this model without being asked. A part of a split model alone may not. */
export function mayStartByItself(model: Row, installed: readonly Row[], totalRamMb: number | null | undefined): boolean {
  if (tooLargeForMemory(model, installed, totalRamMb)) return false;
  const part = model.artifact === "gguf" ? partName(model.filePath) : null;
  return !part || (part.index === 1 && wholeModelBytes(model, installed) !== null);
}
