package com.postcog.lodnarb

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.CancellationException

/** The import copy, with real files in a temporary directory. */
class ModelFileCopyTest {
    @get:Rule
    val temp = TemporaryFolder()

    private val model = "GGUF".toByteArray() + ByteArray(10_000) { (it % 251).toByte() }
    private val plenty = 1_000_000L
    private fun target() = File(temp.root, "m.gguf.importing")

    /** Hands out a few bytes at a time and may break off, as a pulled-out stick does. */
    private fun stick(breaksAt: Int = Int.MAX_VALUE) = object : InputStream() {
        var at = 0
        override fun read(): Int = throw UnsupportedOperationException()
        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (at >= breaksAt) throw IOException("the stick is gone")
            if (at == model.size) return -1
            val n = minOf(len, 3, model.size - at)
            model.copyInto(b, off, at, at + n)
            at += n
            return n
        }
    }

    @Test
    fun copiesOnceAndReportsBothPhases() {
        val seen = mutableListOf<Pair<String, Long>>()
        val copied = ModelFileCopy(progress = { phase, done -> seen += phase to done }, blockBytes = 4096)
            .run(stick(), model.size.toLong(), target(), plenty)
        assertArrayEquals(model, target().readBytes())
        val sha = MessageDigest.getInstance("SHA-256").digest(model).joinToString("") { "%02x".format(it) }
        assertEquals(ModelFileCopy.Copied(model.size.toLong(), sha), copied)
        val steps = listOf(4096L, 8192L, model.size.toLong())
        assertEquals(steps.map { "copy" to it } + steps.map { "check" to it }, seen)
    }

    @Test
    fun leavesNothingBehindWhenTheStickIsPulledOutOrTheUserCancels() {
        assertThrows(IOException::class.java) {
            ModelFileCopy(blockBytes = 1024).run(stick(5000), model.size.toLong(), target(), plenty)
        }
        assertFalse(target().exists())
        for (phase in listOf("copy", "check")) {
            var stop = false
            assertThrows(CancellationException::class.java) {
                ModelFileCopy({ stop }, { p, _ -> if (p == phase) stop = true }, 1024)
                    .run(stick(), model.size.toLong(), target(), plenty)
            }
            assertFalse(target().exists())
        }
    }

    @Test
    fun refusesAFileThatIsShorterThanItsSize() {
        assertThrows(IOException::class.java) {
            ModelFileCopy().run(stick(), model.size + 1L, target(), plenty)
        }
        assertFalse(target().exists())
    }

    @Test
    fun refusesOtherFilesAndMissingSpaceBeforeCopying() {
        assertThrows(ModelFileCopy.NotGguf::class.java) {
            ModelFileCopy().run(ByteArrayInputStream("PK..zip".toByteArray()), 7, target(), plenty)
        }
        assertThrows(ModelFileCopy.NotGguf::class.java) {
            ModelFileCopy().run(ByteArrayInputStream(ByteArray(0)), -1, target(), plenty)
        }
        val size = 21_200_000_000L
        val short = assertThrows(ModelFileCopy.NoSpace::class.java) {
            ModelFileCopy().run(stick(), size, target(), size)
        }
        assertEquals(22_200_000_000L, short.needed)
        assertFalse(target().exists())
    }

    @Test
    fun neverTouchesAFileThatIsAlreadyThere() {
        target().writeText("mine")
        assertThrows(IOException::class.java) { ModelFileCopy().run(stick(), -1, target(), plenty) }
        assertEquals("mine", target().readText())
    }

    @Test
    fun onlyThePhonesOwnStorageCountsAsOnThePhone() {
        for (path in listOf("/storage/emulated/0/Download/m.gguf", "/data/media/0/m.gguf", "/mnt/user/0/emulated/0/m.gguf")) {
            assertTrue(path, ModelFileCopy.onPhone(path))
        }
        for (path in listOf(null, "pipe:[1234]", "/storage/1A2B-3C4D/m.gguf", "/mnt/media_rw/1A2B-3C4D/m.gguf",
            "/mnt/user/0/1A2B-3C4D/m.gguf", "/storage/emulated/")) {
            assertFalse("$path", ModelFileCopy.onPhone(path))
        }
    }
}
