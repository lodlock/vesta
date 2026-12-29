package com.postcog.lodnarb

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

    @Test fun `scrubSongTexts removes replay, job, info files and embedded tags so marker is nowhere`() {
        val outputs = tempOutputs()
        try {
            val songDir = File(outputs, "song-b9").apply { mkdirs() }
            val marker = "SECRET_LYRIC_AND_RECIPE_MARKER"
            File(songDir, "song.json").writeText("{\"lyrics\":\"$marker\"}")
            File(songDir, "job.json").writeText("{\"style\":\"$marker\"}")
            File(songDir, "job.json.queued").writeText("{\"abc\":\"$marker\"}")
            File(songDir, "info.json").writeText("{\"title\":\"$marker\"}")
            val audio = File(songDir, "song.mp3").apply { writeBytes(taggedMp3(marker)) }

            assertTrue(anyFileContains(songDir, marker))
            assertTrue(MusicLibraryCleanup.scrubSongTexts(songDir))

            assertFalse(File(songDir, "song.json").exists())
            assertFalse(File(songDir, "job.json").exists())
            assertFalse(File(songDir, "job.json.queued").exists())
            assertFalse(File(songDir, "info.json").exists())
            assertTrue(audio.isFile)
            assertTrue(audio.length() > 0L)
            assertFalse(anyFileContains(songDir, marker))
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
}
