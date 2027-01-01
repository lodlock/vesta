package com.postcog.lodnarb

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.util.zip.CRC32
import java.util.zip.Deflater

/**
 * Pure-JVM encoder converting LODNARB's raw `"LRGB"` output (16-byte header + interleaved
 * RGB8 pixels) into a standards-compliant PNG file (R6). Zero Android dependencies.
 */
internal object RawImagePngEncoder {
    private val PNG_SIG = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
    private const val HEADER_BYTES = 16

    fun encodeLrgbToPng(raw: ByteArray): ByteArray {
        require(raw.size >= HEADER_BYTES) { "LRGB buffer too small." }
        require(
            raw[0] == 'L'.code.toByte() &&
                raw[1] == 'R'.code.toByte() &&
                raw[2] == 'G'.code.toByte() &&
                raw[3] == 'B'.code.toByte(),
        ) { "Invalid LRGB magic." }
        val width = readU32Le(raw, 8)
        val height = readU32Le(raw, 12)
        require(width in 1..8192 && height in 1..8192) { "Invalid LRGB dimensions: ${width}x${height}" }
        val pixelBytes = width.toLong() * height.toLong() * 3L
        require(raw.size.toLong() >= HEADER_BYTES.toLong() + pixelBytes) {
            "Truncated LRGB pixel buffer: expected $pixelBytes bytes."
        }

        // Build scanlines with filter byte 0 (None)
        val rowBytes = width * 3
        val scanlines = ByteArray(height * (1 + rowBytes))
        var src = HEADER_BYTES
        var dst = 0
        for (y in 0 until height) {
            scanlines[dst++] = 0
            System.arraycopy(raw, src, scanlines, dst, rowBytes)
            src += rowBytes
            dst += rowBytes
        }

        val compressed = deflate(scanlines)
        val out = ByteArrayOutputStream(compressed.size + 128)
        out.write(PNG_SIG)

        val ihdr = ByteArrayOutputStream(13)
        DataOutputStream(ihdr).use { d ->
            d.writeInt(width)
            d.writeInt(height)
            d.writeByte(8) // bit depth
            d.writeByte(2) // color type: RGB
            d.writeByte(0) // compression
            d.writeByte(0) // filter
            d.writeByte(0) // interlace
        }
        writeChunk(out, "IHDR", ihdr.toByteArray())
        writeChunk(out, "IDAT", compressed)
        writeChunk(out, "IEND", ByteArray(0))
        return out.toByteArray()
    }

    private fun deflate(input: ByteArray): ByteArray {
        val deflater = Deflater(Deflater.DEFAULT_COMPRESSION)
        deflater.setInput(input)
        deflater.finish()
        val out = ByteArrayOutputStream(input.size / 2 + 64)
        val buf = ByteArray(16384)
        while (!deflater.finished()) {
            val n = deflater.deflate(buf)
            if (n > 0) out.write(buf, 0, n)
        }
        deflater.end()
        return out.toByteArray()
    }

    private fun writeChunk(out: ByteArrayOutputStream, type: String, data: ByteArray) {
        val typeBytes = type.toByteArray(Charsets.US_ASCII)
        val crc = CRC32()
        crc.update(typeBytes)
        crc.update(data)
        val dos = DataOutputStream(out)
        dos.writeInt(data.size)
        dos.write(typeBytes)
        dos.write(data)
        dos.writeInt(crc.value.toInt())
    }

    private fun readU32Le(buf: ByteArray, off: Int): Int =
        (buf[off].toInt() and 0xFF) or
            ((buf[off + 1].toInt() and 0xFF) shl 8) or
            ((buf[off + 2].toInt() and 0xFF) shl 16) or
            ((buf[off + 3].toInt() and 0xFF) shl 24)
}
