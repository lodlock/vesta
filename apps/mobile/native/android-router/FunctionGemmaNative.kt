package com.postcog.lodnarb

import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.OpenApiTool
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.ToolProvider
import com.google.ai.edge.litertlm.tool
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The FunctionGemma runtime adapter — what `NeedleNative` is for Needle.
 *
 * WHAT IS UNDERNEATH IT, AND WHY THERE IS NO JNI OF OUR OWN
 *
 * LiteRT-LM ships an official Android Kotlin API,
 * `com.google.ai.edge.litertlm:litertlm-android`, whose AAR carries
 * `liblitertlm_jni.so` and a small Kotlin surface over it: `Engine`,
 * `EngineConfig`, `Conversation`, `ConversationConfig`, `Message`, `ToolCall`. So
 * there is no hand-written bridge here and there must not be one — writing a
 * second JNI layer under an API Google already publishes would mean owning the
 * ABI of a runtime we do not build, for no gain. This file is Kotlin calling
 * Kotlin.
 *
 * `FunctionGemmaNative` keeps the name shape of `NeedleNative` because it holds
 * the same responsibility — it is THE only thing in this process that touches the
 * FunctionGemma runtime — even though what it wraps is a Kotlin library rather
 * than a `.so` of ours.
 *
 * THE VERSION IS PINNED, AND THE PIN IS LOAD-BEARING
 *
 * `plugins/with-needle-router.js` pins 0.9.0-beta. That is not the newest release
 * and the reason is a toolchain fact rather than a preference: every
 * `litertlm-android` from 0.9.0 onwards is published with Kotlin metadata 2.3.0 or
 * 2.4.0, and this app's Kotlin compiler is 2.1.0, which reads metadata up to
 * 2.2.0. Compiling against a newer one fails with "was compiled with an
 * incompatible version of Kotlin", not at runtime but in `compileDebugKotlin`.
 * 0.9.0-beta is the newest published build that carries BOTH metadata 2.2.0 and
 * the tool-call API this lane depends on (`automaticToolCalling`, `OpenApiTool`,
 * `ToolCall`); 0.8.0 has the readable metadata but not the API. Moving the pin
 * forward means moving this app's Kotlin version first.
 *
 * ONLY EVER IN THE :router PROCESS
 *
 * Exactly like `NeedleNative`: nothing in the LODNARB main process may touch this
 * object. `LodnarbRouterModule` answers "which engines does this build host?" from
 * `RouterEngines.HOSTED`, which is a compile-time list and loads nothing. The
 * moment the main process reads a member here, `liblitertlm_jni.so` is mapped
 * into the process that also holds a multi-billion-parameter chat model, and the
 * separate process stops being worth having.
 *
 * SINGLE-THREADED BY CONSTRUCTION
 *
 * Every method is called from `LodnarbRouterService`'s one worker thread, the same
 * one that serializes Needle. Nothing here takes a lock, because the thread IS the
 * lock; a second caller would be a bug in the service, not a case to handle here.
 *
 * IT PROPOSES. IT NEVER EXECUTES.
 *
 * `ConversationConfig(automaticToolCalling = false)` is the whole safety story of
 * this file and it is a verified behaviour, not a hopeful flag: with it set,
 * `Conversation.sendMessage` returns the parsed calls as `Message.toolCalls`; with
 * it unset the runtime calls the tool itself and feeds the result back to the
 * model. LODNARB's contract is that the router PROPOSES and LODNARB decides — the
 * screen, the confirmation gate and the dispatcher all live on the far side of the
 * Binder boundary — so a host that executed anything would be bypassing every one
 * of them. [DeclaredTool.execute] below is the second line of that defence: it can
 * only be reached if the flag were ever wrong, and it throws rather than acting.
 */
internal object FunctionGemmaNative {

    private const val TAG = "LodnarbFunctionGemma"

    /**
     * A failed call, carrying the STAGE it failed at rather than a wire code.
     *
     * This file holds no copy of the protocol's strings: it reports what went
     * wrong and [RouterResultCodes.forStage] decides what that is called on the
     * wire. The distinction the stages exist to preserve is the one
     * `docs/router-backends.md` §4a is most insistent about — [FunctionGemmaStage.INFERENCE]
     * ("it did not run") and [FunctionGemmaStage.OUTPUT] ("it ran and produced
     * something unreadable") lead to different investigations and must never
     * collapse into each other, nor into a successful empty decision.
     */
    class Failure(val stage: FunctionGemmaStage, message: String) : Exception(message)

