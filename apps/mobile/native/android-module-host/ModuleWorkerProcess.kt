package com.postcog.lodnarb

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit

internal class ModuleWorkerException(val code: String, override val message: String) : Exception(message)

internal data class ModuleWorkerLaunch(
    /** Bundled worker executable inside the APK's nativeLibraryDir. NEVER inside filesDir. */
    val workerExecutable: File,
    /** The APK's nativeLibraryDir used to verify [workerExecutable] containment. */
    val nativeLibraryDir: File,
    val parentPid: Int,
    /** Optional directory containing DSP libraries for ADSP_LIBRARY_PATH. */
    val dspLibraryDir: File? = null,
)

internal data class LoadedModuleInfo(
    val id: String,
    val version: String,
    val abiMajor: Int,
    val abiMinor: Int,
    val modalities: Int,
    val backends: Int,
    val flags: Int,
    val licenseSpdx: String,
    val minRamBytes: Long,
    val estPeakRamBytes: Long,
    val requiresExclusiveHtp: Boolean,
)

internal data class WorkerProgress(
    val jobId: Long,
    val stageCode: Int,
    val step: Int,
    val totalSteps: Int,
    val fraction: Double,
    val elapsedUs: Long,
    val stage: String,
    val message: String,
)

internal data class WorkerResult(
    val jobId: Long,
    val status: Int,
    val durationUs: Long,
    val peakRamBytes: Long,
    val peakDeviceBytes: Long,
    val mimeType: String,
    val metaJson: String,
    val blob: ByteArray,
    val error: String,
)

internal data class WorkerMemoryInfo(
    val usedBytes: Long,
    val rssBytes: Long,
    val availableBytes: Long,
)

/** Pure command & environment builder matching BigMoeEngineProcess's discipline. */
internal object ModuleWorkerCommand {
    /** Guarantees the worker executable resides strictly inside the APK's nativeLibraryDir. */
    fun validateExecutable(executable: File, nativeLibraryDir: File) {
        val base = try { nativeLibraryDir.canonicalPath } catch (_: IOException) { nativeLibraryDir.absolutePath }
        val target = try { executable.canonicalPath } catch (_: IOException) { executable.absolutePath }
        val normalizedBase = base.replace('\\', '/').trimEnd('/')
        val normalizedTarget = target.replace('\\', '/')
        if (normalizedTarget.contains("/files/") || !normalizedTarget.startsWith("$normalizedBase/")) {
            throw ModuleWorkerException(
                ModuleWorkerProcess.ERR_UNSAFE_EXECUTABLE,
                "Module worker must execute from nativeLibraryDir, never from filesDir.",
            )
        }
    }

    fun arguments(launch: ModuleWorkerLaunch): List<String> {
        validateExecutable(launch.workerExecutable, launch.nativeLibraryDir)
        return listOf(
            launch.workerExecutable.path,
            "--parent-pid",
            launch.parentPid.toString(),
        )
    }

    fun environment(dspLibraryDir: File? = null, parentPid: Int = 0): Map<String, String> = buildMap {
        // Required on Android 16 / targetSdk 36 so dlopen can resolve libcdsprpc.so & vendor libs.
        put("LD_LIBRARY_PATH", "/system/lib64:/vendor/lib64")
        if (parentPid > 0) {
            put("LODNARB_PARENT_PID", parentPid.toString())
        }
        if (dspLibraryDir != null) {
            put("ADSP_LIBRARY_PATH", dspLibraryDir.path.replace('\\', '/'))
        }
    }
}

/**
 * Minimal pure-JVM JSON helpers so this class runs in JVM unit tests without org.json / Android stubs.
 */
internal object WorkerJson {
    fun escape(s: String): String = buildString(s.length + 8) {
        for (ch in s) {
            when (ch) {
                '"' -> append("\\\"")
                '\\' -> append("\\\\")
                '\b' -> append("\\b")
                '\u000C' -> append("\\f")
                '\n' -> append("\\n")
                '\r' -> append("\\r")
                '\t' -> append("\\t")
                else -> if (ch < ' ') append("\\u%04x".format(ch.code)) else append(ch)
            }
        }
    }

