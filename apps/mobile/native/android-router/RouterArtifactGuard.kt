package com.postcog.lodnarb

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes

/**
 * Which file a host-control `prepareSession` may open, decided in `:router`.
 *
 * The rule is `docs/router-model-contract.md` §6's layout, enforced against the
 * filesystem rather than against a string a caller assembled:
 *
 *     <filesDir>/router/<engine>/models/<version>/<artifact filename>
 *
 * `routerRoot` is `<filesDir>/router` as THIS process resolves it — the app's own
 * private storage, which the main process's `FileSystem.documentDirectory` also
 * names. Anything else is refused: a relative path, a `file://` URI, a `..` or `.`
 * segment, a path in external storage (the developer push location), a path one
 * directory too shallow or too deep, a symbolic link anywhere from the root down,
 * and anything that is not a regular file. The canonical path is compared as well,
 * so a link above the checked components cannot redirect the result either.
 *
 * Refused, never repaired: there is no normalization that turns a bad path into a
 * good one, because a repaired path is one nobody selected.
 *
 * WHAT THIS CANNOT GUARANTEE
 *
 * The engines open a path by name. The bytes hashed here and the bytes an engine
 * reads are therefore two opens of the same name, and the [Fingerprint] (size,
 * modification time, file key) taken before and after narrows — but cannot close —
 * the window between them. App-private storage is what bounds who can write there.
 */
internal class RouterArtifactGuard(private val routerRoot: File) {

    /** What identifies the file between two looks at it. `fileKey` is the inode where the platform has one. */
    data class Fingerprint(val sizeBytes: Long, val modifiedMillis: Long, val fileKey: String?)

    sealed interface Verdict {
        data class Accepted(val file: File, val fingerprint: Fingerprint) : Verdict
        data class Refused(val code: String, val reason: String) : Verdict
    }

    private fun refused(reason: String): Verdict =
        Verdict.Refused(RouterResultCodes.ERR_ARTIFACT_PATH, reason)

    fun check(engine: String, path: String): Verdict {
        if (!SAFE_SEGMENT.matches(engine) || engine.contains("..")) {
            return refused("the engine name is not a safe path segment")
        }
        if (path.isEmpty()) return Verdict.Refused(RouterResultCodes.ERR_MODEL_MISSING, "no artifact path supplied")
        if (path.contains('\u0000') || path.contains("://")) {
            return refused("the artifact path must be a plain filesystem path")
        }
        val candidate = File(path)
        if (!candidate.isAbsolute) return refused("the artifact path is not absolute")

        val modelsDir = File(File(routerRoot, engine), "models")
        val prefix = modelsDir.path + File.separator
        if (!path.startsWith(prefix)) {
            return refused("the artifact is not in this app's router model storage for $engine")
        }
        val rest = path.substring(prefix.length).split(File.separatorChar)
        if (rest.size != 2 || rest.any { !SAFE_SEGMENT.matches(it) || it.contains("..") }) {
            return refused("the artifact path must be models/<version>/<filename> under the router storage")
        }

        val chain = listOf(
            routerRoot,
            File(routerRoot, engine),
            modelsDir,
            File(modelsDir, rest[0]),
            candidate,
        )
        for (component in chain) {
            if (Files.isSymbolicLink(component.toPath())) {
                return refused("${component.path} is a symbolic link")
            }
        }

        val attributes = try {
            Files.readAttributes(candidate.toPath(), BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        } catch (e: NoSuchFileException) {
            return Verdict.Refused(RouterResultCodes.ERR_MODEL_MISSING, "no artifact at $path")
        } catch (e: IOException) {
            return Verdict.Refused(RouterResultCodes.ERR_MODEL_MISSING, "the artifact could not be inspected: ${e.message}")
        }
        if (!attributes.isRegularFile) return refused("$path is not a regular file")

        val canonical = try {
            candidate.canonicalFile
        } catch (e: IOException) {
            return refused("the artifact path could not be resolved")
        }
        val expected = File(File(File(File(routerRoot.canonicalFile, engine), "models"), rest[0]), rest[1])
        if (canonical != expected) return refused("the artifact path resolves outside the router storage")

        return Verdict.Accepted(candidate, fingerprintOf(attributes))
    }

    /** The file's identity right now, or null when it can no longer be read. */
    fun fingerprint(file: File): Fingerprint? = try {
        fingerprintOf(Files.readAttributes(file.toPath(), BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS))
    } catch (e: IOException) {
        null
    }

    private fun fingerprintOf(attributes: BasicFileAttributes): Fingerprint = Fingerprint(
        sizeBytes = attributes.size(),
        modifiedMillis = attributes.lastModifiedTime().toMillis(),
        fileKey = attributes.fileKey()?.toString(),
    )

    private companion object {
        /** The same segment rule as `lib/router-lifecycle/paths.ts`. */
        val SAFE_SEGMENT = Regex("^[A-Za-z0-9][A-Za-z0-9._-]*$")
    }
}