    /**
     * The AAR's own JNI library, loaded directly by name.
     *
     * LiteRT-LM has a `NativeLibraryLoader` that does exactly this, but it is
     * Kotlin-`internal` and therefore not callable from here — so availability is
     * answered the same way `NeedleNative` answers it, with `System.loadLibrary`.
     * That is not a workaround with a hidden cost: on Android the loader's own path
     * IS `System.loadLibrary(JNI_LIBNAME)`, and a second call for a library already
     * resident in the process is a no-op, so the runtime finds it loaded when it
     * looks.
     *
     * The name is the one fact here that is read off the AAR rather than declared by
     * an API: its `jni/<abi>/liblitertlm_jni.so`. If a future release renamed it,
     * this would report FunctionGemma as unavailable on a device where it works —
     * a fail-closed direction, and one the device check in
     * `docs/router-backends.md` §8 is there to catch.
     */
    private const val JNI_LIBRARY = "litertlm_jni"

    /**
     * Set once, on first touch of this object. Null means the runtime is usable.
     *
     * Same shape and same reason as `NeedleNative.loadFailure`: a library that does
     * not load must not take the process down through a static initializer, because
     * the service has to stay up long enough to say why it cannot work. On an ABI
     * the AAR does not ship (it carries arm64-v8a and x86_64 and nothing else) this
     * is exactly where that shows up.
     */
    @Volatile
    var loadFailure: String? = null
        private set

    val available: Boolean
        get() = loadFailure == null

    init {
        loadFailure = try {
            // Eagerly rather than waiting for the first Engine: availability is a
            // question the service answers before it does anything, and an answer
            // that depended on having already tried to open a model would be a
            // different question — and a much more expensive one to ask.
            System.loadLibrary(JNI_LIBRARY)
            null
        } catch (e: Throwable) {
            android.util.Log.e(TAG, "lib$JNI_LIBRARY did not load", e)
            e.message ?: e.javaClass.simpleName
        }
    }

    // ---- resident state -------------------------------------------------------
    //
    // Written and read only on the service's worker thread. Volatile so a status()
    // snapshot taken on a binder thread sees a consistent enough picture; see the
    // same note in LodnarbRouterService.

    @Volatile private var engine: Engine? = null
    @Volatile private var modelPath: String? = null
    @Volatile private var systemPrompt: String? = null
    @Volatile private var tools: List<ToolProvider>? = null
    @Volatile private var toolNames: List<String> = emptyList()

    /** What a successful [load] can report. Nothing here is inferred or defaulted. */
    data class LoadInfo(val modelPath: String, val sizeBytes: Long, val compute: String)

    /** What a successful [initRouter] can report. */
    data class InitInfo(val toolNames: List<String>)

    /** What a successful [complete] produced: the normalized block, and its calls. */
    data class CompletionInfo(val decision: JSONObject, val toolNames: List<String>)

    /**
     * Opens a `.litertlm` artifact.
     *
     * The path is always supplied by the caller. LODNARB hard-codes no model filename
     * for this engine — not `tiny_garden.litertlm`, not anything — because the
     * deployable router artifact is named from its version by
     * `routerArtifactFilename()` (`docs/router-model-contract.md` §5) and the
     * eventual model is expected to be a LODNARB-specific fine-tune.
     *
     * CPU, and the label says CPU. LiteRT-LM also offers GPU and NPU backends, and
     * both need more than an enum value — GPU needs native library declarations in
     * the manifest, NPU needs a `nativeLibraryDir` and a device that has one.
     * Neither is wired here, so neither is claimed: this repository's rule is that a
     * run is labelled with what actually executed it, never with what was selected.
     */
    fun load(modelPath: String, cacheDir: File?): LoadInfo = exclusive {
        requireLibrary()
        // A second load would leak the first engine's weights for the life of the
        // process. LiteRT-LM's Engine is AutoCloseable — unlike Needle, which has no
        // unload at all — so the right thing is available and is done.
        //
        // FIRST, before anything that can fail (Phase 2A, D1). It used to run after
        // the header check, so a rejected path left the previous engine and its
        // tools resident in this object while the service reported nothing loaded —
        // two answers to one question. A load attempt now always starts from empty.
        closeEngine()
        requireLiteRtLmHeader(modelPath)

        val file = File(modelPath)
        val opened = try {
            val config = EngineConfig(
                modelPath = modelPath,
                backend = Backend.CPU(),
                cacheDir = cacheDir?.absolutePath,
            )
            Engine(config).also { it.initialize() }
        } catch (e: Throwable) {
            throw Failure(FunctionGemmaStage.LOAD, describe(e, "the LiteRT-LM engine could not open $modelPath"))
        }

        engine = opened
        this.modelPath = modelPath
        // Weights changed, so any tool declarations bound to the previous engine are
        // stale. Saying so is cheaper than letting a completion run against a
        // conversation built for a model that is no longer resident.
        systemPrompt = null
        tools = null
        toolNames = emptyList()

        LoadInfo(modelPath, file.length(), "CPU")
    }