    fun stringArray(items: List<String>): String =
        items.joinToString(prefix = "[", postfix = "]", separator = ",") { "\"${escape(it)}\"" }

    fun getString(json: String, key: String): String? {
        val pos = findValueStart(json, key) ?: return null
        if (pos >= json.length || json[pos] != '"') return null
        val out = StringBuilder()
        var i = pos + 1
        while (i < json.length) {
            val c = json[i++]
            if (c == '"') return out.toString()
            if (c == '\\' && i < json.length) {
                val e = json[i++]
                when (e) {
                    '"' -> out.append('"')
                    '\\' -> out.append('\\')
                    '/' -> out.append('/')
                    'b' -> out.append('\b')
                    'f' -> out.append('\u000C')
                    'n' -> out.append('\n')
                    'r' -> out.append('\r')
                    't' -> out.append('\t')
                    'u' -> if (i + 4 <= json.length) {
                        out.append(json.substring(i, i + 4).toInt(16).toChar())
                        i += 4
                    }
                    else -> out.append(e)
                }
            } else {
                out.append(c)
            }
        }
        return null
    }

    fun getLong(json: String, key: String, default: Long = 0L): Long {
        val pos = findValueStart(json, key) ?: return default
        var i = pos
        if (i < json.length && json[i] == '-') i++
        val start = pos
        while (i < json.length && json[i].isDigit()) i++
        return json.substring(start, i).toLongOrNull() ?: default
    }

    fun getDouble(json: String, key: String, default: Double = 0.0): Double {
        val pos = findValueStart(json, key) ?: return default
        var i = pos
        while (i < json.length && (json[i].isDigit() || json[i] == '-' || json[i] == '.' || json[i] == 'e' || json[i] == 'E' || json[i] == '+')) i++
        return json.substring(pos, i).toDoubleOrNull() ?: default
    }

    fun getBoolean(json: String, key: String, default: Boolean = false): Boolean {
        val pos = findValueStart(json, key) ?: return default
        if (json.startsWith("true", pos)) return true
        if (json.startsWith("false", pos)) return false
        return default
    }

    private fun findValueStart(json: String, key: String): Int? {
        var i = 0
        var depth = 0
        while (i < json.length) {
            when (val c = json[i]) {
                '{', '[' -> { depth++; i++ }
                '}', ']' -> { depth--; i++ }
                '"' -> {
                    val start = i + 1
                    i++
                    while (i < json.length && json[i] != '"') {
                        if (json[i] == '\\' && i + 1 < json.length) i += 2 else i++
                    }
                    val token = json.substring(start, i.coerceAtMost(json.length))
                    i++
                    if (depth == 1 && token == key) {
                        while (i < json.length && json[i].isWhitespace()) i++
                        if (i < json.length && json[i] == ':') {
                            i++
                            while (i < json.length && json[i].isWhitespace()) i++
                            return i
                        }
                    }
                }
                else -> i++
            }
        }
        return null
    }
}

/**
 * Isolated OS worker host for one loaded native engine module (ABI v2.1).
 *
 * Pure JVM (no Android dependencies) so all failure paths (crash, hang, cancel, raw blob IPC)
 * are unit-testable without an emulator or phone.
 */
