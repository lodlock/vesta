package com.postcog.lodnarb

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.CancellationException
import java.util.zip.ZipFile

internal class ModuleFileException(val code: String, override val message: String) : IOException(message)

internal data class VerifiedFileResult(val bytes: Long, val sha256: String)

internal data class ExtractedLodmodInfo(
    val id: String,
    val version: String,
    val entryLibrary: String,
    val loadOrder: List<String>,
    val dspLibraryDir: String?,
    val layoutFile: String?,
    val licenseSpdx: String,
    val totalBytes: Long,
    val packageSha256: String,
    val manifestJson: String,
)

/**
 * Pure-JVM streaming installer for large module models and `.lodmod` archives (R2).
 *
 * Guarantees:
 *   - Never buffers a multi-GB model or large archive in memory / JS base64.
 *   - Writes into `<target>.part`, checks free storage first, verifies size + SHA-256
 *     in a stream, and atomically renames to `<target>` only after verification passes.
 *   - Records `<target>.verified` (`size:sha256:timestamp`). An unverified file on disk
 *     does NOT count as installed even if its byte size matches.
 *   - Resumable HTTP downloads keep `.part` across pause / page close / app restart.
 */
internal object ModuleFileInstaller {
    const val ERR_NO_SPACE = "MODULE_NO_SPACE"
    const val ERR_HASH_MISMATCH = "MODULE_HASH_MISMATCH"
    const val ERR_SIZE_MISMATCH = "MODULE_SIZE_MISMATCH"
    const val ERR_UNSAFE_PATH = "MODULE_UNSAFE_PATH"
    const val ERR_INVALID_PACKAGE = "MODULE_INVALID_PACKAGE"
    const val ERR_DOWNLOAD_FAILED = "MODULE_DOWNLOAD_FAILED"
    const val ERR_INVALID_OUTPUT = "MODULE_INVALID_OUTPUT"
    const val ERR_INSECURE_URL = "MODULE_INSECURE_URL"
    const val ERR_NOT_FOUND = "MODULE_NOT_FOUND"
    const val ERR_TOO_LARGE = "MODULE_TOO_LARGE"
    const val ERR_OFFLINE = "MODULE_OFFLINE"
    const val ERR_TIMEOUT = "MODULE_TIMEOUT"
    // Brief 095 §8: Fixed User-Agent so phone model/build is never sent.
    const val USER_AGENT = "LODNARB"
    private const val MAX_REDIRECTS = 5
    // M2: Bound manifest.json, layout, and license entries read into memory before user approval.
    const val MAX_METADATA_BYTES = 1L * 1024L * 1024L

    private const val BLOCK_BYTES = 1 shl 20 // 1 MiB
    private const val MAX_SPARE_BYTES = 1_000_000_000L // 1 GB
    private val SHA256_RE = Regex("^[0-9a-f]{64}$")
    private val ID_RE = Regex("^[a-z0-9][a-z0-9._-]{2,63}$")
    private val VERSION_RE = Regex("^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$")
    private val BARE_FILE_RE = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

    fun isValidId(id: String?): Boolean =
        id != null && ID_RE.matches(id) && !id.contains("..")

    fun isValidVersion(version: String?): Boolean =
        version != null && VERSION_RE.matches(version) && !version.contains("..")

    fun isValidBareFileName(name: String?): Boolean =
        name != null && BARE_FILE_RE.matches(name) && !name.contains("..")

    /**
     * V1/V2: Resolves a strict single-segment child directly inside [root],
     * verifying both the name pattern and the canonical parent BEFORE any IO.
     */
    fun resolveDirectChild(root: File, childName: String?): File {
        if (!isValidId(childName)) {
            throw ModuleFileException(ERR_UNSAFE_PATH, "Invalid id or child name: ${childName.orEmpty()}")
        }
        val rootCanon = root.canonicalFile
        val targetCanon = File(rootCanon, childName!!).canonicalFile
        if (targetCanon.parentFile?.path != rootCanon.path || targetCanon.path == rootCanon.path) {
            throw ModuleFileException(ERR_UNSAFE_PATH, "Path escapes root directory: $childName")
        }
        return targetCanon
    }

    /** V2: Resolves a strict bare filename directly inside [root] (e.g. gallery PNG). */
    fun resolveDirectFile(root: File, fileName: String?): File {
        if (!isValidBareFileName(fileName)) {
            throw ModuleFileException(ERR_UNSAFE_PATH, "Invalid file name: ${fileName.orEmpty()}")
        }
        val rootCanon = root.canonicalFile
        val targetCanon = File(rootCanon, fileName!!).canonicalFile
        if (targetCanon.parentFile?.path != rootCanon.path || targetCanon.path == rootCanon.path) {
            throw ModuleFileException(ERR_UNSAFE_PATH, "File escapes root directory: $fileName")
        }
        return targetCanon
    }

    /** V2: Deletes only a checked direct child inside [root]; never [root] or a sibling. */
    fun removeDirectChild(root: File, childName: String?) {
        val target = resolveDirectChild(root, childName)
        deleteRecursiveWritable(target)
    }

    /** V2/V8: Removes an entire module folder (all versions, staging, pointer) inside [modulesRoot]. */
    fun removeModuleAll(modulesRoot: File, moduleId: String?) {
        val modDir = resolveDirectChild(modulesRoot, moduleId)
        deleteRecursiveWritable(modDir)
    }

    private const val BACKUP_PREFIX = ".backup-"
    private const val ACTIVATING_FILE = ".activating"