    /**
     * Declares LODNARB's tool surface to the engine.
     *
     * `toolsJson` is the array LODNARB already sends every engine — `[{name,
     * description, parameters}, …]`. Each element becomes one `OpenApiTool`, which
     * is LiteRT-LM's own JSON-declaration form; the runtime renders it into
     * FunctionGemma's `<start_function_declaration>` grammar. LODNARB therefore
     * describes its tools once, in `lib/tools/tool-registry.ts`, and neither this
     * file nor the app carries a FunctionGemma prompt template.
     *
     * Nothing is inferred from a malformed schema. A document that is not an array,
     * an element that is not an object, an element with no name, or two elements
     * with the same name all refuse — a duplicate in particular, because the runtime
     * keys tools by name and the second would silently replace the first.
     *
     * NOTE what this does NOT do: it does not open a conversation and it does not
     * prefill. The prefix is built per completion, for the reason in [complete].
     */
    fun initRouter(systemPrompt: String, toolsJson: String): InitInfo = exclusive {
        requireLibrary()
        // Cleared before anything can fail (Phase 2A, D2). A rejected re-init used to
        // leave the PREVIOUS prompt and tools declared, so the next completion ran
        // against an initialization nobody had just asked for.
        this.systemPrompt = null
        this.tools = null
        this.toolNames = emptyList()
        if (engine == null) throw Failure(FunctionGemmaStage.INIT, "no FunctionGemma model is loaded")

        val declarations = try {
            JSONArray(toolsJson)
        } catch (e: Throwable) {
            throw Failure(FunctionGemmaStage.INIT, describe(e, "the tool schema document is not a JSON array"))
        }
        if (declarations.length() == 0) throw Failure(FunctionGemmaStage.INIT, "no tool schemas supplied")

        val providers = ArrayList<ToolProvider>(declarations.length())
        val names = ArrayList<String>(declarations.length())
        for (index in 0 until declarations.length()) {
            val declaration = declarations.optJSONObject(index)
                ?: throw Failure(FunctionGemmaStage.INIT, "tool[$index] is not a JSON object")
            val name = declaration.optString("name", "")
            if (name.isBlank()) throw Failure(FunctionGemmaStage.INIT, "tool[$index] has no name")
            if (names.contains(name)) {
                throw Failure(FunctionGemmaStage.INIT, "tool[$index] repeats the name \"$name\"")
            }
            providers.add(
                try {
                    tool(DeclaredTool(name, declaration.toString()))
                } catch (e: Throwable) {
                    throw Failure(FunctionGemmaStage.INIT, describe(e, "tool[$index] (\"$name\") was rejected"))
                },
            )
            names.add(name)
        }

        this.systemPrompt = systemPrompt
        this.tools = providers
        this.toolNames = names
        InitInfo(names)
    }

