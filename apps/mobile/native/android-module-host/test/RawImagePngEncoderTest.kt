package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import javax.imageio.ImageIO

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

    @Test
    fun encodesValidPngWithExactPixelColors() {
        val lrgb = makeLrgb(4, 3)
        val png = RawImagePngEncoder.encodeLrgbToPng(lrgb)
        // PNG signature
        assertEquals(0x89.toByte(), png[0])
        assertEquals('P'.code.toByte(), png[1])
        assertEquals('N'.code.toByte(), png[2])
        assertEquals('G'.code.toByte(), png[3])
        // Decode with JVM ImageIO to prove it is a real, standards-compliant PNG
        val img = ImageIO.read(ByteArrayInputStream(png))
        assertEquals(4, img.width)
        assertEquals(3, img.height)
        val rgb = img.getRGB(2, 1)
        assertEquals(80, (rgb shr 16) and 0xFF)
        assertEquals(60, (rgb shr 8) and 0xFF)
        assertEquals(0xAA, rgb and 0xFF)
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
