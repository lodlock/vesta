// Resumable GGUF downloader built on expo-file-system's createDownloadResumable.
// No native code — this replaces anti-vocale's Kotlin ResumeDownloadHelper +
// DownloadRetryHelper + ProgressThrottler entirely in TypeScript.
//
// Key behaviours:
//  - downloads DIRECT to `<final>.download` then renames to `<final>` (no
//    double-disk-copy: the file never exists twice except briefly at rename),
//  - free-space preflight before starting,
//  - progress throttled to ~1/sec with a sliding bytes/sec + ETA,
//  - pause/resume across app restarts via the saved resume token,
//  - size verification against the authoritative HF byte size before commit,
//  - SHA-256 verification against HuggingFace's LFS oid before commit.
//
// INTEGRITY: size alone proves nothing about content — a truncating proxy, a
// corrupted resume, or a substituted file can all land at the right length. A
// .gguf is mmap'ed and executed as model weights, so the finished temp file is
// digested (natively, streaming) and compared to the expected sha256 BEFORE the
// rename that promotes it to the usable model path.
//
// When an expected digest exists, verification FAILS CLOSED. All three of these
// reject the download and quarantine the file:
//   - the digest does not match,
//   - hashing threw,
//   - no native hashing is available on this build.
// "Upstream published a digest and we could not confirm it" is not a warning;
// it is indistinguishable, from here, from a substituted file. It is also not
// the same thing as "no authoritative digest exists" — that case (a repo with
// no LFS oid) commits and is reported as unverified, because there is nothing
// to check against.

import * as FileSystem from "expo-file-system/legacy";
import { computeRate, etaSeconds, hasEnoughSpace } from "./format";
import { sha256File, normalizeSha256 } from "../native/file-hash";

export const MODELS_DIR = FileSystem.documentDirectory + "models/";

export function modelPathFor(fileName: string): string {
  return MODELS_DIR + fileName;
}

export function tempPathFor(finalPath: string): string {
  return finalPath + ".download";
}

// A file that failed verification is moved aside rather than silently dropped:
// the bytes are evidence (truncated? substituted? corrupted resume?) and a
// fixed name means a retry can't accumulate junk. Removed on the next attempt.
export function quarantinePathFor(finalPath: string): string {
  return finalPath + ".corrupt";
}

const PROGRESS_INTERVAL_MS = 800;
// Accept a tiny mismatch (some CDNs report size off by a few bytes); a real
// truncation is far larger than this.
const SIZE_TOLERANCE_BYTES = 1024;

interface ActiveTask {
  task: FileSystem.DownloadResumable;
  canceled: boolean;
  /** Stopped by the app because the phone was filling up. */
  full?: boolean;
  /** Ends the pause between two tries at once. */
  wake?: () => void;
}

const active = new Map<string, ActiveTask>();

/** Pauses before another try when nothing arrived since the last one. After the last, the user decides. */
const RETRY_WAITS_MS = [5_000, 15_000, 30_000];
const CHECK_TIMEOUT_MS = 20_000;
/** Left free when a file of unknown size grows: Android itself needs room to work. */
export const KEEP_FREE_BYTES = 1e9;

/**
 * Whether the server would continue this very file. Asked before every continuation, because
 * Expo appends whatever the server answers to the partial file, an error page included.
 */
async function serverContinues(
  url: string, headers: Record<string, string> | undefined, expectedBytes: number,
): Promise<"yes" | "no" | "unreachable"> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "HEAD", headers, signal: abort.signal });
    if (!res.ok) return "unreachable";
    return res.headers.get("accept-ranges") === "bytes" &&
      Number(res.headers.get("content-length")) === expectedBytes ? "yes" : "no";
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

async function fileBytes(path: string): Promise<number> {
  const info = await FileSystem.getInfoAsync(path);
  return info.exists ? (info.size ?? 0) : 0;
}

