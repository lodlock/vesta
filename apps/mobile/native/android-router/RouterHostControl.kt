package com.postcog.lodnarb

import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.security.MessageDigest

/**
 * Host-control v1: the `:router` process's account of what it is running, and the
 * one atomic way to make it run the selected router model.
 *
 * WHY A SECOND VERSION NUMBER
 *
 * `RouterEngines.PROTOCOL_VERSION` (3) is the INFERENCE protocol: what a completion
 * request carries and what a reply means. A router model's manifest pins it by
 * equality (`lib/router-model/compat.ts`), so moving it would make the deployed
 * FunctionGemma r2e2 release incompatible for a change that does not touch a single
 * byte the model sees. Lifecycle, identity, preparation and service state are a
 * different interface with a different reader — the session coordinator in
 * `lib/router-lifecycle/session.ts` — so they are versioned separately. The owner
 * approved this split on 2026-10-31 (Phase 2A).
 *
 * WHAT THE IDENTITY CLAIMS, AND WHAT IT DOES NOT
 *
 * Every digest in [RouterResidentState.snapshotJson] is computed HERE, by this
 * service, over bytes it held: the artifact file it opened, the system prompt and
 * the tool-surface strings it handed the engine. A caller's expected digest is
 * compared with them and never copied into them. That is `evidence:
 * "service-observed"` and it is the strongest claim this process can make. Neither
 * Needle's C API nor LiteRT-LM reports what it rendered internally, so nothing here
 * says what the ENGINE executed — only what the service gave it.
 *
 * Pure JVM: no android.* import, so the state machine is unit-tested off device
 * (`test/RouterHostCoreTest.kt`). The service supplies the pid and the engines.
 */
internal object RouterHostControl {
    /** Mirrors `ROUTER_HOST_CONTROL_VERSION` in `lib/router/host-control.ts`. */
    const val VERSION = 1

    /** The evidence class of every digest this process reports. */
    const val EVIDENCE = "service-observed"
}

/** SHA-256, lowercase hex. Pinned against the same vectors as `lib/crypto/sha256.ts`. */
internal object RouterSha256 {
    private val HEX = "0123456789abcdef".toCharArray()

    data class FileDigest(val sizeBytes: Long, val sha256: String)

    fun hex(bytes: ByteArray): String {
        val out = CharArray(bytes.size * 2)
        for ((i, b) in bytes.withIndex()) {
            val v = b.toInt() and 0xff
            out[i * 2] = HEX[v ushr 4]
            out[i * 2 + 1] = HEX[v and 0x0f]
        }
        return String(out)
    }

    fun ofBytes(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))

    /** The exact UTF-8 bytes of [text], the encoding `sha256Utf8` uses on the TypeScript side. */
    fun ofUtf8(text: String): String = ofBytes(text.toByteArray(Charsets.UTF_8))

    /** Streams the file once; the size is the number of bytes actually hashed. */
    @Throws(IOException::class)
    fun ofFile(file: File): FileDigest {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(1 shl 20)
        var total = 0L
        FileInputStream(file).use { stream ->
            while (true) {
                val n = stream.read(buffer)
                if (n < 0) break
                digest.update(buffer, 0, n)
                total += n
            }
        }
        return FileDigest(total, hex(digest.digest()))
    }
}

/**
 * What `:router` holds, under which generation, as one lock-protected record.
 *
 * THE RULE THAT FIXES D1–D3
 *
 * Every host mutation calls a `begin*` method FIRST. It advances [generation] and
 * clears the identity the mutation can invalidate, before any work that can fail.
 * Valid identity is written back only by a `publish*` call after the native step
 * succeeded, and only under the token the same mutation got from `begin*`. So:
 *
 *   - a load that throws leaves nothing loaded and nothing initialized (D1, D3);
 *   - an init that throws leaves nothing initialized, and never the previous
 *     prompt and tools (D2);
 *   - any mutation, from any caller, in any JS runtime, moves the generation that
 *     a prepared session recorded (D4).
 *
 * Synchronized rather than volatile fields: a status read must see one coherent
 * record, never a generation from one mutation and digests from another. Nothing
 * here runs native code, so the lock is held for microseconds.
 */
internal class RouterResidentState(val instanceId: String, private val pid: Int) {

