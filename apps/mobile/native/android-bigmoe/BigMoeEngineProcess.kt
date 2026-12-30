package com.postcog.lodnarb

import java.io.File
import java.io.InputStream
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

/** What one engine start is asked for. Everything the command line needs and nothing else. */
internal data class BigMoeLaunch(
    val executable: File,
    /** Where Android extracted the native libraries: the DSP loads the NPU library from here. */
    val nativeDir: File,
    /** The engine's own settings and measurements. */
    val dataDir: File,
    val modelsDir: File,
    val portFile: File,
    val keyFile: File,
    val parentPid: Int,
    val contextSize: Int,
    val compute: BigMoeCompute,
    val tuning: BigMoeOptions,
    /** Seconds one wait on the NPU may take before the engine ends itself. 0: no limit. */
    val npuWaitSeconds: Int = 120,
    /** The user's own limit for the NPU's memory in MiB. 0: the engine's own limit alone. */
    val limitMib: Int = 0,
    /** Private folder for saved chat states (`--state-dir`). Null keeps suspend/resume off. */
    val stateDir: File? = null,
    /** The one saved chat filename in [stateDir] to keep at startup (`--state-keep`). */
    val stateKeep: String? = null,
    val guard: BigMoeGuard? = null,
)

/** Matches Bestagon's `resolve_state_name`: bare filename, [A-Za-z0-9._-], <=128 chars, no leading dot, no `..`, no `.tmp.`. */
internal object BigMoeStateName {
    private const val MAX_LEN = 128
    private val ALLOWED = Regex("^[A-Za-z0-9._-]+$")

    fun isValid(name: String?): Boolean {
        if (name.isNullOrEmpty() || name.length > MAX_LEN) return false
        if (name[0] == '.' || name.contains("..") || name.contains(".tmp.")) return false
        return ALLOWED.matches(name)
    }
}

/**
 * Pure helper used by `LodnarbBigMoeModule.start()` to omit `--state-dir` and `--state-keep`
 * whenever the packaged Bestagon engine was not pinned with `"suspend": true`.
 */
internal object BigMoeStateSupport {
    data class Resolved(val stateDir: File?, val stateKeep: String?)

    fun resolve(supportsSuspend: Boolean, homeDir: File, requestedKeep: String?): Resolved {
        if (!supportsSuspend) return Resolved(stateDir = null, stateKeep = null)
        val keep = requestedKeep?.takeIf { BigMoeStateName.isValid(it) }
        return Resolved(stateDir = File(homeDir, "state"), stateKeep = keep)
    }
}

/**
 * Ends the engine when the phone's memory runs short. Memory of the NPU cannot be swapped out and is
 * not counted as the engine's own, so Android closes everything else first and the phone may stop
 * answering. The engine checks its own requests; this is the second look, for all that it does not
 * see. This runs on a thread of its own and never waits for JavaScript.
 */
internal data class BigMoeGuard(
    /** What the phone can still hand out, or null when it cannot be read. */
    val availableMb: () -> Long?,
    /** Less than this for [LOAD_LOOKS] or [STEADY_LOOKS] looks, or half of it at once, ends the engine. */
    val floorMb: Long,
) {
    companion object {
        /** The engine's own critical level: it gives up a request there by itself, so it comes first. */
        fun criticalMb(totalMb: Long): Long = maxOf(512, totalMb / 20)

        /** One figure of `/proc/meminfo`, read without asking another process, which may not answer in time. */
        fun read(meminfo: File, name: String): Long? = try {
            meminfo.useLines { lines -> lines.firstOrNull { it.startsWith("$name:") } }
                ?.filter(Char::isDigit)?.toLongOrNull()?.div(1024)
        } catch (_: java.io.IOException) {
            null
        }
    }
}

/** What the guard saw when it ended the engine. */
internal data class BigMoeShortage(val availableMb: Long, val floorMb: Long)