export interface DownloadParams {
  modelId: string;
  url: string;
  fileName: string; // final name inside MODELS_DIR
  expectedBytes: number; // 0 = unknown (skip preflight + size verify)
  // Whether expectedBytes is authoritative (from the HF tree API) and may be
  // used to reject a truncated download. False for the catalog's approximate
  // size, which must not fail a genuinely complete download.
  verifySize?: boolean;
  // The expected SHA-256 (HuggingFace's LFS oid). When present, the completed
  // file MUST match it or the download fails — including when hashing itself is
  // unavailable or fails. Absent (a non-LFS file, or a repo listing that failed)
  // means there is nothing authoritative to check against: the file commits and
  // the outcome says it is unverified.
  expectedSha256?: string | null;
  headers?: Record<string, string>;
  resumeToken?: string | null;
  /** Continue the partial file of an earlier attempt at this same file, if there is one. */
  continuePartial?: boolean;
  /**
   * For a server that is not Hugging Face: whether it would still continue this very file. With it a
   * download can be continued without a digest; the exact size is checked in any case.
   */
  mayContinue?: () => Promise<"yes" | "no" | "unreachable">;
  onProgress?: (p: {
    bytesWritten: number;
    bytesTotal: number;
    bytesPerSec: number;
    etaSeconds: number | null;
  }) => void;
  onResumeToken?: (token: string) => void;
}

export interface DownloadOutcome {
  ok: boolean;
  canceled?: boolean; // user canceled — partial discarded, no row should survive
  /** It stopped early and the partial file is kept: `continuePartial` goes on from there. */
  interrupted?: boolean;
  paused?: boolean; // paused — partial kept, resume later via resumeToken
  resumeToken?: string;
  filePath?: string;
  sizeBytes?: number;
  // The verified digest, set only when it was computed AND matched. Undefined
  // means unverified (no expected hash, or no native hashing available).
  sha256?: string;
  // True when an expected hash was present and the file matched it.
  verified?: boolean;
  // Set only when there was no authoritative digest to check against, so the
  // caller can surface "installed, but nothing vouched for these bytes". A
  // failed or impossible check against an EXISTING digest is never reported
  // here — it fails the download instead.
  unverifiedReason?: "no-expected-hash";
  error?: string;
}

export async function ensureModelsDir(): Promise<void> {
  const info = await FileSystem.getInfoAsync(MODELS_DIR);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(MODELS_DIR, { intermediates: true });
  }
}

export async function getFreeBytes(): Promise<number> {
  try {
    return await FileSystem.getFreeDiskStorageAsync();
  } catch {
    return Number.POSITIVE_INFINITY; // unknown — don't block on it
  }
}

export function isDownloading(modelId: string): boolean {
  return active.has(modelId);
}

