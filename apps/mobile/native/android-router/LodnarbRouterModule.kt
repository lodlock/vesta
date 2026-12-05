package com.postcog.lodnarb

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * The LODNARB main process's client for the :router process.
 *
 * This module runs in the MAIN process and never touches Needle. It holds the
 * binding, the death watch and the per-call timeouts; everything about the
 * model itself lives on the far side of the Binder boundary in
 * LodnarbRouterService.
 *
 * It also deliberately touches nothing in LODNARB's existing model lifecycle. It
 * does not read model-registry state, does not ask llm-engine what is loaded
 * and does not hold a reference to anything that does. The spike's claim that
 * the router cannot disturb the chat model rests on there being no code path
 * between them, which is a property of this file being boring.
 *
 * Present only in a LODNARB_ENABLE_ROUTER=1 build — SystemActionsPackage looks it
 * up reflectively, exactly as it does the Qualcomm NPU module.
 */
class LodnarbRouterModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    private companion object {
        const val TAG = "LodnarbRouterClient"

        const val ERR_SERVICE_UNAVAILABLE = "ERR_SERVICE_UNAVAILABLE"
        const val ERR_SERVICE_DIED = "ERR_SERVICE_DIED"
        const val ERR_TIMEOUT = "ERR_TIMEOUT"
        const val ERR_BIND_FAILED = "ERR_BIND_FAILED"
        const val ERR_REMOTE = "ERR_REMOTE"

        /**
         * The caller named an engine this build's router process does not host.
         *
         * Rejected HERE, before any IPC: the answer is a compile-time fact
         * (RouterEngines.HOSTED) and binding, queueing and a round trip to be
         * told so would only make a configuration answer look like a runtime
         * failure. The service checks it again — it is the authority, and a client
         * that skipped the check must not get further than one that did not.
         */
        const val ERR_ENGINE_UNSUPPORTED = "ERR_ENGINE_UNSUPPORTED"

        /**
         * Protocol v3: the request itself was unusable, so nothing was sent.
         *
         * Not an engine fault, not a build fact, not unreadable output. See
         * `apps/mobile/lib/router-spike/errors.ts` for why each of those would send a
         * reader somewhere innocent.
         */
        const val ERR_INVALID_REQUEST = "ERR_INVALID_REQUEST"

        /**
         * The router was killed and nothing could confirm the process is gone.
         *
         * A third outcome on purpose. The previous code asked /proc, which an
         * app cannot read about another process on Android 10+, and reported
         * the resulting `false` as a confirmed death.
         */
        const val ERR_DEATH_UNVERIFIED = "ERR_DEATH_UNVERIFIED"

        /**
         * A development artifact location exists but this app cannot open it.
         *
         * Distinct from ERR_MODEL_MISSING on purpose (docs/BUGS.md #99): a directory
         * that `adb shell mkdir` created is owned by `shell`, mode 2770, and the app's
         * uid can neither list nor traverse it. `File.exists()` on a file inside it is
         * then false, which used to be reported as "missing" while the file was
         * sitting right there. The fix for the two is different: push the file vs.
         * let the app own the directory.
         */
        const val ERR_ARTIFACT_INACCESSIBLE = "ERR_ARTIFACT_INACCESSIBLE"

        /** Long enough for a 34 MB read plus needle_load on a cold page cache. */
        const val DEFAULT_LOAD_TIMEOUT_MS = 120_000L
        const val DEFAULT_CALL_TIMEOUT_MS = 30_000L
        const val PREPARE_TIMEOUT_MS = 240_000L
        const val BIND_TIMEOUT_MS = 10_000L

        /**
         * The model's fixed location. External-files storage, so the developer
         * can adb push it without root and without a 34 MB blob in the APK:
         *
         *   adb push needle3.cact \
         *     /sdcard/Android/data/com.postcog.lodnarb/files/needle/needle3.cact
         *
         * Nothing downloads it at runtime — an offline-first app does not fetch
         * a model the user did not ask for.
         */
        const val MODEL_SUBPATH = "needle/needle3.cact"