/** The values lib/bigmoe/tuning.ts worked out for this phone, this model and the memory free now. */
internal data class BigMoeOptions(
    /** Adds [BigMoeTuning.FAST], which only an expert model can run with. */
    val fast: Boolean,
    val threads: Int,
    /** MiB. Never the engine's own "auto": it takes the cache before the NPU's work buffers. */
    val cacheMib: Int,
    /** Tokens computed at once. */
    val microBatch: Int,
)

/** Who does what. The names are the ones lib/bigmoe/compute.ts saves. */
internal data class BigMoeCompute(val prefillDevice: String, val devices: String, val layersOnNpu: Int) {
    val usesNpu get() = prefillDevice == NPU || devices == NPU

    companion object {
        private const val NPU = "HTP0"
        private const val ALL_LAYERS = 99

        /** Null for a name this build does not know: never a guess at what was meant. */
        fun parse(name: String): BigMoeCompute? = when (name) {
            "npu_reads" -> BigMoeCompute(NPU, "auto", 0)
            "npu_only" -> BigMoeCompute("cpu", NPU, ALL_LAYERS)
            "cpu_only" -> BigMoeCompute("cpu", "cpu", 0)
            else -> name.removePrefix("npu_layers:").takeIf { it != name }?.toIntOrNull()
                ?.takeIf { it in 1 until ALL_LAYERS }?.let { BigMoeCompute("cpu", NPU, it) }
        }
    }
}

/**
 * Options that change only speed and results, each with its measurement. A new one belongs here and
 * nowhere else; what the engine needs to run at all is in [BigMoeCommand].
 */
internal object BigMoeTuning {
    val ENVIRONMENT = mapOf(
        // On the phone, Qwen3.6-35B-A3B agreed 97 % with this value and 87 % without it.
        "GGML_HEXAGON_MM_SELECT" to "2",
        // On the phone, it ended the drift in wording between equal requests: six of six readings
        // were the same as the CPU's text. Tested with Qwen3.6 only.
        "GGML_HEXAGON_FA_SELECT" to "2",
    )

    /**
     * On the phone (SM8850, Qwen3.6-35B-A3B), together with 4 or 5 threads, --ubatch 2048 and a cache
     * of 7000 MiB: reading 61 -> 130 to 190 tokens/s, writing about 4 -> about 6.
     */
    private val FAST = listOf(
        "--moe-stream",
        "--overlap",
        "--predict-prefetch",
        "--dense-weights", "pinned",
    )
    /** The NPU's memory for experts serves the cache while no prompt is read. */
    private const val SHARE_SLOTS = "--prefill-slots-on-demand"

    fun arguments(launch: BigMoeLaunch): List<String> = launch.tuning.let { o ->
        listOf("-t", o.threads.toString(), "--ubatch", o.microBatch.toString(), "--cache-mb", o.cacheMib.toString()) +
            (if (o.fast) FAST else emptyList()) +
            (if (o.fast && launch.compute.prefillDevice != "cpu") listOf(SHARE_SLOTS) else emptyList())
    }
}

/** Command line and environment of the engine. Pure, so the JVM tests can read them. */
internal object BigMoeCommand {
    fun arguments(launch: BigMoeLaunch): List<String> = listOf(
        launch.executable.path,
        // Loopback only, on a port the system picks: no fixed port, so none that can be taken.
        "--host", "127.0.0.1",
        "--port", "0",
        "--port-file", launch.portFile.path,
        "--api-key-file", launch.keyFile.path,
        "--data-dir", launch.dataDir.path,
        "--models-dir", launch.modelsDir.path,
        // The engine ends itself when this app is gone, so it can never be left behind.
        "--parent-pid", launch.parentPid.toString(),
        "--chat-only",
        // The engine's planner may drop the NPU without saying so. Without the planner, the
        // device named below is used or the load fails.
        "--no-auto",
        "-c", launch.contextSize.toString(),
        // All three named in every mode: a value saved in the engine's data folder must not
        // decide, and layers without a named device land on the CPU although the engine's log
        // says "offloaded".
        "--prefill-device", launch.compute.prefillDevice,
        "--devices", launch.compute.devices,
        "--gpu-layers", launch.compute.layersOnNpu.toString(),
    ) +
        (launch.stateDir?.let { listOf("--state-dir", it.path) } ?: emptyList()) +
        (if (launch.stateDir != null && BigMoeStateName.isValid(launch.stateKeep)) listOf("--state-keep", launch.stateKeep!!) else emptyList()) +
        BigMoeTuning.arguments(launch)