export async function downloadModel(
  params: DownloadParams,
): Promise<DownloadOutcome> {
  const {
    modelId,
    url,
    fileName,
    expectedBytes,
    verifySize = true,
    expectedSha256,
    headers,
    resumeToken,
    onProgress,
    onResumeToken,
    mayContinue,
  } = params;

  await ensureModelsDir();

  if (expectedBytes > 0) {
    const free = (await getFreeBytes()) + (params.continuePartial ? await fileBytes(tempPathFor(modelPathFor(fileName))) : 0);
    if (!hasEnoughSpace(free, expectedBytes)) {
      return {
        ok: false,
        interrupted: !!params.continuePartial, // the partial file stays
        error: `Not enough free space — need ~${Math.ceil(
          (expectedBytes * 1.1) / 1e9,
        )} GB.`,
      };
    }
  }

  const finalPath = modelPathFor(fileName);
  const tempPath = tempPathFor(finalPath);

  // Drop any quarantined file from a previous failed attempt (a resume keeps
  // its own temp file; the quarantine is never resumed from).
  await safeDelete(quarantinePathFor(finalPath));

  // Throttled progress + sliding-window rate/ETA.
  let lastEmit = 0;
  let prevMs = Date.now();
  let prevBytes = 0;
  let rate = 0;

  const callback = (data: FileSystem.DownloadProgressData) => {
    const now = Date.now();
    const written = data.totalBytesWritten;
    const total = data.totalBytesExpectedToWrite;
    const instant = computeRate(prevBytes, prevMs, written, now);
    // Smooth the rate so the ETA doesn't jitter.
    rate = rate === 0 ? instant : rate * 0.7 + instant * 0.3;
    prevMs = now;
    prevBytes = written;
    if (now - lastEmit >= PROGRESS_INTERVAL_MS) {
      lastEmit = now;
      if (expectedBytes <= 0) void stopWhenFull();
      onProgress?.({
        bytesWritten: written,
        bytesTotal: total > 0 ? total : expectedBytes,
        bytesPerSec: rate,
        etaSeconds: etaSeconds(written, total > 0 ? total : expectedBytes, rate),
      });
    }
  };

  const newTask = (token: string | null | undefined) => FileSystem.createDownloadResumable(
    url,
    tempPath,
    headers ? { headers } : {},
    callback,
    token ?? undefined,
  );

  // Continuing needs the exact size and a digest: the digest is what proves the joined file.
  // Without one the server's word for it does, which `mayContinue` asks for.
  const canContinue = verifySize && expectedBytes > 0 && (!!mayContinue || !!normalizeSha256(expectedSha256));
  let token = resumeToken ?? null;
  const entry: ActiveTask = { task: newTask(token), canceled: false };
  active.set(modelId, entry);
  // Nobody said how big the file is, so the space cannot be checked beforehand.
  async function stopWhenFull(): Promise<void> {
    if (entry.full || entry.canceled || (await getFreeBytes()) >= KEEP_FREE_BYTES) return;
    entry.full = true;
    await entry.task.pauseAsync().catch(() => {});
  }

  try {
    let result: Awaited<ReturnType<FileSystem.DownloadResumable["downloadAsync"]>>;
    let kept = canContinue && params.continuePartial ? await fileBytes(tempPath) : 0;
    let check = kept > 0;
    let quietTries = 0;
    for (;;) {
      let failure: unknown = null;
      if (check) {
        // A complete partial only lacks its verification, which follows below.
        if (kept === expectedBytes) { result = { uri: tempPath, headers: {}, status: 206, mimeType: null }; break; }
        const answer = kept < expectedBytes ? await (mayContinue ?? (() => serverContinues(url, headers, expectedBytes)))() : "no";
        if (entry.canceled) { result = undefined; break; }
        if (answer === "unreachable") {
          failure = new Error("The server could not be reached.");
        } else {
          if (answer === "no") {
            await safeDelete(tempPath);
            kept = 0;
          }
          token = kept > 0 ? String(kept) : null;
          entry.task = newTask(token);
        }
      }
      if (!failure) {
        try {
          result = token ? await entry.task.resumeAsync() : await entry.task.downloadAsync();
          break;
        } catch (err) {
          if (!canContinue || entry.canceled) throw err;
          failure = err;
        }
      }
      // The connection broke. Bytes that arrived since the last try count as progress.
      const now = await fileBytes(tempPath);
      quietTries = now > kept ? 0 : quietTries + 1;
      kept = now;
      check = true;
      if (quietTries >= RETRY_WAITS_MS.length) {
        return { ok: false, interrupted: true, sizeBytes: kept,
          error: failure instanceof Error ? failure.message : String(failure) };
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, RETRY_WAITS_MS[quietTries]);
        entry.wake = () => { clearTimeout(timer); resolve(); };
        if (entry.canceled) entry.wake();
      });
      entry.wake = undefined;
      if (entry.canceled) { result = undefined; break; }
    }
    // An error page is not the model, and one appended to a partial file has spoiled it.
    const status = result?.status;
    if (status !== undefined && (status >= 400 || (token !== null && status !== 206))) {
      await safeDelete(tempPath);
      return { ok: false, error: `The server answered with HTTP ${status}. Try again.` };
    }

    if (entry.full && !entry.canceled) {
      await safeDelete(tempPath);
      return { ok: false, error: "The phone's storage is full. What had arrived was removed." };
    }
    // undefined => the task was paused or canceled.
    if (!result) {
      // Cancel takes priority: drop the partial entirely.
      if (entry.canceled) {
        await safeDelete(tempPath);
        return { ok: false, canceled: true };
      }
      // Paused: keep the partial and persist the resume token to continue later.
      let resumeToken: string | undefined;
      try {
        resumeToken = entry.task.savable().resumeData;
        if (resumeToken) onResumeToken?.(resumeToken);
      } catch {
        /* best-effort */
      }
      return { ok: false, paused: true, resumeToken };
    }

    // Verify the downloaded file before committing it as the model.
    const info = await FileSystem.getInfoAsync(tempPath);
    if (!info.exists) {
      return { ok: false, error: "Downloaded file is missing." };
    }
    const actualSize = info.size ?? 0;
    // Only reject against an authoritative size; the catalog's approximate size
    // must never fail a complete download. A truncation is always smaller.
    if (
      verifySize &&
      expectedBytes > 0 &&
      actualSize < expectedBytes - SIZE_TOLERANCE_BYTES
    ) {
      if (canContinue) {
        return { ok: false, interrupted: true, sizeBytes: actualSize,
          error: `Download incomplete (${actualSize} of ${expectedBytes} bytes).` };
      }
      await safeDelete(tempPath);
      return {
        ok: false,
        error: `Download incomplete (${actualSize} of ${expectedBytes} bytes). Try again.`,
      };
    }

    // Joined without a digest to prove it, a file of another size is not the file.
    if (mayContinue && expectedBytes > 0 && actualSize !== expectedBytes) {
      if (actualSize < expectedBytes) {
        return { ok: false, interrupted: true, sizeBytes: actualSize,
          error: `Download incomplete (${actualSize} of ${expectedBytes} bytes).` };
      }
      await safeDelete(tempPath);
      return { ok: false, error: "The file is larger than the server said. It was discarded." };
    }

    // Content verification, before anything is promoted. Runs on the temp path
    // so a mismatch can never reach the model directory.
    const expected = normalizeSha256(expectedSha256);
    let verified = false;
    let sha: string | undefined;
    let unverifiedReason: DownloadOutcome["unverifiedReason"];
    if (expected) {
      let actual: string | null;
      try {
        actual = await sha256File(tempPath);
      } catch (e) {
        await quarantine(tempPath, finalPath);
        return {
          ok: false,
          error: `Could not verify the download: ${
            e instanceof Error ? e.message : String(e)
          }. The file was discarded.`,
        };
      }
      if (actual === null) {
        // HuggingFace told us what these bytes should hash to and we cannot
        // check. Fail closed: an unverifiable file with a published digest is
        // not something to load as model weights.
        await quarantine(tempPath, finalPath);
        return {
          ok: false,
          error:
            "Could not verify the download: file hashing is unavailable on " +
            "this build. The file was discarded.",
        };
      } else if (actual !== expected) {
        // Quarantine, never commit. The resume token is worthless too: resuming
        // would append to already-wrong bytes.
        await quarantine(tempPath, finalPath);
        return {
          ok: false,
          error:
            "Downloaded file failed its integrity check (SHA-256 mismatch). " +
            "The file was discarded — check your network and try again.",
        };
      } else {
        verified = true;
        sha = actual;
      }
    } else {
      unverifiedReason = "no-expected-hash";
    }

    // A cancel may have landed while the download was finishing (the awaits
    // above are yield points, and hashing a multi-GB file is a long one). Do
    // NOT commit, or we'd recreate a multi-GB file with no DB row pointing at
    // it (orphan). Drop the partial and bail.
    if (entry.canceled) {
      await safeDelete(tempPath);
      return { ok: false, canceled: true };
    }

    // Commit. Android's move replaces an existing file in one step, so it is not deleted first: if the app
    // ends here, or the move fails, the old model is still whole.
    await FileSystem.moveAsync({ from: tempPath, to: finalPath });

    // Final 100% tick.
    onProgress?.({
      bytesWritten: actualSize,
      bytesTotal: actualSize,
      bytesPerSec: rate,
      etaSeconds: 0,
    });

    return {
      ok: true,
      filePath: finalPath,
      sizeBytes: actualSize,
      sha256: sha,
      verified,
      unverifiedReason,
    };
  } catch (err) {
    if (entry.canceled) {
      await safeDelete(tempPath);
      return { ok: false, canceled: true };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  } finally {
    active.delete(modelId);
  }
}

