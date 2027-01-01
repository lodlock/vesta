package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.zip.CRC32
import java.util.zip.InflaterInputStream

class RawImagePngEncoderTest {

    private fun makeLrgb(width: Int, height: Int): ByteArray {
        val out = ByteArray(16 + width * height * 3)
        out[0] = 'L'.code.toByte()
        out[1] = 'R'.code.toByte()
        out[2] = 'G'.code.toByte()
        out[3] = 'B'.code.toByte()
        out[4] = 1
        out[8] = (width and 0xFF).toByte()
        out[9] = ((width ushr 8) and 0xFF).toByte()
        out[12] = (height and 0xFF).toByte()
        out[13] = ((height ushr 8) and 0xFF).toByte()
        for (y in 0 until height) {
            for (x in 0 until width) {
                val i = 16 + (y * width + x) * 3
                out[i] = (x * 40 and 0xFF).toByte()
                out[i + 1] = (y * 60 and 0xFF).toByte()
                out[i + 2] = 0xAA.toByte()
            }
        }
        return out
    }

    /** Reads a PNG by its specification: every chunk's checksum, the header, then the unfiltered pixel rows. */
    private fun decode(png: ByteArray, width: Int, height: Int): ByteArray {
        assertEquals(listOf(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A), png.take(8).map { it.toInt() and 0xFF })
        val chunks = mutableListOf<Pair<String, ByteArray>>()
        val buffer = ByteBuffer.wrap(png, 8, png.size - 8)
        while (buffer.hasRemaining()) {
            val body = ByteArray(buffer.int + 4) // the type and the data
            buffer.get(body)
            assertEquals(CRC32().apply { update(body) }.value, buffer.int.toLong() and 0xFFFFFFFFL)
            chunks.add(String(body, 0, 4, Charsets.US_ASCII) to body.copyOfRange(4, body.size))
        }
        assertEquals("IHDR", chunks.first().first)
        assertEquals("IEND", chunks.last().first)
        val header = ByteBuffer.wrap(chunks.first().second)
        assertEquals(listOf(width, height), listOf(header.int, header.int))
        assertEquals(listOf<Byte>(8, 2, 0, 0, 0), List(5) { header.get() }) // 8 bit, RGB, not interlaced
        val data = ByteArrayOutputStream().apply { chunks.filter { it.first == "IDAT" }.forEach { write(it.second) } }
        val rows = InflaterInputStream(data.toByteArray().inputStream()).readBytes()
        val stride = 1 + width * 3
        assertEquals(height * stride, rows.size)
        return ByteArrayOutputStream().apply {
            for (y in 0 until height) {
                assertEquals(0, rows[y * stride].toInt())
                write(rows, y * stride + 1, width * 3)
            }
        }.toByteArray()
    }

    @Test
    fun encodesValidPngWithExactPixelColors() {
        val lrgb = makeLrgb(4, 3)
        val png = RawImagePngEncoder.encodeLrgbToPng(lrgb)
        // Android code is compiled without ImageIO, so the file is read here.
        val pixels = decode(png, 4, 3)
        assertEquals(listOf(80, 60, 0xAA), List(3) { pixels[(1 * 4 + 2) * 3 + it].toInt() and 0xFF })
        assertEquals(lrgb.drop(16), pixels.toList())
    }

    @Test
    fun rejectsBadMagicOrTruncatedInput() {
        var threw = false
        try {
            RawImagePngEncoder.encodeLrgbToPng("NOPE123456789012".toByteArray())
        } catch (_: IllegalArgumentException) {
            threw = true
        }
        assertTrue(threw)
    }
}