    /** S2 / Brief 103: Removes stale `.incoming-*`, `.staging`, leftover promote backups, and interrupted activations. */
    fun cleanupStaleStaging(modulesRoot: File) {
        if (!modulesRoot.isDirectory) return
        modulesRoot.listFiles()?.forEach { child ->
            if (child.name.startsWith(".incoming-")) {
                deleteRecursiveWritable(child)
            } else if (child.isDirectory && isValidId(child.name)) {
                val modCanon = child.canonicalFile
                val staging = File(modCanon, ".staging")
                if (staging.exists()) deleteRecursiveWritable(staging)
                val versionsDir = File(modCanon, "versions")
                child.listFiles()?.forEach { entry ->
                    if (entry.name.startsWith(BACKUP_PREFIX)) {
                        val ver = entry.name.removePrefix(BACKUP_PREFIX)
                        if (isValidVersion(ver)) {
                            versionsDir.mkdirs()
                            val target = File(versionsDir, ver)
                            if (target.canonicalFile.parentFile?.path == versionsDir.canonicalPath) {
                                if (!target.exists()) {
                                    try {
                                        moveDir(entry, target)
                                    } catch (_: Throwable) {
                                        // Keep backup if restoring failed so nothing is silently lost.
                                    }
                                } else {
                                    deleteRecursiveWritable(entry)
                                }
                            }
                        } else {
                            deleteRecursiveWritable(entry)
                        }
                    }
                }
                val activatingFile = File(modCanon, ACTIVATING_FILE)
                if (activatingFile.isFile) {
                    val activatingVer = try {
                        activatingFile.readText(Charsets.UTF_8).trim()
                    } catch (_: Throwable) {
                        ""
                    }
                    val (current, previous) = try {
                        readPointer(modulesRoot, child.name)
                    } catch (_: Throwable) {
                        null to null
                    }
                    if (isValidVersion(activatingVer) && activatingVer != current && activatingVer != previous && versionsDir.isDirectory) {
                        val unpointed = File(versionsDir, activatingVer)
                        if (unpointed.canonicalFile.parentFile?.path == versionsDir.canonicalPath && unpointed.exists()) {
                            deleteRecursiveWritable(unpointed)
                        }
                    }
                    activatingFile.delete()
                }
            }
        }
    }