    /**
     * One routing decision.
     *
     * A FRESH CONVERSATION EVERY TIME, and that is a requirement rather than a
     * preference — two independent ones, either of which alone would settle it:
     *
     *   1. `docs/router-backends.md` §5 item 7: conversation state stays LODNARB's,
     *      and the host is reset between independent decisions. The spike caught an
     *      engine reaching back into an earlier turn to fill a slot the current
     *      prompt left empty, and `staleContextMisuseCount` is gated at zero. A
     *      long-lived conversation is precisely the thing that makes that possible.
     *   2. The runtime refuses the alternative. Sending a second user message to a
     *      conversation whose last model turn was a tool call fails with
     *      "Failed to apply template: invalid operation: Tool call must be followed
     *      by a tool response" — because in the runtime's world a call is answered,
     *      and LODNARB's whole design is that it is answered somewhere else entirely.
     *
     * The cost is re-prefilling the system prompt and the tool declarations on every
     * turn. For a ~270M router that is tens of milliseconds and it buys a guarantee
     * no amount of care about ordering would.
     */
    fun complete(input: String): CompletionInfo = exclusive {
        requireLibrary()
        val resident = engine ?: throw Failure(FunctionGemmaStage.INFERENCE, "no FunctionGemma model is loaded")
        val declared = tools ?: throw Failure(FunctionGemmaStage.INFERENCE, "the tool surface has not been declared")

        val config = ConversationConfig(
            systemInstruction = Contents.of(systemPrompt.orEmpty()),
            tools = declared,
            // Greedy. A router that can answer the same request two ways is not
            // measurable against an eval corpus, and every gate in
            // docs/router-model-contract.md §10 assumes it is.
            samplerConfig = SamplerConfig(topK = 1, topP = 0.0, temperature = 0.0, seed = 0),
            // THE line. See the class header.
            automaticToolCalling = false,
        )

        var conversation: Conversation? = null
        val message = try {
            conversation = resident.createConversation(config)
            conversation.sendMessage(input)
        } catch (e: Throwable) {
            throw Failure(FunctionGemmaStage.INFERENCE, describe(e, "the FunctionGemma run failed"))
        } finally {
            // close() on a conversation that failed mid-generation is still the right
            // call: the handle exists, and leaking one per failed turn is how a
            // process that cannot unload runs out of room.
            runCatching { conversation?.close() }
        }

        val calls = message.toolCalls.map {
            FunctionGemmaDecision.RawCall(it.name, it.arguments)
        }
        val text = message.contents.contents
            .filterIsInstance<com.google.ai.edge.litertlm.Content.Text>()
            .joinToString("") { it.text }

        when (val result = FunctionGemmaDecision.normalize(calls, text)) {
            is FunctionGemmaDecision.Result.Decision ->
                CompletionInfo(result.json, result.toolNames)
            is FunctionGemmaDecision.Result.Malformed -> {
                // The bytes stay HERE, in the host's own log, next to the input that
                // produced them — docs/router-backends.md §4. They do not go on the
                // wire: LODNARB has no use for model text on a chat turn and every
                // reason not to have it one careless render away from a bubble.
                android.util.Log.w(TAG, "unreadable output for input <<$input>>: <<$text>>")
                throw Failure(FunctionGemmaStage.OUTPUT, result.reason)
            }
        }
    }

    /**
     * Clears per-turn state.
     *
     * There is none to clear, and that is the honest answer rather than a no-op
     * pretending to be work: [complete] already builds and closes a conversation per
     * call, so nothing survives a turn. The loaded engine and the declared tools are
     * NOT turn state and are deliberately left alone — the same distinction
     * `needle_reset` draws, and the same one the service refuses to blur.
     */
    fun reset(): Unit = exclusive {
        requireLibrary()
        if (engine == null) throw Failure(FunctionGemmaStage.INFERENCE, "no FunctionGemma model is loaded")
    }

    /**
     * Releases the engine: when a service instance goes away, or when a preparation
     * finds the artifact changed under a load that already succeeded.
     */
    fun shutdown(): Unit = exclusive {
        closeEngine()
    }

    /**
     * The adapter's own serialization assertion — what Needle's JNI `try_lock` is
     * for Needle (Phase 2A).
     *
     * The service's single worker thread is the serialization point and nothing here
     * replaces it. This only makes a violation of it observable: a second caller gets
     * a CONCURRENT failure (ERR_CONCURRENT) instead of two threads inside a runtime
     * nobody has shown to be re-entrant. Never a wait, never a retry.
     */
    private val busy = java.util.concurrent.atomic.AtomicBoolean(false)

    private inline fun <T> exclusive(block: () -> T): T {
        if (!busy.compareAndSet(false, true)) {
            throw Failure(FunctionGemmaStage.CONCURRENT, "a second FunctionGemma call overlapped a running one")
        }
        try {
            return block()
        } finally {
            busy.set(false)
        }
    }

    /** What `status()` reports about this engine without asserting anything else. */
    fun snapshot(): JSONObject = JSONObject().apply {
        put("available", available)
        put("failure", loadFailure ?: JSONObject.NULL)
        put("modelPath", modelPath ?: JSONObject.NULL)
        put("toolsDeclared", if (toolNames.isEmpty()) JSONObject.NULL else JSONArray(toolNames))
    }

