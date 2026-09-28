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
 * The service that hosts the routing engines, declared `android:process=":router"`.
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
 * FunctionGemma, added second, does not have that constraint — LiteRT-LM's
 * `Engine` is AutoCloseable and `FunctionGemmaNative.load` closes a previous one.
 * It lives here anyway: a second process for a second engine would double the
 * lifecycle surface for no benefit, and the isolation that Needle needs is free
 * for anything sharing it.
 *
 * NOTHING in this file may be reached from the Vesta main process. The moment
 * NeedleNative or FunctionGemmaNative is touched there, a native library loads in
 * the wrong process and the whole design is void.
 */
class VestaRouterService : Service() {

    // ---- result codes ----------------------------------------------------------
    //
    // The strings live in RouterResultCodes, which also mirrors
    // lib/router-spike/errors.ts and holds the stage→code mapping for FunctionGemma.
    // They moved there when a second engine arrived: the mapping decides whether a
    // turn is reported as a runtime fault or as unreadable output, and nothing
    // inside a class extending android.app.Service can be reached from a JVM unit
    // test. The aliases below keep every use site in this file unchanged.

    private companion object {
        const val TAG = "VestaRouter"

        const val OK = RouterResultCodes.OK
        const val ERR_NATIVE_LIBRARY = RouterResultCodes.ERR_NATIVE_LIBRARY
        const val ERR_MODEL_MISSING = RouterResultCodes.ERR_MODEL_MISSING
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

    /**
     * Whether anything in this process has touched the FunctionGemma runtime yet.
     *
     * Tracked HERE rather than asked of `FunctionGemmaNative`, because asking is
     * the thing being avoided: reading any member of that object runs its class
     * initializer, which maps ~20 MB of `liblitertlm_jni.so` into `:router`. The
     * flag lets `status()` report "not probed" as a third answer instead of
     * loading a runtime nobody asked for in order to say it is available — and it
     * lets `onDestroy` close an engine only when there might be one.
     *
     * Needle is deliberately NOT treated this way. `status()` has always reported
     * `nativeAvailable` by reading `NeedleNative`, the debug procedure validated on
     * 2026-09-22 reads that field, and its library is small. Changing it would be a
     * change to Needle's behaviour for no gain.
     */
    @Volatile private var functionGemmaTouched = false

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
        // Needle cannot be unloaded and nothing here pretends otherwise; process
        // death is its unload. FunctionGemma CAN be, so it is — and only if this
        // process ever touched it, because the check itself would otherwise load it.
        if (functionGemmaTouched) runCatching { FunctionGemmaNative.shutdown() }
        android.util.Log.i(TAG, "router process destroyed, pid=${Process.myPid()}")
        super.onDestroy()
    }

    // ---- binder ---------------------------------------------------------------

