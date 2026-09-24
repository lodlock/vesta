package com.cosmico.vesta

import android.app.Service
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Process
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ThreadFactory
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * The service that hosts Needle, declared `android:process=":router"`.
 *
 * Why a separate process at all: Needle has needle_load and needle_init but no
 * unload, free or destroy. Weights bind to the process and stay bound for its
 * lifetime. Hosting them in Vesta's main process would mean a router model that
 * can never be released while the app lives — alongside a multi-GB chat model
 * that very much needs the RAM. Killing a process is the only unload primitive
 * the runtime leaves available, so the runtime gets a process of its own.
 *
 * This is not speculative: cactus-needle's own Python package reaches for the
 * same answer, running tuned weights in a subprocess (needle/_worker.py) because
 * the engine "cannot unload weights".
 *
 * NOTHING in this file may be reached from the Vesta main process. The moment
 * NeedleNative is touched there, System.loadLibrary runs in the wrong process
 * and the whole design is void.
 */
class VestaRouterService : Service() {

    // ---- result codes, mirrored in lib/router-spike/errors.ts ------------------

    private companion object {
        const val TAG = "VestaRouter"

        const val OK = "OK"
        const val ERR_NATIVE_LIBRARY = "ERR_NATIVE_LIBRARY"
        const val ERR_MODEL_MISSING = "ERR_MODEL_MISSING"
        const val ERR_MODEL_LOAD = "ERR_MODEL_LOAD"
        const val ERR_INIT = "ERR_INIT"
        const val ERR_NOT_LOADED = "ERR_NOT_LOADED"
        const val ERR_NOT_INITIALIZED = "ERR_NOT_INITIALIZED"
        const val ERR_COMPLETE = "ERR_COMPLETE"
        const val ERR_CONCURRENT = "ERR_CONCURRENT"

        /**
         * An engine this process does not host, or a call for an engine other
         * than the loaded one.
         *
         * Its own code rather than a flavour of ERR_MODEL_LOAD, because the
         * recovery is completely different: nothing is wrong with the file, the
         * device or the runtime. The caller asked for something this build does
         * not have, and the fix is a different build or a different selection.
         */
        const val ERR_ENGINE_UNSUPPORTED = "ERR_ENGINE_UNSUPPORTED"
        const val ERR_RESET = "ERR_RESET"
        const val ERR_BRIDGE = "ERR_BRIDGE"
    }

    // ---- state ----------------------------------------------------------------
    //
    // Only ever written from the single worker thread below, or read for a
    // status() snapshot. Volatile rather than synchronized: a status read that
    // races one field behind a just-finished request is harmless, whereas a lock
    // shared with the native call would let a status poll block behind a
    // multi-second completion.

    @Volatile private var modelLoaded = false
    /**
     * The engine the loaded weights belong to, or null when nothing is loaded.
     *
     * Recorded rather than inferred. It is what lets `complete` refuse a call for
     * an engine other than the one that is actually resident — the failure this
     * would otherwise have is a request answered by the wrong engine and reported
     * under the right one's name.
     */
    @Volatile private var loadedEngine: String? = null
    @Volatile private var modelPath: String? = null
    @Volatile private var initialized = false
    @Volatile private var prefixTokens = -1
    @Volatile private var lastError: String? = null
    @Volatile private var lastLatencyMs: Long = -1
    @Volatile private var lastQueuedMs: Long = -1

    private val requestCount = AtomicLong(0)

    /**
     * True while a native call is actually executing.
     *
     * The queue depth on its own cannot distinguish "the second request waited
     * because the first was running" from "the second request waited because
     * the thread was descheduled". This flag plus the measured queuedMs is what
     * turns serialization from an assertion into an observation.
     */
    private val nativeBusy = AtomicBoolean(false)

