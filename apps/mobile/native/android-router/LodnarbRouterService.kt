package com.postcog.lodnarb

import android.app.Service
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Process
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ThreadFactory
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * What belongs to the `:router` PROCESS rather than to one service instance.
 *
 * Android may destroy `LodnarbRouterService` and create a new instance in the same
 * process (every client unbinds, a later bind arrives before the process is
 * reaped). The engines do not follow the instance: `NeedleNative` and
 * `FunctionGemmaNative` are process-global, and Needle's weights stay resident
 * until the process dies. So the one thread that runs engine code is the process's
 * too. A worker per instance would let a new instance's load run beside an old
 * instance's completion that `shutdownNow` cannot interrupt — two threads in a
 * runtime documented as non-thread-safe.
 *
 * Phase 2A's ownership rule, in one place:
 *   - every engine call in this process runs on [worker], one thread, forever;
 *   - each adapter asserts it independently (Needle's JNI try_lock,
 *     FunctionGemmaNative's own guard) and reports ERR_CONCURRENT if it is violated;
 *   - a task belongs to the instance that queued it, and a task whose instance was
 *     destroyed runs nothing (ERR_INSTANCE_RETIRED);
 *   - a preparation is ONE task, so nothing interleaves between its verify, load
 *     and init.
 */
private object RouterNativeProcess {
    /**
     * Unbounded queue, deliberately: the policy is SERIALIZE, not reject. A queued
     * request that reports how long it waited proves the ordering; a rejected one
     * would prove only that the rejection works.
     */
    val worker: ExecutorService = Executors.newSingleThreadExecutor(
        ThreadFactory { runnable -> Thread(runnable, "needle-router").apply { isDaemon = false } }
    )

    /**
     * True while a native call is actually executing — in ANY instance.
     *
     * The queue depth on its own cannot distinguish "waited because the first was
     * running" from "waited because the thread was descheduled". This flag plus the
     * measured queuedMs is what turns serialization into an observation.
     */
    val nativeBusy = AtomicBoolean(false)

    /**
     * Whether anything in this process has touched the FunctionGemma runtime yet.
     *
     * Tracked HERE rather than asked of `FunctionGemmaNative`, because asking is the
     * thing being avoided: reading any member of that object runs its class
     * initializer, which maps ~20 MB of `liblitertlm_jni.so` into `:router`. Needle
     * is deliberately not treated this way: `status()` has always read
     * `NeedleNative.available`, and the 2026-09-22 device procedure reads that field.
     */
    @Volatile var functionGemmaTouched = false

    /** Whether `needle_load` has ever run in this process. Only process death undoes it. */
    @Volatile var needleLoadAttempted = false
}

/** Maps a FunctionGemma stage failure to the fault the host core understands. */
private inline fun <T> gemma(block: () -> T): T = try {
    block()
} catch (e: FunctionGemmaNative.Failure) {
    throw RouterEngineFault(RouterResultCodes.forStage(e.stage), e.message ?: e.stage.name)
}

/**
 * The service that hosts the routing engines, declared `android:process=":router"`.
 *
 * Why a separate process at all: Needle has needle_load and needle_init but no
 * unload, free or destroy. Weights bind to the process and stay bound for its
 * lifetime. Hosting them in LODNARB's main process would mean a router model that
 * can never be released while the app lives — alongside a multi-GB chat model
 * that very much needs the RAM. Killing a process is the only unload primitive
 * the runtime leaves available, so the runtime gets a process of its own.
 *
 * This is not speculative: cactus-needle's own Python package reaches for the
 * same answer, running tuned weights in a subprocess (needle/_worker.py) because
 * the engine "cannot unload weights".
 *
 * FunctionGemma, added second, does not have that constraint — LiteRT-LM's
 * `Engine` is AutoCloseable and `FunctionGemmaNative.load` closes a previous one.
 * It lives here anyway: a second process for a second engine would double the
 * lifecycle surface for no benefit, and the isolation that Needle needs is free
 * for anything sharing it.
 *
 * WHAT CHANGED IN PHASE 2A
 *
 * The state — what is loaded, under which generation, initialized with which
 * bytes — moved into [RouterHostCore] / [RouterResidentState], which are plain JVM
 * classes with a unit test. This file is the Android shell around them: the
 * binder, the worker, the engines as a [RouterEngineDriver]. See
 * `RouterHostControl.kt` for host-control v1 and the identity it reports.
 *
 * NOTHING in this file may be reached from the LODNARB main process. The moment
 * NeedleNative or FunctionGemmaNative is touched there, a native library loads in
 * the wrong process and the whole design is void.
 */
class LodnarbRouterService : Service() {

    // ---- result codes ----------------------------------------------------------
    //
    // The strings live in RouterResultCodes, which also mirrors
    // lib/router-spike/errors.ts and holds the stage→code mapping for FunctionGemma.
    // The aliases below keep every use site in this file short.

    private companion object {
        const val TAG = "LodnarbRouter"

        const val OK = RouterResultCodes.OK
        const val ERR_NATIVE_LIBRARY = RouterResultCodes.ERR_NATIVE_LIBRARY
        const val ERR_MODEL_LOAD = RouterResultCodes.ERR_MODEL_LOAD
        const val ERR_INIT = RouterResultCodes.ERR_INIT
        const val ERR_NOT_LOADED = RouterResultCodes.ERR_NOT_LOADED
        const val ERR_NOT_INITIALIZED = RouterResultCodes.ERR_NOT_INITIALIZED
        const val ERR_COMPLETE = RouterResultCodes.ERR_COMPLETE
        const val ERR_CONCURRENT = RouterResultCodes.ERR_CONCURRENT
        const val ERR_ENGINE_UNSUPPORTED = RouterResultCodes.ERR_ENGINE_UNSUPPORTED
        const val ERR_INVALID_REQUEST = RouterResultCodes.ERR_INVALID_REQUEST
        const val ERR_RESET = RouterResultCodes.ERR_RESET
        const val ERR_BRIDGE = RouterResultCodes.ERR_BRIDGE
        const val ERR_MODEL_MISSING = RouterResultCodes.ERR_MODEL_MISSING
    }

    // ---- state ----------------------------------------------------------------
    //
    // Resident identity is [core]'s, and every mutation of it happens on the
    // process worker. Created in onCreate because the router storage root needs
    // `filesDir`, which a Service does not have before it is attached.

    private lateinit var core: RouterHostCore

    @Volatile private var lastError: String? = null
    @Volatile private var lastLatencyMs: Long = -1
    @Volatile private var lastQueuedMs: Long = -1

    private val requestCount = AtomicLong(0)

    private val mainHandler = Handler(Looper.getMainLooper())

    /** The engines, as the host core drives them. Every method runs on the worker. */
    private val driver = object : RouterEngineDriver {

        override fun load(engine: String, path: String): JSONObject = when (engine) {
            RouterEngines.NEEDLE -> {
                // Marked before the call: a needle_load that fails part way may still
                // have left something resident, and nothing can unload it.
                RouterNativeProcess.needleLoadAttempted = true
                val rc = NeedleNative.nativeLoad(path)
                if (rc < 0) throw RouterEngineFault(codeForNativeRc(rc, ERR_MODEL_LOAD), nativeDetail(rc))
                JSONObject().apply { put("returnCode", rc) }
            }
            RouterEngines.FUNCTION_GEMMA -> {
                RouterNativeProcess.functionGemmaTouched = true
                val info = gemma { FunctionGemmaNative.load(path, functionGemmaCacheDir()) }
                // What actually executed it, not what was selected. There is one
                // backend wired for this engine and it is the CPU one.
                JSONObject().apply { put("compute", info.compute) }
            }
            else -> throw RouterEngineFault(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
        }

        override fun init(engine: String, systemPrompt: String, toolsJson: String, toolIndexPath: String?): JSONObject =
            when (engine) {
                RouterEngines.NEEDLE -> {
                    // needle_init returns the tokenized static-prefix length: how much
                    // context the system prompt plus tool schemas cost before a single
                    // word of user text.
                    val rc = NeedleNative.nativeInit(systemPrompt, toolsJson, toolIndexPath)
                    if (rc < 0) throw RouterEngineFault(codeForNativeRc(rc, ERR_INIT), nativeDetail(rc))
                    JSONObject().apply { put("prefixTokens", rc) }
                }
                RouterEngines.FUNCTION_GEMMA -> {
                    RouterNativeProcess.functionGemmaTouched = true
                    val info = gemma { FunctionGemmaNative.initRouter(systemPrompt, toolsJson) }
                    // NO prefixTokens. This LiteRT-LM release exposes no token count for
                    // a conversation; absent is a value, and a 0 would be a claim.
                    JSONObject().apply { put("toolsDeclared", JSONArray(info.toolNames)) }
                }
                else -> throw RouterEngineFault(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
            }

        override fun reset(engine: String) {
            when (engine) {
                RouterEngines.NEEDLE -> {
                    val rc = NeedleNative.nativeReset()
                    if (rc < 0) throw RouterEngineFault(codeForNativeRc(rc, ERR_RESET), nativeDetail(rc))
                }
                RouterEngines.FUNCTION_GEMMA -> {
                    RouterNativeProcess.functionGemmaTouched = true
                    gemma { FunctionGemmaNative.reset() }
                }
                else -> throw RouterEngineFault(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
            }
        }

        override fun release(engine: String): Boolean = when (engine) {
            RouterEngines.FUNCTION_GEMMA -> runCatching { FunctionGemmaNative.shutdown() }.isSuccess
            // Needle has no unload. Saying otherwise would be the one thing worse than
            // leaving its weights resident.
            else -> false
        }

        override fun unreleasableResidents(): Set<String> =
            if (RouterNativeProcess.needleLoadAttempted) setOf(RouterEngines.NEEDLE) else emptySet()
    }

    // ---- lifecycle ------------------------------------------------------------

    override fun onCreate() {
        super.onCreate()
        core = RouterHostCore(
            instanceId = UUID.randomUUID().toString(),
            pid = Process.myPid(),
            routerRoot = filesDir?.let { java.io.File(it, "router") },
            driver = driver,
        )
        android.util.Log.i(TAG, "router service created, pid=${Process.myPid()} instance=${core.state.instanceId}")
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onDestroy() {
        // Nothing this instance reported may be reported as current again, and every
        // task it queued that has not started yet now runs nothing.
        core.state.retire()
        // The worker is the PROCESS's and is not shut down: a new instance may be
        // created in this process. A native call already inside an engine cannot be
        // interrupted anyway — there is no cancellation entry point.
        //
        // Needle cannot be unloaded and nothing pretends otherwise. FunctionGemma CAN
        // be, so it is — queued on the worker, so it runs AFTER any call in flight
        // rather than beside it, and only if this process ever touched the runtime.
        if (RouterNativeProcess.functionGemmaTouched) {
            runCatching { RouterNativeProcess.worker.execute { runCatching { FunctionGemmaNative.shutdown() } } }
        }
        android.util.Log.i(TAG, "router service destroyed, pid=${Process.myPid()} instance=${core.state.instanceId}")
        super.onDestroy()
    }

    // ---- binder ---------------------------------------------------------------

    private val binder = object : ILodnarbRouter.Stub() {

        override fun pid(): Int = Process.myPid()

        override fun status(): String = statusJson().toString()

        override fun loadModel(engine: String?, modelPath: String?, callback: ILodnarbRouterCallback?) {
            submit(callback, "loadModel", engine) {
                // submit() already refused an engine this build does not host.
                core.load(engine!!, modelPath)
            }
        }

        override fun initRouter(
            engine: String?,
            systemPrompt: String?,
            toolsJson: String?,
            toolIndexPath: String?,
            callback: ILodnarbRouterCallback?,
        ) {
            submit(callback, "initRouter", engine) {
                core.init(engine, systemPrompt, toolsJson, toolIndexPath)
            }
        }

        override fun prepareSession(requestJson: String?, callback: ILodnarbRouterCallback?) {
            // The engine is read here only so the per-engine build and library checks
            // in submit() can refuse before anything is queued. The core parses and
            // validates the whole request again on the worker.
            val engine = runCatching { JSONObject(requestJson.orEmpty()).optString("engine", "") }.getOrNull()
            if (engine.isNullOrEmpty()) {
                deliver(
                    callback,
                    fail(ERR_INVALID_REQUEST, "the prepare request is not a JSON object naming an engine")
                        .withTiming("prepareSession", 0, 0, queuedAhead = false),
                )
                return
            }
            submit(callback, "prepareSession", engine) { core.prepare(requestJson) }
        }

        override fun complete(
            engine: String?,
            input: String?,
            referenceTime: String?,
            timeZone: String?,
            maxNewTokens: Int,
            bufferCapacity: Int,
            callback: ILodnarbRouterCallback?,
        ) {
            submit(callback, "complete", engine) {
                core.engineMismatch(engine)?.let { return@submit it }

                // Protocol v3. Checked BEFORE the loaded/initialized gates, because a
                // request that cannot be answered as asked is not a question about the
                // state of this process. Re-checked here although the main process
                // already validated: this process is the authority on what it runs,
                // and the two checks go through different libraries.
                RouterTemporalContext.problem(referenceTime, timeZone)?.let {
                    return@submit fail(ERR_INVALID_REQUEST, it)
                }
                if (input.isNullOrBlank()) {
                    return@submit fail(ERR_INVALID_REQUEST, "input is empty")
                }

                val resident = core.state.snapshot()
                if (!resident.modelLoaded) {
                    return@submit fail(ERR_NOT_LOADED, "load a model artifact before completing")
                }
                if (!resident.initialized) {
                    return@submit fail(ERR_NOT_INITIALIZED, "call init before completing")
                }

                // One renderer, so both engines are given the identical block. See
                // RouterTemporalContext and docs/router-temporal-rules.md.
                val prompt = RouterTemporalContext.render(referenceTime!!, timeZone!!, input)

                when (engine) {
                    RouterEngines.NEEDLE -> {
                        val rc = IntArray(1)
                        val raw = NeedleNative.nativeComplete(
                            prompt,
                            if (maxNewTokens > 0) maxNewTokens else 512,
                            if (bufferCapacity > 0) bufferCapacity else 65536,
                            rc,
                        )

                        if (rc[0] < 0) {
                            // Needle writes its failure detail into the same output
                            // buffer, so `raw` is the message here, not a response.
                            return@submit fail(
                                codeForNativeRc(rc[0], ERR_COMPLETE),
                                if (raw.isNotEmpty()) raw else nativeDetail(rc[0]),
                            )
                        }

                        // `raw` and not `decision`: Needle's output is parsed on the
                        // LODNARB side, the ONE deliberate exception to protocol v2's
                        // normalize-in-the-host rule (docs/router-backends.md).
                        JSONObject().apply {
                            put("engine", engine)
                            put("raw", raw)
                            put("returnCode", rc[0])
                            put("maxNewTokens", if (maxNewTokens > 0) maxNewTokens else 512)
                        }
                    }
                    RouterEngines.FUNCTION_GEMMA -> {
                        RouterNativeProcess.functionGemmaTouched = true
                        val info = FunctionGemmaNative.complete(prompt)
                        // `decision`, and NO `raw` (docs/router-backends.md §4). No
                        // `maxNewTokens` either: this LiteRT-LM release takes no
                        // per-call output cap, so echoing it would say it was applied.
                        JSONObject().apply {
                            put("engine", engine)
                            put("decision", info.decision)
                        }
                    }
                    else -> fail(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
                }
            }
        }

        override fun reset(callback: ILodnarbRouterCallback?) {
            // `reset` is the one operation protocol v2 does not name an engine on,
            // so the resident one answers. Falling back to Needle when NOTHING is
            // loaded is not a fallback between engines — there is no other
            // candidate — and it keeps a reset on an empty process behaving exactly
            // as it did before FunctionGemma existed.
            val resident = core.state.snapshot()
            val target = (if (resident.modelLoaded) resident.engine else null) ?: RouterEngines.NEEDLE
            submit(callback, "reset", target) { core.reset(target) }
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
     * Times two things separately, because they answer different questions:
     *   queuedMs  — submit to start. Non-zero means this request waited behind
     *               another, which is the serialization evidence.
     *   nativeMs  — start to finish. The engine's own cost.
     *   (roundTripMs is measured in the main process; only it can see the IPC.)
     */
    private fun submit(
        callback: ILodnarbRouterCallback?,
        operation: String,
        engine: String?,
        body: () -> JSONObject,
    ) {
        val submittedAt = System.nanoTime()

        // PER ENGINE, and in this order: "this build does not host that engine" is a
        // build fact, "that engine's library did not load" is a device/ABI fact, and
        // only one of them is ever the right place to look.
        if (!RouterEngines.hosts(engine)) {
            deliver(
                callback,
                fail(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
                    .withTiming(operation, 0, 0, queuedAhead = false),
            )
            return
        }
        if (engine == RouterEngines.FUNCTION_GEMMA) RouterNativeProcess.functionGemmaTouched = true
        val availability = RouterEngineAvailability.forEngine(engine)
        if (!availability.available) {
            deliver(
                callback,
                fail(ERR_NATIVE_LIBRARY, availability.failure ?: "the engine's native library not loaded")
                    .withTiming(operation, 0, 0, queuedAhead = false),
            )
            return
        }

        val queuedBehind = RouterNativeProcess.nativeBusy.get()

        val task = Runnable {
            val startedAt = System.nanoTime()
            val queuedMs = (startedAt - submittedAt) / 1_000_000

            // A task outlives the instance that queued it only by waiting in the
            // queue. It must not then mutate engines a new instance now describes.
            if (core.state.snapshot().retired) {
                deliver(
                    callback,
                    fail(RouterResultCodes.ERR_INSTANCE_RETIRED, "the router service instance that queued this was destroyed")
                        .withTiming(operation, queuedMs, 0, queuedBehind),
                )
                return@Runnable
            }

            RouterNativeProcess.nativeBusy.set(true)
            val envelope = try {
                body()
            } catch (e: FunctionGemmaNative.Failure) {
                // The adapter reports a STAGE; the vocabulary lives in RouterResultCodes.
                fail(RouterResultCodes.forStage(e.stage), e.message ?: e.stage.name)
            } catch (e: RouterEngineFault) {
                fail(e.code, e.message ?: e.code)
            } catch (e: Throwable) {
                // An exception must never escape into the binder thread pool. The
                // host core has already cleared any identity this operation could
                // have invalidated, so a fault here cannot leave stale state.
                android.util.Log.e(TAG, "$operation threw", e)
                fail(ERR_BRIDGE, e.message ?: e.javaClass.simpleName)
            } finally {
                RouterNativeProcess.nativeBusy.set(false)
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
            RouterNativeProcess.worker.execute(task)
        } catch (e: Throwable) {
            deliver(
                callback,
                fail(ERR_BRIDGE, "router worker rejected the call")
                    .withTiming(operation, 0, 0, queuedAhead = false),
            )
        }
    }

    private fun deliver(callback: ILodnarbRouterCallback?, envelope: JSONObject) {
        if (callback == null) return
        try {
            callback.onResult(envelope.toString())
        } catch (e: Throwable) {
            // The main process went away mid-call. Its own DeathRecipient (or its
            // timeout) will have already told it; there is nobody left to tell.
            android.util.Log.w(TAG, "callback delivery failed", e)
        }
    }

    private fun statusJson(): JSONObject {
        val resident = core.state.snapshot()
        return JSONObject().apply {
            put("pid", Process.myPid())
            put("protocolVersion", RouterEngines.PROTOCOL_VERSION)
            put("hostControlVersion", RouterHostControl.VERSION)
            // The identity a prepared session is compared against. The flat fields
            // below are the same facts, kept for the developer screen and the
            // 2026-09-22 debug procedure that read them.
            put("hostControl", resident.toJson())
            put("hostedEngines", JSONArray(RouterEngines.HOSTED))
            put("engine", (if (resident.modelLoaded) resident.engine else null) ?: JSONObject.NULL)
            put("modelLoaded", resident.modelLoaded)
            put("modelPath", resident.modelPath ?: JSONObject.NULL)
            put("initialized", resident.initialized)
            put("prefixTokens", if (resident.prefixTokens >= 0) resident.prefixTokens else JSONObject.NULL)
            put("requestCount", requestCount.get())
            put("nativeBusy", RouterNativeProcess.nativeBusy.get())
            put("lastError", lastError ?: JSONObject.NULL)
            put("lastLatencyMs", if (lastLatencyMs >= 0) lastLatencyMs else JSONObject.NULL)
            put("lastQueuedMs", if (lastQueuedMs >= 0) lastQueuedMs else JSONObject.NULL)
            put("nativeAvailable", NeedleNative.available)
            put("nativeLoadFailure", NeedleNative.loadFailure ?: JSONObject.NULL)
            put("engineAvailability", engineAvailabilityJson())
            put("memory", JSONObject(RouterProcessStats.snapshot()))
        }
    }

    /**
     * One row per hosted engine, and a THIRD answer for one that has not been asked.
     *
     * `probed: false` rather than a guess: reading any member of
     * `FunctionGemmaNative` maps ~20 MB of `liblitertlm_jni.so` into this process,
     * and a status poll must not be what decides that.
     */
    private fun engineAvailabilityJson(): JSONObject = JSONObject().apply {
        put(
            RouterEngines.NEEDLE,
            JSONObject().apply {
                put("probed", true)
                put("available", NeedleNative.available)
                put("failure", NeedleNative.loadFailure ?: JSONObject.NULL)
            },
        )
        put(
            RouterEngines.FUNCTION_GEMMA,
            JSONObject().apply {
                val probed = RouterNativeProcess.functionGemmaTouched
                put("probed", probed)
                if (probed) {
                    put("available", FunctionGemmaNative.available)
                    put("failure", FunctionGemmaNative.loadFailure ?: JSONObject.NULL)
                    put("runtime", FunctionGemmaNative.snapshot())
                }
            },
        )
    }

    private fun fail(code: String, message: String): JSONObject = JSONObject().apply {
        put("code", code)
        put("error", message)
    }

    /**
     * Where LiteRT-LM may keep whatever it caches between loads: the app's own cache
     * directory, so clearing it is an ordinary Android action. Null when the
     * platform gives none — the runtime then does without.
     */
    private fun functionGemmaCacheDir(): java.io.File? {
        val base = cacheDir ?: return null
        val dir = java.io.File(base, "functiongemma")
        return if (dir.exists() || dir.mkdirs()) dir else null
    }

    /**
     * Maps a Needle return code to an envelope code. Only the bridge's OWN codes get
     * a specific mapping; Needle's negatives come back under the operation's generic
     * code with the engine's own needle_last_error() text attached.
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

    /**
     * Timings, and the identity this answer was produced under.
     *
     * `hostControl` is snapshotted on the worker thread right after the operation,
     * and only the worker mutates it, so it is the identity the operation ran with
     * (for a completion) or left behind (for a mutation). The coordinator compares
     * it with the prepared session before it trusts the answer.
     */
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
        put("hostControl", core.state.snapshotJson())
    }
}
