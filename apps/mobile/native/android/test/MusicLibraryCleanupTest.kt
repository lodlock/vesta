package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files

class MusicLibraryCleanupTest {
    private fun tempOutputs(): File = Files.createTempDirectory("lodnarb-music-cleanup-").toFile()

    private fun syncsafe32(v: Int): ByteArray = byteArrayOf(
        ((v ushr 21) and 0x7F).toByte(),
        ((v ushr 14) and 0x7F).toByte(),
        ((v ushr 7) and 0x7F).toByte(),
        (v and 0x7F).toByte(),
    )

    private fun taggedMp3(marker: String): ByteArray {
        val body = "TIT2\u0000\u0000\u0000\u0015$marker".toByteArray(Charsets.UTF_8)
        val audio = byteArrayOf(0xFF.toByte(), 0xFB.toByte(), 0x90.toByte(), 0x64.toByte(), 0x01, 0x02, 0x03)
        return ByteArrayOutputStream().apply {
            write("ID3".toByteArray(Charsets.US_ASCII))
            write(byteArrayOf(3, 0, 0))
            write(syncsafe32(body.size))
            write(body)
            write(audio)
        }.toByteArray()
    }

    private fun anyFileContains(dir: File, marker: String): Boolean {
        if (!dir.exists()) return false
        return dir.walkTopDown()
            .filter { it.isFile }
            .any { String(it.readBytes(), Charsets.ISO_8859_1).contains(marker) }
    }

    @Test fun `rejects path traversal and accepts valid library ids`() {
        val outputs = tempOutputs()
        try {
            assertNull(MusicLibraryCleanup.resolveSafeSongDir(outputs, "../evil"))
            assertNull(MusicLibraryCleanup.resolveSafeSongDir(outputs, "a/b"))
            assertNull(MusicLibraryCleanup.resolveSafeSongDir(outputs, ".."))
            assertNull(MusicLibraryCleanup.resolveSafeSongDir(outputs, ""))
            assertNotNull(MusicLibraryCleanup.resolveSafeSongDir(outputs, "song-123_ok"))
        } finally {
            outputs.deleteRecursively()
        }
    }

    @Test fun `B4 scrubSongTexts keeps only audio and deletes song_abc, job_tmp, checkpoints, unknown files, and tags`() {
        val outputs = tempOutputs()
        try {
            val songDir = File(outputs, "song-b4").apply { mkdirs() }
            val marker = "SECRET_LYRIC_SCORE_AND_RECIPE_MARKER"
            File(songDir, "song.abc").writeText("X:1\n% $marker\nCDEF")
            File(songDir, "song.json").writeText("{\"lyrics\":\"$marker\"}")
            File(songDir, "job.json").writeText("{\"style\":\"$marker\"}")
            File(songDir, "job.json.queued").writeText("{\"abc\":\"$marker\"}")
            File(songDir, "job.json.tmp").writeText("{\"tmp\":\"$marker\"}")
            File(songDir, "info.json").writeText("{\"title\":\"$marker\"}")
            File(songDir, "checkpoint.bckp").writeText(marker)
            File(songDir, "future_sidecar.txt").writeText(marker)
            File(songDir, "sub").apply { mkdirs() }.let { File(it, "nested.txt").writeText(marker) }
            val audio = File(songDir, "song.mp3").apply { writeBytes(taggedMp3(marker)) }

            assertTrue(anyFileContains(songDir, marker))
            val res = MusicLibraryCleanup.scrubSongTexts(songDir)
            assertTrue(res.scrubbed)
            assertFalse(res.failed)

            val remaining = songDir.listFiles()!!.map { it.name }
            assertEquals(listOf("song.mp3"), remaining)
            assertTrue(audio.isFile && audio.length() > 0L)
            assertFalse(anyFileContains(songDir, marker))
        } finally {
            outputs.deleteRecursively()
        }
    }