        /**
         * Where a FunctionGemma artifact is looked for when no path is supplied.
         *
         * A DIRECTORY, not a file, and that distinction is the whole point. LODNARB
         * hard-codes no model filename for this engine — not the sample
         * `tiny_garden.litertlm`, not anything — because the deployable router
         * artifact is named from its version (`routerArtifactFilename()`,
         * docs/router-model-contract.md §5) and the eventual model is expected to be
         * a LODNARB-specific fine-tune with a name nobody has chosen yet.
         *
         * So the convention is: put exactly one `.litertlm` here
         *
         *   adb push <whatever>.litertlm \
         *     /sdcard/Android/data/com.postcog.lodnarb/files/functiongemma/
         *
         * and it is found by extension. Two of them is refused rather than resolved
         * by sort order, because "it picked the other one" is not something a person
         * comparing two routing results would ever guess at. An explicit absolute
         * path always wins over this and is the non-developer path.
         */
        const val FUNCTION_GEMMA_SUBDIR = "functiongemma"
        const val FUNCTION_GEMMA_EXTENSION = ".litertlm"

        /**
         * How many connection events are kept.
         *
         * Enough for a long manual session of bind/kill/crash cycles. When it
         * overflows the oldest go, and the log says so, because a connection
         * whose cause fell off the front must be reported as unattributed
         * rather than attributed to the nearest surviving stamp.
         */
        const val CONNECT_LOG_CAPACITY = 64
    }

    override fun getName(): String = "LodnarbRouterModule"

    override fun initialize() {
        super.initialize()
        // The app creates its own development directories, so that an owner's
        // `adb push` lands in a directory this uid owns (docs/router-device-testing.md
        // §3). Never fatal: a failure is reported by status() as evidence.
        runCatching { ensureDevelopmentDirs() }
    }

    private val mainPid = Process.myPid()
    private val handler = Handler(Looper.getMainLooper())

    /** For the few genuinely blocking bits (waiting for a killed pid to be confirmed gone). */
    private val blocking = Executors.newSingleThreadExecutor { r -> Thread(r, "router-client") }

    @Volatile private var service: ILodnarbRouter? = null
    @Volatile private var routerPid: Int = -1
    @Volatile private var binding = false
    @Volatile private var lastDeathReason: String? = null

    private val pending = ConcurrentHashMap<Long, PendingCall>()
    private val callIds = AtomicLong(0)

    private var bindPromise: Promise? = null

    /**
     * Every connection-lifecycle event, with a monotonic timestamp. NO DURATION
     * IS COMPUTED HERE.
     *
     * The previous version stamped a start time in bind() and subtracted it in
     * onServiceConnected. That is wrong whenever the two are not a pair, and
     * they are not a pair on the path that matters: when the router process
     * dies while bound, ANDROID reconnects the still-live binding and
     * onServiceConnected fires with no bind of ours behind it. On device that
     * produced a reported "bind latency" of 75,926 ms — the wall-clock gap
     * between a manual bind and a later crash recovery, during which nothing
     * had taken any time at all.
     *
     * So this process records only what it witnessed and when. Pairing events
     * into a bind latency (or an auto-reconnect recovery time, which is a
     * DIFFERENT number) happens in lib/router-spike/connect.ts, where it can be
     * tested without a device.
     *
     * elapsedRealtime rather than nanoTime: it is monotonic AND counts deep
     * sleep, which a recovery interval spanning a screen-off must include.
     */
    private val connectLog = ArrayDeque<Pair<String, Long>>()
    @Volatile private var connectLogTruncated = false

    // ---- binding ---------------------------------------------------------------

    /** Appends one lifecycle event. Bounded, and it says so when it drops one. */
    @Synchronized
    private fun note(kind: String) {
        connectLog.addLast(kind to SystemClock.elapsedRealtime())
        while (connectLog.size > CONNECT_LOG_CAPACITY) {
            connectLog.removeFirst()
            // A truncated log can no longer show why its first connection
            // happened, and guessing would reintroduce exactly the invented
            // number this rewrite removed.
            connectLogTruncated = true
        }
    }

    @Synchronized
    private fun connectLogJson(): JSONArray = JSONArray().apply {
        for ((kind, at) in connectLog) {
            put(JSONObject().apply {
                put("kind", kind)
                put("at", at)
            })
        }
    }

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val remote = ILodnarbRouter.Stub.asInterface(binder)
            service = remote
            binding = false
            lastDeathReason = null
            note("connected")

            routerPid = try {
                remote.pid()
            } catch (e: Throwable) {
                -1
            }

            // The death watch is the whole point of using Binder. Without it a
            // killed :router would surface as calls that simply never came
            // back, and the crash-isolation test would be unreadable.
            try {
                binder?.linkToDeath(deathRecipient, 0)
            } catch (e: Throwable) {
                android.util.Log.w(TAG, "linkToDeath failed", e)
            }

            android.util.Log.i(TAG, "bound to :router pid=$routerPid")

            bindPromise?.let { promise ->
                bindPromise = null
                promise.resolve(connectionInfo())
            }
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            // The process died while bound. Android will normally rebind on its
            // own (the binding is still live), and onServiceConnected fires
            // again with a NEW pid — which is exactly the observation the crash
            // test wants, so nothing here tries to prevent it.
            onRouterGone("service disconnected (process died while bound)")
        }
    }

    private val deathRecipient = IBinder.DeathRecipient {
        onRouterGone("binder died")
    }

    private fun onRouterGone(reason: String) {
        android.util.Log.w(TAG, "router gone: $reason")
        // A single death can arrive twice — the death recipient and
        // onServiceDisconnected both fire. One event per death, so the recovery
        // interval is measured from when the process actually went.
        val firstNotice = service != null
        service = null
        lastDeathReason = reason
        if (firstNotice) note("disconnected")

        // Every in-flight call is now unanswerable. Failing them explicitly is
        // the difference between a reported crash and a hung debug screen.
        val stranded = pending.values.toList()
        pending.clear()
        stranded.forEach { it.fail(ERR_SERVICE_DIED, reason) }

        bindPromise?.let { promise ->
            bindPromise = null
            promise.reject(ERR_SERVICE_DIED, reason)
        }
    }

    @ReactMethod
    fun bind(promise: Promise) {
        if (service != null) {
            // Already bound: nothing was bound here, so nothing is timed here.
            promise.resolve(connectionInfo(alreadyBound = true))
            return
        }
        if (binding) {
            promise.reject(ERR_BIND_FAILED, "a bind is already in progress")
            return
        }

        bindPromise = promise
        binding = true
        note("bind_requested")

        val context: Context = reactApplicationContext
        val intent = Intent(context, LodnarbRouterService::class.java)

        // BIND_AUTO_CREATE starts the process if it is not running. No
        // foreground service and no notification: the router is only alive
        // while the debug screen holds it, which keeps the spike from quietly
        // changing LODNARB's background behaviour.
        val started = try {
            context.bindService(intent, connection, Context.BIND_AUTO_CREATE)
        } catch (e: Throwable) {
            false
        }

        if (!started) {
            binding = false
            bindPromise = null
            note("bind_failed")
            promise.reject(ERR_BIND_FAILED, "bindService returned false")
            return
        }

        handler.postDelayed({
            if (binding && bindPromise === promise) {
                binding = false
                bindPromise = null
                // The request is over and was never answered. Recording that is
                // what stops a later, unrelated connection from being measured
                // against this stamp.
                note("bind_failed")
                promise.reject(ERR_TIMEOUT, "router did not connect within ${BIND_TIMEOUT_MS}ms")
            }
        }, BIND_TIMEOUT_MS)
    }

    @ReactMethod
    fun unbind(promise: Promise) {
        doUnbind()
        promise.resolve(connectionInfo())
    }

    private fun doUnbind() {
        try {
            reactApplicationContext.unbindService(connection)
        } catch (e: Throwable) {
            // Not bound, or already torn down. Both are fine here.
            android.util.Log.d(TAG, "unbindService: ${e.message}")
        }
        service = null
        binding = false
        // A deliberate unbind is not a death, so no later connection may be
        // reported as a recovery from it.
        note("unbound")
    }

    // ---- operations ------------------------------------------------------------

    @ReactMethod
    fun status(promise: Promise) {
        val remote = service
        val out = JSONObject()
        out.put("mainPid", mainPid)
        out.put("bound", remote != null)
        out.put("connectLog", connectLogJson())
        out.put("connectLogTruncated", connectLogTruncated)
        out.put("lastDeathReason", lastDeathReason ?: JSONObject.NULL)
        out.put("mainMemory", JSONObject(RouterProcessStats.snapshot()))
        out.put("defaultModelPath", defaultModelFile()?.absolutePath ?: JSONObject.NULL)
        out.put("modelPresent", defaultModelFile()?.exists() ?: false)
        out.put("modelSizeBytes", defaultModelFile()?.takeIf { it.exists() }?.length() ?: JSONObject.NULL)
        // Raw filesystem evidence for both development locations. Classified in
        // TypeScript (lib/router-spike/artifact-access.ts) into present / missing /
        // inaccessible / ambiguous; nothing here is a verdict.
        out.put("developmentArtifacts", developmentArtifactEvidence())
        out.put("routerPid", if (routerPid > 0) routerPid else JSONObject.NULL)
        out.put("processSeparated", routerPid > 0 && routerPid != mainPid)

        // Answered WITHOUT binding, because it is a build fact rather than session
        // state. Settings has to be able to say which routing backends this build
        // can run before anything has been started, and binding to a service to
        // find out would make an availability row cost a process launch.
        out.put("hostedEngines", org.json.JSONArray(RouterEngines.HOSTED))
        out.put("protocolVersion", RouterEngines.PROTOCOL_VERSION)
        // This client's host-control version, a build fact. The SERVICE reports its
        // own in `router.hostControlVersion`; the coordinator requires both.
        out.put("hostControlVersion", RouterHostControl.VERSION)

        // EVIDENCE, not a verdict. resolveLiveness() in TypeScript decides, and
        // it has a third answer: a /proc miss is unreadable, not dead. The row
        // this feeds used to say "Router alive: no" about a process that was
        // answering IPC at the time.
        val evidence = JSONObject(
            RouterProcessStats.livenessEvidence(reactApplicationContext, routerPid, remote?.asBinder())
        )
        evidence.put("observedDeath", lastDeathReason ?: JSONObject.NULL)
        out.put("routerLivenessEvidence", evidence)

        if (remote == null) {
            out.put("router", JSONObject.NULL)
            promise.resolve(out.toString())
            return
        }

        try {
            val routerStatus = JSONObject(remote.status())
            out.put("router", routerStatus)
            // Lifted to the top level so a caller asking "which engine produced
            // this" does not have to know whether the answer lives in the client's
            // view or the host's. Absent when nothing is loaded — never defaulted
            // to the engine we expected.
            out.put("engine", routerStatus.opt("engine") ?: JSONObject.NULL)
        } catch (e: Throwable) {
            out.put("router", JSONObject.NULL)
            out.put("routerStatusError", e.message ?: e.javaClass.simpleName)
        }
        promise.resolve(out.toString())
    }

    @ReactMethod
    fun loadModel(engine: String?, modelPath: String?, promise: Promise) {
        if (!RouterEngines.hosts(engine)) {
            promise.reject(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
            return
        }
        val remote = service ?: return promise.reject(ERR_SERVICE_UNAVAILABLE, "router is not bound")
        val explicit = modelPath?.takeIf { it.isNotBlank() }
        val path = explicit ?: when (val resolved = developmentArtifact(engine)) {
            is ArtifactPath.Found -> resolved.path
            is ArtifactPath.Inaccessible -> {
                promise.reject(ERR_ARTIFACT_INACCESSIBLE, resolved.reason)
                return
            }
            is ArtifactPath.None -> {
                // Reached when the engine has no development convention of its own,
                // or the convention found nothing / found too much. Every one of
                // those is answered with the reason rather than with a guess: the
                // alternative is loading a file the caller did not name.
                promise.reject(ERR_SERVICE_UNAVAILABLE, resolved.reason)
                return
            }
        }
        call(promise, DEFAULT_LOAD_TIMEOUT_MS) { cb -> remote.loadModel(engine, path, cb) }
    }

    @ReactMethod
    fun initRouter(
        engine: String?,
        systemPrompt: String?,
        toolsJson: String?,
        toolIndexPath: String?,
        promise: Promise,
    ) {
        if (!RouterEngines.hosts(engine)) {
            promise.reject(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
            return
        }
        val remote = service ?: return promise.reject(ERR_SERVICE_UNAVAILABLE, "router is not bound")
        call(promise, DEFAULT_CALL_TIMEOUT_MS) { cb ->
            remote.initRouter(engine, systemPrompt.orEmpty(), toolsJson.orEmpty(), toolIndexPath, cb)
        }
    }

    /**
     * One completion, protocol v3: the turn's frozen instant travels with it.
     *
     * Validated here as well as in `:router`, before any IPC, because the answer
     * needs no engine and because a client that skipped the check must not get
     * further than one that did not — the same arrangement `engine` has. The two
     * checks are not redundant in substance: this one runs `java.time` in the main
     * process against a context the TypeScript layer built out of ICU, so a
     * disagreement between those libraries is caught rather than assumed away.
     */
    @ReactMethod
    fun complete(
        engine: String?,
        input: String?,
        referenceTime: String?,
        timeZone: String?,
        maxNewTokens: Int,
        bufferCapacity: Int,
        promise: Promise,
    ) {
        if (!RouterEngines.hosts(engine)) {
            promise.reject(ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
            return
        }
        RouterTemporalContext.problem(referenceTime, timeZone)?.let {
            promise.reject(ERR_INVALID_REQUEST, it)
            return
        }
        if (input.isNullOrBlank()) {
            promise.reject(ERR_INVALID_REQUEST, "input is empty")
            return
        }
        val remote = service ?: return promise.reject(ERR_SERVICE_UNAVAILABLE, "router is not bound")
        call(promise, DEFAULT_CALL_TIMEOUT_MS) { cb ->
            remote.complete(engine, input, referenceTime, timeZone, maxNewTokens, bufferCapacity, cb)
        }
    }

    /**
     * Host-control v1 preparation. Passed through as one opaque JSON request: the
     * `:router` service parses, validates and verifies all of it, and is the only
     * authority on whether it holds. Nothing here reads the artifact.
     *
     * The timeout covers two full SHA-256 passes plus a load, so it is longer than a
     * bare load's. As with every call here, a timeout does not cancel the work.
     */
    @ReactMethod
    fun prepareSession(requestJson: String?, promise: Promise) {
        val remote = service ?: return promise.reject(ERR_SERVICE_UNAVAILABLE, "router is not bound")
        call(promise, PREPARE_TIMEOUT_MS) { cb -> remote.prepareSession(requestJson.orEmpty(), cb) }
    }

    @ReactMethod
    fun reset(promise: Promise) {
        val remote = service ?: return promise.reject(ERR_SERVICE_UNAVAILABLE, "router is not bound")
        call(promise, DEFAULT_CALL_TIMEOUT_MS) { cb -> remote.reset(cb) }
    }

    // ---- process control --------------------------------------------------------

    /**
     * The controlled unload: unbind, then kill the process from the main one.
     *
     * Same UID, so Process.killProcess works without the router cooperating —
     * which is the point. A kill that needed the router to still be healthy
     * would not be an unload primitive, it would be a request.
     *
     * Order matters. Unbinding FIRST removes the last client, so Android has no
     * reason to bring the service back; killing while still bound is the other
     * test, and it lives in simulateCrash().
     */
    @ReactMethod
    fun killRouter(promise: Promise) {
        val pid = routerPid
        if (pid <= 0) {
            promise.reject(ERR_SERVICE_UNAVAILABLE, "no known router pid")
            return
        }

        val context = reactApplicationContext
        val before = RouterProcessStats.livenessVerdict(context, pid, service?.asBinder())
        doUnbind()
        Process.killProcess(pid)

        blocking.execute {
            // Polled rather than assumed, because "we called kill" and "the
            // process is gone" are different claims and the spike is
            // specifically about the second one.
            //
            // The loop waits for a confirmed "dead", NOT for "not alive".
            // /proc is unreadable across processes on Android 10+, so "not
            // alive" is reachable while the router is still running and a loop
            // written that way would exit immediately and report a death it
            // never saw. The binder is gone by now, so the confirmation comes
            // from ActivityManager's list of this app's own processes.
            val deadline = System.currentTimeMillis() + 2_000
            var verdict = RouterProcessStats.livenessVerdict(context, pid, null)
            while (verdict != "dead" && System.currentTimeMillis() < deadline) {
                Thread.sleep(25)
                verdict = RouterProcessStats.livenessVerdict(context, pid, null)
            }

            val out = JSONObject().apply {
                put(
                    "code",
                    when (verdict) {
                        "dead" -> "OK"
                        "alive" -> ERR_SERVICE_UNAVAILABLE
                        // Killed, and nothing available could confirm it. Not a
                        // failure and not a success: a kill whose outcome was
                        // not observed must not be reported as one that was.
                        else -> ERR_DEATH_UNVERIFIED
                    },
                )
                put("killedPid", pid)
                put("livenessBefore", before)
                put("livenessAfter", verdict)
                put("mainPid", mainPid)
                put("mainAlive", true)
                put("mainMemory", JSONObject(RouterProcessStats.snapshot()))
            }
            routerPid = -1
            lastDeathReason = "killed by main process"
            promise.resolve(out.toString())
        }
    }

    /**
     * The uncontrolled death: the router kills itself while we are still bound.
     *
     * Models an OOM kill. Android's own behaviour then applies — it may restart
     * the service to honour the live binding — and observing that is the point,
     * so nothing here tries to suppress it.
     */
    @ReactMethod
    fun simulateCrash(delayMs: Int, promise: Promise) {
        val remote = service ?: return promise.reject(ERR_SERVICE_UNAVAILABLE, "router is not bound")
        val pid = routerPid
        try {
            remote.simulateCrash(delayMs)
            promise.resolve(
                JSONObject().apply {
                    put("code", "OK")
                    put("targetPid", pid)
                    put("delayMs", delayMs)
                    put("note", "binding left in place; Android may restart the service")
                }.toString()
            )
        } catch (e: Throwable) {
            promise.reject(ERR_REMOTE, e.message ?: e.javaClass.simpleName)
        }
    }

    // ---- call plumbing -----------------------------------------------------------

    /** The outcome of looking for an artifact nobody named. Never a guess. */
    private sealed interface ArtifactPath {
        data class Found(val path: String) : ArtifactPath
        data class None(val reason: String) : ArtifactPath
        /** It may well be there; this uid cannot open the way to it. Never "missing". */
        data class Inaccessible(val reason: String) : ArtifactPath
    }

    /**
     * The development push location for an engine, when it has a convention.
     *
     * DEVELOPMENT ONLY. There is no download, verification, activation or rollback
     * for a router artifact yet (docs/router-backends.md §6 item 1), so today a
     * model is pushed to a known place and loaded from the developer screen. When
     * the install path exists, callers pass an absolute path and none of this is
     * reached.
     *
     * Needle's convention is a fixed filename and is UNCHANGED — the device
     * procedure validated on 2026-09-22 depends on it. FunctionGemma's is a
     * directory plus an extension, because its deployable artifact's filename comes
     * from its version and is not something this app may assume.
     */
    private fun developmentArtifact(engine: String?): ArtifactPath {
        val external = reactApplicationContext.getExternalFilesDir(null)
            ?: return ArtifactPath.None("this device gave the app no external files directory")

        runCatching { ensureDevelopmentDirs() }

        return when (engine) {
            RouterEngines.NEEDLE -> {
                val file = File(external, MODEL_SUBPATH)
                inaccessibleReason(file.parentFile!!)?.let { return ArtifactPath.Inaccessible(it) }
                if (statErrno(file) == OsConstants.EACCES) {
                    return ArtifactPath.Inaccessible("${file.absolutePath} exists but this app may not stat it")
                }
                ArtifactPath.Found(file.absolutePath)
            }

            RouterEngines.FUNCTION_GEMMA -> {
                val dir = File(external, FUNCTION_GEMMA_SUBDIR)
                inaccessibleReason(dir)?.let { return ArtifactPath.Inaccessible(it) }
                val candidates = dir.listFiles { file ->
                    file.isFile && file.name.endsWith(FUNCTION_GEMMA_EXTENSION, ignoreCase = true)
                }?.sortedBy { it.name } ?: emptyList()

                when (candidates.size) {
                    0 -> ArtifactPath.None(
                        "no $FUNCTION_GEMMA_EXTENSION artifact in ${dir.absolutePath}; " +
                            "push one there or pass an absolute path",
                    )
                    1 -> ArtifactPath.Found(candidates[0].absolutePath)
                    // Refused, not resolved. Picking the first would make which model
                    // answered a question about sort order.
                    else -> ArtifactPath.None(
                        "${candidates.size} $FUNCTION_GEMMA_EXTENSION artifacts in " +
                            "${dir.absolutePath} (${candidates.joinToString(", ") { it.name }}); " +
                            "pass an absolute path to choose one",
                    )
                }
            }

            else -> ArtifactPath.None("no development artifact convention for \"$engine\"")
        }
    }

    // ---- development storage: ownership and evidence --------------------------

    /**
     * Creates `files/needle/` and `files/functiongemma/` when they do not exist.
     *
     * Only creates. An existing entry is never chmod-ed, renamed, replaced or
     * deleted, whoever owns it — that is the owner's call (the procedure in
     * docs/router-device-testing.md §3 says how). Returns what it created.
     */
    private fun ensureDevelopmentDirs(): List<String> {
        val external = reactApplicationContext.getExternalFilesDir(null) ?: return emptyList()
        val created = mutableListOf<String>()
        for (sub in listOf(File(MODEL_SUBPATH).parent!!, FUNCTION_GEMMA_SUBDIR)) {
            val dir = File(external, sub)
            if (statErrno(dir) == OsConstants.ENOENT && dir.mkdir()) created += dir.absolutePath
        }
        return created
    }

    /** 0 when stat succeeds, else the errno. ENOENT and EACCES are different facts. */
    private fun statErrno(file: File): Int = try {
        Os.stat(file.absolutePath); 0
    } catch (e: ErrnoException) {
        e.errno
    }

    private fun accessOk(file: File, mode: Int): Boolean = try {
        Os.access(file.absolutePath, mode)
    } catch (e: ErrnoException) {
        false
    }

    /**
     * Why this uid cannot list/traverse [dir], or null when it can (or [dir] is absent,
     * which is a different answer handled by the caller).
     */
    private fun inaccessibleReason(dir: File): String? {
        val st = try { Os.stat(dir.absolutePath) } catch (e: ErrnoException) {
            return if (e.errno == OsConstants.ENOENT) null
            else "${dir.absolutePath} cannot be inspected (errno ${e.errno})"
        }
        if (accessOk(dir, OsConstants.R_OK or OsConstants.X_OK)) return null
        return "${dir.absolutePath} exists but this app (uid ${Process.myUid()}) cannot open it; " +
            "it is owned by uid ${st.st_uid}, mode ${Integer.toOctalString(st.st_mode and 0x0fff)}. " +
            "It was probably created by `adb shell mkdir` (docs/router-device-testing.md §3)"
    }

    /** One path's evidence. No conclusion. */
    private fun pathEvidence(file: File): JSONObject = JSONObject().apply {
        put("path", file.absolutePath)
        try {
            val st = Os.stat(file.absolutePath)
            put("statErrno", 0)
            put("ownerUid", st.st_uid)
            put("mode", st.st_mode and 0x0fff)
            put("isDirectory", OsConstants.S_ISDIR(st.st_mode))
            put("sizeBytes", if (OsConstants.S_ISREG(st.st_mode)) st.st_size else JSONObject.NULL)
            put("readable", accessOk(file, OsConstants.R_OK))
            put("searchable", accessOk(file, OsConstants.X_OK))
        } catch (e: ErrnoException) {
            put("statErrno", e.errno)
            put("statError", if (e.errno == OsConstants.ENOENT) "ENOENT"
                else if (e.errno == OsConstants.EACCES) "EACCES" else "errno ${e.errno}")
        }
    }

    private fun developmentArtifactEvidence(): JSONObject {
        val created = runCatching { ensureDevelopmentDirs() }.getOrDefault(emptyList())
        val out = JSONObject()
        out.put("appUid", Process.myUid())
        out.put("createdNow", JSONArray(created))
        val external = reactApplicationContext.getExternalFilesDir(null)
        if (external == null) {
            out.put("externalFilesDir", JSONObject.NULL)
            return out
        }
        out.put("externalFilesDir", pathEvidence(external))
        val needleFile = File(external, MODEL_SUBPATH)
        out.put(RouterEngines.NEEDLE, JSONObject().apply {
            put("directory", pathEvidence(needleFile.parentFile!!))
            put("file", pathEvidence(needleFile))
        })
        val gemmaDir = File(external, FUNCTION_GEMMA_SUBDIR)
        out.put(RouterEngines.FUNCTION_GEMMA, JSONObject().apply {
            put("directory", pathEvidence(gemmaDir))
            // null = the directory could not be listed; [] = listed and empty.
            val listed = gemmaDir.listFiles { f -> f.name.endsWith(FUNCTION_GEMMA_EXTENSION, ignoreCase = true) }
            put("candidates", listed?.sortedBy { it.name }?.let { files ->
                JSONArray().apply { files.forEach { put(pathEvidence(it)) } }
            } ?: JSONObject.NULL)
        })
        return out
    }

    /** Needle's fixed development path, for the status report. Unchanged. */
    private fun defaultModelFile(): File? {
        val dir = reactApplicationContext.getExternalFilesDir(null) ?: return null
        return File(dir, MODEL_SUBPATH)
    }

    /**
     * The reply to bind()/unbind().
     *
     * Carries NO latency. The previous version put a `bindMs` here, computed
     * from a start stamp that an automatic reconnection had no right to; the
     * timings now come from the connection log via status(), where the pairing
     * is explicit. `alreadyBound` exists so an early return is distinguishable
     * from a bind that actually happened.
     */
    private fun connectionInfo(alreadyBound: Boolean = false): String = JSONObject().apply {
        put("code", "OK")
        put("bound", service != null)
        put("alreadyBound", alreadyBound)
        put("mainPid", mainPid)
        put("routerPid", if (routerPid > 0) routerPid else JSONObject.NULL)
        put("processSeparated", routerPid > 0 && routerPid != mainPid)
    }.toString()

    /**
     * Issues one oneway call and arms a timeout for it.
     *
     * A timeout does NOT cancel the native work — Needle has no cancellation
     * entry point, so the completion keeps running in :router and its callback
     * will simply find no pending entry. The envelope says so, because a
     * timeout that implied cancellation would be the wrong thing to believe
     * when deciding whether to kill the process.
     */
    private fun call(promise: Promise, timeoutMs: Long, dispatch: (ILodnarbRouterCallback) -> Unit) {
        val id = callIds.incrementAndGet()
        val startedAt = System.nanoTime()
        val entry = PendingCall(promise, startedAt)
        pending[id] = entry

        val timeout = Runnable {
            if (pending.remove(id) != null) {
                entry.fail(
                    ERR_TIMEOUT,
                    "no result within ${timeoutMs}ms; the native call may still be running in :router",
                )
            }
        }
        handler.postDelayed(timeout, timeoutMs)

        val callback = object : ILodnarbRouterCallback.Stub() {
            override fun onResult(resultJson: String?) {
                handler.removeCallbacks(timeout)
                if (pending.remove(id) == null) return  // already timed out or died
                entry.succeed(resultJson.orEmpty(), (System.nanoTime() - startedAt) / 1_000_000)
            }
        }

        try {
            dispatch(callback)
        } catch (e: Throwable) {
            handler.removeCallbacks(timeout)
            pending.remove(id)
            entry.fail(ERR_REMOTE, e.message ?: e.javaClass.simpleName)
        }
    }

    /** One outstanding request. Resolves exactly once, whatever happens to it. */
    private class PendingCall(private val promise: Promise, val startedAt: Long) {
        private val settled = AtomicBoolean(false)

        fun succeed(resultJson: String, roundTripMs: Long) {
            if (!settled.compareAndSet(false, true)) return
            // roundTripMs is added HERE and not in the service, because only
            // the main process can see the IPC hop it measures.
            val out = try {
                JSONObject(resultJson).apply { put("roundTripMs", roundTripMs) }.toString()
            } catch (e: Throwable) {
                JSONObject().apply {
                    put("code", "ERR_MALFORMED_ENVELOPE")
                    put("error", "router returned an unparseable envelope")
                    put("raw", resultJson)
                    put("roundTripMs", roundTripMs)
                }.toString()
            }
            promise.resolve(out)
        }

        fun fail(code: String, message: String) {
            if (!settled.compareAndSet(false, true)) return
            promise.reject(code, message)
        }
    }
}
