// H5: Pure module registry state for installed modules, rollback pointers, and models needed.
// Persisted as JSON in SQLite `config` under `engine_modules_registry`.

import type { ModuleModality, ModuleModelSpec, ModuleTrustState } from "./types";

export interface InstalledVersionRecord {
  readonly id: string;
  readonly version: string;
  readonly kind: ModuleModality;
  readonly sizeBytes: number;
  readonly licenseSpdx: string;
  readonly trustState: ModuleTrustState;
  readonly packageSha256: string;
  readonly entryLibrary: string;
  readonly loadOrder: readonly string[];
  readonly dspLibraryDir?: string;
  readonly layoutFile?: string;
  readonly usesHtp?: boolean;
  readonly minRamBytes?: number;
  readonly modelsNeeded: readonly ModuleModelSpec[];
  /** Brief 095 §5 / Brief 096 C6: Catalog source that provided this version (null/absent = installed from a file). */
  readonly sourceId?: string | null;
  readonly sourceName?: string | null;
  readonly sourceUrl?: string | null;
}

export interface ModuleEntryState {
  readonly id: string;
  readonly kind: ModuleModality;
  readonly currentVersion: string | null;
  readonly previousVersion: string | null;
  readonly versions: Readonly<Record<string, InstalledVersionRecord>>;
}

export interface ModuleRegistryState {
  readonly schemaVersion: 1;
  readonly modules: Readonly<Record<string, ModuleEntryState>>;
}

export const MODULE_REGISTRY_CONFIG_KEY = "engine_modules_registry";

export function createEmptyModuleRegistry(): ModuleRegistryState {
  return { schemaVersion: 1, modules: {} };
}

export function parseModuleRegistry(raw: unknown): ModuleRegistryState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyModuleRegistry();
  }
  const obj = raw as Partial<ModuleRegistryState>;
  if (obj.schemaVersion !== 1 || !obj.modules || typeof obj.modules !== "object") {
    return createEmptyModuleRegistry();
  }
  return {
    schemaVersion: 1,
    modules: obj.modules as Record<string, ModuleEntryState>,
  };
}

export function recordInstalledVersion(
  state: ModuleRegistryState,
  rec: InstalledVersionRecord,
): ModuleRegistryState {
  const existing = state.modules[rec.id];
  const prev = existing?.currentVersion && existing.currentVersion !== rec.version
    ? existing.currentVersion
    : existing?.previousVersion ?? null;
  const versions = { ...(existing?.versions ?? {}), [rec.version]: rec };
  return {
    ...state,
    modules: {
      ...state.modules,
      [rec.id]: {
        id: rec.id,
        kind: rec.kind,
        currentVersion: rec.version,
        previousVersion: prev,
        versions,
      },
    },
  };
}

export function recordRollback(state: ModuleRegistryState, id: string): ModuleRegistryState {
  const entry = state.modules[id];
  if (!entry || !entry.previousVersion) return state;
  return {
    ...state,
    modules: {
      ...state.modules,
      [id]: {
        ...entry,
        currentVersion: entry.previousVersion,
        previousVersion: entry.currentVersion,
      },
    },
  };
}

/** Remove takes every installed version, so the question names them all. */
export function removedVersionsText(entry: ModuleEntryState): string {
  return Object.keys(entry.versions).sort().join(", ");
}

export function recordRemovedVersion(
  state: ModuleRegistryState,
  id: string,
  version?: string,
): ModuleRegistryState {
  const entry = state.modules[id];
  if (!entry) return state;
  if (version === undefined) {
    const next = { ...state.modules };
    delete next[id];
    return { ...state, modules: next };
  }
  const versions = { ...entry.versions };
  delete versions[version];
  let current = entry.currentVersion;
  let previous = entry.previousVersion;
  if (current === version) {
    current = previous && previous !== version ? previous : null;
    previous = null;
  } else if (previous === version) {
    previous = null;
  }
  if (!current && Object.keys(versions).length === 0) {
    const next = { ...state.modules };
    delete next[id];
    return { ...state, modules: next };
  }
  return {
    ...state,
    modules: {
      ...state.modules,
      [id]: {
        ...entry,
        currentVersion: current,
        previousVersion: previous,
        versions,
      },
    },
  };
}

/** Returns the active installed image module version, if any. */
export function selectActiveImageModule(state: ModuleRegistryState): InstalledVersionRecord | null {
  for (const entry of Object.values(state.modules)) {
    if (entry.kind === "image" && entry.currentVersion) {
      return entry.versions[entry.currentVersion] ?? null;
    }
  }
  return null;
}

export function listInstalledModules(state: ModuleRegistryState): ModuleEntryState[] {
  return Object.values(state.modules).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * V9: Returns model SHA-256 digests owned by `removingModuleId` that are NOT
 * referenced by any other installed module version. Shared models stay on disk.
 */
export function collectModelShasToDelete(
  state: ModuleRegistryState,
  removingModuleId: string,
): string[] {
  const removing = state.modules[removingModuleId];
  if (!removing) return [];
  const candidate = new Set<string>();
  for (const ver of Object.values(removing.versions)) {
    for (const m of ver.modelsNeeded) candidate.add(m.sha256.toLowerCase());
  }
  const kept = new Set<string>();
  for (const [id, entry] of Object.entries(state.modules)) {
    if (id === removingModuleId) continue;
    for (const ver of Object.values(entry.versions)) {
      for (const m of ver.modelsNeeded) kept.add(m.sha256.toLowerCase());
    }
  }
  return Array.from(candidate).filter((sha) => !kept.has(sha));
}
