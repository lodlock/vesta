package com.postcog.lodnarb

import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes

/**
 * Which GGUF the GenieX llama.cpp lane may load BY PATH (G22-M1).
 *
 * The path comes from LODNARB's own model registry, but it crosses the bridge as
 * a string, so it is checked here against the filesystem rather than trusted:
 *
 *     <filesDir>/models/<file name>.gguf
 *
 * `modelsDir` is `<filesDir>/models` as THIS process resolves it, the directory
 * `FileSystem.documentDirectory + "models/"` names on the JavaScript side, where
 * every LODNARB download and import lands. Refused: a relative path, a URI (the
 * caller strips `file://` first), a `.`/`..` segment, a nested path, external
 * storage, a symbolic link at the directory or the file, anything that is not a
 * regular file, anything not named `.gguf`, anything too small to be a model,
 * and anything whose first four bytes are not `GGUF`. The canonical path is
 * compared as well, so a link above the checked components cannot redirect it.
 *
 * Refused, never repaired. App-private storage is what bounds who can write
 * there; this bounds what the runtime is handed.
 *
 * Pure JVM (no Android types), so it compiles into every profile and its tests
 * run with `:app:testDebugUnitTest`.
 */
internal class GgufModelPathGuard(private val modelsDir: File) {

    sealed interface Verdict {
        data class Accepted(val file: File, val sizeBytes: Long) : Verdict
        data class Refused(val code: String, val reason: String) : Verdict
    }

    private fun refused(reason: String): Verdict = Verdict.Refused(ERR_PATH_REFUSED, reason)

    fun check(path: String): Verdict {
        if (path.isEmpty()) return Verdict.Refused(ERR_MODEL_MISSING, "no model path supplied")
        if (path.contains('\u0000') || path.contains("://")) {
            return refused("the model path must be a plain filesystem path")
        }
        val candidate = File(path)
        if (!candidate.isAbsolute) return refused("the model path is not absolute")

        val prefix = modelsDir.path + File.separator
        if (!path.startsWith(prefix)) {
            return refused("the model is not in this app's model storage")
        }
        val name = path.substring(prefix.length)
        if (name.isEmpty() || name.contains(File.separatorChar) || name == "." || name == ".." ||
            name.startsWith(".")
        ) {
            return refused("the model path must name a file directly inside the model storage")
        }
        if (!name.lowercase().endsWith(".gguf")) return refused("the model is not a .gguf file")

        for (component in listOf(modelsDir, candidate)) {
            if (Files.isSymbolicLink(component.toPath())) {
                return refused("${component.path} is a symbolic link")
            }
        }

        val attributes = try {
            Files.readAttributes(candidate.toPath(), BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        } catch (e: NoSuchFileException) {
            return Verdict.Refused(ERR_MODEL_MISSING, "no model at $path")
        } catch (e: IOException) {
            return Verdict.Refused(ERR_MODEL_MISSING, "the model could not be inspected: ${e.message}")
        }
        if (!attributes.isRegularFile) return refused("$path is not a regular file")
        if (attributes.size() < MIN_MODEL_BYTES) return refused("$path is too small to be a model")

        val canonical = try {
            candidate.canonicalFile
        } catch (e: IOException) {
            return refused("the model path could not be resolved")
        }
        val expected = try {
            File(modelsDir.canonicalFile, name)
        } catch (e: IOException) {
            return refused("the model storage could not be resolved")
        }
        if (canonical != expected) return refused("the model path resolves outside the model storage")

        val magic = ByteArray(4)
        val read = try {
            RandomAccessFile(candidate, "r").use { it.read(magic) }
        } catch (e: IOException) {
            return Verdict.Refused(ERR_MODEL_MISSING, "the model could not be read: ${e.message}")
        }
        if (read != 4 || !magic.contentEquals(GGUF_MAGIC)) return refused("$path is not a GGUF file")

        return Verdict.Accepted(candidate, attributes.size())
    }

    companion object {
        const val ERR_PATH_REFUSED = "NPU_LLAMA_CPP_PATH_REFUSED"
        const val ERR_MODEL_MISSING = "NPU_MODEL_MISSING"
        /** The same floor as `lib/models/gguf-header.ts`. */
        const val MIN_MODEL_BYTES = 1024L
        private val GGUF_MAGIC = byteArrayOf('G'.code.toByte(), 'G'.code.toByte(), 'U'.code.toByte(), 'F'.code.toByte())
    }
}