    private fun closeEngine() {
        val existing = engine ?: return
        engine = null
        modelPath = null
        systemPrompt = null
        tools = null
        toolNames = emptyList()
        runCatching { existing.close() }
            .onFailure { android.util.Log.w(TAG, "engine close failed", it) }
    }

    private fun requireLibrary() {
        val failure = loadFailure ?: return
        throw Failure(FunctionGemmaStage.LIBRARY, failure)
    }

    /**
     * Eight bytes, read before the runtime is handed the path.
     *
     * THIS IS NOT TIDINESS. IT IS A CRASH GUARD, AND IT IS PARTIAL.
     *
     * LiteRT-LM does not *return* an error for an artifact it cannot read. It
     * aborts the process:
     *
     *     litert_lm_loader.h:93] Check failed: Initialize() is OK
     *       (INVALID_ARGUMENT: Invalid magic number or failed to read: ...)
     *     Fatal signal 6 (SIGABRT) ... >>> com.postcog.lodnarb:router <<<
     *
     * observed on device on 2026-09-24. It is a native CHECK, so nothing crosses
     * the JNI boundary, no exception reaches Kotlin, and the try/catch in [load]
     * cannot help. The `:router` process simply dies mid-call.
     *
     * The consequences are contained rather than fixed, and it is worth being
     * precise about which:
     *
     *   - the MAIN process survives, because the runtime is not in it. This is the
     *     separate process earning its keep for a reason it was not designed for;
     *   - the in-flight call is failed as ERR_SERVICE_DIED by the client's death
     *     recipient (`LodnarbRouterModule.onRouterGone`), so the turn escalates to
     *     the chat model rather than hanging;
     *   - and the most common cause — a path pointing at something that is not a
     *     `.litertlm` at all — is caught HERE, and reported as ERR_MODEL_LOAD with
     *     the path in it, which is an answer rather than a dead process.
     *
     * What this does NOT catch: a file with the right first eight bytes and a
     * corrupt body, a truncated bundle, or one built for an incompatible schema
     * version. Those still abort. Validating further would mean reimplementing the
     * runtime's own reader, and a half-copy of a format we do not own would be a
     * worse guarantee than none.
     */
    private fun requireLiteRtLmHeader(modelPath: String) {
        val expected = "LITERTLM".toByteArray(Charsets.US_ASCII)
        val actual = ByteArray(expected.size)
        val read = try {
            java.io.FileInputStream(modelPath).use { stream ->
                var total = 0
                while (total < actual.size) {
                    val n = stream.read(actual, total, actual.size - total)
                    if (n <= 0) break
                    total += n
                }
                total
            }
        } catch (e: Throwable) {
            throw Failure(FunctionGemmaStage.LOAD, describe(e, "$modelPath could not be read"))
        }
        if (read < expected.size || !actual.contentEquals(expected)) {
            throw Failure(
                FunctionGemmaStage.LOAD,
                "$modelPath is not a LiteRT-LM artifact (its first bytes are not \"LITERTLM\")",
            )
        }
    }

    private fun describe(e: Throwable, context: String): String {
        val detail = e.message?.takeIf { it.isNotBlank() } ?: e.javaClass.simpleName
        return "$context: $detail"
    }

    /**
     * One LODNARB tool schema, handed to LiteRT-LM as a declaration.
     *
     * [execute] is the part worth reading. It is required by the interface and it
     * must never run: with `automaticToolCalling = false` the runtime returns tool
     * calls instead of invoking them, so reaching this method means that flag was
     * wrong and the runtime is about to perform an action nobody screened, nobody
     * confirmed and nobody dispatched. Throwing turns that into a failed turn that
     * escalates to the chat model. Returning a polite "not implemented" string would
     * turn it into a conversation in which the model believes an action succeeded.
     */
    private class DeclaredTool(
        private val name: String,
        private val declaration: String,
    ) : OpenApiTool {
        override fun getToolDescriptionJsonString(): String = declaration

        override fun execute(params: String): String =
            throw IllegalStateException(
                "the FunctionGemma host tried to EXECUTE \"$name\"; this host only ever " +
                    "proposes — automaticToolCalling must be false",
            )
    }
}