    /** Proof that a publish belongs to the mutation that began it. */
    class Token internal constructor(internal val generation: Long)

    /** The init half of the identity, kept aside across a turn-state reset. */
    data class InitIdentity(
        val systemPromptSha256: String?,
        val toolSurfaceSha256: String?,
        val prefixTokens: Int,
        val sessionPrepared: Boolean,
    )

    data class Snapshot(
        val instanceId: String,
        val pid: Int,
        val initGeneration: Long,
        val engine: String?,
        val modelPath: String?,
        val modelLoaded: Boolean,
        val artifact: RouterSha256.FileDigest?,
        val initialized: Boolean,
        val systemPromptSha256: String?,
        val toolSurfaceSha256: String?,
        val prefixTokens: Int,
        val sessionPrepared: Boolean,
        val retired: Boolean,
    )

    private var generation = 0L
    private var engine: String? = null
    private var modelPath: String? = null
    private var modelLoaded = false
    private var artifact: RouterSha256.FileDigest? = null
    private var initialized = false
    private var systemPromptSha256: String? = null
    private var toolSurfaceSha256: String? = null
    private var prefixTokens = -1
    private var sessionPrepared = false
    private var retired = false

    private fun clearInit() {
        initialized = false
        systemPromptSha256 = null
        toolSurfaceSha256 = null
        prefixTokens = -1
        sessionPrepared = false
    }

    private fun clearLoad() {
        engine = null
        modelPath = null
        modelLoaded = false
        artifact = null
    }

    /** A load or a preparation: nothing is loaded or initialized until it publishes. */
    @Synchronized
    fun beginLoad(): Token {
        generation += 1
        clearLoad()
        clearInit()
        return Token(generation)
    }

    /** An init: the weights stay, the initialization does not. */
    @Synchronized
    fun beginInit(): Token {
        generation += 1
        clearInit()
        return Token(generation)
    }

    /**
     * A turn-state reset: the generation moves and the init identity is withheld
     * until the reset succeeds. A failed reset leaves the host not initialized —
     * a reset whose outcome is unknown must not leave an apparently valid session.
     */
    @Synchronized
    fun beginReset(): Pair<Token, InitIdentity?> {
        val stash = if (initialized) {
            InitIdentity(systemPromptSha256, toolSurfaceSha256, prefixTokens, sessionPrepared)
        } else {
            null
        }
        generation += 1
        clearInit()
        return Token(generation) to stash
    }

    private fun current(token: Token): Boolean = !retired && token.generation == generation

    @Synchronized
    fun publishLoaded(token: Token, engine: String, path: String): Boolean {
        if (!current(token)) return false
        this.engine = engine
        this.modelPath = path
        this.modelLoaded = true
        this.artifact = null
        return true
    }

    /** The artifact digest, published only after the post-load re-verification. */
    @Synchronized
    fun publishArtifact(token: Token, digest: RouterSha256.FileDigest): Boolean {
        if (!current(token) || !modelLoaded) return false
        artifact = digest
        return true
    }

    /** The engine released its weights after a failed verification. */
    @Synchronized
    fun publishUnloaded(token: Token): Boolean {
        if (!current(token)) return false
        clearLoad()
        clearInit()
        return true
    }

    @Synchronized
    fun publishInitialized(
        token: Token,
        systemPromptSha256: String,
        toolSurfaceSha256: String,
        prefixTokens: Int,
        sessionPrepared: Boolean,
    ): Boolean {
        if (!current(token) || !modelLoaded) return false
        this.initialized = true
        this.systemPromptSha256 = systemPromptSha256
        this.toolSurfaceSha256 = toolSurfaceSha256
        this.prefixTokens = prefixTokens
        this.sessionPrepared = sessionPrepared
        return true
    }

    @Synchronized
    fun restoreAfterReset(token: Token, stash: InitIdentity?): Boolean {
        if (!current(token) || stash == null || !modelLoaded) return false
        initialized = true
        systemPromptSha256 = stash.systemPromptSha256
        toolSurfaceSha256 = stash.toolSurfaceSha256
        prefixTokens = stash.prefixTokens
        sessionPrepared = stash.sessionPrepared
        return true
    }

    /** The service instance is going away. Nothing it holds may be reported as current again. */
    @Synchronized
    fun retire() {
        retired = true
        generation += 1
        clearLoad()
        clearInit()
    }