    /** What the engine needs to reach the NPU at all. */
    fun library(nativeDir: File): Map<String, String> = mapOf(
        // Without it ggml asks the DSP for a kind of buffer the packaged NPU library refuses.
        "GGML_HEXAGON_DMA64" to "0",
        "ADSP_LIBRARY_PATH" to nativeDir.path,
        "GGML_HEXAGON_LIBHTP_DIR" to nativeDir.path,
        // An executable started by an app does not get the app's library search path. Without
        // the vendor folder `libcdsprpc.so` is not found, and the engine then reads on the CPU
        // with no more than a log line. The app's own folder is left out on purpose: it holds
        // GenieX's ggml, another version, and the engine needs nothing from it.
        "LD_LIBRARY_PATH" to "/system/lib64:/vendor/lib64",
    )

    fun environment(launch: BigMoeLaunch): Map<String, String> = library(launch.nativeDir) + mapOf(
        // Never 1: host buffers are a path the engine is not used or tested with. Named, so that
        // nothing the app inherited can switch them on.
        "GGML_HEXAGON_HOSTBUF" to "0",
        "GGML_HEXAGON_WAIT_LIMIT" to launch.npuWaitSeconds.toString(),
    ) + BigMoeTuning.ENVIRONMENT +
        // The third value is the total, and can only lower the engine's own. The others keep their defaults.
        (if (launch.limitMib > 0) mapOf("GGML_HEXAGON_MBUF" to ",,${launch.limitMib}") else emptyMap())
}

/**
 * One run of the engine that only measures the NPU's window. It holds several GB for a moment and the
 * driver may hang, so it has a process, a time limit and a guard of its own.
 */
internal class BigMoeWindow(
    private val spawn: (List<String>, Map<String, String>) -> Process = BigMoeEngineProcess::spawnProcess,
    private val now: () -> Long = System::currentTimeMillis,
) {
    data class Result(val code: Int, val record: String?)

    fun measure(executable: File, nativeDir: File, guard: BigMoeGuard, timeoutMs: Long = TIMEOUT_MS): Result {
        if (guard.availableMb() == null) return Result(NO_MEMORY, null)
        val process = spawn(listOf(executable.path, "--measure-npu-window"), BigMoeCommand.library(nativeDir))
        val lines = java.util.Collections.synchronizedList(ArrayList<String>())
        val reader = BigMoeEngineProcess.daemon("bigmoe-window") {
            try {
                process.inputStream.bufferedReader().forEachLine { if (it.startsWith(RECORD)) lines.add(it) }
            } catch (_: java.io.IOException) {
                // The stream of a process that is being ended.
            }
        }
        val deadline = now() + timeoutMs
        var low = 0
        var ended: Int? = null
        while (!process.waitFor(LOOK_MS, TimeUnit.MILLISECONDS)) {
            val available = guard.availableMb()
            low = if (available != null && available < guard.floorMb) low + 1 else 0
            ended = if (low >= LOOKS || (low > 0 && available!! < guard.floorMb / 2)) NO_MEMORY else if (now() >= deadline) TIME else null
            if (ended != null) {
                process.destroyForcibly()
                process.waitFor(5, TimeUnit.SECONDS)
                break
            }
        }
        reader.join(500)
        if (ended != null) return Result(ended, null)
        // Android ends a process to free memory.
        val code = process.exitValue()
        return Result(if (code == 137) NO_MEMORY else code, lines.lastOrNull())
    }

    private companion object {
        const val RECORD = "bestagon-npu-window-"
        const val NO_MEMORY = 1
        const val TIME = 2
        /** The engine's own limit is 30 seconds. */
        const val TIMEOUT_MS = 45_000L
        const val LOOK_MS = 50L
        const val LOOKS = 20
    }
}