internal class ModuleWorkerProcess(
    private val spawn: (List<String>, Map<String, String>) -> Process = ::spawnProcess,
) {
    private val opLock = Any()
    @Volatile private var process: Process? = null
    @Volatile private var loadedInfo: LoadedModuleInfo? = null
    @Volatile private var lastStderrTail: String = ""
    @Volatile private var activeJobId: Long = 0L
    @Volatile private var cancelRequested: Boolean = false

    fun isRunning(): Boolean = process?.isAlive == true
    fun currentModule(): LoadedModuleInfo? = loadedInfo
    fun lastStderr(): String = lastStderrTail

    /** R4: Latches cancellation immediately from Create, even before load() begins. */
    fun requestCancel() {
        cancelRequested = true
        cancel(activeJobId)
    }

    fun resetCancel() {
        cancelRequested = false
    }

    fun load(
        launch: ModuleWorkerLaunch,
        moduleDir: File,
        entryLibrary: String,
        loadOrder: List<String>,
        configJson: String = "{}",
        expectedAbiMajor: Int = 2,
        timeoutMs: Long = DEFAULT_LOAD_TIMEOUT_MS,
    ): LoadedModuleInfo = synchronized(opLock) {
        if (cancelRequested) {
            throw ModuleWorkerException(ERR_CANCELLED, "Cancelled before worker start.")
        }
        stopLocked()
        val args = ModuleWorkerCommand.arguments(launch)
        val env = ModuleWorkerCommand.environment(launch.dspLibraryDir, launch.parentPid)
        val proc = try {
            spawn(args, env)
        } catch (e: Exception) {
            throw ModuleWorkerException(ERR_START_FAILED, "Could not start module worker: ${e.message}")
        }
        process = proc
        drainStderrAsync(proc.errorStream)

        val loadDone = java.util.concurrent.atomic.AtomicBoolean(false)
        val loadTimedOut = java.util.concurrent.atomic.AtomicBoolean(false)
        // V5: Time limit for LOAD so a hung module cannot block the worker thread forever.
        val loadTimer = if (timeoutMs > 0L) {
            armTimeout(proc, timeoutMs, loadDone, loadTimedOut)
        } else null

        val dspRel = launch.dspLibraryDir?.let {
            val base = moduleDir.path.trimEnd('/', '\\')
            val full = it.path
            if (full.startsWith("$base/") || full.startsWith("$base\\")) {
                full.substring(base.length + 1).replace('\\', '/')
            } else null
        }

        val reqJson = buildString {
            append('{')
            append("\"moduleDir\":\"").append(WorkerJson.escape(moduleDir.path)).append("\",")
            append("\"entryLibrary\":\"").append(WorkerJson.escape(entryLibrary)).append("\",")
            append("\"loadOrder\":").append(WorkerJson.stringArray(loadOrder)).append(',')
            append("\"expectedAbiMajor\":").append(expectedAbiMajor).append(',')
            append("\"configJson\":\"").append(WorkerJson.escape(configJson)).append("\"")
            if (dspRel != null) {
                append(",\"dspLibraryDir\":\"").append(WorkerJson.escape(dspRel)).append("\"")
            }
            append('}')
        }

        return try {
            ModuleWorkerProtocol.writeJson(proc.outputStream, ModuleWorkerProtocol.TYPE_LOAD, reqJson)
            while (true) {
                val frame = ModuleWorkerProtocol.readFrame(proc.inputStream)
                    ?: throw workerCrashed("Worker exited during module load.")
                val text = String(frame.payload, StandardCharsets.UTF_8)
                when (frame.type) {
                    ModuleWorkerProtocol.TYPE_LOG -> Unit // diagnostics stay structured, never leak prompts
                    ModuleWorkerProtocol.TYPE_ERROR -> {
                        val msg = WorkerJson.getString(text, "error") ?: "Module load failed."
                        stopLocked()
                        throw ModuleWorkerException(ERR_LOAD_FAILED, msg)
                    }
                    ModuleWorkerProtocol.TYPE_LOADED -> {
                        if (!WorkerJson.getBoolean(text, "ok", false)) {
                            val msg = WorkerJson.getString(text, "error") ?: "Module load rejected."
                            stopLocked()
                            throw ModuleWorkerException(ERR_LOAD_FAILED, msg)
                        }
                        val info = LoadedModuleInfo(
                            id = WorkerJson.getString(text, "id") ?: "",
                            version = WorkerJson.getString(text, "version") ?: "",
                            abiMajor = WorkerJson.getLong(text, "abiMajor").toInt(),
                            abiMinor = WorkerJson.getLong(text, "abiMinor").toInt(),
                            modalities = WorkerJson.getLong(text, "modalities").toInt(),
                            backends = WorkerJson.getLong(text, "backends").toInt(),
                            flags = WorkerJson.getLong(text, "flags").toInt(),
                            licenseSpdx = WorkerJson.getString(text, "licenseSpdx") ?: "",
                            minRamBytes = WorkerJson.getLong(text, "minRamBytes"),
                            estPeakRamBytes = WorkerJson.getLong(text, "estPeakRamBytes"),
                            requiresExclusiveHtp = WorkerJson.getBoolean(text, "requiresExclusiveHtp"),
                        )
                        loadedInfo = info
                        return info
                    }
                    else -> Unit
                }
            }
            @Suppress("UNREACHABLE_CODE")
            error("unreachable")
        } catch (e: ModuleWorkerException) {
            stopLocked()
            if (loadTimedOut.get()) throw ModuleWorkerException(ERR_TIMEOUT, "Module load timed out after ${timeoutMs}ms.")
            throw e
        } catch (e: Exception) {
            stopLocked()
            if (loadTimedOut.get()) throw ModuleWorkerException(ERR_TIMEOUT, "Module load timed out after ${timeoutMs}ms.")
            throw workerCrashed("Worker failed during load: ${e.message}")
        } finally {
            loadDone.set(true)
            loadTimer?.interrupt()
        }
    }

    fun generate(
        jobId: Long,
        requestJson: String,
        modelDir: String? = null,
        onProgress: (WorkerProgress) -> Unit,
    ): WorkerResult = synchronized(opLock) {
        if (cancelRequested) {
            throw ModuleWorkerException(ERR_CANCELLED, "Cancelled before generation started.")
        }
        val proc = process ?: throw ModuleWorkerException(ERR_NOT_LOADED, "Module worker is not running.")
        if (!proc.isAlive) {
            stopLocked()
            throw workerCrashed("Worker is not alive.")
        }
        activeJobId = jobId
        val payload = buildString {
            append('{')
            append("\"jobId\":").append(jobId).append(',')
            append("\"requestJson\":\"").append(WorkerJson.escape(requestJson)).append("\"")
            if (modelDir != null) {
                append(",\"modelDir\":\"").append(WorkerJson.escape(modelDir)).append("\"")
            }
            append('}')
        }

        try {
            ModuleWorkerProtocol.writeJson(proc.outputStream, ModuleWorkerProtocol.TYPE_GENERATE, payload)
            var pendingHeader: String? = null
            var expectedBlobBytes = 0L
            // M1: Allocate a single exact-sized ByteArray once RESULT_HEADER declares blobBytes
            // (never grow a ByteArrayOutputStream + copy it via toByteArray()).
            var blobBuf: ByteArray? = null
            var blobReceived = 0

            while (true) {
                val frame = ModuleWorkerProtocol.readFrame(proc.inputStream)
                    ?: throw workerCrashed("Worker crashed or closed IPC stream during generate.")
                when (frame.type) {
                    ModuleWorkerProtocol.TYPE_LOG -> Unit
                    ModuleWorkerProtocol.TYPE_PROGRESS -> {
                        val text = String(frame.payload, StandardCharsets.UTF_8)
                        onProgress(
                            WorkerProgress(
                                jobId = WorkerJson.getLong(text, "jobId", jobId),
                                stageCode = WorkerJson.getLong(text, "stageCode").toInt(),
                                step = WorkerJson.getLong(text, "step").toInt(),
                                totalSteps = WorkerJson.getLong(text, "totalSteps").toInt(),
                                fraction = WorkerJson.getDouble(text, "fraction"),
                                elapsedUs = WorkerJson.getLong(text, "elapsedUs"),
                                stage = WorkerJson.getString(text, "stage") ?: "",
                                message = WorkerJson.getString(text, "message") ?: "",
                            ),
                        )
                    }
                    ModuleWorkerProtocol.TYPE_RESULT_HEADER -> {
                        if (pendingHeader != null) {
                            throw ModuleWorkerException(ERR_PROTOCOL, "Received duplicate RESULT_HEADER.")
                        }
                        val text = String(frame.payload, StandardCharsets.UTF_8)
                        expectedBlobBytes = WorkerJson.getLong(text, "blobBytes")
                        if (expectedBlobBytes < 0L || expectedBlobBytes > MAX_BLOB_BYTES) {
                            throw ModuleWorkerException(
                                ERR_PROTOCOL,
                                "Declared blob size ($expectedBlobBytes bytes) exceeds limit ($MAX_BLOB_BYTES bytes).",
                            )
                        }
                        if (expectedBlobBytes == 0L) {
                            return parseResult(text, ByteArray(0), jobId)
                        }
                        blobBuf = ByteArray(expectedBlobBytes.toInt())
                        blobReceived = 0
                        pendingHeader = text
                    }
                    ModuleWorkerProtocol.TYPE_RESULT_BLOB -> {
                        val hdr = pendingHeader ?: throw ModuleWorkerException(
                            ERR_PROTOCOL,
                            "Received RESULT_BLOB without RESULT_HEADER.",
                        )
                        val buf = blobBuf ?: throw ModuleWorkerException(ERR_PROTOCOL, "Missing blob buffer.")
                        val remaining = expectedBlobBytes - blobReceived.toLong()
                        if (frame.payload.size.toLong() > remaining) {
                            throw ModuleWorkerException(
                                ERR_PROTOCOL,
                                "Received more blob bytes than declared ($expectedBlobBytes).",
                            )
                        }
                        System.arraycopy(frame.payload, 0, buf, blobReceived, frame.payload.size)
                        blobReceived += frame.payload.size
                        if (blobReceived.toLong() == expectedBlobBytes) {
                            return parseResult(hdr, buf, jobId)
                        }
                    }
                    ModuleWorkerProtocol.TYPE_ERROR -> {
                        val text = String(frame.payload, StandardCharsets.UTF_8)
                        throw ModuleWorkerException(
                            ERR_GENERATE_FAILED,
                            WorkerJson.getString(text, "error") ?: "Generation failed.",
                        )
                    }
                    else -> Unit
                }
            }
            @Suppress("UNREACHABLE_CODE")
            error("unreachable")
        } catch (e: ModuleWorkerException) {
            if (e.code == ERR_WORKER_CRASHED) stopLocked()
            throw e
        } catch (e: Exception) {
            stopLocked()
            throw workerCrashed("Worker failed during generate: ${e.message}")
        } finally {
            activeJobId = 0L
        }
    }

    /** Sends cooperative cancel directly without waiting for [opLock] so it interrupts active jobs. */
    fun cancel(jobId: Long = activeJobId) {
        val proc = process ?: return
        if (!proc.isAlive) return
        try {
            ModuleWorkerProtocol.writeJson(
                proc.outputStream,
                ModuleWorkerProtocol.TYPE_CANCEL,
                "{\"jobId\":$jobId}",
            )
        } catch (_: Throwable) {
            // Worker may already be exiting.
        }
    }

    fun memoryInfo(): WorkerMemoryInfo = synchronized(opLock) {
        val proc = process ?: throw ModuleWorkerException(ERR_NOT_LOADED, "Module worker is not running.")
        ModuleWorkerProtocol.writeJson(proc.outputStream, ModuleWorkerProtocol.TYPE_MEMORY_INFO, "{}")
        while (true) {
            val frame = ModuleWorkerProtocol.readFrame(proc.inputStream)
                ?: throw workerCrashed("Worker exited during memory_info.")
            if (frame.type == ModuleWorkerProtocol.TYPE_MEMORY_INFO_RESP) {
                val text = String(frame.payload, StandardCharsets.UTF_8)
                return WorkerMemoryInfo(
                    usedBytes = WorkerJson.getLong(text, "usedBytes"),
                    rssBytes = WorkerJson.getLong(text, "rssBytes"),
                    availableBytes = WorkerJson.getLong(text, "availableBytes"),
                )
            }
        }
        @Suppress("UNREACHABLE_CODE")
        error("unreachable")
    }

    fun unload(timeoutMs: Long = DEFAULT_UNLOAD_TIMEOUT_MS) = synchronized(opLock) {
        val proc = process ?: return
        if (!proc.isAlive) {
            loadedInfo = null
            return
        }
        val done = java.util.concurrent.atomic.AtomicBoolean(false)
        val timedOut = java.util.concurrent.atomic.AtomicBoolean(false)
        val timer = if (timeoutMs > 0L) armTimeout(proc, timeoutMs, done, timedOut) else null
        try {
            ModuleWorkerProtocol.writeJson(proc.outputStream, ModuleWorkerProtocol.TYPE_UNLOAD, "{}")
            while (true) {
                val frame = ModuleWorkerProtocol.readFrame(proc.inputStream) ?: break
                if (frame.type == ModuleWorkerProtocol.TYPE_UNLOADED) break
            }
        } catch (_: Throwable) {
            // Cleaned up in stop()
        } finally {
            done.set(true)
            timer?.interrupt()
            loadedInfo = null
        }
    }

    /** Sends shutdown, waits briefly, then terminates the worker PID if hung. */
    fun stop(graceMs: Long = STOP_GRACE_MS): Boolean {
        val proc = process ?: return true
        try {
            if (proc.isAlive) {
                ModuleWorkerProtocol.writeJson(proc.outputStream, ModuleWorkerProtocol.TYPE_SHUTDOWN, "{}")
            }
        } catch (_: Throwable) {
            // ignore
        }
        return synchronized(opLock) {
            stopLocked(graceMs)
        }
    }

    /**
     * V4: Immediately sets cancel flag, captures the process reference, starts the
     * monotonic kill timer on its own thread, and sends cooperative CANCEL on a
     * separate best-effort thread so a full/blocked pipe never delays the kill.
     */
    fun cancelAndWaitOrKill(graceMs: Long = DEFAULT_CANCEL_GRACE_MS): Boolean {
        cancelRequested = true
        val proc = process ?: return true
        val capturedJobId = activeJobId
        val graceNs = graceMs.coerceAtLeast(50L) * 1_000_000L
        val deadlineNs = System.nanoTime() + graceNs

        // Best-effort cooperative cancel write on a detached thread (never blocks timer).
        Thread {
            try {
                if (proc.isAlive) {
                    ModuleWorkerProtocol.writeJson(
                        proc.outputStream,
                        ModuleWorkerProtocol.TYPE_CANCEL,
                        "{\"jobId\":$capturedJobId}",
                    )
                }
            } catch (_: Throwable) {
                // Pipe blocked or closed; kill timer still enforces exit.
            }
        }.apply {
            isDaemon = true
            name = "lodnarb-mod-cancel-write"
            start()
        }

        while (proc.isAlive && System.nanoTime() < deadlineNs) {
            try { Thread.sleep(25L) } catch (_: InterruptedException) { break }
        }
        if (proc.isAlive) {
            try { proc.destroyForcibly() } catch (_: Throwable) {}
            try { proc.waitFor(1000L, TimeUnit.MILLISECONDS) } catch (_: Throwable) {}
        }
        return !proc.isAlive
    }

    private fun armTimeout(
        proc: Process,
        timeoutMs: Long,
        done: java.util.concurrent.atomic.AtomicBoolean,
        timedOut: java.util.concurrent.atomic.AtomicBoolean,
    ): Thread = Thread {
        val deadlineNs = System.nanoTime() + timeoutMs * 1_000_000L
        while (!done.get() && System.nanoTime() < deadlineNs) {
            try { Thread.sleep(20L) } catch (_: InterruptedException) { return@Thread }
        }
        if (!done.get()) {
            timedOut.set(true)
            try { proc.destroyForcibly() } catch (_: Throwable) {}
        }
    }.apply {
        isDaemon = true
        name = "lodnarb-mod-timeout"
        start()
    }

    /** Force-kills a hung worker without waiting for [opLock]. */
    fun forceKill() {
        cancelRequested = true
        val proc = process ?: return
        try { proc.destroyForcibly() } catch (_: Throwable) {}
    }

    private fun stopLocked(graceMs: Long = STOP_GRACE_MS): Boolean {
        val proc = process
        process = null
        loadedInfo = null
        activeJobId = 0L
        if (proc == null) return true
        try { proc.outputStream.close() } catch (_: Throwable) {}
        if (!proc.waitFor(graceMs, TimeUnit.MILLISECONDS)) {
            proc.destroy()
            if (!proc.waitFor(graceMs, TimeUnit.MILLISECONDS)) {
                proc.destroyForcibly()
                proc.waitFor(graceMs, TimeUnit.MILLISECONDS)
            }
        }
        return !proc.isAlive
    }

    private fun parseResult(json: String, blob: ByteArray, fallbackJobId: Long): WorkerResult =
        WorkerResult(
            jobId = WorkerJson.getLong(json, "jobId", fallbackJobId),
            status = WorkerJson.getLong(json, "status").toInt(),
            durationUs = WorkerJson.getLong(json, "durationUs"),
            peakRamBytes = WorkerJson.getLong(json, "peakRamBytes"),
            peakDeviceBytes = WorkerJson.getLong(json, "peakDeviceBytes"),
            mimeType = WorkerJson.getString(json, "mimeType") ?: "",
            metaJson = WorkerJson.getString(json, "metaJson") ?: "{}",
            blob = blob,
            error = WorkerJson.getString(json, "error") ?: "",
        )

    private fun drainStderrAsync(stream: InputStream) {
        Thread {
            val buf = ByteArray(1024)
            val tail = StringBuilder()
            try {
                while (true) {
                    val n = stream.read(buf)
                    if (n <= 0) break
                    tail.append(String(buf, 0, n, StandardCharsets.UTF_8))
                    if (tail.length > MAX_STDERR_CHARS) {
                        tail.delete(0, tail.length - MAX_STDERR_CHARS)
                    }
                    lastStderrTail = tail.toString()
                }
            } catch (_: Throwable) {
                // ignore
            }
        }.apply {
            isDaemon = true
            name = "lodnarb-mod-stderr"
            start()
        }
    }

    private fun workerCrashed(msg: String): ModuleWorkerException =
        ModuleWorkerException(ERR_WORKER_CRASHED, msg)

    companion object {
        const val ERR_START_FAILED = "MODULE_START_FAILED"
        const val ERR_UNSAFE_EXECUTABLE = "MODULE_UNSAFE_EXECUTABLE"
        const val ERR_LOAD_FAILED = "MODULE_LOAD_FAILED"
        const val ERR_NOT_LOADED = "MODULE_NOT_LOADED"
        const val ERR_GENERATE_FAILED = "MODULE_GENERATE_FAILED"
        const val ERR_WORKER_CRASHED = "MODULE_WORKER_CRASHED"
        const val ERR_CANCELLED = "MODULE_CANCELLED"
        const val ERR_TIMEOUT = "MODULE_TIMEOUT"
        const val ERR_PROTOCOL = "MODULE_PROTOCOL_ERROR"
        // M1: Bound declared image result size to generously fit max allowed 1024x1024 image output.
        const val MAX_BLOB_BYTES = 16L * 1024L * 1024L
        const val DEFAULT_CANCEL_GRACE_MS = 10_000L
        const val DEFAULT_LOAD_TIMEOUT_MS = 30_000L
        const val DEFAULT_UNLOAD_TIMEOUT_MS = 5_000L
        private const val STOP_GRACE_MS = 1500L
        private const val MAX_STDERR_CHARS = 2048

        private fun spawnProcess(args: List<String>, env: Map<String, String>): Process {
            val pb = ProcessBuilder(args).redirectErrorStream(false)
            pb.environment().putAll(env)
            return pb.start()
        }
    }
}