    @Synchronized
    fun snapshot(): Snapshot = Snapshot(
        instanceId = instanceId,
        pid = pid,
        initGeneration = generation,
        engine = engine,
        modelPath = modelPath,
        modelLoaded = modelLoaded,
        artifact = artifact,
        initialized = initialized,
        systemPromptSha256 = systemPromptSha256,
        toolSurfaceSha256 = toolSurfaceSha256,
        prefixTokens = prefixTokens,
        sessionPrepared = sessionPrepared,
        retired = retired,
    )

    /** The `hostControl` object carried by `status()` and by every envelope. */
    fun snapshotJson(): JSONObject = snapshot().toJson()
}

internal fun RouterResidentState.Snapshot.toJson(): JSONObject = JSONObject().apply {
    put("version", RouterHostControl.VERSION)
    put("evidence", RouterHostControl.EVIDENCE)
    put("instanceId", instanceId)
    put("pid", pid)
    put("initGeneration", initGeneration)
    put("engine", engine ?: JSONObject.NULL)
    put("modelPath", modelPath ?: JSONObject.NULL)
    put("modelLoaded", modelLoaded)
    put(
        "artifact",
        artifact?.let { JSONObject().put("sha256", it.sha256).put("sizeBytes", it.sizeBytes) }
            ?: JSONObject.NULL,
    )
    put("initialized", initialized)
    put("systemPromptSha256", systemPromptSha256 ?: JSONObject.NULL)
    put("toolSurfaceSha256", toolSurfaceSha256 ?: JSONObject.NULL)
    put("sessionPrepared", sessionPrepared)
    put("retired", retired)
}

/** An engine step that failed with a wire code. Thrown by a [RouterEngineDriver]. */
internal class RouterEngineFault(val code: String, message: String) : Exception(message)

/**
 * The engines, as the host core sees them.
 *
 * `LodnarbRouterService` implements it over `NeedleNative` and `FunctionGemmaNative`;
 * the JVM tests implement it with fakes that fail on command. Every method runs on
 * the router's single native worker thread.
 */
internal interface RouterEngineDriver {
    /** Opens the artifact. Throws [RouterEngineFault]. Returns fields for the envelope. */
    fun load(engine: String, path: String): JSONObject

    /** Declares the prompt and tools. Throws [RouterEngineFault]. May report `prefixTokens`. */
    fun init(engine: String, systemPrompt: String, toolsJson: String, toolIndexPath: String?): JSONObject

    /** Clears turn state. Throws [RouterEngineFault]. */
    fun reset(engine: String)

    /** Releases the engine's weights where the runtime can. False where it cannot (Needle). */
    fun release(engine: String): Boolean

    /**
     * Engines whose weights are resident in this PROCESS and cannot be released —
     * whichever service instance loaded them. Needle has no unload, so once
     * `needle_load` has run, only process death clears it.
     */
    fun unreleasableResidents(): Set<String>
}