/** A start or stop that did not work, with a code the TypeScript side classifies. */
internal class BigMoeException(val code: String, message: String) : Exception(message)

/**
 * Request-number gate for model hashing (Brief 061 B4):
 * - A cancel increments the counter so an in-flight hash sees its token is stale.
 * - A later hash captures a fresh token without wiping out an earlier cancel.
 */
internal class BigMoeHashCancelGate {
    private val generation = java.util.concurrent.atomic.AtomicLong(0L)

    fun begin(): Long = generation.get()

    fun cancel(): Long = generation.incrementAndGet()

    fun isCancelled(token: Long): Boolean = generation.get() != token
}

/** The last output of the engine, and separately every line about the NPU. */
internal class BigMoeLog(private val maxChars: Int = 4000, private val maxNotes: Int = 40) {
    private val tail = ArrayDeque<String>()
    private var tailChars = 0
    private val notes = ArrayDeque<String>()

    @Synchronized
    fun add(raw: String) {
        val line = raw.take(MAX_LINE)
        tail.addLast(line)
        tailChars += line.length + 1
        while (tailChars > maxChars && tail.size > 1) tailChars -= tail.removeFirst().length + 1
        if (NPU_WORDS.any { line.contains(it, ignoreCase = true) }) {
            notes.addLast(line)
            while (notes.size > maxNotes) notes.removeFirst()
        }
    }

    @Synchronized
    fun lines(): List<String> = tail.toList()

    /** Kept apart because the load prints far more than [maxChars] after them. */
    @Synchronized
    fun npuLines(): List<String> = notes.toList()

    private companion object {
        const val MAX_LINE = 600
        val NPU_WORDS = listOf("prefill device", "prefill-device", "prefill stays", "hexagon", "HTP0", "model buffer size", "from the NPU", "cache fit:", "NPU memory limit", "make room")
    }
}

/** How an engine process ended. `signal` is null for an ordinary exit. */
internal data class BigMoeExit(val code: Int, val signal: Int?, val requested: Boolean, val atMs: Long)

/**
 * The engine as one child process: start, state, stop, forced stop.
 *
 * Pure JVM (no Android types). Start and stop are serialized; both wait and must not run on
 * the main thread. At most one engine exists: a second start is refused, never stacked.
 */
