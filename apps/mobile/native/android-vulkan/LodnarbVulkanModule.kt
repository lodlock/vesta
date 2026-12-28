package com.postcog.lodnarb

import android.content.Context
import android.os.PowerManager
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * llama.cpp's server with Vulkan, for graphics chips that llama.rn has no code for.
 *
 * Only in a build made with LODNARB_ENABLE_VULKAN (plugins/with-vulkan-engine.js). This starts and
 * stops the process; everything else is HTTP to 127.0.0.1 and lives in lib/vulkan.
 */
class LodnarbVulkanModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    private val engine = VulkanEngineProcess()

    /** Start and stop wait for a process, so they never run on a React Native thread. */
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "vulkan-engine") }

    /** JavaScript timers stand still while the app is in the background. These do not. */
    private val timer = Executors.newSingleThreadScheduledExecutor { Thread(it, "vulkan-timer") }

    private var wakeLock: PowerManager.WakeLock? = null

    override fun getName(): String = "LodnarbVulkan"

    private val executable get() = File(reactApplicationContext.applicationInfo.nativeLibraryDir, SERVER_LIBRARY)

    /** What the engine lists on this phone. It runs for a moment and ends. */
    @ReactMethod
    fun devices(promise: Promise) = work(promise) {
        val file = executable.canExecute()
        val cpu = cpuSupported()
        Arguments.createMap().apply {
            putBoolean("engineFile", file)
            putBoolean("cpuSupported", cpu)
            putArray("lines", strings(if (file && cpu) engine.devices(executable, android.os.Process.myPid()) else emptyList()))
        }
    }

    @ReactMethod
    fun start(options: ReadableMap, promise: Promise) = work(promise) {
        val path = options.getString("modelPath") ?: ""
        val verdict = GgufModelPathGuard(File(reactApplicationContext.filesDir, "models")).check(path)
        if (verdict is GgufModelPathGuard.Verdict.Refused) throw VulkanException(ERR_MODEL, verdict.reason)
        val key = engine.start(
            VulkanLaunch(
                executable = executable,
                model = File(path),
                keyFile = File(reactApplicationContext.noBackupFilesDir, "vulkan/key"),
                parentPid = android.os.Process.myPid(),
                device = options.getString("device")!!,
                contextSize = options.getInt("contextSize"),
                gpuLayers = options.getInt("gpuLayers"),
                threads = options.getInt("threads"),
                chatTemplate = if (options.hasKey("chatTemplate")) options.getString("chatTemplate") else null,
            ),
        )
        Arguments.createMap().apply { putString("key", key) }
    }

    @ReactMethod
    fun stop(promise: Promise) = work(promise) {
        val stopped = engine.stop()
        holdWakeLock(false)
        Arguments.createMap().apply {
            putBoolean("gone", stopped.gone)
            putBoolean("forced", stopped.forced)
        }
    }

    @ReactMethod
    fun status(promise: Promise) {
        val exit = engine.lastExit()
        promise.resolve(Arguments.createMap().apply {
            putBoolean("running", engine.isRunning())
            engine.port()?.let { putInt("port", it) } ?: putNull("port")
            if (exit == null) putNull("exit") else putMap("exit", Arguments.createMap().apply {
                putInt("code", exit.code)
                if (exit.signal != null) putInt("signal", exit.signal) else putNull("signal")
                putBoolean("requested", exit.requested)
            })
            putArray("log", strings(engine.logLines()))
            putArray("buffers", strings(engine.bufferLines()))
        })
    }

    /** Keeps the CPU awake while an answer is written with the screen off. */
    @ReactMethod
    fun setBusy(busy: Boolean, promise: Promise) {
        holdWakeLock(busy)
        promise.resolve(null)
    }

    @ReactMethod
    fun delay(ms: Double, promise: Promise) {
        timer.schedule({ promise.resolve(null) }, ms.toLong().coerceIn(0, 60_000), TimeUnit.MILLISECONDS)
    }

    override fun invalidate() {
        engine.abandon()
        holdWakeLock(false)
        worker.shutdown()
        timer.shutdown()
        super.invalidate()
    }

    private fun work(promise: Promise, body: () -> Any?) {
        worker.execute {
            try {
                promise.resolve(body())
            } catch (e: VulkanException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject(VulkanEngineProcess.ERR_START, e.message, e)
            }
        }
    }

    @Synchronized
    private fun holdWakeLock(hold: Boolean) {
        if (!hold) {
            wakeLock?.takeIf { it.isHeld }?.release()
            return
        }
        val lock = wakeLock ?: (reactApplicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lodnarb:vulkan")
            .apply { setReferenceCounted(false) }
            .also { wakeLock = it }
        // Bounded: a lost release must not drain the battery for good.
        lock.acquire(WAKE_LOCK_LIMIT_MS)
    }

    private fun strings(lines: List<String>): WritableArray =
        Arguments.createArray().apply { lines.forEach(::pushString) }

    /** The CPU part is built for ARMv8.2 with dotprod. An older CPU would end it with an illegal instruction. */
    private fun cpuSupported(): Boolean = try {
        File("/proc/cpuinfo").readLines().firstOrNull { it.startsWith("Features") }
            ?.substringAfter(':')?.trim()?.split(' ')?.containsAll(listOf("asimddp", "atomics")) == true
    } catch (_: java.io.IOException) {
        false
    }

    private companion object {
        const val SERVER_LIBRARY = "libllama-vulkan-server.so"
        const val ERR_MODEL = "VULKAN_MODEL_REFUSED"
        const val WAKE_LOCK_LIMIT_MS = 60L * 60 * 1000
    }
}