    @Test fun `B4 reports tag-strip failure honestly and catches late async embedRecipe write`() {
        val outputs = tempOutputs()
        try {
            // 1. Corrupt MP3 that cannot be stripped -> failed = true, scrubbed = false.
            val badDir = File(outputs, "song-bad").apply { mkdirs() }
            File(badDir, "song.mp3").writeText("NOT_A_VALID_MP3")
            val badRes = MusicLibraryCleanup.scrubSongTexts(badDir)
            assertTrue(badRes.failed)
            assertFalse(badRes.scrubbed)

            // 2. Late embedRecipe write right after first strip -> recheck strips it out.
            val lateDir = File(outputs, "song-late").apply { mkdirs() }
            val marker = "LATE_EMBED_MARKER"
            val audio = File(lateDir, "song.mp3").apply { writeBytes(taggedMp3(marker)) }
            val res = MusicLibraryCleanup.scrubSongTexts(
                lateDir,
                recheckDelayMs = 0L,
                onBeforeRecheck = {
                    val retagged = taggedMp3(marker)
                    audio.writeBytes(retagged)
                    audio.setLastModified(System.currentTimeMillis() + 5000L)
                },
            )
            assertTrue(res.scrubbed)
            assertFalse(res.failed)
            assertFalse(anyFileContains(lateDir, marker))
        } finally {
            outputs.deleteRecursively()
        }
    }

    @Test fun `B5 scrubAllSongTexts skips the running song folder untouched`() {
        val outputs = tempOutputs()
        try {
            val runningDir = File(outputs, "running-song").apply { mkdirs() }
            val doneDir = File(outputs, "done-song").apply { mkdirs() }
            val marker = "RUNNING_AND_DONE_MARKER"
            File(runningDir, "job.json").writeText(marker)
            File(runningDir, "song.abc").writeText(marker)
            File(runningDir, "song.mp3").writeBytes(taggedMp3(marker))
            File(doneDir, "job.json").writeText(marker)
            File(doneDir, "song.abc").writeText(marker)
            File(doneDir, "song.mp3").writeBytes(taggedMp3(marker))

            val res = MusicLibraryCleanup.scrubAllSongTexts(outputs, skipIds = setOf("running-song"))
            assertEquals(1, res.scrubbedFolders)
            assertEquals(0, res.failedFolders)
            assertEquals(1, res.skippedRunningFolders)

            // Running folder MUST be completely untouched.
            assertTrue(File(runningDir, "job.json").isFile)
            assertTrue(File(runningDir, "song.abc").isFile)
            assertTrue(anyFileContains(runningDir, marker))
            // Finished folder MUST be completely clean.
            assertFalse(File(doneDir, "job.json").exists())
            assertFalse(File(doneDir, "song.abc").exists())
            assertFalse(anyFileContains(doneDir, marker))
        } finally {
            outputs.deleteRecursively()
        }
    }

    @Test fun `removeJobAndCheckpoints deletes entire cancelled song folder including checkpoints`() {
        val outputs = tempOutputs()
        try {
            val songDir = File(outputs, "cancelled-b9").apply { mkdirs() }
            val marker = "CANCELLED_SECRET_MARKER"
            File(songDir, "job.json").writeText(marker)
            File(songDir, "song.json").writeText(marker)
            File(songDir, "checkpoint.bin").writeText(marker)
            File(songDir, "partial.mp3").writeBytes(taggedMp3(marker))

            assertTrue(MusicLibraryCleanup.removeJobAndCheckpoints(songDir))
            assertFalse(songDir.exists())
            assertFalse(anyFileContains(outputs, marker))
        } finally {
            outputs.deleteRecursively()
        }
    }

