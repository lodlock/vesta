package com.postcog.lodnarb

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.PowerManager
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The BigMoE engine for JavaScript: start and stop its process, say how it is doing.
 *
 * Only in a build made with LODNARB_ENABLE_BIGMOE (plugins/with-bigmoe-engine.js). Everything
 * else (loading a model, chat, cancel) is HTTP to 127.0.0.1 and lives in TypeScript.
 */
class LodnarbBigMoeModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    private val engine = BigMoeEngineProcess()

    /** Start and stop wait for a process, so they never run on a React Native thread. */
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "bigmoe-engine") }

    /** Large model SHA-256 reads run on their own thread so stop()/start() are never blocked. */
    private val hashWorker = Executors.newSingleThreadExecutor { Thread(it, "bigmoe-hash") }

    /** JavaScript timers stand still while the app is in the background. These do not. */
    private val timer = Executors.newSingleThreadScheduledExecutor { Thread(it, "bigmoe-timer") }

    private var wakeLock: PowerManager.WakeLock? = null
    @Volatile private var cachedIdentity: Pair<String?, String?>? = null
    private data class HashCacheEntry(val size: Long, val mtime: Long, val sha256: String)
    private val fileHashCache = HashMap<String, HashCacheEntry>()
    @Volatile private var hashCacheLoaded = false
    private val hashCancelGate = BigMoeHashCancelGate()
    @Volatile private var listenerCount = 0

    @ReactMethod
    fun addListener(eventName: String) {
        listenerCount++
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        listenerCount = (listenerCount - count).coerceAtLeast(0)
    }

    override fun getName(): String = "LodnarbBigMoe"

    private val nativeDir get() = File(reactApplicationContext.applicationInfo.nativeLibraryDir)
    private val modelsDir get() = File(reactApplicationContext.filesDir, "models")

    /** What this device and this build offer. Nothing is started. */
    @ReactMethod
    fun probe(promise: Promise) {
        val soc = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) Build.SOC_MODEL else null
        promise.resolve(Arguments.createMap().apply {
            putBoolean("engineFile", File(nativeDir, SERVER_LIBRARY).canExecute())
            putBoolean("npuFile", File(nativeDir, NPU_LIBRARY).isFile)
            putBoolean("cpuSupported", cpuSupported())
            putBoolean("supportsSuspend", BigMoeCapabilities.SUPPORTS_SUSPEND)
            putString("soc", soc)
            putArray("coreKhz", Arguments.createArray().apply { coreKhz().forEach(::pushDouble) })
        })
    }

    @ReactMethod
    fun start(options: ReadableMap, promise: Promise) {
        worker.execute {
            try {
                val paths = options.getArray("modelPaths")
                if (paths == null || paths.size() == 0) throw BigMoeException(ERR_MODEL, "No model file was named.")
                // Every part is checked: the engine opens the others by the first one's name.
                for (i in 0 until paths.size()) {
                    val verdict = GgufModelPathGuard(modelsDir).check(paths.getString(i) ?: "")
                    if (verdict is GgufModelPathGuard.Verdict.Refused) throw BigMoeException(ERR_MODEL, verdict.reason)
                }
                val compute = BigMoeCompute.parse(options.getString("compute") ?: "")
                    ?: throw BigMoeException(BigMoeEngineProcess.ERR_START_FAILED, "Unknown compute choice.")
                val home = File(reactApplicationContext.noBackupFilesDir, "bigmoe")
                val requestedKeep = if (options.hasKey("stateKeep") && !options.isNull("stateKeep")) options.getString("stateKeep") else null
                if (BigMoeCapabilities.SUPPORTS_SUSPEND && requestedKeep != null && !BigMoeStateName.isValid(requestedKeep)) {
                    throw BigMoeException(BigMoeEngineProcess.ERR_START_FAILED, "Invalid checkpoint name.")
                }
                val resolvedState = BigMoeStateSupport.resolve(
                    supportsSuspend = BigMoeCapabilities.SUPPORTS_SUSPEND,
                    homeDir = home,
                    requestedKeep = requestedKeep,
                )
                val stateDir = resolvedState.stateDir?.let { ensurePrivateDir(it) }
                val started = engine.start(
                    BigMoeLaunch(
                        executable = File(nativeDir, SERVER_LIBRARY),
                        nativeDir = nativeDir,
                        dataDir = File(home, "data"),
                        modelsDir = modelsDir,
                        portFile = File(home, "port"),
                        keyFile = File(home, "key"),
                        parentPid = android.os.Process.myPid(),
                        contextSize = options.getInt("contextSize"),
                        compute = compute,
                        tuning = options.getMap("tuning")!!.let {
                            BigMoeOptions(
                                fast = it.getBoolean("fast"),
                                threads = it.getInt("threads"),
                                cacheMib = it.getInt("cacheMib"),
                                microBatch = it.getInt("microBatch"),
                            )
                        },
                        npuWaitSeconds = options.getInt("npuWaitSeconds"),
                        limitMib = options.getInt("limitMib"),
                        stateDir = stateDir,
                        stateKeep = resolvedState.stateKeep,
                        guard = BigMoeGuard({ BigMoeGuard.read(MEMINFO, "MemAvailable") }, floorMb(compute)),
                    ),
                )
                promise.resolve(Arguments.createMap().apply {
                    putInt("port", started.port)
                    putString("key", started.key)
                    putDouble("startMs", started.startMs.toDouble())
                })
            } catch (e: BigMoeException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject(BigMoeEngineProcess.ERR_START_FAILED, e.message, e)
            }
        }
    }

    /** Only with no engine running, and none can start before it is over. */
    @ReactMethod
    fun measureWindow(promise: Promise) {
        worker.execute {
            try {
                if (engine.isRunning()) throw BigMoeException(BigMoeEngineProcess.ERR_ALREADY_RUNNING, "An engine is still running.")
                val critical = BigMoeGuard.criticalMb(BigMoeGuard.read(MEMINFO, "MemTotal") ?: 0)
                val result = BigMoeWindow().measure(File(nativeDir, SERVER_LIBRARY), nativeDir,
                    BigMoeGuard({ BigMoeGuard.read(MEMINFO, "MemAvailable") }, critical))
                promise.resolve(Arguments.createMap().apply {
                    putInt("code", result.code)
                    putString("record", result.record)
                })
            } catch (e: BigMoeException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject(BigMoeEngineProcess.ERR_START_FAILED, e.message, e)
            }
        }
    }

    @ReactMethod
    fun stop(promise: Promise) {
        worker.execute {
            try {
                val stopped = engine.stop()
                holdWakeLock(false)
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("wasRunning", stopped.wasRunning)
                    putBoolean("gone", stopped.gone)
                    putBoolean("forced", stopped.forced)
                    putDouble("tookMs", stopped.tookMs.toDouble())
                })
            } catch (e: Throwable) {
                promise.reject("BIGMOE_STOP_FAILED", e.message, e)
            }
        }
    }

    @ReactMethod
    fun status(promise: Promise) {
        val exit = engine.lastExit()
        promise.resolve(Arguments.createMap().apply {
            putBoolean("running", engine.isRunning())
            if (exit != null) {
                putMap("exit", Arguments.createMap().apply {
                    putInt("code", exit.code)
                    if (exit.signal != null) putInt("signal", exit.signal) else putNull("signal")
                    putBoolean("requested", exit.requested)
                    putDouble("atMs", exit.atMs.toDouble())
                    val shortage = engine.lastShortage()
                    if (shortage == null) putNull("shortage") else putMap("shortage", Arguments.createMap().apply {
                        putDouble("availableMb", shortage.availableMb.toDouble())
                        putDouble("floorMb", shortage.floorMb.toDouble())
                    })
                })
            } else {
                putNull("exit")
            }
            putArray("log", strings(engine.logLines()))
            putArray("npuLog", strings(engine.npuLines()))
        })
    }

    @ReactMethod
    fun markLoaded(promise: Promise) {
        engine.markLoaded()
        promise.resolve(null)
    }

    /** Without the NPU everything can be swapped out, and Android's own limit is enough where it is lower. */
    private fun floorMb(compute: BigMoeCompute): Long {
        val critical = BigMoeGuard.criticalMb(BigMoeGuard.read(MEMINFO, "MemTotal") ?: 0)
        return if (compute.usesNpu) critical else minOf(critical, lowMemoryMb())
    }

    private fun lowMemoryMb(): Long {
        val memory = ActivityManager.MemoryInfo()
        (reactApplicationContext.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).getMemoryInfo(memory)
        return memory.threshold / (1024 * 1024)
    }

    /** Keeps the CPU awake while an answer is written with the screen off. */
    @ReactMethod
    fun setBusy(busy: Boolean, promise: Promise) {
        holdWakeLock(busy)
        promise.resolve(null)
    }

    /** Real SHA-256 hashes of the packaged server executable and NPU library, cached per process. */
    @ReactMethod
    fun serverIdentity(promise: Promise) {
        worker.execute {
            try {
                val id = cachedIdentity ?: Pair(
                    sha256IfExists(File(nativeDir, SERVER_LIBRARY)),
                    sha256IfExists(File(nativeDir, NPU_LIBRARY)),
                ).also { cachedIdentity = it }
                promise.resolve(Arguments.createMap().apply {
                    if (id.first != null) putString("serverSha256", id.first) else putNull("serverSha256")
                    if (id.second != null) putString("dspLibSha256", id.second) else putNull("dspLibSha256")
                })
            } catch (e: Throwable) {
                promise.reject("BIGMOE_HASH_FAILED", e.message, e)
            }
        }
    }

    /** Returns size and last-modified time for each model part inside the app's models folder. */
    @ReactMethod
    fun statFiles(paths: ReadableArray, promise: Promise) {
        worker.execute {
            try {
                val out = Arguments.createArray()
                for (i in 0 until paths.size()) {
                    val path = paths.getString(i) ?: throw BigMoeException(ERR_MODEL, "Empty model path.")
                    val verdict = GgufModelPathGuard(modelsDir).check(path)
                    if (verdict is GgufModelPathGuard.Verdict.Refused) {
                        throw BigMoeException(ERR_MODEL, verdict.reason)
                    }
                    val file = File(path)
                    if (!file.isFile) throw BigMoeException(ERR_MODEL, "Model file not found.")
                    out.pushMap(Arguments.createMap().apply {
                        putString("path", path)
                        putDouble("sizeBytes", file.length().toDouble())
                        putDouble("mtimeMs", file.lastModified().toDouble())
                    })
                }
                promise.resolve(out)
            } catch (e: BigMoeException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("BIGMOE_STAT_FAILED", e.message, e)
            }
        }
    }

    @ReactMethod
    fun cancelHash(promise: Promise) {
        hashCancelGate.cancel()
        promise.resolve(null)
    }

    /** Real SHA-256 of a model file inside the app's models folder, persisted on disk by (path, size, mtime). */
    @ReactMethod
    fun hashFile(path: String, promise: Promise) {
        val hashToken = hashCancelGate.begin()
        hashWorker.execute {
            try {
                if (hashCancelGate.isCancelled(hashToken)) throw HashCancelledException()
                val verdict = GgufModelPathGuard(modelsDir).check(path)
                if (verdict is GgufModelPathGuard.Verdict.Refused) {
                    throw BigMoeException(ERR_MODEL, verdict.reason)
                }
                val file = File(path)
                if (!file.isFile) throw BigMoeException(ERR_MODEL, "Model file not found.")
                val size = file.length()
                val mtime = file.lastModified()
                loadHashCacheIfNeeded()
                val cached = synchronized(fileHashCache) { fileHashCache[path] }
                val digest = if (cached != null && cached.size == size && cached.mtime == mtime) {
                    cached.sha256
                } else {
                    sha256File(file, emitProgress = true, totalBytes = size, hashToken = hashToken).also { hash ->
                        synchronized(fileHashCache) {
                            fileHashCache[path] = HashCacheEntry(size, mtime, hash)
                            persistHashCache()
                        }
                    }
                }
                if (hashCancelGate.isCancelled(hashToken)) throw HashCancelledException()
                promise.resolve(digest)
            } catch (e: HashCancelledException) {
                promise.reject("BIGMOE_HASH_CANCELLED", "Model hash cancelled.", e)
            } catch (e: BigMoeException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("BIGMOE_HASH_FAILED", e.message, e)
            }
        }
    }

    private class HashCancelledException : RuntimeException()

    private fun hashCacheFile(): File {
        val home = ensurePrivateDir(File(reactApplicationContext.noBackupFilesDir, "bigmoe"))
        return File(home, "model-hashes.json")
    }

    private fun loadHashCacheIfNeeded() {
        if (hashCacheLoaded) return
        synchronized(fileHashCache) {
            if (hashCacheLoaded) return
            hashCacheLoaded = true
            try {
                val f = hashCacheFile()
                if (!f.isFile) return
                val obj = JSONObject(f.readText())
                val keys = obj.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    val entry = obj.optJSONObject(key) ?: continue
                    val size = entry.optLong("size", -1L)
                    val mtime = entry.optLong("mtime", -1L)
                    val sha = entry.optString("sha256", "")
                    if (size >= 0L && mtime >= 0L && sha.length == 64) {
                        fileHashCache[key] = HashCacheEntry(size, mtime, sha)
                    }
                }
            } catch (_: Throwable) {
                // Corrupt cache is ignored and recomputed on demand.
            }
        }
    }

    private fun persistHashCache() {
        try {
            val obj = JSONObject()
            for ((k, v) in fileHashCache) {
                obj.put(k, JSONObject().apply {
                    put("size", v.size)
                    put("mtime", v.mtime)
                    put("sha256", v.sha256)
                })
            }
            hashCacheFile().writeText(obj.toString())
        } catch (_: Throwable) {
            // Best-effort persistence.
        }
    }

    private fun emitHashProgress(path: String, done: Long, total: Long) {
        if (listenerCount <= 0 || !reactApplicationContext.hasActiveReactInstance()) return
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(EVENT_HASH_PROGRESS, Arguments.createMap().apply {
                putString("path", path)
                putDouble("bytesDone", done.toDouble())
                putDouble("bytesTotal", total.toDouble())
            })
    }

    private fun ensurePrivateDir(dir: File): File {
        dir.mkdirs()
        dir.setReadable(false, false)
        dir.setWritable(false, false)
        dir.setExecutable(false, false)
        dir.setReadable(true, true)
        dir.setWritable(true, true)
        dir.setExecutable(true, true)
        return dir
    }

    private fun sha256IfExists(file: File): String? =
        if (file.isFile) sha256File(file, emitProgress = false, totalBytes = file.length(), hashToken = null) else null

    private fun sha256File(file: File, emitProgress: Boolean, totalBytes: Long, hashToken: Long?): String {
        val md = MessageDigest.getInstance("SHA-256")
        var done = 0L
        var lastEmitMs = 0L
        file.inputStream().use { input ->
            val buf = ByteArray(1 shl 20)
            while (true) {
                if (emitProgress && hashToken != null && hashCancelGate.isCancelled(hashToken)) {
                    throw HashCancelledException()
                }
                val n = input.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
                done += n
                if (emitProgress) {
                    val now = System.currentTimeMillis()
                    if (now - lastEmitMs >= 250L || done >= totalBytes) {
                        lastEmitMs = now
                        emitHashProgress(file.path, done, totalBytes)
                    }
                }
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    @ReactMethod
    fun delay(ms: Double, promise: Promise) {
        timer.schedule({ promise.resolve(null) }, ms.toLong().coerceIn(0, 60_000), TimeUnit.MILLISECONDS)
    }

    override fun invalidate() {
        engine.abandon()
        holdWakeLock(false)
        hashCancelGate.cancel()
        hashWorker.shutdownNow()
        worker.shutdown()
        timer.shutdown()
        super.invalidate()
    }

    @Synchronized
    private fun holdWakeLock(hold: Boolean) {
        if (!hold) {
            wakeLock?.takeIf { it.isHeld }?.release()
            return
        }
        val lock = wakeLock ?: (reactApplicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lodnarb:bigmoe")
            .apply { setReferenceCounted(false) }
            .also { wakeLock = it }
        // Bounded: a lost release must not drain the battery for good.
        lock.acquire(WAKE_LOCK_LIMIT_MS)
    }

    private fun strings(lines: List<String>): WritableArray =
        Arguments.createArray().apply { lines.forEach(::pushString) }

    /** The highest clock of every core, 0 where Android does not say. Offline cores count as well. */
    private fun coreKhz(): List<Double> {
        val cores = File("/sys/devices/system/cpu").list { _, name -> name.matches(Regex("cpu\\d+")) }.orEmpty()
        return cores.map { core ->
            try {
                File("/sys/devices/system/cpu/$core/cpufreq/cpuinfo_max_freq").readText().trim().toDoubleOrNull() ?: 0.0
            } catch (_: java.io.IOException) {
                0.0
            }
        }
    }

    /** The CPU part is built for one level. On an older CPU it would end with an illegal instruction. */
    private fun cpuSupported(): Boolean = try {
        val features = File("/proc/cpuinfo").readLines()
            .firstOrNull { it.startsWith("Features") }?.substringAfter(':')?.trim()?.split(' ')?.toSet().orEmpty()
        features.containsAll(CPU_FEATURES)
    } catch (_: java.io.IOException) {
        false
    }

    private companion object {
        const val SERVER_LIBRARY = "libbestagon-bigmoe-server.so"
        const val NPU_LIBRARY = "libbestagon-bigmoe-htp-v81.so"
        const val EVENT_HASH_PROGRESS = "LodnarbBigMoeHashProgress"
        val MEMINFO = File("/proc/meminfo")
        const val ERR_MODEL = "BIGMOE_MODEL_REFUSED"
        const val WAKE_LOCK_LIMIT_MS = 60L * 60 * 1000
        val CPU_FEATURES = listOf("asimddp", "i8mm", "asimdhp")
    }
}
