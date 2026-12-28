package com.postcog.lodnarb

import java.io.File
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

/** What one start of the Vulkan engine (llama.cpp's own server) is asked for. */
internal data class VulkanLaunch(
    val executable: File,
    val model: File,
    val keyFile: File,
    val parentPid: Int,
    val device: String,
    val contextSize: Int,
    val gpuLayers: Int,
    val threads: Int,
    val chatTemplate: String?,
)

/** Command line and environment. Pure, so the JVM tests can read them. */
internal object VulkanCommand {
    fun arguments(launch: VulkanLaunch): List<String> = listOf(
        launch.executable.path,
        "--model", launch.model.path,
        // Loopback only, on a port the system picks; the log names it.
        "--host", "127.0.0.1",
        "--port", "0",
        "--api-key-file", launch.keyFile.path,
        "--offline",
        "--device", launch.device,
        "--n-gpu-layers", launch.gpuLayers.toString(),
        "--ctx-size", launch.contextSize.toString(),
        "--threads", launch.threads.toString(),
        // The layers and the context are the user's choice. The engine must not change them to fit.
        "--fit", "off",
        "--parallel", "1",
        // By default it keeps up to 8 GB of earlier prompts in memory.
        "--cache-ram", "0",
        "--ctx-checkpoints", "4",
        "--no-slots",
        "--log-colors", "off",
        // The lines that say where the weights are come only from this level on.
        "--log-verbosity", "4",
    ) + (launch.chatTemplate?.let { listOf("--chat-template", it) } ?: emptyList())

    /** The engine ends itself when this app is gone (native/vulkan-engine/main.cpp). */
    fun environment(parentPid: Int): Map<String, String> = mapOf("LODNARB_PARENT_PID" to parentPid.toString())
}

internal class VulkanException(val code: String, message: String) : Exception(message)

internal data class VulkanExit(val code: Int, val signal: Int?, val requested: Boolean)

/**
 * The engine as one child process. Pure JVM. Start and stop are serialized and wait, so neither may
 * run on the main thread. A second start is refused, never stacked.
 */
internal class VulkanEngineProcess(
    private val spawn: (List<String>, Map<String, String>) -> Process = ::spawnProcess,
) {
    data class Stopped(val gone: Boolean, val forced: Boolean)

    private class Running(val process: Process, val key: String) {
        private val tail = ArrayDeque<String>()
        private val buffers = ArrayDeque<String>()
        @Volatile var port: Int? = null
        @Volatile var exit: VulkanExit? = null
        @Volatile var stopRequested = false

        /** The key is a secret of this process. It never leaves in a log line. */
        @Synchronized
        fun add(raw: String) {
            val line = raw.take(MAX_LINE).replace(key, "[key]")
            tail.addLast(line)
            while (tail.size > MAX_LINES) tail.removeFirst()
            if (line.contains("buffer size")) {
                buffers.addLast(line)
                while (buffers.size > MAX_LINES) buffers.removeFirst()
            }
            if (port == null) port = portIn(line)
        }

        @Synchronized fun tail(): List<String> = tail.toList()
        @Synchronized fun buffers(): List<String> = buffers.toList()
    }

    private val transition = Any()
    @Volatile private var current: Running? = null

    /** False only once [lastExit] is known, so that an ended engine always has its reason with it. */
    fun isRunning(): Boolean = current?.let { it.exit == null } == true
    fun port(): Int? = current?.port
    fun lastExit(): VulkanExit? = current?.exit
    fun logLines(): List<String> = current?.tail() ?: emptyList()
    fun bufferLines(): List<String> = current?.buffers() ?: emptyList()

    /**
     * Starts the process and returns its key. The engine reads the model first and names its port after
     * that ([port]), however long it takes; the caller waits for as long as the process lives.
     */
    fun start(launch: VulkanLaunch): String = synchronized(transition) {
        if (current?.process?.isAlive == true) throw VulkanException(ERR_START, "The graphics engine is still running. It must be stopped first.")
        val key = ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        KeyFile.writePrivate(launch.keyFile, key)
        val process = try {
            spawn(VulkanCommand.arguments(launch), VulkanCommand.environment(launch.parentPid))
        } catch (e: Exception) {
            throw VulkanException(ERR_START, "The graphics engine could not be started: ${e.message}")
        }
        val running = Running(process, key)
        current = running
        val reader = daemon("vulkan-log") { readLines(process, running::add) }
        daemon("vulkan-exit") {
            val code = process.waitFor()
            // The last lines say why it ended: read them before the end is announced.
            reader.join(LOG_DRAIN_MS)
            running.exit = VulkanExit(code, signalOf(code), running.stopRequested)
        }
        key
    }

    /** `gone` is only true for a process that has ended. */
    fun stop(): Stopped = synchronized(transition) {
        val running = current
        if (running == null || !running.process.isAlive) return Stopped(gone = true, forced = false)
        val forced = end(running)
        Stopped(gone = !running.process.isAlive, forced = forced)
    }

    /** For the app's own teardown: no waiting. */
    fun abandon() {
        current?.let {
            it.stopRequested = true
            it.process.destroy()
        }
    }

    /** What the engine finds on this phone. A process of its own, so a driver fault cannot end the app. */
    fun devices(executable: File, parentPid: Int): List<String> {
        val process = spawn(listOf(executable.path, "--list-devices"), VulkanCommand.environment(parentPid))
        val lines = java.util.Collections.synchronizedList(mutableListOf<String>())
        val reader = daemon("vulkan-devices") { readLines(process, lines::add) }
        if (!process.waitFor(DEVICES_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            process.destroyForcibly()
            return emptyList()
        }
        reader.join(LOG_DRAIN_MS)
        return synchronized(lines) { lines.toList() }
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
        const val ERR_START = "VULKAN_START_FAILED"
        private const val DEVICES_TIMEOUT_MS = 15_000L
        private const val STOP_WAIT_MS = 3_000L
        private const val LOG_DRAIN_MS = 500L
        private const val MAX_LINE = 600
        private const val MAX_LINES = 60
        private val LISTENING = Regex("""listening on http://127\.0\.0\.1:(\d+)""")

        fun portIn(line: String): Int? = LISTENING.find(line)?.groupValues?.get(1)?.toIntOrNull()?.takeIf { it in 1..65535 }

        /** Android reports a process ended by signal N as exit code 128 + N. */
        fun signalOf(code: Int): Int? = if (code in 129..159) code - 128 else null

        private fun spawnProcess(command: List<String>, environment: Map<String, String>): Process =
            ProcessBuilder(command).redirectErrorStream(true).apply { environment().putAll(environment) }.start()

        private fun daemon(name: String, body: () -> Unit): Thread =
            Thread(body, name).apply { isDaemon = true; start() }

        private fun readLines(process: Process, take: (String) -> Unit) {
            try {
                process.inputStream.bufferedReader().forEachLine { take(it) }
            } catch (_: java.io.IOException) {
                // The stream of a process that is being stopped ends this way.
            }
        }
    }

    private object KeyFile {
        /** Only this app may read the file, and that is so before the key is in it. */
        fun writePrivate(file: File, text: String) {
            file.parentFile?.mkdirs()
            if (file.exists() && !file.delete()) throw VulkanException(ERR_START, "The old key file could not be removed.")
            if (!file.createNewFile()) throw VulkanException(ERR_START, "The key file could not be created.")
            file.setReadable(false, false)
            file.setWritable(false, false)
            file.setReadable(true, true)
            file.setWritable(true, true)
            file.writeText(text)
        }
    }
}