/** A host-control v1 `prepareSession` request, validated. */
internal data class RouterPrepareRequest(
    val requestId: String,
    val engine: String,
    val artifactPath: String,
    val artifactSha256: String,
    val artifactSizeBytes: Long,
    val contractSystemPromptSha256: String,
    val contractToolSurfaceSha256: String,
    val manifestSystemPromptSha256: String,
    val manifestToolSurfaceSha256: String,
    val systemPrompt: String,
    val toolsJson: String,
) {
    sealed interface Parsed {
        data class Ok(val request: RouterPrepareRequest) : Parsed
        data class Refused(val requestId: String?, val code: String, val reason: String) : Parsed
    }

    companion object {
        private val HEX64 = Regex("^[0-9a-f]{64}$")

        fun parse(json: String?): Parsed {
            val doc = try {
                JSONObject(json.orEmpty())
            } catch (e: Throwable) {
                return Parsed.Refused(null, RouterResultCodes.ERR_INVALID_REQUEST, "the prepare request is not a JSON object")
            }
            val requestId = doc.optString("requestId", "").takeIf { it.isNotEmpty() && it.length <= 128 }
            fun refuse(code: String, reason: String) = Parsed.Refused(requestId, code, reason)

            // Version first: a request this build cannot read is not a malformed one.
            val version = doc.opt("hostControlVersion")
            if (version !is Int || version != RouterHostControl.VERSION) {
                return refuse(
                    RouterResultCodes.ERR_HOST_CONTROL_UNSUPPORTED,
                    "this router host speaks host-control v${RouterHostControl.VERSION}; the request named ${version ?: "none"}",
                )
            }
            if (requestId == null) return refuse(RouterResultCodes.ERR_INVALID_REQUEST, "requestId is missing")

            val engine = doc.optString("engine", "")
            val artifact = doc.optJSONObject("artifact")
            val contract = doc.optJSONObject("contract")
            val manifest = doc.optJSONObject("manifestContract")
            if (engine.isEmpty() || artifact == null || contract == null || manifest == null) {
                return refuse(RouterResultCodes.ERR_INVALID_REQUEST, "engine, artifact, contract and manifestContract are required")
            }
            val path = artifact.optString("path", "")
            val sha = artifact.optString("sha256", "")
            val size = artifact.opt("sizeBytes")
            val sizeBytes = when (size) {
                is Int -> size.toLong()
                is Long -> size
                else -> -1L
            }
            val digests = listOf(
                sha,
                contract.optString("systemPromptSha256", ""),
                contract.optString("toolSurfaceSha256", ""),
                manifest.optString("systemPromptSha256", ""),
                manifest.optString("toolSurfaceSha256", ""),
            )
            if (digests.any { !HEX64.matches(it) }) {
                return refuse(RouterResultCodes.ERR_INVALID_REQUEST, "every digest must be 64 lowercase hex characters")
            }
            if (path.isEmpty() || sizeBytes <= 0) {
                return refuse(RouterResultCodes.ERR_INVALID_REQUEST, "artifact.path and a positive artifact.sizeBytes are required")
            }
            val prompt = doc.opt("systemPrompt")
            val tools = doc.opt("toolsJson")
            if (prompt !is String || prompt.isEmpty() || tools !is String || tools.isEmpty()) {
                return refuse(RouterResultCodes.ERR_INVALID_REQUEST, "systemPrompt and toolsJson must be non-empty strings")
            }
            return Parsed.Ok(
                RouterPrepareRequest(
                    requestId = requestId,
                    engine = engine,
                    artifactPath = path,
                    artifactSha256 = sha,
                    artifactSizeBytes = sizeBytes,
                    contractSystemPromptSha256 = digests[1],
                    contractToolSurfaceSha256 = digests[2],
                    manifestSystemPromptSha256 = digests[3],
                    manifestToolSurfaceSha256 = digests[4],
                    systemPrompt = prompt,
                    toolsJson = tools,
                ),
            )
        }
    }
}

/**
 * The state-changing half of `LodnarbRouterService`, with the engines behind a port.
 *
 * Every method here runs on the router's one native worker thread; the service is
 * what guarantees that. [state] is also read from binder threads for `status()`,
 * which is why it locks.
 *
 * Methods return an envelope body: `{code, error}` on failure, otherwise the
 * operation's own fields (the service adds `code: OK`, timings and the
 * `hostControl` snapshot).
 */