internal class BigMoeEngineProcess(
    private val spawn: (List<String>, Map<String, String>) -> Process = ::spawnProcess,
    private val now: () -> Long = System::currentTimeMillis,
    private val pause: (Long) -> Unit = Thread::sleep,
) {
    data class Started(val port: Int, val key: String, val startMs: Long)
    data class Stopped(val wasRunning: Boolean, val gone: Boolean, val forced: Boolean, val tookMs: Long)

    private class Running(val process: Process, val log: BigMoeLog, val key: String) {
        @Volatile var stopRequested = false
        @Volatile var exit: BigMoeExit? = null
        @Volatile var port: Int? = null
        @Volatile var loaded = false
        @Volatile var shortage: BigMoeShortage? = null
    }

    private val transition = Any()
    @Volatile private var current: Running? = null

    fun isRunning(): Boolean = current?.let { it.exit == null && it.process.isAlive } == true
    fun port(): Int? = current?.port
    fun lastExit(): BigMoeExit? = current?.exit
    fun lastShortage(): BigMoeShortage? = current?.shortage

    /** The model is in memory. The large pieces are taken, so the guard may look less often. */
    fun markLoaded() {
        current?.loaded = true
    }
    fun logLines(): List<String> = clean(current) { it.log.lines() }
    fun npuLines(): List<String> = clean(current) { it.log.npuLines() }

    /** The key is a secret of this process. It never leaves in a log line. */
    private fun clean(running: Running?, read: (Running) -> List<String>): List<String> =
        running?.let { r -> read(r).map { it.replace(r.key, "[key]") } } ?: emptyList()

    fun start(launch: BigMoeLaunch, timeoutMs: Long = START_TIMEOUT_MS): Started = synchronized(transition) {
        if (isRunning()) throw BigMoeException(ERR_ALREADY_RUNNING, "An engine is still running. It must be stopped first.")
        val began = now()
        launch.dataDir.mkdirs()
        // An old port file would be read as the new engine's port.
        if (launch.portFile.exists() && !launch.portFile.delete()) {
            throw BigMoeException(ERR_START_FAILED, "The old port file could not be removed.")
        }
        launch.guard?.let { guard ->
            // Without the figure nobody would stop a mode that can freeze the phone.
            if (launch.compute.usesNpu && guard.availableMb() == null) {
                throw BigMoeException(ERR_START_FAILED, "The free memory of this phone cannot be read.")
            }
        }
        val key = newKey()
        writePrivate(launch.keyFile, key)

        val process = try {
            spawn(BigMoeCommand.arguments(launch), BigMoeCommand.environment(launch))
        } catch (e: Exception) {
            throw BigMoeException(ERR_START_FAILED, "The engine could not be started: ${e.message}")
        }
        val running = Running(process, BigMoeLog(), key)
        current = running
        launch.guard?.let { guard ->
            daemon("bigmoe-guard") { watchMemory(running, guard) }.priority = Thread.MAX_PRIORITY
        }
        val reader = daemon("bigmoe-log") { readLines(process.inputStream, running.log) }
        daemon("bigmoe-exit") {
            val code = process.waitFor()
            // The last lines say why it ended: read them before the end is announced.
            reader.join(LOG_DRAIN_MS)
            running.exit = BigMoeExit(code, signalOf(code), running.stopRequested, now())
        }

        val deadline = began + timeoutMs
        while (true) {
            val port = readPort(launch.portFile)
            if (port != null) {
                running.port = port
                return Started(port, key, now() - began)
            }
            running.exit?.let {
                running.shortage?.let { s -> throw BigMoeException(ERR_LOW_MEMORY, "Only ${s.availableMb} MB of memory were left.") }
            }
            running.exit?.let { throw startFailure(it, clean(running) { r -> r.log.lines() }) }
            if (now() >= deadline) {
                end(running)
                throw BigMoeException(ERR_START_TIMEOUT, "The engine did not answer within ${timeoutMs / 1000} seconds.")
            }
            pause(POLL_MS)
        }
        @Suppress("UNREACHABLE_CODE")
        error("unreachable")
    }

    private fun watchMemory(running: Running, guard: BigMoeGuard) {
        var low = 0
        while (running.process.isAlive) {
            val urgent = !running.loaded
            val available = guard.availableMb()
            low = if (available != null && available < guard.floorMb) low + 1 else 0
            // A load gets a second, in which the engine gives its request up and says why.
            if (available != null && (available < guard.floorMb / 2 || low >= (if (urgent) LOAD_LOOKS else STEADY_LOOKS))) {
                running.shortage = BigMoeShortage(available, guard.floorMb)
                running.process.destroyForcibly()
                return
            }
            pause(if (urgent) LOAD_LOOK_MS else LOOK_MS)
        }
    }

    /** Asks the engine to end, then forces it. `gone` is only true for a process that has ended. */
    fun stop(): Stopped = synchronized(transition) {
        val began = now()
        val running = current
        if (running == null || !running.process.isAlive) {
            return Stopped(wasRunning = false, gone = true, forced = false, tookMs = 0)
        }
        val forced = end(running)
        Stopped(wasRunning = true, gone = !running.process.isAlive, forced = forced, tookMs = now() - began)
    }

    /** For the app's own teardown: no waiting. `--parent-pid` ends the engine in any case. */
    fun abandon() {
        current?.let {
            it.stopRequested = true
            it.process.destroy()
        }
    }

    private fun end(running: Running): Boolean {
        running.stopRequested = true
        running.process.destroy()
        if (running.process.waitFor(STOP_WAIT_MS, TimeUnit.MILLISECONDS)) return false
        running.process.destroyForcibly()
        running.process.waitFor(STOP_WAIT_MS, TimeUnit.MILLISECONDS)
        return true
    }

    companion object {
        const val ERR_ALREADY_RUNNING = "BIGMOE_ALREADY_RUNNING"
        const val ERR_START_FAILED = "BIGMOE_START_FAILED"
        const val ERR_START_TIMEOUT = "BIGMOE_START_TIMEOUT"
        const val ERR_PORT_IN_USE = "BIGMOE_PORT_IN_USE"
        const val ERR_LOW_MEMORY = "BIGMOE_LOW_MEMORY"
        const val START_TIMEOUT_MS = 30_000L
        const val STOP_WAIT_MS = 3_000L
        private const val POLL_MS = 50L
        private const val LOG_DRAIN_MS = 500L
        private const val LOAD_LOOK_MS = 50L
        private const val LOAD_LOOKS = 20
        private const val LOOK_MS = 500L
        private const val STEADY_LOOKS = 3

        fun spawnProcess(command: List<String>, environment: Map<String, String>): Process =
            ProcessBuilder(command).redirectErrorStream(true).apply { environment().putAll(environment) }.start()

        fun daemon(name: String, body: () -> Unit): Thread =
            Thread(body, name).apply { isDaemon = true; start() }

        private fun readLines(stream: InputStream, log: BigMoeLog) {
            try {
                stream.bufferedReader().forEachLine(log::add)
            } catch (_: java.io.IOException) {
                // The stream of a process that is being stopped ends this way.
            }
        }

        /** Digits and a line end; anything else is a file that is not finished yet. */
        fun readPort(file: File): Int? {
            val text = try { file.readText() } catch (_: java.io.IOException) { return null }
            if (!text.endsWith("\n")) return null
            return text.trim().toIntOrNull()?.takeIf { it in 1..65535 }
        }

        /** Android reports a process ended by signal N as exit code 128 + N. */
        fun signalOf(code: Int): Int? = if (code in 129..159) code - 128 else null

        fun startFailure(exit: BigMoeExit, log: List<String>): BigMoeException {
            val last = log.takeLast(3).joinToString(" ").trim()
            if (log.any { it.contains("cannot listen on") }) {
                return BigMoeException(ERR_PORT_IN_USE, "The engine found no free port. $last".trim())
            }
            val how = exit.signal?.let { "was ended by signal $it" } ?: "ended with code ${exit.code}"
            return BigMoeException(ERR_START_FAILED, "The engine $how while starting. $last".trim())
        }

        private fun newKey(): String {
            val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
            return bytes.joinToString("") { "%02x".format(it) }
        }

        /** Only this app may read the file, and that is so before the key is in it. */
        fun writePrivate(file: File, text: String) {
            file.parentFile?.mkdirs()
            if (file.exists() && !file.delete()) throw BigMoeException(ERR_START_FAILED, "The old key file could not be removed.")
            if (!file.createNewFile()) throw BigMoeException(ERR_START_FAILED, "The key file could not be created.")
            file.setReadable(false, false)
            file.setWritable(false, false)
            file.setReadable(true, true)
            file.setWritable(true, true)
            file.writeText(text)
        }
    }
}