    private val binder = object : IVestaRouter.Stub() {

        override fun pid(): Int = Process.myPid()

        override fun status(): String = statusJson().toString()

        override fun loadModel(engine: String?, modelPath: String?, callback: IVestaRouterCallback?) {
            submit(callback, "loadModel", engine) {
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

                // Dispatch by engine name. One branch per hosted engine, and the
                // `else` is a refusal rather than a fall-through: HOSTED and this
                // `when` are two places that must agree, and the failure of them
                // disagreeing must not be "whichever engine the last branch was".
                val loaded: JSONObject = when (engine) {
                    RouterEngines.NEEDLE -> {
                        val rc = NeedleNative.nativeLoad(path)
                        if (rc < 0) {
                            this@VestaRouterService.modelLoaded = false
                            this@VestaRouterService.loadedEngine = null
                            return@submit fail(codeForNativeRc(rc, ERR_MODEL_LOAD), nativeDetail(rc))
                        }
                        JSONObject().apply { put("returnCode", rc) }
                    }
                    RouterEngines.FUNCTION_GEMMA -> {
                        functionGemmaTouched = true
                        // A Failure thrown here is caught in submit() and mapped by
                        // codeForStage. The state below is therefore only reached on
                        // success, which is why modelLoaded is not cleared here the
                        // way the Needle branch has to clear it.
                        val info = FunctionGemmaNative.load(path, functionGemmaCacheDir())
                        JSONObject().apply {
                            // What actually executed it, not what was selected. There
                            // is one backend wired for this engine and it is the CPU
                            // one; a GPU or NPU label would need a GPU or NPU run.
                            put("compute", info.compute)
                        }
                    }
                    else -> return@submit fail(
                        ERR_ENGINE_UNSUPPORTED,
                        RouterEngines.unsupportedMessage(engine),
                    )
                }

                this@VestaRouterService.modelLoaded = true
                this@VestaRouterService.loadedEngine = engine
                this@VestaRouterService.modelPath = path

                // Weights changed, so any prefix built by a previous init is
                // stale. Saying so is cheaper than letting a caller complete()
                // against a prefix that no longer matches the loaded model.
                this@VestaRouterService.initialized = false
                this@VestaRouterService.prefixTokens = -1

                loaded.apply {
                    put("engine", engine)
                    put("modelPath", path)
                    put("modelSizeBytes", file.length())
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
            submit(callback, "initRouter", engine) {
                engineMismatch(engine)?.let { return@submit it }
                if (!this@VestaRouterService.modelLoaded) {
                    return@submit fail(ERR_NOT_LOADED, "load a model artifact before init")
                }
                val tools = toolsJson.orEmpty()
                if (tools.isEmpty()) {
                    return@submit fail(ERR_INIT, "no tool schemas supplied")
                }

                val initialized: JSONObject = when (engine) {
                    RouterEngines.NEEDLE -> {
                        // needle_init returns the tokenized static-prefix length,
                        // which is a genuinely useful number and not merely a success
                        // flag: it is how much context the system prompt plus tool
                        // schemas cost before a single word of user text.
                        val rc = NeedleNative.nativeInit(systemPrompt.orEmpty(), tools, toolIndexPath)
                        if (rc < 0) {
                            this@VestaRouterService.initialized = false
                            this@VestaRouterService.prefixTokens = -1
                            return@submit fail(codeForNativeRc(rc, ERR_INIT), nativeDetail(rc))
                        }
                        this@VestaRouterService.prefixTokens = rc
                        JSONObject().apply { put("prefixTokens", rc) }
                    }
                    RouterEngines.FUNCTION_GEMMA -> {
                        functionGemmaTouched = true
                        val info = FunctionGemmaNative.initRouter(systemPrompt.orEmpty(), tools)
                        // NO prefixTokens. This LiteRT-LM release exposes no token
                        // count for a conversation, and the prefix is rebuilt per
                        // completion anyway. Absent is a value; a 0 here would read as
                        // "the tool schemas cost nothing", which is a claim.
                        this@VestaRouterService.prefixTokens = -1
                        JSONObject().apply { put("toolsDeclared", org.json.JSONArray(info.toolNames)) }
                    }
                    else -> return@submit fail(
                        ERR_ENGINE_UNSUPPORTED,
                        RouterEngines.unsupportedMessage(engine),
                    )
                }
                this@VestaRouterService.initialized = true

                initialized.apply { put("engine", engine) }
            }
        }

        override fun complete(
            engine: String?,
            input: String?,
            referenceTime: String?,
            timeZone: String?,
            maxNewTokens: Int,
            bufferCapacity: Int,
            callback: IVestaRouterCallback?,
        ) {
            submit(callback, "complete", engine) {
                engineMismatch(engine)?.let { return@submit it }

                // Protocol v3. Checked BEFORE the loaded/initialized gates, because a
                // request that cannot be answered as asked is not a question about the
                // state of this process — reporting it as ERR_NOT_LOADED would send a
                // reader to look for an artifact when the problem is in the call.
                //
                // Re-checked here although the main process already validated: this
                // process is the authority on what it runs, and the two checks go
                // through different libraries (ICU there, java.time and tzdata here),
                // so a disagreement between them is worth surfacing rather than
                // assuming away.
                RouterTemporalContext.problem(referenceTime, timeZone)?.let {
                    return@submit fail(ERR_INVALID_REQUEST, it)
                }
                if (input.isNullOrBlank()) {
                    return@submit fail(ERR_INVALID_REQUEST, "input is empty")
                }

                if (!this@VestaRouterService.modelLoaded) {
                    return@submit fail(ERR_NOT_LOADED, "load a model artifact before completing")
                }
                if (!this@VestaRouterService.initialized) {
                    return@submit fail(ERR_NOT_INITIALIZED, "call init before completing")
                }

                // One renderer, so both engines are given the identical block. See
                // RouterTemporalContext, and docs/router-temporal-rules.md for the
                // byte-for-byte contract the corpus and the training data mirror.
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

                        // Returned verbatim. Whether it parses as JSON is a question
                        // for the TypeScript layer to answer and record — a spike that
                        // silently dropped unparseable output would be unable to
                        // report the one thing it was built to find out.
                        // `raw` and not `decision`: Needle's output is parsed on the
                        // Vesta side, which is the ONE exception to protocol v2's
                        // normalize-in-the-host rule and is deliberate. The spike's
                        // whole value was being able to read exactly what this engine
                        // emitted, including when it did not parse, and moving that
                        // parse into Kotlin would change behaviour that has been
                        // validated on device.
                        JSONObject().apply {
                            put("engine", engine)
                            put("raw", raw)
                            put("returnCode", rc[0])
                            put("maxNewTokens", if (maxNewTokens > 0) maxNewTokens else 512)
                        }
                    }
                    RouterEngines.FUNCTION_GEMMA -> {
                        functionGemmaTouched = true
                        val info = FunctionGemmaNative.complete(prompt)
                        // `decision`, and NO `raw` — the rule for every engine but
                        // Needle (docs/router-backends.md §4). Vesta does not ask for
                        // model text on a chat turn and has nowhere to put it; the
                        // text, the parse status and any parse error stay in this
                        // host's own log beside the input that produced them.
                        //
                        // No `maxNewTokens` either. This LiteRT-LM release takes no
                        // per-call output cap, so the parameter was not applied, and
                        // echoing it would say it was.
                        JSONObject().apply {
                            put("engine", engine)
                            put("decision", info.decision)
                        }
                    }
                    else -> return@submit fail(
                        ERR_ENGINE_UNSUPPORTED,
                        RouterEngines.unsupportedMessage(engine),
                    )
                }
            }
        }

        override fun reset(callback: IVestaRouterCallback?) {
            // `reset` is the one operation protocol v2 does not name an engine on,
            // so the resident one answers. Falling back to Needle when NOTHING is
            // loaded is not a fallback between engines — there is no other candidate
            // — and it keeps a reset on an empty process behaving exactly as it did
            // before FunctionGemma existed, which the device procedure validated on
            // 2026-09-22 depends on.
            val target = loadedEngine ?: RouterEngines.NEEDLE
            submit(callback, "reset", target) {
                when (target) {
                    RouterEngines.NEEDLE -> {
                        val rc = NeedleNative.nativeReset()
                        if (rc < 0) {
                            return@submit fail(codeForNativeRc(rc, ERR_RESET), nativeDetail(rc))
                        }
                    }
                    RouterEngines.FUNCTION_GEMMA -> {
                        functionGemmaTouched = true
                        FunctionGemmaNative.reset()
                    }
                    else -> return@submit fail(
                        ERR_ENGINE_UNSUPPORTED,
                        RouterEngines.unsupportedMessage(target),
                    )
                }
                // Explicitly NOT clearing modelLoaded/initialized: a reset clears
                // turn state, and claiming it unloaded anything would be the single
                // most misleading thing this service could report.
                JSONObject().apply {
                    put("engine", target)
                    put("turnStateCleared", true)
                }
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
        engine: String?,
        body: () -> JSONObject,
    ) {
        val submittedAt = System.nanoTime()

        // PER ENGINE, and in this order.
        //
        // "This build does not host that engine" is a compile-time fact and must not
        // be reported as a library failure; "the library for that engine did not
        // load" is a device/ABI fact and must not be reported as an unsupported
        // engine. They send a reader to the build configuration and to the device
        // respectively, and only one of them is ever the right place to look.
        //
        // This replaces a single `if (!NeedleNative.available)` that gated EVERY
        // operation — correct with one engine, and wrong with two, because a build
        // whose Needle library is missing (every ABI the arm64-only vendor drop does
        // not cover) would refuse FunctionGemma calls under a code naming the wrong
        // library. `RouterEngineAvailability` asks exactly one runtime, so neither
        // engine's absence can block the other and neither is loaded to answer for
        // the other.
        if (!RouterEngines.hosts(engine)) {
            deliver(
                callback,
                fail(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
                    .withTiming(operation, 0, 0, queuedAhead = false),
            )
            return
        }
        if (engine == RouterEngines.FUNCTION_GEMMA) functionGemmaTouched = true
        val availability = RouterEngineAvailability.forEngine(engine)
        if (!availability.available) {
            deliver(
                callback,
                fail(ERR_NATIVE_LIBRARY, availability.failure ?: "the engine's native library not loaded")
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
            } catch (e: FunctionGemmaNative.Failure) {
                // The adapter reports a STAGE; the vocabulary lives here. Caught in
                // one place rather than at four call sites so that a new dispatch
                // branch cannot forget to map it and fall through to ERR_BRIDGE,
                // which would report every FunctionGemma fault as a plumbing bug.
                fail(RouterResultCodes.forStage(e.stage), e.message ?: e.stage.name)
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
        // Per-engine, alongside the two Needle fields rather than instead of them:
        // the debug procedure validated on 2026-09-22 reads those, and a rename
        // would break a report for no gain.
        put("engineAvailability", engineAvailabilityJson())
        put("memory", JSONObject(RouterProcessStats.snapshot()))
    }

    /**
     * One row per hosted engine, and a THIRD answer for one that has not been asked.
     *
     * `probed: false` rather than a guess, because finding out costs something real:
     * reading any member of `FunctionGemmaNative` runs its class initializer, which
     * maps ~20 MB of `liblitertlm_jni.so` into this process. A status poll — which
     * the developer screen makes on a timer — must not be what decides that a
     * Needle-only session carries LiteRT-LM's runtime as well.
     *
     * So availability is reported when it is already known and declared unknown when
     * it is not. The way to find out is to ask the engine to do something, which is
     * the one moment the cost is worth paying.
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
                put("probed", functionGemmaTouched)
                if (functionGemmaTouched) {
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
    /**
     * Where LiteRT-LM may keep whatever it caches between loads.
     *
     * The app's own cache directory, in a subdirectory of its own, so that clearing
     * it is an ordinary Android action and nothing here has to own an eviction
     * policy. Null when the platform gives no cache directory — the runtime takes
     * that and simply does without, which costs a slower second load and nothing
     * else.
     */
    private fun functionGemmaCacheDir(): java.io.File? {
        val base = cacheDir ?: return null
        val dir = java.io.File(base, "functiongemma")
        return if (dir.exists() || dir.mkdirs()) dir else null
    }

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
