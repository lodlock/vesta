// Unit tests for brief 045 §B.3 & §B.4:
// - single-part and multi-part SHA-256 combination
// - reuse of verified download/import hash (single part, matching size)
// - disk cache keyed by (path, size, mtime), invalidation when any changes
// - progress callbacks and cancellation
// - UnavailableMusicAudioPlayer fallback is never fake

import { sha256Utf8 } from "../../crypto/sha256";
import {
  combinePartHashes,
  computeModelSha256,
  hashCacheMatches,
  type ModelHashCacheEntry,
  type ModelHashProgress,
} from "../model-hash";
import { UnavailableMusicAudioPlayer } from "../../music/audio-and-share";

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const H3 = "c".repeat(64);

describe("bigmoe model hashing (brief 045 §B.3 & §B.4)", () => {
  it("returns plain SHA-256 for one part and hashes count + ordered list for multiple parts", () => {
    expect(combinePartHashes([H1])).toBe(H1);
    expect(combinePartHashes([H1, H2])).toBe(sha256Utf8(`2\n${H1}\n${H2}\n`));
    expect(combinePartHashes([H2, H1])).not.toBe(combinePartHashes([H1, H2]));
    expect(combinePartHashes([H1, H2, H3])).toBe(sha256Utf8(`3\n${H1}\n${H2}\n${H3}\n`));
  });

  it("reuses verified registry hash for single-part models when size matches, else hashes", async () => {
    const hashFile = jest.fn(async () => H2);
    const saved = new Map<string, ModelHashCacheEntry>();
    const cache = {
      load: async (k: string) => saved.get(k) ?? null,
      save: async (k: string, e: ModelHashCacheEntry) => { saved.set(k, e); },
    };
    const digest = await computeModelSha256({
      cacheKey: "id:m1",
      partPaths: ["/models/m1.gguf"],
      statFiles: async (ps) => ps.map((p) => ({ path: p, sizeBytes: 1000, mtimeMs: 10 })),
      hashFile,
      verified: async () => ({ sha256: H1, sizeBytes: 1000 }),
      cache,
    });
    expect(digest).toBe(H1);
    expect(hashFile).not.toHaveBeenCalled();

    // Size mismatch invalidates verified hash reuse.
    const digest2 = await computeModelSha256({
      cacheKey: "id:m2",
      partPaths: ["/models/m2.gguf"],
      statFiles: async (ps) => ps.map((p) => ({ path: p, sizeBytes: 2000, mtimeMs: 10 })),
      hashFile,
      verified: async () => ({ sha256: H1, sizeBytes: 1000 }),
      cache,
    });
    expect(digest2).toBe(H2);
    expect(hashFile).toHaveBeenCalledTimes(1);
  });

  it("caches on disk and recomputes whenever path, size, or mtime changes", async () => {
    let mtime = 100;
    let size = 500;
    let path = "/models/a-00001-of-00002.gguf";
    const hashFile = jest.fn(async (p: string) => (p.includes("00001") ? H1 : H2));
    const saved = new Map<string, ModelHashCacheEntry>();
    const cache = {
      load: async (k: string) => saved.get(k) ?? null,
      save: async (k: string, e: ModelHashCacheEntry) => { saved.set(k, e); },
    };
    const run = () =>
      computeModelSha256({
        cacheKey: "id:multi",
        partPaths: [path, "/models/a-00002-of-00002.gguf"],
        statFiles: async (ps) => ps.map((p) => ({ path: p, sizeBytes: size, mtimeMs: mtime })),
        hashFile,
        cache,
      });

    const expected = combinePartHashes([H1, H2]);
    expect(await run()).toBe(expected);
    expect(hashFile).toHaveBeenCalledTimes(2);

    // Same path, size, mtime -> cache hit.
    expect(await run()).toBe(expected);
    expect(hashFile).toHaveBeenCalledTimes(2);

    // Changed mtime -> recompute.
    mtime = 101;
    expect(await run()).toBe(expected);
    expect(hashFile).toHaveBeenCalledTimes(4);

    // Changed size -> recompute.
    size = 501;
    expect(await run()).toBe(expected);
    expect(hashFile).toHaveBeenCalledTimes(6);

    // Changed path -> recompute.
    path = "/models/b-00001-of-00002.gguf";
    expect(await run()).toBe(expected);
    expect(hashFile).toHaveBeenCalledTimes(8);

    expect(hashCacheMatches(null, [])).toBe(false);
  });

  it("reports progress and honors cancellation", async () => {
    const events: ModelHashProgress[] = [];
    let cancelled = false;
    const hashFile = jest.fn(async (p: string) => {
      if (p.includes("00001")) {
        cancelled = true;
        return H1;
      }
      return H2;
    });
    await expect(
      computeModelSha256({
        cacheKey: "id:cancel",
        partPaths: ["/models/c-00001-of-00002.gguf", "/models/c-00002-of-00002.gguf"],
        statFiles: async (ps) => ps.map((p) => ({ path: p, sizeBytes: 100, mtimeMs: 1 })),
        hashFile,
        onProgress: (ev) => events.push(ev),
        isCancelled: () => cancelled,
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(hashFile).toHaveBeenCalledTimes(1);
    expect(events.length).toBeGreaterThanOrEqual(2);
  });

  it("never exposes a fake audio player in production fallback", async () => {
    const player = new UnavailableMusicAudioPlayer();
    expect(player.isFake).toBe(false);
    await expect(player.play()).rejects.toThrow(/not available/i);
  });
});