    /**
     * THE serialization point. One thread, forever.
     *
     * Every needle_* call in this process runs here. The native bridge holds a
     * try_lock as an independent assertion, so a bug that bypassed this executor
     * would produce ERR_CONCURRENT rather than two threads inside a runtime
     * documented as non-thread-safe.
     *
     * Unbounded queue, deliberately: the spike's stated policy is SERIALIZE,
     * not reject. A rejected second request would prove only that the rejection
     * works; a queued one that reports how long it waited proves the ordering.
     */
    private val worker = Executors.newSingleThreadExecutor(
        ThreadFactory { runnable -> Thread(runnable, "needle-router").apply { isDaemon = false } }
    )

    private val mainHandler = Handler(Looper.getMainLooper())

    // ---- lifecycle ------------------------------------------------------------

    override fun onCreate() {
        super.onCreate()
        android.util.Log.i(TAG, "router process created, pid=${Process.myPid()}")
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onDestroy() {
        // shutdownNow interrupts the queue but CANNOT interrupt a native call
        // already inside Needle — there is no cancellation entry point. A
        // completion in flight when the last client unbinds therefore runs to
        // the end. That is a real limitation, recorded in the spike doc rather
        // than papered over with a timeout that would only lie about it.
        worker.shutdownNow()
        android.util.Log.i(TAG, "router process destroyed, pid=${Process.myPid()}")
        super.onDestroy()
    }

    // ---- binder ---------------------------------------------------------------

    private val binder = object : IVestaRouter.Stub() {

        override fun pid(): Int = Process.myPid()

        override fun status(): String = statusJson().toString()

        override fun loadModel(engine: String?, modelPath: String?, callback: IVestaRouterCallback?) {
            submit(callback, "loadModel") {
                // Before the path, before the file, before the runtime: an engine
                // this process cannot run is refused and nothing is touched.
                if (!RouterEngines.hosts(engine)) {
                    return@submit fail(
                        ERR_ENGINE_UNSUPPORTED,
                        RouterEngines.unsupportedMessage(engine),
                    )
                }
                val path = modelPath.orEmpty()
                if (path.isEmpty()) {
                    return@submit fail(ERR_MODEL_MISSING, "no model path supplied")
                }
                val file = java.io.File(path)
                if (!file.exists()) {
                    return@submit fail(ERR_MODEL_MISSING, "no artifact at $path")
                }

                // Dispatch by engine name. Needle is the only case today; a second
                // engine is a branch here plus a bridge of its own, and
                // RouterEngines.HOSTED is what says which branches exist.
                val rc = when (engine) {
                    RouterEngines.NEEDLE -> NeedleNative.nativeLoad(path)
                    // Unreachable while HOSTED and this `when` agree. It is here
                    // because they are two places and the failure of them
                    // disagreeing must be a refusal, not a fall-through into
                    // whichever engine the last branch happened to be.
                    else -> return@submit fail(
                        ERR_ENGINE_UNSUPPORTED,
                        RouterEngines.unsupportedMessage(engine),
                    )
                }
                if (rc < 0) {
                    this@VestaRouterService.modelLoaded = false
                    this@VestaRouterService.loadedEngine = null
                    return@submit fail(codeForNativeRc(rc, ERR_MODEL_LOAD), nativeDetail(rc))
                }
                this@VestaRouterService.modelLoaded = true
                this@VestaRouterService.loadedEngine = engine
                this@VestaRouterService.modelPath = path

                // Weights changed, so any prefix built by a previous init is
                // stale. Saying so is cheaper than letting a caller complete()
                // against a prefix that no longer matches the loaded model.
                this@VestaRouterService.initialized = false
                this@VestaRouterService.prefixTokens = -1

                JSONObject().apply {
                    put("engine", engine)
                    put("modelPath", path)
                    put("modelSizeBytes", file.length())
                    put("returnCode", rc)
                }
            }
        }

        override fun initRouter(
            engine: String?,
            systemPrompt: String?,
            toolsJson: String?,
            toolIndexPath: String?,
            callback: IVestaRouterCallback?,
        ) {
            submit(callback, "initRouter") {
                engineMismatch(engine)?.let { return@submit it }
                if (!this@VestaRouterService.modelLoaded) {
                    return@submit fail(ERR_NOT_LOADED, "load a model artifact before init")
                }
                val tools = toolsJson.orEmpty()
                if (tools.isEmpty()) {
                    return@submit fail(ERR_INIT, "no tool schemas supplied")
                }

                // needle_init returns the tokenized static-prefix length, which
                // is a genuinely useful number and not merely a success flag:
                // it is how much context the system prompt plus tool schemas
                // cost before a single word of user text.
                val rc = when (engine) {
                    RouterEngines.NEEDLE ->
                        NeedleNative.nativeInit(systemPrompt.orEmpty(), tools, toolIndexPath)
                    else -> return@submit fail(
                        ERR_ENGINE_UNSUPPORTED,
                        RouterEngines.unsupportedMessage(engine),
                    )
                }
                if (rc < 0) {
                    this@VestaRouterService.initialized = false
                    this@VestaRouterService.prefixTokens = -1
                    return@submit fail(codeForNativeRc(rc, ERR_INIT), nativeDetail(rc))
                }
                this@VestaRouterService.initialized = true
                this@VestaRouterService.prefixTokens = rc

                JSONObject().apply {
                    put("engine", engine)
                    put("prefixTokens", rc)
                }
            }
        }

        override fun complete(
            engine: String?,
            input: String?,
            maxNewTokens: Int,
            bufferCapacity: Int,
            callback: IVestaRouterCallback?,
        ) {
            submit(callback, "complete") {
                engineMismatch(engine)?.let { return@submit it }
                if (!this@VestaRouterService.modelLoaded) {
                    return@submit fail(ERR_NOT_LOADED, "load a model artifact before completing")
                }
                if (!this@VestaRouterService.initialized) {
                    return@submit fail(ERR_NOT_INITIALIZED, "call init before completing")
                }

                val rc = IntArray(1)
                val raw = when (engine) {
                    RouterEngines.NEEDLE -> NeedleNative.nativeComplete(
                        input.orEmpty(),
                        if (maxNewTokens > 0) maxNewTokens else 512,
                        if (bufferCapacity > 0) bufferCapacity else 65536,
                        rc,
                    )
                    else -> return@submit fail(
                        ERR_ENGINE_UNSUPPORTED,
                        RouterEngines.unsupportedMessage(engine),
                    )
                }

                if (rc[0] < 0) {
                    // Needle writes its failure detail into the same output
                    // buffer, so `raw` is the message here, not a response.
                    return@submit fail(
                        codeForNativeRc(rc[0], ERR_COMPLETE),
                        if (raw.isNotEmpty()) raw else nativeDetail(rc[0]),
                    )
                }

                // Returned verbatim. Whether it parses as JSON is a question for
                // the TypeScript layer to answer and record — a spike that
                // silently dropped unparseable output would be unable to report
                // the one thing it was built to find out.
                // `raw` and not `decision`: Needle's output is parsed on the
                // Vesta side, which is the ONE exception to protocol v2's
                // normalize-in-the-host rule and is deliberate. The spike's whole
                // value was being able to read exactly what this engine emitted,
                // including when it did not parse, and moving that parse into
                // Kotlin would change behaviour that has been validated on device.
                // A NEW engine returns `decision` — see docs/router-backends.md.
                JSONObject().apply {
                    put("engine", engine)
                    put("raw", raw)
                    put("returnCode", rc[0])
                    put("maxNewTokens", if (maxNewTokens > 0) maxNewTokens else 512)
                }
            }
        }

        override fun reset(callback: IVestaRouterCallback?) {
            submit(callback, "reset") {
                val rc = NeedleNative.nativeReset()
                if (rc < 0) {
                    return@submit fail(codeForNativeRc(rc, ERR_RESET), nativeDetail(rc))
                }
                // Explicitly NOT clearing modelLoaded/initialized: needle_reset
                // clears turn state, and claiming it unloaded anything would be
                // the single most misleading thing this service could report.
                JSONObject().apply { put("turnStateCleared", true) }
            }
        }

        override fun simulateCrash(delayMs: Int) {
            val delay = if (delayMs in 0..10_000) delayMs.toLong() else 250L
            android.util.Log.w(TAG, "simulateCrash in ${delay}ms, pid=${Process.myPid()}")
            mainHandler.postDelayed({ Process.killProcess(Process.myPid()) }, delay)
        }
    }

    // ---- plumbing --------------------------------------------------------------

    /**
     * Queues one operation and delivers exactly one envelope.
     *
     * Times three things separately, because they answer different questions:
     *   queuedMs  — submit to start. Non-zero means this request waited behind
     *               another, which is the serialization evidence.
     *   nativeMs  — start to finish. The engine's own cost.
     *   (roundTripMs is measured in the main process; only it can see the IPC.)
     */
    private fun submit(
        callback: IVestaRouterCallback?,
        operation: String,
        body: () -> JSONObject,
    ) {
        val submittedAt = System.nanoTime()

        // ENGINE-SPECIFIC, and it gates every operation. Correct while Needle is
        // the only hosted engine and WRONG the moment a second one is added: a
        // build whose Needle library failed to load would refuse calls for an
        // engine that is perfectly fine. Adding an engine means making this check
        // per-engine — it is part of step 2 in docs/router-backends.md §5, and it
        // is named here rather than only there because this is the line that has
        // to change.
        if (!NeedleNative.available) {
            deliver(
                callback,
                fail(ERR_NATIVE_LIBRARY, NeedleNative.loadFailure ?: "libvesta_needle_jni not loaded")
                    .withTiming(operation, 0, 0, queuedAhead = false),
            )
            return
        }

        val queuedBehind = nativeBusy.get()

        val task = Runnable {
            val startedAt = System.nanoTime()
            val queuedMs = (startedAt - submittedAt) / 1_000_000

            nativeBusy.set(true)
            val envelope = try {
                body()
            } catch (e: Throwable) {
                // An exception must never escape into the binder thread pool:
                // it would come back to the main process as a DeadObjectException
                // or a RemoteException with no explanation attached.
                android.util.Log.e(TAG, "$operation threw", e)
                fail(ERR_BRIDGE, e.message ?: e.javaClass.simpleName)
            } finally {
                nativeBusy.set(false)
            }

            val nativeMs = (System.nanoTime() - startedAt) / 1_000_000
            requestCount.incrementAndGet()
            lastLatencyMs = nativeMs
            lastQueuedMs = queuedMs
            if (envelope.optString("code", OK) != OK) {
                lastError = "$operation: ${envelope.optString("code")} ${envelope.optString("error")}"
            }

            deliver(callback, envelope.withTiming(operation, queuedMs, nativeMs, queuedBehind))
        }

        try {
            worker.execute(task)
        } catch (e: Throwable) {
            // Rejected only when the executor is shutting down, i.e. the
            // service is being destroyed under us.
            deliver(
                callback,
                fail(ERR_BRIDGE, "router is shutting down")
                    .withTiming(operation, 0, 0, queuedAhead = false),
            )
        }
    }

    private fun deliver(callback: IVestaRouterCallback?, envelope: JSONObject) {
        if (callback == null) return
        try {
            callback.onResult(envelope.toString())
        } catch (e: Throwable) {
            // The main process went away mid-call. Its own DeathRecipient (or
            // its timeout) will have already told it; there is nobody left to
            // tell, so this is a log line and nothing more.
            android.util.Log.w(TAG, "callback delivery failed", e)
        }
    }

    private fun statusJson(): JSONObject = JSONObject().apply {
        put("pid", Process.myPid())
        put("protocolVersion", RouterEngines.PROTOCOL_VERSION)
        // Every engine this build can run, and the one that is resident. Two
        // fields because they answer different questions: the first is a build
        // fact and is what makes a backend offerable, the second is session state
        // and is null until something is loaded.
        put("hostedEngines", org.json.JSONArray(RouterEngines.HOSTED))
        put("engine", loadedEngine ?: JSONObject.NULL)
        put("modelLoaded", modelLoaded)
        put("modelPath", modelPath ?: JSONObject.NULL)
        put("initialized", initialized)
        put("prefixTokens", if (prefixTokens >= 0) prefixTokens else JSONObject.NULL)
        put("requestCount", requestCount.get())
        put("nativeBusy", nativeBusy.get())
        put("lastError", lastError ?: JSONObject.NULL)
        put("lastLatencyMs", if (lastLatencyMs >= 0) lastLatencyMs else JSONObject.NULL)
        put("lastQueuedMs", if (lastQueuedMs >= 0) lastQueuedMs else JSONObject.NULL)
        put("nativeAvailable", NeedleNative.available)
        put("nativeLoadFailure", NeedleNative.loadFailure ?: JSONObject.NULL)
        put("memory", JSONObject(RouterProcessStats.snapshot()))
    }

    private fun fail(code: String, message: String): JSONObject = JSONObject().apply {
        put("code", code)
        put("error", message)
    }

    /**
     * The refusal for a call naming the wrong engine, or null when the name is fine.
     *
     * Two separate refusals, and they are not the same problem. An engine this
     * build does not host is a configuration answer. An engine that IS hosted but
     * is not the one currently loaded is a caller bug — Needle cannot unload, so
     * there is exactly one resident engine per process lifetime, and answering
     * such a call with the loaded engine's output would attribute a result to a
     * runtime that did not produce it.
     *
     * A call naming a hosted engine before anything is loaded passes here and is
     * refused downstream as ERR_NOT_LOADED, which is the accurate code for it.
     */
    private fun engineMismatch(engine: String?): JSONObject? {
        if (!RouterEngines.hosts(engine)) {
            return fail(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
        }
        val loaded = loadedEngine
        if (loaded != null && loaded != engine) {
            return fail(
                ERR_ENGINE_UNSUPPORTED,
                "this router process has \"$loaded\" loaded and cannot unload it; " +
                    "kill and restart :router to use \"$engine\"",
            )
        }
        return null
    }

    /**
     * Maps a native return code to an envelope code.
     *
     * Only the bridge's OWN codes get a specific mapping. Needle's negatives are
     * its own vocabulary and are NOT guessed at — they come back under the
     * operation's generic code with the engine's own needle_last_error() text
     * attached, which is the honest thing to do with an error table we do not have.
     */
    private fun codeForNativeRc(rc: Int, fallback: String): String = when (rc) {
        NeedleNative.ERR_CONCURRENT -> ERR_CONCURRENT
        NeedleNative.ERR_MODEL_MISSING, NeedleNative.ERR_MODEL_UNREADABLE -> ERR_MODEL_MISSING
        NeedleNative.ERR_BRIDGE_EXCEPTION, NeedleNative.ERR_BAD_ARGUMENT -> ERR_BRIDGE
        else -> fallback
    }

    /** The engine's own account of a failure, with the numeric code kept alongside. */
    private fun nativeDetail(rc: Int): String {
        val detail = runCatching { NeedleNative.nativeLastError() }.getOrDefault("")
        return if (detail.isNotEmpty()) "$detail (rc=$rc)" else "native call failed (rc=$rc)"
    }

    private fun JSONObject.withTiming(
        operation: String,
        queuedMs: Long,
        nativeMs: Long,
        queuedAhead: Boolean,
    ): JSONObject = apply {
        if (!has("code")) put("code", OK)
        put("operation", operation)
        put("queuedMs", queuedMs)
        put("nativeMs", nativeMs)
        put("serialized", queuedAhead)
        put("routerPid", Process.myPid())
        put("requestIndex", requestCount.get())
    }
}