    private fun moveDir(from: File, to: File) {
        try {
            Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE)
        } catch (_: AtomicMoveNotSupportedException) {
            Files.move(from.toPath(), to.toPath())
        }
    }

    private fun versionedDir(modulesRoot: File, moduleId: String?, area: String, version: String?): File {
        val modDir = resolveDirectChild(modulesRoot, moduleId)
        if (!isValidVersion(version)) throw ModuleFileException(ERR_UNSAFE_PATH, "Invalid version.")
        val parent = File(modDir, area)
        val target = File(parent, version!!)
        if (target.canonicalFile.parentFile?.path != parent.canonicalPath) {
            throw ModuleFileException(ERR_UNSAFE_PATH, "Version path escaped root.")
        }
        return target
    }

    /**
     * Moves a verified staging folder to its version folder safely:
     * moves any existing target aside first, moves the new folder in, then deletes the old backup.
     * On failure, puts the old folder back. Also records `.activating` so a kill before
     * `writePointer` never leaves an unpointed version active.
     */
    fun promoteStaging(modulesRoot: File, moduleId: String?, version: String?) {
        promoteStagingWithMove(modulesRoot, moduleId, version, ::moveDir)
    }

    internal fun promoteStagingWithMove(
        modulesRoot: File,
        moduleId: String?,
        version: String?,
        moveFn: (File, File) -> Unit,
    ) {
        val modDir = resolveDirectChild(modulesRoot, moduleId)
        val from = versionedDir(modulesRoot, moduleId, ".staging", version)
        val to = versionedDir(modulesRoot, moduleId, "versions", version)
        if (!from.isDirectory) throw ModuleFileException(ERR_NOT_FOUND, "Nothing is staged for this version.")
        to.parentFile?.mkdirs()

        val (current, previous) = readPointer(modulesRoot, moduleId)
        val isNewUnpointed = version != current && version != previous

        var backup: File? = null
        if (to.exists()) {
            val candidate = File(modDir, "$BACKUP_PREFIX$version")
            if (candidate.canonicalFile.parentFile?.path != modDir.canonicalPath) {
                throw ModuleFileException(ERR_UNSAFE_PATH, "Backup path escaped module root.")
            }
            if (candidate.exists()) deleteRecursiveWritable(candidate)
            moveFn(to, candidate)
            backup = candidate
        }

        val activatingFile = File(modDir, ACTIVATING_FILE)
        var movedNew = false
        try {
            if (isNewUnpointed) {
                writeFileAtomic(activatingFile, version!!.toByteArray(Charsets.UTF_8))
            }
            moveFn(from, to)
            movedNew = true
        } catch (e: Throwable) {
            if (!movedNew && isNewUnpointed) {
                activatingFile.delete()
            }
            if (backup != null && backup.exists() && !to.exists()) {
                try {
                    moveFn(backup, to)
                } catch (_: Throwable) {
                    // Keep backup on disk so cleanupStaleStaging can recover it next start.
                }
            }
            throw e
        }

        if (backup != null && backup.exists()) {
            deleteRecursiveWritable(backup)
        }
    }

    fun hasVersion(modulesRoot: File, moduleId: String?, version: String?): Boolean =
        versionedDir(modulesRoot, moduleId, "versions", version).isDirectory

    /** Which version is in use, and which one before it. */
    fun writePointer(modulesRoot: File, moduleId: String?, current: String?, previous: String?) {
        for (version in listOfNotNull(current, previous)) {
            if (!isValidVersion(version)) throw ModuleFileException(ERR_UNSAFE_PATH, "Invalid version.")
        }
        fun quoted(version: String?) = if (version == null) "null" else "\"$version\""
        val json = "{\"current\":${quoted(current)},\"previous\":${quoted(previous)}}"
        val modDir = resolveDirectChild(modulesRoot, moduleId)
        writeFileAtomic(File(modDir, "pointer.json"), json.toByteArray(Charsets.UTF_8))
        val activatingFile = File(modDir, ACTIVATING_FILE)
        if (activatingFile.exists()) activatingFile.delete()
    }

    fun readPointer(modulesRoot: File, moduleId: String?): Pair<String?, String?> {
        val file = File(resolveDirectChild(modulesRoot, moduleId), "pointer.json")
        if (!file.isFile) return null to null
        val json = file.readText(Charsets.UTF_8)
        return WorkerJson.getString(json, "current") to WorkerJson.getString(json, "previous")
    }

    fun requiredSpace(sizeBytes: Long): Long =
        if (sizeBytes <= 0L) 0L else sizeBytes + minOf(sizeBytes / 10L, MAX_SPARE_BYTES)

    fun partFile(target: File): File = File("${target.path}.part")
    fun verifiedMarkerFile(target: File): File = File("${target.path}.verified")

    fun isValidModelKey(key: String?): Boolean =
        key != null && (SHA256_RE.matches(key) || isValidId(key))

    /** V9: Resolves a model folder keyed by SHA-256 (or validated id for legacy callers). */
    fun resolveModelDir(modelsRoot: File, modelKey: String?): File {
        if (!isValidModelKey(modelKey)) {
            throw ModuleFileException(ERR_UNSAFE_PATH, "Invalid model key: ${modelKey.orEmpty()}")
        }
        val rootCanon = modelsRoot.canonicalFile
        val targetCanon = File(rootCanon, modelKey!!).canonicalFile
        if (targetCanon.parentFile?.path != rootCanon.path || targetCanon.path == rootCanon.path) {
            throw ModuleFileException(ERR_UNSAFE_PATH, "Model path escapes models root: $modelKey")
        }
        return targetCanon
    }

    /** V7: Scans actual files on disk as the single source of truth for installed modules. */
    fun listInstalledModulesOnDisk(modulesRoot: File): List<Map<String, Any?>> {
        val out = mutableListOf<Map<String, Any?>>()
        if (!modulesRoot.isDirectory) return out
        modulesRoot.listFiles()?.forEach { modDir ->
            if (!modDir.isDirectory || !isValidId(modDir.name)) return@forEach
            val versionsDir = File(modDir, "versions")
            if (!versionsDir.isDirectory) return@forEach
            val ptrFile = File(modDir, "pointer.json")
            var current: String? = null
            var previous: String? = null
            if (ptrFile.isFile) {
                try {
                    val ptrJson = ptrFile.readText(Charsets.UTF_8)
                    current = WorkerJson.getString(ptrJson, "current")
                    previous = WorkerJson.getString(ptrJson, "previous")
                } catch (_: Throwable) {}
            }
            val activatingFile = File(modDir, ACTIVATING_FILE)
            val activatingVer = if (activatingFile.isFile) {
                try { activatingFile.readText(Charsets.UTF_8).trim() } catch (_: Throwable) { null }
            } else {
                null
            }
            val versions = mutableListOf<Map<String, Any?>>()
            versionsDir.listFiles()?.forEach { verDir ->
                if (!verDir.isDirectory || !isValidVersion(verDir.name)) return@forEach
                // Brief 103 #1: Never expose a version promoted right before a kill without pointer update.
                if (activatingVer != null && verDir.name == activatingVer && verDir.name != current && verDir.name != previous) {
                    return@forEach
                }
                val mf = File(verDir, "manifest.json")
                if (!mf.isFile) return@forEach
                try {
                    val manifestJson = mf.readText(Charsets.UTF_8)
                    val totalBytes = verDir.walkTopDown().filter { it.isFile }.sumOf { it.length() }
                    versions.add(
                        mapOf(
                            "version" to verDir.name,
                            "manifestJson" to manifestJson,
                            "sizeBytes" to totalBytes,
                        ),
                    )
                } catch (_: Throwable) {}
            }
            if (versions.isNotEmpty()) {
                out.add(
                    mapOf(
                        "id" to modDir.name,
                        "current" to current,
                        "previous" to previous,
                        "versions" to versions,
                    ),
                )
            }
        }
        return out
    }

    /** V6: Atomically replaces [target] with [part] WITHOUT deleting the old file first. */
    private fun replaceFileSafely(part: File, target: File) {
        verifiedMarkerFile(target).delete()
        try {
            Files.move(
                part.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE,
            )
        } catch (_: AtomicMoveNotSupportedException) {
            Files.move(part.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }
    }

    /**
     * Brief 089 (2): Writes [bytes] to a temporary file in the same directory as [target],
     * syncs it to disk (`fd.sync()`), and atomically moves it into place.
     * Cleans up the temp file on failure without modifying any existing complete [target].
     */
    fun writeFileAtomic(target: File, bytes: ByteArray) {
        val parent = target.parentFile
        parent?.mkdirs()
        val tmp = File(parent, ".${target.name}.tmp")
        var createdTmp = false
        try {
            if (tmp.isDirectory) {
                throw IOException("Temporary path is a directory: ${tmp.name}")
            }
            FileOutputStream(tmp).use { out ->
                createdTmp = true
                out.write(bytes)
                out.flush()
                out.fd.sync()
            }
            try {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (e: Throwable) {
            if (createdTmp) {
                try { tmp.delete() } catch (_: Throwable) {}
            }
            throw e
        }
    }

    private val PNG_SIGNATURE = byteArrayOf(
        0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    )

    /**
     * M4: Validates PNG bytes directly in memory before writing to disk.
     * Checks PNG signature, IHDR dimensions, chunk bounds, and zero-length IEND at exact EOF.
     */
    fun inspectCompletePngBytes(bytes: ByteArray): Pair<Int, Int>? {
        if (bytes.size < 8 + 25 + 12) return null
        for (i in 0 until 8) {
            if (bytes[i] != PNG_SIGNATURE[i]) return null
        }
        fun readU32Be(off: Int): Long =
            ((bytes[off].toLong() and 0xFFL) shl 24) or
                ((bytes[off + 1].toLong() and 0xFFL) shl 16) or
                ((bytes[off + 2].toLong() and 0xFFL) shl 8) or
                (bytes[off + 3].toLong() and 0xFFL)
        var width = 0
        var height = 0
        var sawIhdr = false
        var pos = 8L
        val len = bytes.size.toLong()
        while (pos + 12L <= len) {
            val chunkLen = readU32Be(pos.toInt())
            val typeOff = pos.toInt() + 4
            val type = String(bytes, typeOff, 4, Charsets.US_ASCII)
            val nextPos = pos + 12L + chunkLen
            if (nextPos > len) return null
            if (!sawIhdr) {
                if (type != "IHDR" || chunkLen != 13L) return null
                width = readU32Be(typeOff + 4).toInt()
                height = readU32Be(typeOff + 8).toInt()
                if (width <= 0 || height <= 0) return null
                sawIhdr = true
            } else if (type == "IEND") {
                return if (chunkLen == 0L && nextPos == len) width to height else null
            }
            pos = nextPos
        }
        return null
    }

    /**
     * M4: Ensures status == 0 carries real image data (refusing empty / FD-only / incomplete PNGs),
     * converts `application/x-lodnarb-rgb8` to PNG, writes atomically, and confirms completeness.
     */
    fun writeValidatedImageOutput(
        status: Int,
        mimeType: String,
        blob: ByteArray,
        outFile: File,
    ): Pair<Int, Int> {
        if (status != 0) {
            throw ModuleFileException(ERR_INVALID_OUTPUT, "Image job did not succeed (status=$status).")
        }
        if (blob.isEmpty()) {
            throw ModuleFileException(ERR_INVALID_OUTPUT, "Module returned no image data.")
        }
        val outBytes = when {
            mimeType == "application/x-lodnarb-rgb8" && outFile.name.endsWith(".png", ignoreCase = true) ->
                RawImagePngEncoder.encodeLrgbToPng(blob)
            mimeType == "image/png" || outFile.name.endsWith(".png", ignoreCase = true) ->
                blob
            else ->
                throw ModuleFileException(ERR_INVALID_OUTPUT, "Unsupported image output type: $mimeType")
        }
        val dims = inspectCompletePngBytes(outBytes)
            ?: throw ModuleFileException(ERR_INVALID_OUTPUT, "Module output is not a complete PNG image.")
        writeFileAtomic(outFile, outBytes)
        return inspectCompletePng(outFile) ?: dims
    }

    /**
     * M2: Reads a text entry from [zip] enforcing [maxBytes] both against the central
     * directory entry size and while streaming bytes (protects against spoofed sizes).
     */
    fun readZipEntryTextBounded(
        zip: ZipFile,
        entry: java.util.zip.ZipEntry,
        maxBytes: Long = MAX_METADATA_BYTES,
    ): String {
        if (entry.size > maxBytes) {
            throw ModuleFileException(ERR_INVALID_PACKAGE, "Archive entry exceeds size limit: ${entry.name}")
        }
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(8192)
        var total = 0L
        zip.getInputStream(entry).use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                total += n.toLong()
                if (total > maxBytes) {
                    throw ModuleFileException(ERR_INVALID_PACKAGE, "Archive entry exceeds size limit: ${entry.name}")
                }
                out.write(buf, 0, n)
            }
        }
        return String(out.toByteArray(), Charsets.UTF_8)
    }

    /**
     * Brief 089 (3): Validates that [file] is a complete PNG (signature, valid IHDR,
     * well-formed chunk framing ending with zero-length IEND at exact EOF).
     * Returns `Pair(width, height)` when complete, or `null` otherwise.
     */
    fun inspectCompletePng(file: File): Pair<Int, Int>? {
        if (!file.isFile) return null
        val len = file.length()
        if (len < 8L + 25L + 12L) return null
        return try {
            java.io.RandomAccessFile(file, "r").use { raf ->
                val sig = ByteArray(8)
                raf.readFully(sig)
                if (!sig.contentEquals(PNG_SIGNATURE)) return null
                var width = 0
                var height = 0
                var sawIhdr = false
                var pos = 8L
                while (pos + 12L <= len) {
                    raf.seek(pos)
                    val chunkLen = raf.readInt().toLong() and 0xFFFFFFFFL
                    val typeBytes = ByteArray(4)
                    raf.readFully(typeBytes)
                    val type = String(typeBytes, Charsets.US_ASCII)
                    val nextPos = pos + 12L + chunkLen
                    if (nextPos > len) return null
                    if (!sawIhdr) {
                        if (type != "IHDR" || chunkLen != 13L) return null
                        width = raf.readInt()
                        height = raf.readInt()
                        if (width <= 0 || height <= 0) return null
                        sawIhdr = true
                    } else if (type == "IEND") {
                        return if (chunkLen == 0L && nextPos == len) width to height else null
                    }
                    pos = nextPos
                }
                null
            }
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Brief 089 (3): Removes incomplete temp files (`*.tmp` / `*.part`) in [galleryDir]
     * and returns metadata for every complete `.png` picture found.
     * NEVER deletes any `.png` file (complete or otherwise).
     */
    fun reconcileGalleryDir(galleryDir: File): List<Map<String, Any>> {
        val out = mutableListOf<Map<String, Any>>()
        if (!galleryDir.isDirectory) return out
        galleryDir.listFiles()?.forEach { f ->
            if (!f.isFile) return@forEach
            val name = f.name
            if (name.endsWith(".tmp", ignoreCase = true) || name.endsWith(".part", ignoreCase = true)) {
                try { f.delete() } catch (_: Throwable) {}
                return@forEach
            }
            if (!name.endsWith(".png", ignoreCase = true) || name.startsWith(".")) return@forEach
            val dims = inspectCompletePng(f) ?: return@forEach
            out.add(
                mapOf(
                    "fileName" to name,
                    "path" to f.absolutePath,
                    "sizeBytes" to f.length(),
                    "createdAt" to f.lastModified(),
                    "width" to dims.first,
                    "height" to dims.second,
                ),
            )
        }
        return out.sortedByDescending { (it["createdAt"] as? Long) ?: 0L }
    }

    /**
     * V6: Checks `.verified` mark; if the file exists with the right size but has NO mark,
     * re-hashes it instead of discarding it and writes the mark when valid.
     */
    fun verifyOrRehashModel(
        target: File,
        expectedSize: Long,
        expectedSha256: String,
        cancelled: () -> Boolean = { false },
    ): Boolean {
        val wantSha = expectedSha256.lowercase()
        if (isModelVerified(target, expectedSize, wantSha)) return true
        if (!target.isFile || expectedSize <= 0L || target.length() != expectedSize) return false
        return try {
            val actual = sha256File(target, cancelled)
            if (actual == wantSha) {
                writeVerifiedMarker(target, expectedSize, actual)
                true
            } else {
                target.delete()
                verifiedMarkerFile(target).delete()
                false
            }
        } catch (_: Throwable) {
            false
        }
    }

    fun isModelVerified(target: File, expectedSize: Long, expectedSha256: String): Boolean {
        if (!target.isFile || expectedSize <= 0L || target.length() != expectedSize) return false
        val marker = verifiedMarkerFile(target)
        if (!marker.isFile) return false
        return try {
            val parts = marker.readText().trim().split(':')
            parts.size >= 2 && parts[0].toLongOrNull() == expectedSize && parts[1] == expectedSha256.lowercase()
        } catch (_: Throwable) {
            false
        }
    }

    private fun writeVerifiedMarker(target: File, size: Long, sha256: String) {
        val marker = verifiedMarkerFile(target)
        val tmp = File("${marker.path}.tmp")
        tmp.writeText("$size:$sha256:${System.currentTimeMillis()}\n")
        if (!tmp.renameTo(marker)) {
            marker.writeText("$size:$sha256:${System.currentTimeMillis()}\n")
            tmp.delete()
        }
    }

    fun sha256File(file: File, cancelled: () -> Boolean = { false }, progress: (Long, Long) -> Unit = { _, _ -> }): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val total = file.length()
        var done = 0L
        val buf = ByteArray(BLOCK_BYTES)
        file.inputStream().use { input ->
            while (true) {
                if (cancelled()) throw CancellationException()
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
                done += n
                progress(done, total)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun copyAndVerifyModel(
        source: InputStream,
        expectedSize: Long,
        expectedSha256: String,
        target: File,
        freeBytes: Long,
        progress: (done: Long, total: Long) -> Unit = { _, _ -> },
        cancelled: () -> Boolean = { false },
    ): VerifiedFileResult {
        val wantSha = expectedSha256.lowercase()
        if (!SHA256_RE.matches(wantSha)) {
            throw ModuleFileException(ERR_HASH_MISMATCH, "Invalid expected SHA-256.")
        }
        val needed = requiredSpace(expectedSize)
        if (expectedSize > 0L && freeBytes < needed) {
            throw ModuleFileException(ERR_NO_SPACE, "Not enough free storage: need $needed bytes, have $freeBytes.")
        }
        target.parentFile?.mkdirs()
        val part = partFile(target)
        part.delete()
        val digest = MessageDigest.getInstance("SHA-256")
        var done = 0L
        val buf = ByteArray(BLOCK_BYTES)
        try {
            FileOutputStream(part).use { out ->
                while (true) {
                    if (cancelled()) throw CancellationException()
                    val n = source.read(buf)
                    if (n <= 0) break
                    out.write(buf, 0, n)
                    digest.update(buf, 0, n)
                    done += n
                    progress(done, expectedSize)
                }
                out.fd.sync()
            }
            if (expectedSize > 0L && done != expectedSize) {
                throw ModuleFileException(ERR_SIZE_MISMATCH, "Copied $done of $expectedSize bytes.")
            }
            val gotSha = digest.digest().joinToString("") { "%02x".format(it) }
            if (gotSha != wantSha) {
                throw ModuleFileException(ERR_HASH_MISMATCH, "Model SHA-256 mismatch.")
            }
            // V6: Remove old mark, rename over old file (never delete first), then write new mark.
            replaceFileSafely(part, target)
            writeVerifiedMarker(target, done, gotSha)
            return VerifiedFileResult(done, gotSha)
        } catch (e: Throwable) {
            part.delete()
            throw e
        }
    }

    /**
     * Resumable HTTP download into `<target>.part`. Keeps `.part` on pause/cancel/error so
     * a later call (even after closing the page or restarting the app) resumes with `Range`.
     */
    private fun isLoopbackHost(host: String): Boolean {
        val h = host.lowercase()
        return h == "127.0.0.1" || h == "localhost" || h == "::1" || h == "[::1]"
    }

    /**
     * Brief 095 §8: Opens an HTTP(S) connection strictly enforcing HTTPS on the initial URL
     * and on every redirect hop (up to [MAX_REDIRECTS]), setting fixed User-Agent "LODNARB",
     * disabling caches/cookies, and enforcing connect/read timeouts.
     */
    private fun openValidatedConnection(
        rawUrl: String,
        allowLoopbackHttpForTests: Boolean = false,
        extraHeaders: Map<String, String> = emptyMap(),
    ): HttpURLConnection {
        var current = URL(rawUrl.trim())
        var initial = true
        for (hop in 0..MAX_REDIRECTS) {
            val proto = current.protocol.lowercase()
            val allowedInitialLoopback =
                initial && allowLoopbackHttpForTests && proto == "http" && isLoopbackHost(current.host)
            if (proto != "https" && !allowedInitialLoopback) {
                throw ModuleFileException(ERR_INSECURE_URL, "Only HTTPS addresses are allowed.")
            }
            if (!current.userInfo.isNullOrEmpty()) {
                throw ModuleFileException(ERR_INSECURE_URL, "Credentials in URLs are not allowed.")
            }
            initial = false
            val conn = (current.openConnection() as HttpURLConnection).apply {
                connectTimeout = 20_000
                readTimeout = 30_000
                instanceFollowRedirects = false
                useCaches = false
                setRequestProperty("User-Agent", USER_AGENT)
                for ((k, v) in extraHeaders) {
                    setRequestProperty(k, v)
                }
            }
            val code = try {
                conn.responseCode
            } catch (_: java.net.SocketTimeoutException) {
                conn.disconnect()
                throw ModuleFileException(ERR_TIMEOUT, "Timed out.")
            } catch (_: java.net.UnknownHostException) {
                conn.disconnect()
                throw ModuleFileException(ERR_OFFLINE, "Offline.")
            } catch (_: java.net.ConnectException) {
                conn.disconnect()
                throw ModuleFileException(ERR_OFFLINE, "Offline.")
            } catch (_: java.net.NoRouteToHostException) {
                conn.disconnect()
                throw ModuleFileException(ERR_OFFLINE, "Offline.")
            }
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) {
                    throw ModuleFileException(ERR_DOWNLOAD_FAILED, "Server sent an empty redirect.")
                }
                if (hop == MAX_REDIRECTS) {
                    throw ModuleFileException(ERR_DOWNLOAD_FAILED, "Too many redirects.")
                }
                val next = URL(current, loc)
                if (next.protocol.lowercase() != "https") {
                    throw ModuleFileException(ERR_INSECURE_URL, "Redirect to non-HTTPS URL refused.")
                }
                current = next
                continue
            }
            return conn
        }
        throw ModuleFileException(ERR_DOWNLOAD_FAILED, "Too many redirects.")
    }

    /**
     * Brief 095 §8: Fetches bounded UTF-8 text (catalog index <= 2 MB, explore <= 1 MB)
     * with HTTPS-only enforcement, fixed User-Agent "LODNARB", no cookies, HTML rejection,
     * 404 distinction, and optional SHA-256 verification.
     */
    fun fetchTextBounded(
        rawUrl: String,
        maxBytes: Long,
        expectedSha256: String? = null,
        allowLoopbackHttpForTests: Boolean = false,
    ): String {
        val conn = openValidatedConnection(
            rawUrl = rawUrl,
            allowLoopbackHttpForTests = allowLoopbackHttpForTests,
            extraHeaders = mapOf("Accept" to "application/json"),
        )
        try {
            val code = try {
                conn.responseCode
            } catch (_: java.net.SocketTimeoutException) {
                conn.disconnect()
                throw ModuleFileException(ERR_TIMEOUT, "Timed out.")
            } catch (_: java.net.UnknownHostException) {
                conn.disconnect()
                throw ModuleFileException(ERR_OFFLINE, "Offline.")
            } catch (_: java.net.ConnectException) {
                conn.disconnect()
                throw ModuleFileException(ERR_OFFLINE, "Offline.")
            } catch (_: java.net.NoRouteToHostException) {
                conn.disconnect()
                throw ModuleFileException(ERR_OFFLINE, "Offline.")
            }
            if (code == HttpURLConnection.HTTP_NOT_FOUND) {
                throw ModuleFileException(ERR_NOT_FOUND, "No modules have been published there yet.")
            }
            if (code != HttpURLConnection.HTTP_OK) {
                throw ModuleFileException(ERR_DOWNLOAD_FAILED, "Server returned HTTP $code.")
            }
            val contentType = (conn.contentType ?: "").lowercase()
            if (contentType.contains("text/html") || contentType.contains("application/xhtml")) {
                throw ModuleFileException(ERR_DOWNLOAD_FAILED, "Server returned an HTML page instead of JSON.")
            }
            val contentLength = conn.contentLengthLong
            if (contentLength > maxBytes) {
                throw ModuleFileException(ERR_TOO_LARGE, "Response exceeds size limit ($maxBytes bytes).")
            }
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0L
            var checkedHead = false
            conn.inputStream.use { input ->
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    total += n.toLong()
                    if (total > maxBytes) {
                        throw ModuleFileException(ERR_TOO_LARGE, "Response exceeds size limit ($maxBytes bytes).")
                    }
                    if (!checkedHead) {
                        checkedHead = true
                        val head = String(buf, 0, minOf(n, 64), Charsets.UTF_8).trimStart().lowercase()
                        if (head.startsWith("<!doctype") || head.startsWith("<html")) {
                            throw ModuleFileException(ERR_DOWNLOAD_FAILED, "Server returned an HTML page instead of JSON.")
                        }
                    }
                    out.write(buf, 0, n)
                }
            }
            val bytes = out.toByteArray()
            if (!expectedSha256.isNullOrBlank()) {
                val want = expectedSha256.lowercase()
                val actual = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
                if (actual != want) {
                    throw ModuleFileException(ERR_HASH_MISMATCH, "Downloaded catalog file hash mismatch.")
                }
            }
            return String(bytes, Charsets.UTF_8)
        } finally {
            conn.disconnect()
        }
    }

    fun downloadModelResumable(
        url: String,
        expectedSize: Long,
        expectedSha256: String,
        target: File,
        freeBytes: Long,
        progress: (done: Long, total: Long) -> Unit = { _, _ -> },
        cancelled: () -> Boolean = { false },
        allowLoopbackHttpForTests: Boolean = false,
    ): VerifiedFileResult {
        val wantSha = expectedSha256.lowercase()
        if (!SHA256_RE.matches(wantSha)) {
            throw ModuleFileException(ERR_HASH_MISMATCH, "Invalid expected SHA-256.")
        }
        target.parentFile?.mkdirs()
        val part = partFile(target)
        val existing = if (part.isFile) part.length() else 0L
        val remaining = if (expectedSize > existing) expectedSize - existing else 0L
        if (remaining > 0L && freeBytes < requiredSpace(remaining)) {
            throw ModuleFileException(ERR_NO_SPACE, "Not enough free storage for download.")
        }

        val extraHeaders = if (existing > 0L && existing < expectedSize) {
            mapOf("Range" to "bytes=$existing-")
        } else {
            emptyMap()
        }
        val conn = openValidatedConnection(
            rawUrl = url,
            allowLoopbackHttpForTests = allowLoopbackHttpForTests,
            extraHeaders = extraHeaders,
        )
        try {
            val code = try {
                conn.responseCode
            } catch (_: java.net.SocketTimeoutException) {
                conn.disconnect()
                throw ModuleFileException(ERR_TIMEOUT, "Timed out.")
            } catch (_: java.net.UnknownHostException) {
                conn.disconnect()
                throw ModuleFileException(ERR_OFFLINE, "Offline.")
            } catch (_: java.net.ConnectException) {
                conn.disconnect()
                throw ModuleFileException(ERR_OFFLINE, "Offline.")
            } catch (_: java.net.NoRouteToHostException) {
                conn.disconnect()
                throw ModuleFileException(ERR_OFFLINE, "Offline.")
            }
            val contentType = (conn.contentType ?: "").lowercase()
            // S4: Reject HTML error pages immediately and discard bad .part file.
            if (contentType.contains("text/html") || contentType.contains("application/xhtml")) {
                part.delete()
                throw ModuleFileException(ERR_DOWNLOAD_FAILED, "Server returned an HTML page instead of the model file.")
            }
            val resume = code == HttpURLConnection.HTTP_PARTIAL && existing > 0L
            if (code != HttpURLConnection.HTTP_OK && !resume) {
                if (code == 416) part.delete()
                throw ModuleFileException(ERR_DOWNLOAD_FAILED, "Server returned HTTP $code.")
            }
            if (resume) {
                val cr = conn.getHeaderField("Content-Range") ?: ""
                val totalMatch = Regex("/(\\d+)$").find(cr)
                val serverTotal = totalMatch?.groupValues?.get(1)?.toLongOrNull()
                if (serverTotal != null && expectedSize > 0L && serverTotal != expectedSize) {
                    part.delete()
                    throw ModuleFileException(ERR_SIZE_MISMATCH, "Server file size ($serverTotal) differs from expected ($expectedSize).")
                }
            }
            var done = if (resume) existing else 0L
            if (!resume && part.exists()) part.delete()
            val buf = ByteArray(BLOCK_BYTES)
            var checkedPrefix = resume && existing >= 16L
            FileOutputStream(part, resume).use { out ->
                conn.inputStream.use { input ->
                    while (true) {
                        if (cancelled()) throw CancellationException()
                        val n = input.read(buf)
                        if (n <= 0) break
                        if (!checkedPrefix) {
                            checkedPrefix = true
                            val head = String(buf, 0, minOf(n, 64), Charsets.UTF_8).trimStart().lowercase()
                            if (head.startsWith("<!doctype") || head.startsWith("<html")) {
                                out.close()
                                part.delete()
                                throw ModuleFileException(ERR_DOWNLOAD_FAILED, "Downloaded content is an HTML page, not a model file.")
                            }
                        }
                        out.write(buf, 0, n)
                        done += n
                        if (expectedSize > 0L && done > expectedSize) {
                            out.close()
                            part.delete()
                            throw ModuleFileException(ERR_TOO_LARGE, "Downloaded data exceeds declared size ($expectedSize bytes).")
                        }
                        progress(done, expectedSize)
                    }
                }
                out.fd.sync()
            }
            if (expectedSize > 0L && part.length() != expectedSize) {
                part.delete()
                throw ModuleFileException(ERR_SIZE_MISMATCH, "Downloaded ${part.length()} of $expectedSize bytes.")
            }
            val gotSha = sha256File(part, cancelled)
            if (gotSha != wantSha) {
                part.delete()
                throw ModuleFileException(ERR_HASH_MISMATCH, "Downloaded model SHA-256 mismatch.")
            }
            // V6: Replace safely without deleting the old model file before rename.
            replaceFileSafely(part, target)
            writeVerifiedMarker(target, target.length(), gotSha)
            return VerifiedFileResult(target.length(), gotSha)
        } finally {
            conn.disconnect()
        }
    }

    fun isSafeRelPath(raw: String): Boolean {
        if (raw.isEmpty() || raw.length > 240) return false
        if (raw.contains('\u0000') || raw.contains('\\') || raw.contains(':') || raw.startsWith('/') || raw.endsWith('/')) {
            return false
        }
        return raw.split('/').all { it.isNotEmpty() && it != "." && it != ".." }
    }

    internal fun resolveStagingTarget(stagingCanon: File, relPath: String): File {
        if (!isSafeRelPath(relPath)) {
            throw ModuleFileException(ERR_UNSAFE_PATH, "Unsafe archive path refused: $relPath")
        }
        val prefix = if (stagingCanon.path.endsWith(File.separator)) {
            stagingCanon.path
        } else {
            stagingCanon.path + File.separator
        }
        val target = File(stagingCanon, relPath).canonicalFile
        if (!target.path.startsWith(prefix) || target.path == stagingCanon.path) {
            throw ModuleFileException(ERR_UNSAFE_PATH, "Archive entry escapes staging directory: $relPath")
        }
        return target
    }

    /**
     * Streams a `.lodmod` zip archive directly to [stagingDir] (read-only `0444` files),
     * checking entry paths, sizes, and SHA-256 hashes without loading the archive into JS.
     */
    fun extractLodmodVerified(
        zipFile: File,
        stagingDir: File,
        freeBytes: Long,
        progress: (done: Long, total: Long) -> Unit = { _, _ -> },
        cancelled: () -> Boolean = { false },
    ): ExtractedLodmodInfo {
        if (!zipFile.isFile) {
            throw ModuleFileException(ERR_INVALID_PACKAGE, "Package file not found.")
        }
        val pkgSha = sha256File(zipFile, cancelled)
        if (stagingDir.exists()) deleteRecursiveWritable(stagingDir)

        try {
            ZipFile(zipFile).use { zip ->
                val entries = zip.entries().toList().filter { !it.isDirectory }
                var totalDeclared = 0L
                for (e in entries) {
                    if (!isSafeRelPath(e.name)) {
                        throw ModuleFileException(ERR_UNSAFE_PATH, "Unsafe archive path refused: ${e.name}")
                    }
                    if (e.size > 0L) totalDeclared += e.size
                }
                if (totalDeclared > 0L && freeBytes < requiredSpace(totalDeclared)) {
                    throw ModuleFileException(ERR_NO_SPACE, "Not enough free storage to extract module.")
                }
                val manifestEntry = zip.getEntry("manifest.json")
                    ?: throw ModuleFileException(ERR_INVALID_PACKAGE, "Package missing manifest.json.")
                // M2: Enforce bounded read on manifest.json before the user has agreed.
                val manifestJson = readZipEntryTextBounded(zip, manifestEntry, MAX_METADATA_BYTES)
                val id = WorkerJson.getString(manifestJson, "id")
                    ?: throw ModuleFileException(ERR_INVALID_PACKAGE, "Manifest missing id.")
                val version = WorkerJson.getString(manifestJson, "version")
                    ?: throw ModuleFileException(ERR_INVALID_PACKAGE, "Manifest missing version.")
                if (!isValidId(id)) {
                    throw ModuleFileException(ERR_UNSAFE_PATH, "Invalid module id: $id")
                }
                if (!isValidVersion(version)) {
                    throw ModuleFileException(ERR_UNSAFE_PATH, "Invalid module version: $version")
                }
                val entryLib = WorkerJson.getString(manifestJson, "entryLibrary")
                    ?: throw ModuleFileException(ERR_INVALID_PACKAGE, "Manifest missing entryLibrary.")
                val licenseSpdx = WorkerJson.getString(manifestJson, "licenseSpdx") ?: "UNKNOWN"
                val dspDir = WorkerJson.getString(manifestJson, "dspLibraryDir")
                val layoutFile = WorkerJson.getString(manifestJson, "layoutFile")
                val abiMajor = WorkerJson.getLong(manifestJson, "abiMajor", 0L).toInt()
                if (abiMajor != 2) {
                    throw ModuleFileException(ERR_INVALID_PACKAGE, "Unsupported ABI major: $abiMajor")
                }
                // Parse declared files BEFORE writing anything to disk.
                val declared = parseManifestFiles(manifestJson)
                // M2: Enforce bounded reads on layout and license files read into memory.
                val licenseFile = WorkerJson.getString(manifestJson, "licenseFile")
                for (metaPath in listOfNotNull(layoutFile, licenseFile)) {
                    val metaEntry = zip.getEntry(metaPath)
                    if (metaEntry != null) {
                        readZipEntryTextBounded(zip, metaEntry, MAX_METADATA_BYTES)
                    }
                }
                stagingDir.mkdirs()
                val stagingCanon = stagingDir.canonicalFile

                // Extract manifest.json read-only
                val mDest = resolveStagingTarget(stagingCanon, "manifest.json")
                mDest.writeText(manifestJson, Charsets.UTF_8)
                mDest.setReadOnly()
                val seenNames = entries.map { it.name }.toSet()
                for (name in seenNames) {
                    if (name == "manifest.json" || name == "signature.json") continue
                    if (!declared.containsKey(name)) {
                        throw ModuleFileException(ERR_INVALID_PACKAGE, "Undeclared file in package: $name")
                    }
                }
                for (path in declared.keys) {
                    if (!seenNames.contains(path)) {
                        throw ModuleFileException(ERR_INVALID_PACKAGE, "Missing declared file: $path")
                    }
                }

                var writtenTotal = manifestJson.toByteArray(Charsets.UTF_8).size.toLong()
                val buf = ByteArray(BLOCK_BYTES)
                for ((relPath, spec) in declared) {
                    val entry = zip.getEntry(relPath)
                        ?: throw ModuleFileException(ERR_INVALID_PACKAGE, "Missing entry: $relPath")
                    val dest = resolveStagingTarget(stagingCanon, relPath)
                    dest.parentFile?.mkdirs()
                    val destAfterMkdir = resolveStagingTarget(stagingCanon, relPath)
                    val digest = MessageDigest.getInstance("SHA-256")
                    var fileBytes = 0L
                    FileOutputStream(destAfterMkdir).use { out ->
                        zip.getInputStream(entry).use { input ->
                            while (true) {
                                if (cancelled()) throw CancellationException()
                                val n = input.read(buf)
                                if (n <= 0) break
                                out.write(buf, 0, n)
                                digest.update(buf, 0, n)
                                fileBytes += n
                                writtenTotal += n
                                progress(writtenTotal, totalDeclared)
                            }
                        }
                        out.fd.sync()
                    }
                    if (fileBytes != spec.first) {
                        throw ModuleFileException(ERR_SIZE_MISMATCH, "Size mismatch for $relPath")
                    }
                    val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                    if (actualSha != spec.second) {
                        throw ModuleFileException(ERR_HASH_MISMATCH, "SHA-256 mismatch for $relPath")
                    }
                    destAfterMkdir.setReadOnly()
                }

                return ExtractedLodmodInfo(
                    id = id,
                    version = version,
                    entryLibrary = entryLib,
                    loadOrder = parseStringArray(manifestJson, "loadOrder"),
                    dspLibraryDir = dspDir,
                    layoutFile = layoutFile,
                    licenseSpdx = licenseSpdx,
                    totalBytes = writtenTotal,
                    packageSha256 = pkgSha,
                    manifestJson = manifestJson,
                )
            }
        } catch (e: Throwable) {
            deleteRecursiveWritable(stagingDir)
            throw e
        }
    }

    private fun parseManifestFiles(json: String): Map<String, Pair<Long, String>> {
        val out = linkedMapOf<String, Pair<Long, String>>()
        val keyIdx = json.indexOf("\"files\"")
        if (keyIdx < 0) return out
        val openIdx = json.indexOf('[', keyIdx)
        if (openIdx < 0) return out
        var i = openIdx + 1
        while (i < json.length) {
            val objStart = json.indexOf('{', i)
            val arrEnd = json.indexOf(']', i)
            if (objStart < 0 || (arrEnd in 0 until objStart)) break
            val objEnd = json.indexOf('}', objStart)
            if (objEnd < 0) break
            val obj = json.substring(objStart, objEnd + 1)
            val p = WorkerJson.getString(obj, "path")
            val sha = WorkerJson.getString(obj, "sha256")?.lowercase()
            val sz = WorkerJson.getLong(obj, "sizeBytes", -1L)
            if (p == null || sha == null || sz < 0L || !isSafeRelPath(p) || !SHA256_RE.matches(sha)) {
                throw ModuleFileException(ERR_INVALID_PACKAGE, "Invalid file entry in manifest.")
            }
            out[p] = sz to sha
            i = objEnd + 1
        }
        return out
    }

    private fun parseStringArray(json: String, key: String): List<String> {
        val keyIdx = json.indexOf("\"$key\"")
        if (keyIdx < 0) return emptyList()
        val openIdx = json.indexOf('[', keyIdx)
        val closeIdx = json.indexOf(']', openIdx)
        if (openIdx < 0 || closeIdx < 0) return emptyList()
        val inner = json.substring(openIdx + 1, closeIdx)
        return Regex("\"((?:\\\\.|[^\"])*)\"").findAll(inner).map { it.groupValues[1] }.toList()
    }

    private fun deleteRecursiveWritable(file: File) {
        if (!file.exists()) return
        if (file.isDirectory) file.listFiles()?.forEach { deleteRecursiveWritable(it) }
        file.setWritable(true)
        file.delete()
    }
}
