package com.postcog.lodnarb

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.CancellationException

/**
 * Copies one model file into LODNARB's folder and reads the copy back.
 *
 * No Android types, so a plain JVM test runs it. Whatever goes wrong, the unfinished copy is gone
 * afterwards; the source is only ever read.
 */
internal class ModelFileCopy(
    private val cancelled: () -> Boolean = { false },
    /** Phase and bytes, after every block. The caller decides how often it passes them on. */
    private val progress: (phase: String, done: Long) -> Unit = { _, _ -> },
    private val blockBytes: Int = 1 shl 20,
) {
    class NotGguf : IOException("The file does not start like a GGUF model.")
    class NoSpace(val needed: Long, val free: Long) : IOException("Not enough free space.")
    data class Copied(val bytes: Long, val sha256: String)

    /** [size] is what the source says about itself, or a negative number when it says nothing. */
    fun run(source: InputStream, size: Long, target: File, freeBytes: Long): Copied {
        if (size >= 0 && freeBytes < needed(size)) throw NoSpace(needed(size), freeBytes)
        // Creates the file, or stops: an existing one is never written over or removed.
        if (!target.createNewFile()) throw IOException("The target file exists already.")
        try {
            val copied = write(source, target)
            if (size >= 0 && copied.bytes != size) {
                throw IOException("The file ended after ${copied.bytes} of $size bytes.")
            }
            if (readBack(target) != copied.sha256) throw IOException("The copy differs from the original.")
            return copied
        } catch (e: Throwable) {
            target.delete()
            throw e
        }
    }

    private fun write(source: InputStream, target: File): Copied {
        val digest = MessageDigest.getInstance("SHA-256")
        var done = 0L
        FileOutputStream(target).use { out ->
            blocks(source) { block, count ->
                if (done == 0L && !startsLikeGguf(block, count)) throw NotGguf()
                out.write(block, 0, count)
                digest.update(block, 0, count)
                done += count
                progress("copy", done)
            }
            out.fd.sync()
        }
        if (done == 0L) throw NotGguf()
        return Copied(done, hex(digest))
    }

    private fun readBack(target: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        var done = 0L
        target.inputStream().use { input ->
            blocks(input) { block, count ->
                digest.update(block, 0, count)
                done += count
                progress("check", done)
            }
        }
        return hex(digest)
    }

    /** Full blocks except the last one: a USB stick or a pipe may answer with a few bytes at a time. */
    private inline fun blocks(input: InputStream, use: (ByteArray, Int) -> Unit) {
        val block = ByteArray(blockBytes)
        while (true) {
            var count = 0
            while (count < block.size) {
                if (cancelled()) throw CancellationException()
                val read = input.read(block, count, block.size - count)
                if (read < 0) break
                count += read
            }
            if (count == 0) return
            use(block, count)
            if (count < block.size) return
        }
    }

    companion object {
        private const val SPARE = 1_000_000_000L

        /** The file once, and a tenth of it (at most 1 GB) so that the phone is not filled up. */
        fun needed(size: Long): Long = size + minOf(size / 10, SPARE)

        private fun startsLikeGguf(block: ByteArray, count: Int) =
            count >= 4 && String(block, 0, 4, Charsets.US_ASCII) == "GGUF"

        private fun hex(digest: MessageDigest) = digest.digest().joinToString("") { "%02x".format(it) }

        /**
         * Whether an open file lies on the phone's own storage, from the path behind its descriptor.
         * A USB stick or SD card is `/storage/<id>` or `/mnt/media_rw/<id>`, a cloud file is a pipe:
         * for those, and for anything unknown, the answer is no.
         */
        fun onPhone(path: String?): Boolean =
            path != null && Regex("^(/storage/emulated/|/mnt/user/\\d+/emulated/|/data/media/).+").containsMatchIn(path)
    }
}
