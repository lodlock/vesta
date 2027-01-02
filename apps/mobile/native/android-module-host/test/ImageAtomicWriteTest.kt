package com.postcog.lodnarb

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class ImageAtomicWriteTest {

    private fun tempRoot(prefix: String): File = Files.createTempDirectory(prefix).toFile()

    private fun samplePng(width: Int = 4, height: Int = 3): ByteArray {
        val raw = ByteArray(16 + width * height * 3)
        raw[0] = 'L'.code.toByte()
        raw[1] = 'R'.code.toByte()
        raw[2] = 'G'.code.toByte()
        raw[3] = 'B'.code.toByte()
        raw[4] = 1
        raw[8] = (width and 0xFF).toByte()
        raw[9] = ((width shr 8) and 0xFF).toByte()
        raw[12] = (height and 0xFF).toByte()
        raw[13] = ((height shr 8) and 0xFF).toByte()
        for (i in 16 until raw.size) raw[i] = (i * 17 and 0xFF).toByte()
        return RawImagePngEncoder.encodeLrgbToPng(raw)
    }

    @Test
    fun writeFileAtomicReplacesTargetViaTempFileWithoutLeavingTempBehind() {
        val dir = tempRoot("lodnarb_atomic_png_")
        try {
            val target = File(dir, "img-1.png")
            val v1 = samplePng(2, 2)
            ModuleFileInstaller.writeFileAtomic(target, v1)
            assertTrue(target.isFile)
            assertArrayEquals(v1, target.readBytes())
            assertFalse(File(dir, ".img-1.png.tmp").exists())

            val v2 = samplePng(4, 3)
            ModuleFileInstaller.writeFileAtomic(target, v2)
            assertArrayEquals(v2, target.readBytes())
            assertFalse(File(dir, ".img-1.png.tmp").exists())
            assertEquals(listOf("img-1.png"), dir.list()?.toList())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun writeFileAtomicLeavesExistingCompleteFileUntouchedOnFailure() {
        val dir = tempRoot("lodnarb_atomic_fail_")
        try {
            val target = File(dir, "img-keep.png")
            val valid = samplePng(2, 2)
            target.writeBytes(valid)

            // Block temp path by creating a directory where the temp file would be created.
            val blockingTmp = File(dir, ".img-keep.png.tmp")
            blockingTmp.mkdirs()

            var threw = false
            try {
                ModuleFileInstaller.writeFileAtomic(target, samplePng(4, 4))
            } catch (_: Throwable) {
                threw = true
            }
            assertTrue("Expected failure when temp file cannot be written", threw)
            assertArrayEquals(valid, target.readBytes())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun reconcileGalleryDirFindsCompletePngsRemovesTempFilesAndNeverDeletesPictures() {
        val dir = tempRoot("lodnarb_gallery_rec_")
        try {
            val good = File(dir, "img-complete.png")
            good.writeBytes(samplePng(6, 4))

            val truncated = File(dir, "img-trunc.png")
            val fullBytes = samplePng(4, 4)
            truncated.writeBytes(fullBytes.copyOfRange(0, fullBytes.size - 16))

            val tmpDot = File(dir, ".img-partial.png.tmp")
            tmpDot.writeBytes(byteArrayOf(1, 2, 3))

            val tmpSuffix = File(dir, "img-other.tmp")
            tmpSuffix.writeBytes(byteArrayOf(4, 5, 6))

            val partFile = File(dir, "img-other.png.part")
            partFile.writeBytes(byteArrayOf(7, 8, 9))

            val dimsGood = ModuleFileInstaller.inspectCompletePng(good)
            assertNotNull(dimsGood)
            assertEquals(6, dimsGood!!.first)
            assertEquals(4, dimsGood.second)
            assertNull(ModuleFileInstaller.inspectCompletePng(truncated))

            val found = ModuleFileInstaller.reconcileGalleryDir(dir)
            assertEquals(1, found.size)
            assertEquals("img-complete.png", found[0]["fileName"])
            assertEquals(6, found[0]["width"])
            assertEquals(4, found[0]["height"])

            // Temp files are removed; complete AND truncated .png files are NOT deleted.
            assertFalse(tmpDot.exists())
            assertFalse(tmpSuffix.exists())
            assertFalse(partFile.exists())
            assertTrue("Complete PNG must never be deleted", good.isFile)
            assertTrue("Do not delete .png files even if unreadable", truncated.isFile)
        } finally {
            dir.deleteRecursively()
        }
    }
}
