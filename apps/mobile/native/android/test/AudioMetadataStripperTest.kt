package com.postcog.lodnarb

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.file.Files

class AudioMetadataStripperTest {
    private fun tempDir(): File = Files.createTempDirectory("lodnarb-strip-test-").toFile()

    private fun le32(v: Int): ByteArray = byteArrayOf(
        (v and 0xFF).toByte(),
        ((v ushr 8) and 0xFF).toByte(),
        ((v ushr 16) and 0xFF).toByte(),
        ((v ushr 24) and 0xFF).toByte(),
    )

    private fun syncsafe32(v: Int): ByteArray = byteArrayOf(
        ((v ushr 21) and 0x7F).toByte(),
        ((v ushr 14) and 0x7F).toByte(),
        ((v ushr 7) and 0x7F).toByte(),
        (v and 0x7F).toByte(),
    )

    @Test fun `strips ID3v2, APEv2, and ID3v1 tags from MP3 while preserving audio bytes`() {
        val dir = tempDir()
        try {
            val src = File(dir, "song.mp3")
            val dst = File(dir, "clean.mp3")
            val id3Body = "TIT2\u0000\u0000\u0000\u0015SECRET_LYRIC_MARKER".toByteArray(Charsets.UTF_8)
            val mpegAudio = byteArrayOf(0xFF.toByte(), 0xFB.toByte(), 0x90.toByte(), 0x64.toByte(), 0x11, 0x22, 0x33, 0x44)
            val apeItem = "YUE2_RECIPE_MARKER".toByteArray(Charsets.UTF_8)
            val apeSize = apeItem.size + 32
            val apeHeader = ByteArray(32).also {
                "APETAGEX".toByteArray(Charsets.US_ASCII).copyInto(it, 0)
                le32(2000).copyInto(it, 8)
                le32(apeSize).copyInto(it, 12)
                le32(1).copyInto(it, 16)
                le32(0xA0000000.toInt()).copyInto(it, 20)
            }
            val apeFooter = apeHeader.copyOf().also {
                le32(0x80000000.toInt()).copyInto(it, 20)
            }
            val id3v1 = ByteArray(128).also {
                "TAGID3V1_MARKER".toByteArray(Charsets.US_ASCII).copyInto(it, 0)
            }

            val bytes = ByteArrayOutputStream().apply {
                write("ID3".toByteArray(Charsets.US_ASCII))
                write(byteArrayOf(3, 0, 0))
                write(syncsafe32(id3Body.size))
                write(id3Body)
                write(mpegAudio)
                write(apeHeader)
                write(apeItem)
                write(apeFooter)
                write(id3v1)
            }.toByteArray()
            src.writeBytes(bytes)

            AudioMetadataStripper.stripTo(src, dst)
            val out = dst.readBytes()
            val outText = String(out, Charsets.ISO_8859_1)
            assertFalse(outText.contains("SECRET_LYRIC_MARKER"))
            assertFalse(outText.contains("YUE2_RECIPE_MARKER"))
            assertFalse(outText.contains("ID3V1_MARKER"))
            assertArrayEquals(mpegAudio, out)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun `strips Vorbis comment, application, and picture blocks from FLAC while keeping STREAMINFO`() {
        val dir = tempDir()
        try {
            val src = File(dir, "song.flac")
            val dst = File(dir, "clean.flac")
            val streamInfo = ByteArray(34) { 0x42 }
            val vorbisComment = "LYRICS=SECRET_LYRIC_MARKER".toByteArray(Charsets.UTF_8)
            val application = "YUE2_RECIPE_MARKER".toByteArray(Charsets.UTF_8)
            val audioFrames = byteArrayOf(0xFF.toByte(), 0xF8.toByte(), 0x55, 0x66, 0x77)

            fun block(type: Int, last: Boolean, data: ByteArray): ByteArray {
                val out = ByteArrayOutputStream()
                out.write((if (last) 0x80 else 0x00) or type)
                out.write((data.size ushr 16) and 0xFF)
                out.write((data.size ushr 8) and 0xFF)
                out.write(data.size and 0xFF)
                out.write(data)
                return out.toByteArray()
            }

            src.writeBytes(
                ByteArrayOutputStream().apply {
                    write("fLaC".toByteArray(Charsets.US_ASCII))
                    write(block(0, false, streamInfo))
                    write(block(4, false, vorbisComment))
                    write(block(2, true, application))
                    write(audioFrames)
                }.toByteArray(),
            )

            AudioMetadataStripper.stripTo(src, dst)
            val out = dst.readBytes()
            val outText = String(out, Charsets.ISO_8859_1)
            assertFalse(outText.contains("SECRET_LYRIC_MARKER"))
            assertFalse(outText.contains("YUE2_RECIPE_MARKER"))
            assertEquals("fLaC", String(out, 0, 4, Charsets.US_ASCII))
            // STREAMINFO must now be marked isLast (0x80)
            assertEquals(0x80, out[4].toInt() and 0xFF)
            assertArrayEquals(streamInfo, out.copyOfRange(8, 8 + 34))
            assertArrayEquals(audioFrames, out.copyOfRange(8 + 34, out.size))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun `strips LIST and id3 chunks from WAV while keeping fmt and data and patching RIFF size`() {
        val dir = tempDir()
        try {
            val src = File(dir, "song.wav")
            val dst = File(dir, "clean.wav")
            val fmt = ByteArray(16) { 0x10 }
            val listChunk = "INFOICMT\u0013\u0000\u0000\u0000SECRET_LYRIC_MARKER".toByteArray(Charsets.UTF_8)
            val id3Chunk = "YUE2_RECIPE_MARKER".toByteArray(Charsets.UTF_8)
            val pcm = byteArrayOf(1, 2, 3, 4, 5) // odd length to test padding byte!

            fun chunk(id: String, body: ByteArray): ByteArray {
                val out = ByteArrayOutputStream()
                out.write(id.toByteArray(Charsets.US_ASCII))
                out.write(le32(body.size))
                out.write(body)
                if ((body.size and 1) != 0) out.write(0)
                return out.toByteArray()
            }

            val body = ByteArrayOutputStream().apply {
                write("WAVE".toByteArray(Charsets.US_ASCII))
                write(chunk("fmt ", fmt))
                write(chunk("LIST", listChunk))
                write(chunk("id3 ", id3Chunk))
                write(chunk("data", pcm))
            }.toByteArray()

            src.writeBytes(
                ByteArrayOutputStream().apply {
                    write("RIFF".toByteArray(Charsets.US_ASCII))
                    write(le32(body.size))
                    write(body)
                }.toByteArray(),
            )

            AudioMetadataStripper.stripTo(src, dst)
            val out = dst.readBytes()
            val outText = String(out, Charsets.ISO_8859_1)
            assertFalse(outText.contains("SECRET_LYRIC_MARKER"))
            assertFalse(outText.contains("YUE2_RECIPE_MARKER"))
            assertEquals("RIFF", String(out, 0, 4, Charsets.US_ASCII))
            val riffSize = ((out[4].toInt() and 0xFF)) or
                ((out[5].toInt() and 0xFF) shl 8) or
                ((out[6].toInt() and 0xFF) shl 16) or
                ((out[7].toInt() and 0xFF) shl 24)
            assertEquals(out.size - 8, riffSize)
            assertTrue(outText.contains("fmt "))
            assertTrue(outText.contains("data"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun `refuses unsupported format and leaves no output file`() {
        val dir = tempDir()
        try {
            val src = File(dir, "song.ogg").apply { writeText("SECRET_LYRIC_MARKER") }
            val dst = File(dir, "clean.ogg")
            var threw = false
            try {
                AudioMetadataStripper.stripTo(src, dst)
            } catch (_: IOException) {
                threw = true
            }
            assertTrue(threw)
            assertFalse(dst.exists())
        } finally {
            dir.deleteRecursively()
        }
    }
}
