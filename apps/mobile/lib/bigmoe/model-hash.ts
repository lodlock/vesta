// Deterministic model hashing for BigMoE suspend/restore (brief 045 §B.3 & §B.4).
//
// Rules:
// - Single part: plain lowercase SHA-256 hex.
// - Multi-part (`*-00001-of-0000N.gguf`, ...): SHA-256 of `${count}\n${h1}\n${h2}\n...\n`.
// - Reuse a verified download/import hash when LODNARB already recorded one for a
//   single-part file whose size still matches on disk.
// - Otherwise compute once, cache on disk with (path, sizeBytes, mtimeMs) for every
//   part, report progress, and allow cancellation. If any value changes, recompute.

import { sha256Utf8 } from "../crypto/sha256";
import { normalizeSha256 } from "../native/file-hash";

export interface ModelFileStat {
  path: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface ModelHashCacheEntry {
  parts: ModelFileStat[];
  sha256: string;
}

export interface VerifiedModelHash {
  sha256: string;
  sizeBytes: number | null;
}

export interface ModelHashProgress {
  partIndex: number; // 1-based
  partCount: number;
  bytesDone: number;
  bytesTotal: number;
}

export interface ModelHashCacheStore {
  load(cacheKey: string): Promise<ModelHashCacheEntry | null>;
  save(cacheKey: string, entry: ModelHashCacheEntry): Promise<void>;
}

/**
 * Combines ordered per-part SHA-256 digests into one model digest.
 * One part returns its plain digest; multiple parts hash the count and ordered list.
 */
export function combinePartHashes(partHashes: string[]): string {
  if (partHashes.length === 0) {
    throw new Error("Cannot hash a model with no parts.");
  }
  const normalized = partHashes.map((raw) => {
    const hex = normalizeSha256(raw);
    if (!hex) throw new Error("Invalid SHA-256 digest for model part.");
    return hex;
  });
  if (normalized.length === 1) return normalized[0];
  return sha256Utf8(`${normalized.length}\n${normalized.join("\n")}\n`);
}

/** True only when the cached entry covers the exact same parts, sizes, and modification times. */
export function hashCacheMatches(
  entry: ModelHashCacheEntry | null | undefined,
  currentParts: ModelFileStat[],
): entry is ModelHashCacheEntry {
  if (!entry || !normalizeSha256(entry.sha256)) return false;
  if (!Array.isArray(entry.parts) || entry.parts.length !== currentParts.length || currentParts.length === 0) {
    return false;
  }
  for (let i = 0; i < currentParts.length; i += 1) {
    const a = entry.parts[i];
    const b = currentParts[i];
    if (!a || a.path !== b.path || a.sizeBytes !== b.sizeBytes || a.mtimeMs !== b.mtimeMs) {
      return false;
    }
  }
  return true;
}

export interface ComputeModelHashParams {
  cacheKey: string;
  partPaths: string[];
  statFiles?: (paths: string[]) => Promise<ModelFileStat[]>;
  hashFile: (path: string) => Promise<string>;
  verified?: () => Promise<VerifiedModelHash | null>;
  cache?: ModelHashCacheStore;
  onProgress?: (progress: ModelHashProgress) => void;
  isCancelled?: () => boolean;
}

export async function computeModelSha256(params: ComputeModelHashParams): Promise<string> {
  const { cacheKey, partPaths, statFiles, hashFile, verified, cache, onProgress, isCancelled } = params;
  if (partPaths.length === 0) throw new Error("No model files to hash.");

  const stats = statFiles ? await statFiles(partPaths).catch(() => null) : null;
  const hasCompleteStats =
    stats !== null &&
    stats.length === partPaths.length &&
    stats.every((s, i) => s.path === partPaths[i] && Number.isFinite(s.sizeBytes) && Number.isFinite(s.mtimeMs));

  // 1. Check disk cache first (only trusted when all parts' path, size, and mtime match).
  if (hasCompleteStats && cache) {
    const cached = await cache.load(cacheKey).catch(() => null);
    if (hashCacheMatches(cached, stats)) {
      return normalizeSha256(cached.sha256)!;
    }
  }

  // 2. Reuse verified download/import hash for single-part models when size still matches.
  if (partPaths.length === 1 && verified) {
    const known = await verified().catch(() => null);
    const knownHex = normalizeSha256(known?.sha256);
    if (knownHex) {
      const sizeMatches =
        known?.sizeBytes === null ||
        known?.sizeBytes === undefined ||
        (hasCompleteStats && stats[0].sizeBytes === known.sizeBytes);
      if (sizeMatches) {
        if (hasCompleteStats && cache) {
          await cache.save(cacheKey, { parts: stats, sha256: knownHex }).catch(() => {});
        }
        return knownHex;
      }
    }
  }

  // 3. Hash every part in order, reporting progress and honoring cancellation.
  const bytesTotal = hasCompleteStats ? stats.reduce((sum, s) => sum + s.sizeBytes, 0) : 0;
  let bytesDone = 0;
  const partHashes: string[] = [];

  for (let i = 0; i < partPaths.length; i += 1) {
    if (isCancelled?.()) {
      throw new Error("Model hash cancelled.");
    }
    onProgress?.({
      partIndex: i + 1,
      partCount: partPaths.length,
      bytesDone,
      bytesTotal,
    });
    const digest = normalizeSha256(await hashFile(partPaths[i]));
    if (isCancelled?.()) {
      throw new Error("Model hash cancelled.");
    }
    if (!digest) throw new Error("Invalid SHA-256 digest returned for model part.");
    partHashes.push(digest);
    if (hasCompleteStats) bytesDone += stats[i].sizeBytes;
    onProgress?.({
      partIndex: i + 1,
      partCount: partPaths.length,
      bytesDone,
      bytesTotal,
    });
  }

  const combined = combinePartHashes(partHashes);
  if (hasCompleteStats && cache) {
    await cache.save(cacheKey, { parts: stats, sha256: combined }).catch(() => {});
  }
  return combined;
}