export async function cancelDownload(modelId: string): Promise<void> {
  const entry = active.get(modelId);
  if (!entry) return;
  entry.canceled = true;
  entry.wake?.();
  try {
    await entry.task.cancelAsync();
  } catch {
    /* already finished */
  }
  active.delete(modelId);
}

// Pause and return the resume token (to persist), or null if not pausable.
export async function pauseDownload(modelId: string): Promise<string | null> {
  const entry = active.get(modelId);
  if (!entry) return null;
  try {
    const state = await entry.task.pauseAsync();
    return state.resumeData ?? null;
  } catch {
    return null;
  }
}

export async function deleteModelFile(filePath: string): Promise<void> {
  await safeDelete(filePath);
  await safeDelete(tempPathFor(filePath));
  await safeDelete(quarantinePathFor(filePath));
}

// Move a failed download aside. Best-effort: if the move fails the file is
// deleted instead — a file that failed verification must not survive at the
// temp path, where a later resume could append to it.
async function quarantine(tempPath: string, finalPath: string): Promise<void> {
  const target = quarantinePathFor(finalPath);
  try {
    await safeDelete(target);
    await FileSystem.moveAsync({ from: tempPath, to: target });
  } catch {
    await safeDelete(tempPath);
  }
}

async function safeDelete(path: string): Promise<void> {
  try {
    const info = await FileSystem.getInfoAsync(path);
    if (info.exists) await FileSystem.deleteAsync(path, { idempotent: true });
  } catch {
    /* best-effort cleanup */
  }
}