    @Test fun `086 selectCleanupTargets deletes only the single known libraryId and never diffs folder lists`() {
        val outputs = tempOutputs()
        try {
            val oldSong = File(outputs, "20261229-old").apply { mkdirs() }
            File(oldSong, "info.json").writeText("{}")
            val oldAudio = File(oldSong, "song.mp3").apply { writeBytes(taggedMp3("OLD")) }

            val finishedNew = File(outputs, "20261229-finished").apply { mkdirs() }
            File(finishedNew, "info.json").writeText("{}")
            File(finishedNew, "song.mp3").apply { writeBytes(taggedMp3("NEW")) }

            val queuedNew = File(outputs, "20261231-queued").apply { mkdirs() }
            File(queuedNew, "job.json.queued").writeText("{}")

            val unfinished = File(outputs, "20261229-unfinished").apply { mkdirs() }
            File(unfinished, "job.json").writeText("{\"lyrics\":\"SECRET\"}")

            // 1. Unknown trackedLibraryId -> deletes NOTHING (even with other folders on disk).
            assertEquals(
                emptySet<String>(),
                MusicLibraryCleanup.selectCleanupTargets(
                    outputsDir = outputs,
                    requestedJobId = "job-1",
                    trackedJobId = "job-1",
                    trackedLibraryId = null,
                    trackedJobSucceeded = false,
                ),
            )

            // 2. Succeeded job -> deletes NOTHING.
            assertEquals(
                emptySet<String>(),
                MusicLibraryCleanup.selectCleanupTargets(
                    outputsDir = outputs,
                    requestedJobId = "job-1",
                    trackedJobId = "job-1",
                    trackedLibraryId = "20261229-unfinished",
                    trackedJobSucceeded = true,
                ),
            )

            // 3. Mismatched jobId -> deletes NOTHING.
            assertEquals(
                emptySet<String>(),
                MusicLibraryCleanup.selectCleanupTargets(
                    outputsDir = outputs,
                    requestedJobId = "job-2",
                    trackedJobId = "job-1",
                    trackedLibraryId = "20261229-unfinished",
                    trackedJobSucceeded = false,
                ),
            )

            // 4. Exact matching trackedLibraryId -> deletes ONLY that one folder; leaves queuedNew and finishedNew.
            assertEquals(
                setOf("20261229-unfinished"),
                MusicLibraryCleanup.selectCleanupTargets(
                    outputsDir = outputs,
                    requestedJobId = "job-1",
                    trackedJobId = "job-1",
                    trackedLibraryId = "20261229-unfinished",
                    trackedJobSucceeded = false,
                    savedAudioPaths = setOf(oldAudio.absolutePath),
                ),
            )
            assertTrue(queuedNew.exists())
            assertTrue(finishedNew.exists())

            // 5. Finished song folder -> protected even with matching trackedLibraryId.
            assertEquals(
                emptySet<String>(),
                MusicLibraryCleanup.selectCleanupTargets(
                    outputsDir = outputs,
                    requestedJobId = "job-fin",
                    trackedJobId = "job-fin",
                    trackedLibraryId = "20261229-finished",
                    trackedJobSucceeded = false,
                ),
            )

            // 6. Saved audio path protection blocks deletion even without info.json.
            val savedNoInfo = File(outputs, "20261229-saved").apply { mkdirs() }
            val savedAudio = File(savedNoInfo, "song.mp3").apply { writeBytes(taggedMp3("SAVED")) }
            assertEquals(
                emptySet<String>(),
                MusicLibraryCleanup.selectCleanupTargets(
                    outputsDir = outputs,
                    requestedJobId = "job-x",
                    trackedJobId = "job-x",
                    trackedLibraryId = "20261229-saved",
                    trackedJobSucceeded = false,
                    savedAudioPaths = setOf(savedAudio.absolutePath),
                ),
            )
        } finally {
            outputs.deleteRecursively()
        }
    }

    @Test fun `086 evaluateRemoveQueued reports real queue removal outcome`() {
        assertEquals(
            MusicLibraryCleanup.RemoveQueuedOutcome.REMOVED,
            MusicLibraryCleanup.evaluateRemoveQueued(wasQueued = true, stillQueued = false, runningThisSong = false),
        )
        assertEquals(
            MusicLibraryCleanup.RemoveQueuedOutcome.STILL_QUEUED,
            MusicLibraryCleanup.evaluateRemoveQueued(wasQueued = true, stillQueued = true, runningThisSong = false),
        )
        assertEquals(
            MusicLibraryCleanup.RemoveQueuedOutcome.NOT_QUEUED,
            MusicLibraryCleanup.evaluateRemoveQueued(wasQueued = false, stillQueued = false, runningThisSong = false),
        )
        assertEquals(
            MusicLibraryCleanup.RemoveQueuedOutcome.ALREADY_STARTED,
            MusicLibraryCleanup.evaluateRemoveQueued(wasQueued = false, stillQueued = false, runningThisSong = true),
        )
    }
}
