import type { InstalledModel } from "./types";

// Recorded identity only, never a file-integrity claim. Fixed ordering permits
// exact comparisons independent of object insertion order and mutable row state.
const fields = ["id", "displayName", "backend", "artifact", "filePath", "sizeBytes", "hfRepo", "hfFile",
  "sha256", "quant", "targetSoc", "runtimeVersion", "runtimeModelName", "tokenizerPath",
  "trust", "chipsetOverride", "createdAt"] as const;
export function installationIdentity(model: Partial<InstalledModel>): string | null {
  if (fields.some((key) => model[key] === undefined) || !model.bundleFiles) return null;
  return JSON.stringify([fields.map((key) => model[key]),
    model.bundleFiles.map((f) => [f.path, f.sha256, f.sizeBytes ?? null])]);
}