internal class RouterHostCore(
    instanceId: String,
    pid: Int,
    /** `<filesDir>/router` — the only place a prepared artifact may live. Null: no app storage. */
    private val routerRoot: File?,
    private val driver: RouterEngineDriver,
) {
    val state = RouterResidentState(instanceId, pid)

    private fun fail(code: String, message: String): JSONObject =
        JSONObject().put("code", code).put("error", message)

    /**
     * The refusal for a call naming an engine other than the resident one, or null.
     *
     * Unchanged in substance from the service's own check: an engine the build does
     * not host is a configuration answer; a hosted engine that is not the resident
     * one is a caller bug, and answering it with the resident engine's output would
     * attribute a result to a runtime that did not produce it.
     */
    fun engineMismatch(engine: String?): JSONObject? {
        if (!RouterEngines.hosts(engine)) {
            return fail(RouterResultCodes.ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
        }
        val loaded = state.snapshot().let { if (it.modelLoaded) it.engine else null }
        if (loaded != null && loaded != engine) {
            return fail(
                RouterResultCodes.ERR_ENGINE_UNSUPPORTED,
                "this router process has \"$loaded\" loaded and cannot unload it; " +
                    "kill and restart :router to use \"$engine\"",
            )
        }
        return null
    }

    /** The developer load: opens a file it was given. Never marks a prepared session. */
    fun load(engine: String, modelPath: String?): JSONObject {
        val token = state.beginLoad()
        val path = modelPath.orEmpty()
        if (path.isEmpty()) return fail(RouterResultCodes.ERR_MODEL_MISSING, "no model path supplied")
        val file = File(path)
        if (!file.exists()) return fail(RouterResultCodes.ERR_MODEL_MISSING, "no artifact at $path")

        val loaded = try {
            driver.load(engine, path)
        } catch (e: RouterEngineFault) {
            return fail(e.code, e.message ?: e.code)
        }
        state.publishLoaded(token, engine, path)
        return loaded.apply {
            put("engine", engine)
            put("modelPath", path)
            put("modelSizeBytes", file.length())
            // Not hashed: the developer path names a file, it does not verify one.
            put("artifactVerified", false)
        }
    }

    /** The developer init. The service hashes what it was handed; nothing marks it prepared. */
    fun init(engine: String?, systemPrompt: String?, toolsJson: String?, toolIndexPath: String?): JSONObject {
        val token = state.beginInit()
        engineMismatch(engine)?.let { return it }
        if (!state.snapshot().modelLoaded) {
            return fail(RouterResultCodes.ERR_NOT_LOADED, "load a model artifact before init")
        }
        val tools = toolsJson.orEmpty()
        if (tools.isEmpty()) return fail(RouterResultCodes.ERR_INIT, "no tool schemas supplied")
        val prompt = systemPrompt.orEmpty()

        val result = try {
            driver.init(engine!!, prompt, tools, toolIndexPath)
        } catch (e: RouterEngineFault) {
            return fail(e.code, e.message ?: e.code)
        }
        state.publishInitialized(
            token,
            RouterSha256.ofUtf8(prompt),
            RouterSha256.ofUtf8(tools),
            result.optInt("prefixTokens", -1),
            sessionPrepared = false,
        )
        return result.apply { put("engine", engine) }
    }

    /** Turn-state reset. The generation moves either way; a failed reset leaves it uninitialized. */
    fun reset(target: String): JSONObject {
        val (token, stash) = state.beginReset()
        try {
            driver.reset(target)
        } catch (e: RouterEngineFault) {
            return fail(e.code, e.message ?: e.code)
        }
        state.restoreAfterReset(token, stash)
        // Explicitly NOT clearing the load: a reset clears turn state, and claiming
        // it unloaded anything would be the most misleading thing this could report.
        return JSONObject().put("engine", target).put("turnStateCleared", true)
    }

    /**
     * Host-control v1: verify, load and initialize as ONE worker task.
     *
     * Nothing else can run between these steps, because they are one task on the one
     * thread that runs every engine call. Any failure leaves the host not prepared,
     * with the specific code; nothing is substituted — not another file, engine,
     * prompt or tool surface.
     */
    fun prepare(requestJson: String?): JSONObject {
        val token = state.beginLoad()
        val request = when (val parsed = RouterPrepareRequest.parse(requestJson)) {
            is RouterPrepareRequest.Parsed.Ok -> parsed.request
            is RouterPrepareRequest.Parsed.Refused ->
                return fail(parsed.code, parsed.reason).put("requestId", parsed.requestId ?: JSONObject.NULL)
        }
        fun refuse(code: String, reason: String) = fail(code, reason).put("requestId", request.requestId)
        val engine = request.engine
        if (!RouterEngines.hosts(engine)) {
            return refuse(RouterResultCodes.ERR_ENGINE_UNSUPPORTED, RouterEngines.unsupportedMessage(engine))
        }

        // A process that already holds weights it cannot release is not a clean host
        // for a preparation, whichever engine is asked for. Re-running needle_load in
        // a process that already ran it is not something any device test has covered.
        val stuck = driver.unreleasableResidents()
        if (stuck.isNotEmpty()) {
            return refuse(
                RouterResultCodes.ERR_ENGINE_UNSUPPORTED,
                "this router process already holds ${stuck.sorted().joinToString(", ")} weights that cannot be " +
                    "released; restart :router before preparing a session",
            )
        }

        // The contract first: it costs nothing, and a mismatch means no file is read.
        val promptSha = RouterSha256.ofUtf8(request.systemPrompt)
        val toolsSha = RouterSha256.ofUtf8(request.toolsJson)
        val contractProblems = buildList {
            if (promptSha != request.contractSystemPromptSha256) add("system prompt vs application contract")
            if (promptSha != request.manifestSystemPromptSha256) add("system prompt vs model manifest")
            if (toolsSha != request.contractToolSurfaceSha256) add("tool surface vs application contract")
            if (toolsSha != request.manifestToolSurfaceSha256) add("tool surface vs model manifest")
        }
        if (contractProblems.isNotEmpty()) {
            return refuse(
                RouterResultCodes.ERR_CONTRACT_MISMATCH,
                "the bytes this service was handed do not match: ${contractProblems.joinToString("; ")}",
            )
        }

        val root = routerRoot
            ?: return refuse(RouterResultCodes.ERR_ARTIFACT_PATH, "this process has no app-private files directory")
        val guard = RouterArtifactGuard(root)
        val accepted = when (val verdict = guard.check(engine, request.artifactPath)) {
            is RouterArtifactGuard.Verdict.Accepted -> verdict
            is RouterArtifactGuard.Verdict.Refused -> return refuse(verdict.code, verdict.reason)
        }

        val digest = try {
            RouterSha256.ofFile(accepted.file)
        } catch (e: IOException) {
            return refuse(RouterResultCodes.ERR_MODEL_MISSING, "the artifact could not be read: ${e.message ?: e.javaClass.simpleName}")
        }
        if (guard.fingerprint(accepted.file) != accepted.fingerprint || digest.sizeBytes != accepted.fingerprint.sizeBytes) {
            return refuse(RouterResultCodes.ERR_ARTIFACT_CHANGED, "the artifact changed while it was being hashed")
        }
        if (digest.sizeBytes != request.artifactSizeBytes || digest.sha256 != request.artifactSha256) {
            return refuse(
                RouterResultCodes.ERR_ARTIFACT_MISMATCH,
                "the artifact on disk is ${digest.sizeBytes} bytes with SHA-256 ${digest.sha256}; " +
                    "the verified slot names ${request.artifactSizeBytes} bytes with ${request.artifactSha256}",
            )
        }

        val loaded = try {
            driver.load(engine, accepted.file.path)
        } catch (e: RouterEngineFault) {
            return refuse(e.code, e.message ?: e.code)
        }
        state.publishLoaded(token, engine, accepted.file.path)

        // The engine reopened the path by name, so the bytes it read are checked
        // again: same path rules, same fingerprint, same digest. A file that changed
        // and changed back entirely inside the load window is not detectable here.
        val changed = when (val again = guard.check(engine, request.artifactPath)) {
            is RouterArtifactGuard.Verdict.Refused -> again.reason
            is RouterArtifactGuard.Verdict.Accepted ->
                if (again.fingerprint != accepted.fingerprint) {
                    "the artifact changed while it was being loaded"
                } else {
                    val rehash = try { RouterSha256.ofFile(accepted.file) } catch (e: IOException) { null }
                    if (rehash != digest) "the artifact's bytes changed while it was being loaded" else null
                }
        }
        if (changed != null) {
            if (driver.release(engine)) state.publishUnloaded(token)
            return refuse(RouterResultCodes.ERR_ARTIFACT_CHANGED, changed)
        }
        state.publishArtifact(token, digest)

        val initialized = try {
            driver.init(engine, request.systemPrompt, request.toolsJson, null)
        } catch (e: RouterEngineFault) {
            return refuse(e.code, e.message ?: e.code)
        }
        val published = state.publishInitialized(
            token,
            promptSha,
            toolsSha,
            initialized.optInt("prefixTokens", -1),
            sessionPrepared = true,
        )
        if (!published) {
            return refuse(RouterResultCodes.ERR_INSTANCE_RETIRED, "the router service instance was retired during preparation")
        }

        return JSONObject().apply {
            put("requestId", request.requestId)
            put("engine", engine)
            put("modelPath", accepted.file.path)
            put("prepared", true)
            loaded.optString("compute", "").takeIf { it.isNotEmpty() }?.let { put("compute", it) }
            initialized.optJSONArray("toolsDeclared")?.let { put("toolsDeclared", it) }
        }
    }
}
