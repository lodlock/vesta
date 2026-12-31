package com.postcog.lodnarb

import java.io.File
import java.io.IOException

/**
 * Pure JVM cleanup helpers for YuE2 song output folders (`no_backup/music/outputs/<id>/`).
 *
 * Uses a strict allow-list: keeps ONLY audio files (`.mp3`, `.flac`, `.wav`) and deletes
 * everything else (`song.abc`, `song.json`, `job.json`, `job.json.queued`, `job.json.tmp`,
 * `info.json`, checkpoints, and any future side file added by the library).
 */
internal object MusicLibraryCleanup {
    private val SAFE_ID = Regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,179}$")
    private val ALLOWED_AUDIO_EXTS = setOf("mp3", "flac", "wav")

    data class ScrubResult(
        val scrubbed: Boolean,
        val failed: Boolean,
    )

    data class ScrubAllResult(
        val scrubbedFolders: Int,
        val failedFolders: Int,
        val skippedRunningFolders: Int,
    )

    /** Resolves `outputsDir/<libraryId>` only when strictly inside `outputsDir`. */
    fun resolveSafeSongDir(outputsDir: File, libraryId: String): File? {
        if (!SAFE_ID.matches(libraryId) || libraryId.contains("..")) return null
        return try {
            val root = outputsDir.canonicalFile
            val candidate = File(root, libraryId).canonicalFile
            if (candidate.parentFile == root) candidate else null
        } catch (_: IOException) {
            null
        }
    }

    /**
     * Allow-list scrub for a single finished song folder:
     * - Deletes every file/directory except `.mp3`, `.flac`, `.wav` audio files.
     * - Strips embedded metadata tags from every audio file and reports any failure honestly.
     * - Optional `recheckDelayMs` + `onBeforeRecheck` guards against YuE2's async `embedRecipe`
     *   thread writing tags back right after generation finishes.
     */
    fun scrubSongTexts(
        songDir: File,
        recheckDelayMs: Long = 0L,
        onBeforeRecheck: (() -> Unit)? = null,
    ): ScrubResult {
        if (!songDir.isDirectory) return ScrubResult(scrubbed = false, failed = false)
        var scrubbedAny = false
        var failedAny = false
        val children = songDir.listFiles() ?: return ScrubResult(scrubbed = false, failed = true)
        val audioFiles = mutableListOf<File>()

        for (child in children) {
            if (child.isFile && child.extension.lowercase() in ALLOWED_AUDIO_EXTS) {
                audioFiles.add(child)
                continue
            }
            // Delete every non-audio file (song.abc, song.json, job.json*, info.json, checkpoints, etc.)
            // and any unexpected subdirectory.
            val deleted = if (child.isDirectory) child.deleteRecursively() else child.delete()
            if (deleted) {
                scrubbedAny = true
            } else if (child.exists()) {
                failedAny = true
            }
        }

        val postFirstStrip = mutableListOf<Triple<File, Long, Long>>()
        for (audio in audioFiles) {
            val ok = stripInPlace(songDir, audio)
            if (ok) {
                scrubbedAny = true
                postFirstStrip.add(Triple(audio, audio.length(), audio.lastModified()))
            } else {
                failedAny = true
            }
        }

        // Guard against YuE2's async embedRecipe thread re-writing tags after completion.
        if (postFirstStrip.isNotEmpty() && (recheckDelayMs > 0L || onBeforeRecheck != null)) {
            if (recheckDelayMs > 0L) {
                try { Thread.sleep(recheckDelayMs) } catch (_: InterruptedException) {}
            }
            onBeforeRecheck?.invoke()
            for ((audio, prevSize, prevMtime) in postFirstStrip) {
                if (!audio.isFile) continue
                if (audio.length() != prevSize || audio.lastModified() != prevMtime) {
                    if (!stripInPlace(songDir, audio)) {
                        failedAny = true
                    }
                }
            }
        }

        return ScrubResult(scrubbed = scrubbedAny && !failedAny, failed = failedAny)
    }

    /**
     * Scrubs every finished song folder under `outputsDir`, skipping any folder whose name
     * is in `skipIds` (e.g. a song currently being generated).
     */
    fun scrubAllSongTexts(outputsDir: File, skipIds: Set<String> = emptySet()): ScrubAllResult {
        val dirs = outputsDir.listFiles() ?: return ScrubAllResult(0, 0, 0)
        var scrubbed = 0
        var failed = 0
        var skipped = 0
        for (dir in dirs) {
            if (!dir.isDirectory) continue
            if (dir.name in skipIds) {
                skipped += 1
                continue
            }
            val res = scrubSongTexts(dir)
            if (res.failed) {
                failed += 1
            } else if (res.scrubbed) {
                scrubbed += 1
            }
        }
        return ScrubAllResult(scrubbedFolders = scrubbed, failedFolders = failed, skippedRunningFolders = skipped)
    }

    private fun stripInPlace(songDir: File, audio: File): Boolean {
        val temp = File(songDir, ".strip-${System.nanoTime()}-${audio.name}")
        return try {
            AudioMetadataStripper.stripTo(audio, temp)
            if (!temp.renameTo(audio)) {
                temp.copyTo(audio, overwrite = true)
                temp.delete()
            }
            true
        } catch (_: Throwable) {
            temp.delete()
            false
        }
    }

    enum class RemoveQueuedOutcome(val wire: String?) {
        REMOVED(null),
        NOT_QUEUED("not_queued"),
        ALREADY_STARTED("already_started"),
        STILL_QUEUED("still_queued"),
    }

    /** Reports the real outcome of removing a queued song so callers never delete texts prematurely. */
    fun evaluateRemoveQueued(
        wasQueued: Boolean,
        stillQueued: Boolean,
        runningThisSong: Boolean,
    ): RemoveQueuedOutcome = when {
        !wasQueued && runningThisSong -> RemoveQueuedOutcome.ALREADY_STARTED
        !wasQueued -> RemoveQueuedOutcome.NOT_QUEUED
        stillQueued -> RemoveQueuedOutcome.STILL_QUEUED
        else -> RemoveQueuedOutcome.REMOVED
    }

    /**
     * True when `songDir` looks like a completed song that must NEVER be deleted by job cleanup:
     * contains `info.json` and a non-empty allowed audio file, with no active `job.json` marker.
     */
    fun looksLikeFinishedSong(songDir: File): Boolean {
        if (!songDir.isDirectory) return false
        val infoFile = File(songDir, "info.json")
        if (!infoFile.isFile) return false
        if (File(songDir, "job.json").exists() || File(songDir, "job.json.queued").exists()) return false
        val files = songDir.listFiles() ?: return false
        return files.any { it.isFile && it.extension.lowercase() in ALLOWED_AUDIO_EXTS && it.length() > 0L }
    }

    /**
     * Resolves the exact single folder eligible for cleanup of `requestedJobId`.
     * Strict safety rules (brief 086 Q1/Q9):
     * - Never deletes by comparing folder lists.
     * - Deletes ONLY the one folder whose `trackedLibraryId` is known for certain to belong to
     *   `requestedJobId` (`trackedJobId == requestedJobId` and not succeeded).
     * - Unknown id -> returns an empty set (deletes nothing).
     * - Excludes any folder referenced by `savedAudioPaths` and any folder that looks finished.
     */
    fun selectCleanupTargets(
        outputsDir: File,
        requestedJobId: String,
        trackedJobId: String?,
        trackedLibraryId: String?,
        trackedJobSucceeded: Boolean,
        savedAudioPaths: Set<String> = emptySet(),
    ): Set<String> {
        if (requestedJobId.isBlank()) return emptySet()
        if (trackedJobId != requestedJobId) return emptySet()
        if (trackedJobSucceeded) return emptySet()
        val id = trackedLibraryId?.takeIf { it.isNotBlank() } ?: return emptySet()
        val dir = resolveSafeSongDir(outputsDir, id) ?: return emptySet()
        val savedDirs = savedAudioPaths.mapNotNull { raw ->
            try {
                File(raw).parentFile?.canonicalFile
            } catch (_: Throwable) {
                null
            }
        }.toSet()
        if (dir in savedDirs) return emptySet()
        if (looksLikeFinishedSong(dir)) return emptySet()
        return setOf(id)
    }

    /** Removes a cancelled or failed song's entire output folder, including job files and checkpoints. */
    fun removeJobAndCheckpoints(songDir: File): Boolean {
        if (!songDir.exists()) return false
        return songDir.deleteRecursively()
    }
}
