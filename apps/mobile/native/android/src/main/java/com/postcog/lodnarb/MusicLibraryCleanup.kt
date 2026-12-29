package com.postcog.lodnarb

import java.io.File
import java.io.IOException

/**
 * Pure JVM cleanup helpers for YuE2 song output folders (`no_backup/music/outputs/<id>/`).
 *
 * Ensures deleting song texts removes replay/job/info JSON files and strips embedded metadata
 * tags from audio files, and cancelling a job removes its folder and checkpoints completely.
 */
internal object MusicLibraryCleanup {
    private val SAFE_ID = Regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,179}$")
    private val TEXT_SIDE_FILES = setOf("job.json", "job.json.queued", "info.json", "song.json")
    private val STRIPPABLE_EXTS = setOf("mp3", "flac", "wav")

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
     * Deletes YuE2 replay/job/info files (which contain style, lyrics, ABC, and settings)
     * and strips embedded tags from any MP3/FLAC/WAV file in `songDir`.
     * Returns true when any text file or audio tag strip ran without error.
     */
    fun scrubSongTexts(songDir: File): Boolean {
        if (!songDir.isDirectory) return false
        var touched = false
        val children = songDir.listFiles() ?: return false
        for (child in children) {
            if (!child.isFile) continue
            if (child.name.lowercase() in TEXT_SIDE_FILES) {
                if (child.delete()) touched = true
            } else if (child.extension.lowercase() in STRIPPABLE_EXTS) {
                val temp = File(songDir, ".strip-${System.nanoTime()}-${child.name}")
                try {
                    AudioMetadataStripper.stripTo(child, temp)
                    if (!temp.renameTo(child)) {
                        temp.copyTo(child, overwrite = true)
                        temp.delete()
                    }
                    touched = true
                } catch (_: Throwable) {
                    temp.delete()
                }
            }
        }
        return touched
    }

    /** Removes a cancelled song's entire output folder, including job files and checkpoints. */
    fun removeJobAndCheckpoints(songDir: File): Boolean {
        if (!songDir.exists()) return false
        return songDir.deleteRecursively()
    }
}
