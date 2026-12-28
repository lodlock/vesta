package com.postcog.lodnarb

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.geniex.sdk.GenieXSdk
import com.geniex.sdk.LlmWrapper
import com.geniex.sdk.ModelManagerWrapper
import com.geniex.sdk.bean.ChatMessage
import com.geniex.sdk.bean.ComputeUnitValue
import com.geniex.sdk.bean.GenerationConfig
import com.geniex.sdk.bean.HubSource
import com.geniex.sdk.bean.LlmCreateInput
import com.geniex.sdk.bean.LlmStreamResult
import com.geniex.sdk.bean.ModelConfig
import com.geniex.sdk.bean.ModelPaths
import com.geniex.sdk.bean.ModelPullInput
import com.geniex.sdk.bean.ModelType
import com.geniex.sdk.bean.ProfilingData
import com.geniex.sdk.bean.RuntimeIdValue
import com.geniex.sdk.bean.SamplerConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * The Qualcomm NPU bridge, over the GenieX SDK.
 *
 * ONLY COMPILED INTO A BUILD MADE WITH LODNARB_ENABLE_NPU=1. The config plugin
 * copies this file and adds the Maven dependency together; in a default build
 * neither exists, `NativeModules.LodnarbNpuModule` is undefined, and the
 * TypeScript backend reports the NPU unavailable. That is why this file lives
 * outside native/android/ — everything in there is copied unconditionally.
 *
 * ## Written against the real API of geniex-android 0.6.1
 *
 * Every signature below was read out of the AAR with `javap`, not inferred, and
 * 0.6.1 is the newest published version at the time of writing. That matters
 * more than usual here: Qualcomm's own Android sample in `qualcomm/ai-hub-apps`
 * is written against a LATER, unpublished SDK — its `LlmCreateInput` takes a
 * `model_name` and its `ModelConfig` has an `enable_thinking` field, and
 * neither exists in 0.6.1. Copying the sample verbatim does not compile.
 *
 * The 0.4.0 -> 0.6.1 bump changed nothing this file calls, but it did widen two
 * data classes with defaulted parameters: `ChatMessage` gained `toolCalls` /
 * `toolCallId` / `toolName`, and `ProfilingData` gained `mediaMs` in SECOND
 * position. Both are source-compatible and neither is binary-compatible, so the
 * two-argument `ChatMessage(role, content)` below compiles only because Kotlin
 * synthesises the defaults, and the profiling fields below must stay read BY
 * NAME — a positional read would now be off by one.
 *
 *   GenieXSdk.getInstance().init(context, InitCallback)
 *   getPluginVersion(PLUGIN_ID_QAIRT): String                 native
 *   ModelManagerWrapper.init(dataDir): Result<Unit>           suspend
 *   ModelManagerWrapper.pullFlow(ModelPullInput): Flow<PullEvent>
 *   ModelManagerWrapper.getPaths(name): ModelPaths?           suspend
 *   ModelManagerWrapper.detectChipset(offline): String?       suspend
 *   ModelManagerWrapper.listChipsets(): List<ChipsetInfo>     suspend
 *   ModelManagerWrapper.listHubModels(chipset: String? = null)     suspend
 *                                                  : List<HubModel>
 *   ModelManagerWrapper.resolveAlias(name): String?           suspend
 *   ModelManagerWrapper.remove(name): Int                     suspend
 *   LlmWrapper.builder().llmCreateInput(input).build()        suspend, Result<LlmWrapper>
 *   LlmCreateInput(model_path, tokenizer_path, ModelConfig, runtime_id, compute_unit)
 *   applyChatTemplate(messages, tools, enableThinking, addGenerationPrompt)
 *   generateStreamFlow(prompt, GenerationConfig): Flow<LlmStreamResult>
 *   stopStream() / destroy()
 *
 * Everything in `com.geniex.sdk.jni` is INTERNAL to the SDK and unusable from
 * here, however public it looks in `javap` — Kotlin `internal` compiles to JVM
 * `public`, and only the Kotlin metadata carries the distinction. See the note
 * above the hub interrogation block.
 *
 * GenieX is Kotlin, so everything the bytecode exposes as `getX()` is a
 * PROPERTY, not a callable getter: `profile.ttftMs`, never
 * `profile.getTtftMs()`. Two names do not follow from the Java signature and
 * are spelled the way the Kotlin metadata spells them —
 * `ProfilingData.decodingSpeed` (not decodeSpeed), and the snake_case
 * `LlmCreateInput(model_path, tokenizer_path, …)`.
 *
 * ## Plugin registration is the SDK's job, not ours
 *
 * An earlier version of this file called `registerPlugin(PLUGIN_ID_QAIRT)` —
 * `registerPlugin("qairt")` — and treated a zero return as "the NPU is here".
 * Reading `GenieXSdk.init`'s bytecode shows that is wrong twice over:
 *
 *   1. `registerPlugin` takes a FILESYSTEM PATH, not a plugin id. init() builds
 *      `File(applicationInfo.nativeLibraryDir, "libgeniex_plugin_$id.so")` and
 *      passes its absolute path. Handing it the bare string "qairt" can only
 *      fail, which would have made the probe report "no NPU" on a device that
 *      has one.
 *   2. init() already does this for BOTH plugins (llama_cpp and qairt) before
 *      it calls back. There is nothing left for us to register.
 *
 * So registration is attested the only honest way available: ask the SDK for
 * the QAIRT plugin's version afterwards. A version string comes back only if
 * the plugin is registered and alive.
 *
 * ## …which is also why the NPU build needs legacy packaging
 *
 * That same line — `File(nativeLibraryDir, "libgeniex_plugin_qairt.so")
 * .exists()` — is a real filesystem check. With AGP's modern default
 * (`extractNativeLibs="false"`) the `.so` files are never unpacked out of the
 * APK, the file does not exist, init() skips registration and reports
 * "Cannot find libgeniex_plugin_qairt.so in <dir>". The config plugin therefore
 * sets `expo.useLegacyPackaging=true` for the NPU build — the property the Expo
 * template already feeds into `packagingOptions { jniLibs { useLegacyPackaging
 * } }`. Qualcomm's own sample app sets the same AGP flag. The probe below
 * checks for the file rather than assuming the flag took, so a build that got
 * this wrong says so in one sentence instead of failing at model load.
 * See docs/NPU-BACKEND.md.
 *
 * ## Honesty rules this file enforces
 *
 * - The runtime is pinned: `runtime_id = qairt`, `compute_unit = npu`. GenieX
 *   will happily run a GGUF on its own llama.cpp plugin, and this app already
 *   has llama.cpp; a CPU run must never come back labelled NPU.
 * - A bundle is refused unless the model manager's own `ModelPaths.runtime_id`
 *   says "qairt". That is the manifest's word, not our guess.
 * - There is NO fallback here. If QAIRT/NPU creation fails, the failure is
 *   reported. Falling back to CPU while keeping the NPU label is exactly the
 *   bug the rest of this design exists to prevent.
 * - Profiling numbers are the runtime's own (ProfilingData). A field the
 *   runtime does not report is ABSENT from the result map, never zero.
 */
class LodnarbNpuModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "LodnarbNpuModule"

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @Volatile private var sdkReady = false
    @Volatile private var pluginVersion: String? = null
    @Volatile private var initError: String? = null
    @Volatile private var llm: LlmWrapper? = null

    /** The bundle name behind the current session, or null when none. */
    @Volatile private var loadedModelName: String? = null

    /**
     * What the LIVE session was created with, or null when there is none.
     *
     * Two GenieX runtimes now share this module's single wrapper, so "which
     * runtime is loaded" stopped being a constant. [probe] reports these when a
     * session exists and falls back to the QAIRT pair otherwise — which is what
     * it always answered, so a QAIRT session and an idle module both read
     * exactly as they did before.
     */
    @Volatile private var loadedRuntimeId: String? = null
    @Volatile private var loadedComputeUnit: String? = null

    private var generateJob: Job? = null
    private var pullJob: Job? = null

    /**
     * Tokens seen so far in the turn currently running. A field rather than a
     * local because the cancellation handler needs them: a `StringBuilder`
     * local to the try block is already out of scope by the time
     * CancellationException is caught, and a cancelled turn that returns ""
     * throws away text the user was watching appear.
     */
    private val partialText = StringBuilder()

    companion object {
        private const val TAG = "LodnarbNpu"

        /** The one import directory [ensureImportDir] may create; mirrors GENIEX_SPIKE_DIR in TS. */
        private const val GENIEX_SPIKE_IMPORT_DIR = "geniex-spike"
        private const val EVENT_TOKEN = "lodnarbNpuToken"
        private const val EVENT_PULL = "lodnarbNpuPullProgress"

        /** Cache-report bounds. Metadata is small; the weights are not. */
        private const val MAX_CACHE_ENTRIES = 200
        // Small enough to read in a copied report; platform.json fits.
        private const val MAX_JSON_BYTES = 8L * 1024L
        private const val MAX_MANIFEST_MATCHES = 12
        private const val MAX_MATCH_CHARS = 4000

        /** The plugin GenieX loads for the Hexagon path, as a file name. */
        private const val QAIRT_PLUGIN_LIB = "libgeniex_plugin_qairt.so"

        // ── The llama.cpp lane (SPIKE) ───────────────────────────────────
        //
        // A SECOND GenieX runtime, sharing this module's single LlmWrapper and
        // its lifecycle, and nothing else. It is not the QAIRT path and must
        // never be described as one — see [loadLlamaCpp].

        /** The plugin GenieX loads for the GGUF path, as a file name. */
        private const val LLAMA_CPP_PLUGIN_LIB = "libgeniex_plugin_llama_cpp.so"

        /**
         * The compute-unit aliases this SDK accepts, taken from the SDK's own
         * enum rather than written out — `sdk/src/device.cpp` rejects anything
         * else with GENIEX_ERROR_COMMON_INVALID_DEVICE, and a list that drifted
         * from [ComputeUnitValue] would turn a typo here into that error on
         * device instead of a readable one here.
         */
        private val LLAMA_CPP_COMPUTE_UNITS: Set<String> =
            ComputeUnitValue.values().mapNotNull { it.value }.toSet()

        /**
         * What an omitted compute unit means for THIS lane: `hybrid`.
         *
         * Not null, and the difference is the whole point. `LlmCreateInput`'s
         * KDoc says null selects HYBRID for llama_cpp; the SDK does not. In
         * `sdk/src/device.cpp` an empty or "auto" alias becomes `npu`:
         *
         *     if (alias.empty() || alias == kAliasAuto) { alias = kAliasNPU; }
         *
         * which pins the model to a single HTP0 session. `hybrid` instead
         * leaves device_id empty and lets llama.cpp schedule per tensor across
         * HTP and CPU — Qualcomm's documented fast path. So the alias is always
         * sent explicitly and null is never used as a stand-in for it.
         */
        private val DEFAULT_LLAMA_CPP_COMPUTE_UNIT: String =
            ComputeUnitValue.HYBRID.value ?: "hybrid"

        /** llama.cpp's own default when `nCtx` is 0; stated rather than implied. */
        private const val DEFAULT_LLAMA_CPP_CTX = 4096

        /**
         * The lines that say which devices llama.cpp actually bound, verbatim
         * from the GenieX sources this was written against:
         *
         *   plugins/llama_cpp/src/params.cpp   "Found device: {}"
         *                                      "Using {} device(s): {}"
         *                                      "Device '{}' not found, skipping"
         *                                      "No valid devices found in '{}'"
         *   plugins/llama_cpp/src/plugin.cpp   "[Optimise] …" param dumps
         *   plugins/llama_cpp/src/htp_session.cpp
         *                                      "Reacquiring HTP sessions …"
         *                                      "Releasing HTP sessions …"
         *   ggml-hexagon backend               every "ggml-hex: …" line
         *
         * Note what is NOT here: with `compute_unit = hybrid` the resolved
         * device_id is EMPTY, `resolve_devices()` returns before it logs
         * anything, and no "Found device" line is produced at all. Hybrid is
         * therefore evidenced by the `ggml-hex:` session lines and by
         * llama.cpp's own per-device buffer lines, not by a device list. Load
         * once with `npu` if you want the explicit "HTP0" sentence.
         */
        private val DEVICE_LOG_MARKERS =
            arrayOf(
                "Found device: ",
                "device(s): ",
                " not found, skipping",
                "No valid devices found in ",
                "[Optimise] ",
                // Broad on purpose, and safe: the capture is already narrowed
                // to GenieX's own tag and to one load. It catches the device
                // names ("HTP0"), the session handoff lines ("… HTP sessions")
                // and llama.cpp's own per-buffer allocation lines, which are
                // the only HTP evidence hybrid produces.
                "HTP",
                "ggml-hex: ",
            )

        /** An `HTP0`-shaped ggml device name anywhere in a captured line. */
        private val HTP_DEVICE_NAME = Regex("""\bHTP\d+\b""")

        /** Bound on the device-selection capture. One load's worth of lines. */
        private const val DEVICE_LOG_LINES = 200

        /**
         * Files small enough to hash at install time. A context bundle's weight
         * shards are gigabytes; hashing them would take minutes on the phone
         * and GenieX publishes no digest to compare against anyway, so shards
         * get a recorded SIZE and the small descriptive files get a digest.
         * See lib/models/npu-bundle.ts for what is done with both.
         */
        private const val HASHABLE_MAX_BYTES = 8L * 1024 * 1024

        /**
         * The one logcat tag every GenieX 0.4.0 line arrives under — the
         * native log callback, stdout and stderr alike. See [genieXLogReport]
         * for where that is established.
         */
        private const val GENIEX_LOG_TAG = "GenieXSdk"

        /** Capture bounds. A diagnostic that has to be scrolled past is noise. */
        private const val DEFAULT_LOG_LINES = 400
        private const val MAX_LOG_LINES = 2000
        private const val LOGCAT_TIMEOUT_MS = 5_000L

        /**
         * The two lines `libnpu_jni.so`'s `JNI_OnLoad` writes to stdout and
         * stderr immediately after installing the redirect. Seeing either is
         * proof the redirect is live in THIS process, rather than an inference
         * from the binary.
         */
        private const val STDOUT_SELF_TEST = "GENIEX SDK: stdout redirection test"
        private const val STDERR_SELF_TEST = "GENIEX SDK: stderr redirection test"

        /** The priority letter in logcat's `threadtime` format. */
        private val LOGCAT_PRIORITY =
            Regex("""^\d{2}-\d{2} [\d:.]+\s+\d+\s+\d+\s+([VDIWEF])\s""")

        /**
         * A query parameter whose NAME says its value is a credential. The
         * name is kept — it is diagnostic — and the value is not.
         */
        private val SECRET_QUERY_PARAM =
            Regex(
                """([?&][A-Za-z0-9_-]*""" +
                    """(?:token|signature|credential|secret|password|accesskey|apikey)""" +
                    """[A-Za-z0-9_-]*)=[^&\s"']+""",
                RegexOption.IGNORE_CASE,
            )

        /** `Authorization: Bearer …`, in whatever shape it reaches a log line. */
        private val AUTH_SCHEME_TOKEN =
            Regex("""\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}""", RegexOption.IGNORE_CASE)
    }

    // RN requires these for a module that emits device events.
    @ReactMethod fun addListener(eventName: String) {}

    @ReactMethod fun removeListeners(count: Int) {}

    // ── SDK lifecycle ────────────────────────────────────────────────────

    /**
     * Brings the SDK up once, and decides — honestly — whether the Hexagon
     * path is actually available.
     *
     * Three separate things have to be true, and each is checked rather than
     * assumed: the plugin .so is a real file on disk (so legacy packaging is
     * on), `init` reported no failure, and the QAIRT plugin answers with a
     * version. Whatever fails is kept in [initError] so diagnostics can say
     * which one it was instead of "unavailable".
     */
    private suspend fun ensureSdk(): Boolean {
        if (sdkReady) return true

        val libDir = reactApplicationContext.applicationInfo.nativeLibraryDir
        if (!File(libDir, QAIRT_PLUGIN_LIB).exists()) {
            // The characteristic symptom of extractNativeLibs=false: the APK
            // has the library, but not as a file anything can open by path.
            initError =
                "$QAIRT_PLUGIN_LIB is not present as a file in $libDir. " +
                    "The GenieX SDK loads its plugins by path, so this build needs " +
                    "expo.useLegacyPackaging=true (extractNativeLibs)."
            return false
        }

        val sdk = GenieXSdk.Companion.getInstance()
        val started = kotlinx.coroutines.suspendCancellableCoroutine<Boolean> { cont ->
            try {
                sdk.init(
                    reactApplicationContext.applicationContext,
                    object : GenieXSdk.InitCallback {
                        override fun onSuccess() {
                            if (cont.isActive) cont.resumeWith(Result.success(true))
                        }

                        override fun onFailure(message: String) {
                            // init() composes this from what actually went wrong
                            // ("Cannot find …", "Cannot registerPlugin …",
                            // "geniex_model_init failed (rc=…)"). Keep it verbatim.
                            initError = message
                            android.util.Log.w(TAG, "GenieX init failed: $message")
                            if (cont.isActive) cont.resumeWith(Result.success(false))
                        }
                    },
                )
            } catch (e: Throwable) {
                initError = e.message ?: e.toString()
                if (cont.isActive) cont.resumeWith(Result.success(false))
            }
        }
        if (!started) return false

        // The attestation that QAIRT is registered. init() registers both
        // plugins itself; a version string is what proves this one took.
        pluginVersion =
            try {
                sdk.getPluginVersion(GenieXSdk.PLUGIN_ID_QAIRT)?.takeIf { it.isNotBlank() }
            } catch (e: Throwable) {
                null
            }
        if (pluginVersion == null) {
            initError = "The QAIRT plugin did not register; this device has no usable Hexagon runtime."
            return false
        }

        // The model manager keeps its own `initialized` flag, separate from the
        // one GenieXSdk.init sets, so it has to be initialized too — against the
        // SAME directory, or the two would disagree about where models live.
        // A second init of the native side returns ALREADY_INITIALIZED, which
        // the wrapper treats as success.
        val dataDir = File(reactApplicationContext.filesDir, "geniex")
        dataDir.mkdirs()
        val managerInit = ModelManagerWrapper.init(dataDir.absolutePath)
        if (managerInit.isFailure) {
            initError =
                "GenieX model manager init failed: " +
                    (managerInit.exceptionOrNull()?.message ?: "unknown error")
            return false
        }

        initError = null
        sdkReady = true
        return true
    }

    /**
     * The facts a caller may repeat about a session, with the two that decide
     * what it may be CALLED passed in.
     *
     * They default to the QAIRT pair, so every existing call site — all of
     * which use the trailing-lambda form — is unchanged. The llama.cpp lane
     * passes its own, because a session created on the llama_cpp plugin with
     * compute_unit = hybrid must not be described with QAIRT's words.
     */
    private fun runtimeInfo(
        runtimeId: String? = RuntimeIdValue.QAIRT.value,
        computeUnit: String? = ComputeUnitValue.NPU.value,
        extra: (WritableMap) -> Unit = {},
    ): WritableMap {
        val info = Arguments.createMap()
        info.putString("version", pluginVersion)
        // Additional evidence-only field. Preserve QAIRT version/admission semantics.
        info.putString("llamaCppVersion", try {
            RuntimeIdValue.LLAMA_CPP.value?.let { pluginId ->
                GenieXSdk.Companion.getInstance().getPluginVersion(pluginId)?.takeIf { it.isNotBlank() }
            }
        } catch (_: Throwable) { null })
        info.putString("computeUnit", computeUnit)
        info.putString("runtimeId", runtimeId)
        info.putString("soc", socModel())
        info.putString("dataDir", File(reactApplicationContext.filesDir, "geniex").absolutePath)
        extra(info)
        return info
    }

    private fun socModel(): String? =
        try {
            android.os.Build.SOC_MODEL?.takeIf {
                it.isNotBlank() && !it.equals("unknown", ignoreCase = true)
            }
        } catch (e: Throwable) {
            null
        }

    // ── Probe ────────────────────────────────────────────────────────────

    /**
     * "Is there a usable Hexagon runtime here?" — answered by starting it, not
     * by the classes being on the classpath. A device without Hexagon reaches
     * this code and must come away with a null (plus a readable reason), never
     * with a false promise.
     */
    @ReactMethod
    fun probe(promise: Promise) {
        scope.launch {
            try {
                if (!ensureSdk()) {
                    // Resolve rather than reject: "no NPU here" is an ANSWER, and
                    // the caller needs the reason to show it.
                    val failure = Arguments.createMap()
                    failure.putString("error", initError ?: "No usable Qualcomm NPU runtime on this device")
                    failure.putString("soc", socModel())
                    promise.resolve(failure)
                    return@launch
                }
                promise.resolve(
                    runtimeInfo(
                        loadedRuntimeId ?: RuntimeIdValue.QAIRT.value,
                        loadedComputeUnit ?: ComputeUnitValue.NPU.value,
                    ) {
                        it.putBoolean("available", true)
                        // What the currently loaded session was created with, if
                        // there is one. Diagnostics reads this rather than
                        // re-deriving it, so the screen can only describe a
                        // session that actually exists.
                        it.putString("loadedModel", loadedModelName)
                        it.putBoolean("loaded", llm != null)
                    },
                )
            } catch (e: Throwable) {
                val failure = Arguments.createMap()
                failure.putString("error", e.message ?: e.toString())
                failure.putString("soc", socModel())
                promise.resolve(failure)
            }
        }
    }

    // ── Chipset identification ───────────────────────────────────────────

    /**
     * Everything this device will say about its chipset, from every source that
     * has an opinion, kept separate so the TypeScript side can cross-check them
     * rather than trust one.
     *
     *   socModel   Android's own `Build.SOC_MODEL` (API 31+)
     *   detected   GenieX's `detectChipset`. Qualcomm document host auto-detect
     *              as Windows-on-Snapdragon only, and the runtime carries the
     *              matching string "chipset not provided and host auto-detect is
     *              not supported on this platform" — so this is EXPECTED to come
     *              back empty on Android. Empty is reported as empty.
     *   known      `listChipsets()`: every chipset the runtime knows, with its
     *              aliases. This is what makes "SM8850" and whatever marketing
     *              name a device reports resolvable to the same target.
     */
    @ReactMethod
    fun deviceChipset(promise: Promise) {
        scope.launch {
            try {
                val out = Arguments.createMap()
                out.putString("socModel", socModel())
                out.putString("board", android.os.Build.BOARD)
                out.putString("hardware", android.os.Build.HARDWARE)

                if (!ensureSdk()) {
                    out.putString("error", initError ?: "runtime unavailable")
                    promise.resolve(out)
                    return@launch
                }

                out.putString(
                    "detected",
                    try {
                        ModelManagerWrapper.detectChipset(false)?.takeIf { it.isNotBlank() }
                    } catch (e: Throwable) {
                        null
                    },
                )

                val known: WritableArray = Arguments.createArray()
                try {
                    for (chip in ModelManagerWrapper.listChipsets()) {
                        val entry = Arguments.createMap()
                        entry.putString("name", chip.name)
                        val aliases = Arguments.createArray()
                        chip.aliases.forEach { aliases.pushString(it) }
                        entry.putArray("aliases", aliases)
                        known.pushMap(entry)
                    }
                } catch (e: Throwable) {
                    android.util.Log.w(TAG, "listChipsets failed", e)
                }
                out.putArray("known", known)
                promise.resolve(out)
            } catch (e: Throwable) {
                promise.reject("NPU_CHIPSET_FAILED", e.message, e)
            }
        }
    }

    // ── Bundle installation ──────────────────────────────────────────────

    /**
     * Downloads an AI Hub context bundle into app-private storage.
     *
     * The download is GenieX's, not ours, and that is deliberate: the asset
     * URLs are resolved from a release manifest keyed by chipset and precision
     * that only the SDK can read, the bundle is many files, and the SDK's cache
     * already lives under `filesDir/geniex` — app-private, not world-readable,
     * and nowhere near the `.gguf` directory, so an NPU install cannot collide
     * with or overwrite a GGUF. A failed pull leaves `.inflight/` behind for a
     * resume and touches nothing else.
     *
     * `chipset` is REQUIRED for the AI Hub path on Android (Qualcomm's own
     * sample refuses without one) and is validated on the TypeScript side
     * against this device before we get here.
     */
    /**
     * Writes a diagnostic block to logcat under this module's own tag.
     *
     * So `adb logcat -s LodnarbNpu` carries the identity probe in the SAME
     * capture as the pull request and its failure — three things that have to
     * be read together and were landing under two different tags
     * (ReactNativeJS for anything console.log touched).
     *
     * Split per line rather than logged as one blob: logcat truncates a single
     * entry at a few kilobytes, and a truncated diagnostic is the problem this
     * whole pass exists to fix.
     */
    @ReactMethod
    fun logDiagnostic(message: String) {
        for (line in message.lines()) {
            android.util.Log.i(TAG, line)
        }
    }

    /**
     * GenieX's own native logging, read back out of this process's logcat.
     *
     * A diagnostic surface only: this file is compiled into a build made with
     * LODNARB_ENABLE_NPU=1, and nothing but the Diagnostics screen calls it.
     *
     * ## There is no verbosity switch, and that is the finding
     *
     * `GENIEX_LOG` does not exist in geniex-android 0.4.0. The string is in
     * none of the 52 native libraries the AAR ships and in none of its
     * classes. The environment variables the SDK does read are
     * `GENIEX_AIHUBBASEURL`, `GENIEX_AIHUBVERSION`, `GENIEX_HFTOKEN`,
     * `GENIEX_DATADIR`, `GENIEX_PLUGIN_PATH`, `GENIEX_DL_CHUNK_SIZE`,
     * `GENIEX_DL_FILE_CONCURRENCY`, `GENIEX_DL_CHUNK_CONCURRENCY`,
     * `GENIEX_DECODE_WORKERS`, `GENIEX_DECODE_CPUMASK`, `GENIEX_DECODE_POLL`,
     * `GENIEX_CLOCK_KEEPER_THREADS` and `GENIEX_DUMP_IO` — that is the whole
     * list. A `setenv("GENIEX_LOG", "trace", 1)` before init would set a
     * variable nothing reads, so no such bridge was added.
     *
     * What 0.4.0 has instead is a C sink, in `libgeniex.so`'s dynamic symbols:
     *
     *     extern void (*geniex_log)(int level, const char *msg);   // .data
     *     extern int   geniex_log_level;                           // .bss
     *     int          geniex_set_log(void (*cb)(int, const char *));
     *
     * Levels are 0 TRACE, 1 DEBUG, 2 INFO, 3 WARN, 4 ERROR — the built-in sink
     * indexes a five-entry table of `[TRACE] `, `[DEBUG] `, `[ INFO] `,
     * `[ WARN] `, `[ERROR] `. Every call site is gated on
     * `geniex_log_level <= level && geniex_log != nullptr`, and no library in
     * the AAR ever writes `geniex_log_level`: it is a four-byte `.bss` object
     * that stays **0 — TRACE — from the first instruction**. There is no
     * verbosity left to raise.
     *
     * The sink is already connected, too. `libnpu_jni.so`'s `JNI_OnLoad` calls
     * `geniex_set_log()` with a callback that does
     * `__android_log_print(level + 2, "GenieXSdk", "%s", msg)` — TRACE lands
     * at VERBOSE, ERROR at ERROR — and then redirects this process's stdout
     * and stderr into the same tag as `[STDOUT] …` and `[STDERR] …`. GenieX is
     * at maximum verbosity, in logcat, under one tag, before LODNARB's first
     * line of Kotlin runs.
     *
     * Which leaves exactly one useful thing to do: read it. An app may read
     * its own logcat entries without READ_LOGS, and every GenieX line is
     * written by our own process.
     *
     * ## What it will not tell you
     *
     * The AI Hub endpoint, the manifest URL, cache hits and misses, the
     * release-assets URL and the HTTP status are absent at every level,
     * because they were never written. That half of the SDK is Rust inside
     * `libgeniex.so`, and it reaches the sink through exactly six
     * `geniex_model_log_emit()` call sites: "geniex model manager
     * initialized", the already-initialized warning, and four error paths.
     * Not one carries a URL, a cache decision or a status code. Those
     * questions stay answered by [hubCacheReport] and [hubListProbe], which
     * read the manifests the runtime cached in our own data directory.
     *
     * Anything credential-shaped is blanked before it crosses the bridge —
     * see [redactSecrets].
     */
    @ReactMethod
    fun genieXLogReport(configJson: String, promise: Promise) {
        scope.launch {
            val out = Arguments.createMap()
            out.putString("tag", GENIEX_LOG_TAG)
            try {
                val config = JSONObject(configJson)
                val maxLines =
                    config.optInt("maxLines", DEFAULT_LOG_LINES).coerceIn(1, MAX_LOG_LINES)

                // Brought up first when it is not already. A capture taken
                // before init would truthfully report that GenieX has logged
                // nothing, which is not the question anyone is asking.
                val started = ensureSdk()
                out.putBoolean("sdkStarted", started)
                if (!started) out.putString("initError", initError)

                // No `-t`: logcat's tail count is applied by logd to the
                // buffer as a whole and the tag filter only afterwards, in the
                // client, so `-t 400` on a chatty process can hand back zero
                // GenieX lines. The whole filtered dump is read instead and the
                // budget applied here, to the lines that actually matched.
                val argv =
                    arrayOf("logcat", "-d", "-v", "threadtime", "-s", "$GENIEX_LOG_TAG:V")
                out.putString("command", argv.joinToString(" "))

                val (raw, totalLines) = readOwnLogcat(argv, maxLines)
                val counts = linkedMapOf("V" to 0, "D" to 0, "I" to 0, "W" to 0, "E" to 0)
                val captured: WritableArray = Arguments.createArray()
                for (line in raw) {
                    val safe = redactSecrets(line)
                    LOGCAT_PRIORITY.find(safe)?.groupValues?.get(1)?.let { p ->
                        counts[p] = (counts[p] ?: 0) + 1
                    }
                    captured.pushString(safe)
                }
                out.putArray("lines", captured)
                out.putInt("lineCount", raw.size)
                out.putInt("totalLines", totalLines)
                out.putBoolean("truncated", totalLines > raw.size)

                val byPriority = Arguments.createMap()
                counts.forEach { (k, v) -> byPriority.putInt(k, v) }
                out.putMap("byPriority", byPriority)

                // JNI_OnLoad's own probes. Either one proves the redirect is
                // live in this process — unless the ring buffer has already
                // rolled past process start, which is why absence is reported
                // as a boolean and never as a failure.
                out.putBoolean("sawStdoutSelfTest", raw.any { it.contains(STDOUT_SELF_TEST) })
                out.putBoolean("sawStderrSelfTest", raw.any { it.contains(STDERR_SELF_TEST) })

                // A VERBOSE line is a TRACE line that passed the gate, and is
                // the only on-device confirmation available that
                // geniex_log_level is still 0.
                out.putBoolean("verboseSeen", (counts["V"] ?: 0) > 0)

                promise.resolve(out)
            } catch (e: Throwable) {
                android.util.Log.w(TAG, "genieXLogReport failed", e)
                out.putString("error", e.message ?: e.toString())
                promise.resolve(out)
            }
        }
    }

    /**
     * One `logcat -d`, read to completion: the last [maxLines] matching lines,
     * and how many there were in all.
     *
     * The NEWEST lines are the ones kept — a diagnostic taken right after a
     * failed pull is about what just happened — so the whole dump is read and
     * an old line is dropped for each new one past the budget. `-d` dumps and
     * exits, so this cannot hang on an endless stream; it is still waited on
     * with a bound, because a diagnostics screen that wedges is worse than one
     * that reports a timeout. logcat's own stderr is folded into the output on
     * purpose: when the capture comes back empty, logcat's complaint is the
     * only thing left to read.
     */
    private fun readOwnLogcat(argv: Array<String>, maxLines: Int): Pair<List<String>, Int> {
        val process = ProcessBuilder(*argv).redirectErrorStream(true).start()
        return try {
            val kept = ArrayDeque<String>(maxLines)
            var seen = 0
            process.inputStream.bufferedReader().use { reader ->
                reader.forEachLine { line ->
                    seen++
                    if (kept.size == maxLines) kept.removeFirst()
                    kept.addLast(line)
                }
            }
            process.waitFor(LOGCAT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            kept.toList() to seen
        } finally {
            process.destroy()
        }
    }

    /**
     * Blanks anything credential-shaped in a captured line.
     *
     * Applied at the source, before the line crosses the bridge, so a token
     * cannot reach the clipboard however the formatters downstream change.
     * LODNARB never sets `GENIEX_HFTOKEN` and pins `hf_token` null in
     * [pullInputFrom], so on this path it should have nothing to do — which is
     * precisely why it costs nothing to keep. The parameter NAME survives;
     * only the value goes.
     */
    private fun redactSecrets(line: String): String =
        line
            .replace(SECRET_QUERY_PARAM, "\$1=REDACTED")
            .replace(AUTH_SCHEME_TOKEN, "\$1 REDACTED")

    /**
     * What GenieX itself considers installed, asked without changing anything.
     *
     * STRICTLY READ-ONLY. It calls `list()`, `getPaths()`, `getType()` and
     * `resolveAlias()`, and it stats a directory. It does not pull, remove,
     * clean, load or write, because it exists to be run over a bundle whose
     * fate is undecided — several gigabytes that may or may not still be there.
     *
     * It answers four questions the install path currently cannot:
     *
     * 1. Is the bundle still on disk at all? `list()` is the runtime's own
     *    register of installed models and is the only authority on that.
     * 2. Does `getPaths()` resolve for it? That is what `pull()` already uses
     *    as its completion test, and a non-null answer means the manager has
     *    moved it out of `.inflight/` — i.e. the download finished.
     * 3. Under WHICH identity? The name `list()` returns and the
     *    `ModelPaths.model_name` it resolves to are reported beside the name we
     *    asked with, so a mismatch between the catalogue identifier and the
     *    manager's cache key is visible rather than inferred.
     * 4. Which files in the bundle are zero length? The manager keeps its own
     *    bookkeeping beside the weights — `libgeniex.so` carries the literal
     *    strings `.lock`, `.inflight` and `.progress`, and imports `flock` —
     *    and a lock file is zero bytes BY DESIGN, since the lock lives in the
     *    kernel and not in the file. They are listed separately here because
     *    `checkBundle()` currently treats any zero-length file in the bundle
     *    directory as a truncated download.
     *
     * `query()` is deliberately not called: it lives on
     * `com.geniex.sdk.jni.ModelManager`, which is `internal` in the SDK's
     * Kotlin metadata, so there is no supported path to it. See the note above
     * pullInputFrom for why reflection is not used to get one.
     */
    @ReactMethod
    fun installedReport(configJson: String, promise: Promise) {
        scope.launch {
            val out = Arguments.createMap()
            try {
                if (!ensureSdk()) {
                    out.putString("error", initError ?: "runtime unavailable")
                    promise.resolve(out)
                    return@launch
                }
                val config = JSONObject(configJson)

                // The runtime's own register. Whatever is in here is installed,
                // whatever is not is not, and no amount of client-side checking
                // overrides it.
                val installed = ModelManagerWrapper.list()
                val names: WritableArray = Arguments.createArray()
                installed.forEach { names.pushString(it) }
                out.putArray("installed", names)
                out.putInt("installedCount", installed.size)

                // Everything the register holds, plus any identity the caller
                // wants tested even when absent — "is it missing?" is an answer
                // only obtainable by asking for a name that is not listed.
                val asked = linkedSetOf<String>()
                asked.addAll(installed)
                val extra = config.optJSONArray("names")
                if (extra != null) {
                    for (i in 0 until extra.length()) {
                        extra.optString(i, "").takeIf { it.isNotBlank() }?.let { asked.add(it) }
                    }
                }

                val probes: WritableArray = Arguments.createArray()
                for (name in asked) {
                    probes.pushMap(probeInstalled(name, installed.contains(name)))
                }
                out.putArray("probes", probes)
                promise.resolve(out)
            } catch (e: Throwable) {
                android.util.Log.w(TAG, "installedReport failed", e)
                out.putString("error", e.message ?: e.toString())
                promise.resolve(out)
            }
        }
    }

    /**
     * One identity, asked of every read-only API that will answer about it.
     *
     * Each call is caught separately and reported as its own error string: a
     * `getType()` that throws must not cost us the `getPaths()` answer, which
     * is the one that decides whether the download finished.
     */
    private suspend fun probeInstalled(name: String, inList: Boolean): WritableMap {
        val out = Arguments.createMap()
        out.putString("asked", name)
        out.putBoolean("inList", inList)

        out.putString(
            "resolveAlias",
            try {
                ModelManagerWrapper.resolveAlias(name)
            } catch (e: Throwable) {
                "<threw: ${e.message}>"
            },
        )

        val paths =
            try {
                ModelManagerWrapper.getPaths(name)
            } catch (e: Throwable) {
                out.putString("getPathsError", e.message ?: e.toString())
                null
            }
        out.putBoolean("getPaths", paths != null)
        if (paths == null) {
            // The whole point of the probe when it comes back like this: a null
            // here is what pull() would have called NPU_PULL_INCOMPLETE.
            return out
        }

        out.putString("resolvedName", paths.model_name)
        out.putString("modelPath", paths.model_path)
        out.putString("modelDir", paths.model_dir)
        out.putString("tokenizerPath", paths.tokenizer_path)
        out.putString("mmprojPath", paths.mmproj_path)
        out.putString("runtimeId", paths.runtime_id)
        out.putString("modelType", paths.model_type.name)
        // getType() is declared `ModelType?`, unlike ModelPaths.model_type,
        // which is not. Read through `?.`: a null is the manager declining to
        // say, and is a different answer from the call throwing.
        out.putString(
            "getType",
            try {
                ModelManagerWrapper.getType(name)?.name ?: "<null>"
            } catch (e: Throwable) {
                "<threw: ${e.message}>"
            },
        )

        val dir = File(stripScheme(paths.model_dir))
        out.putBoolean("dirExists", dir.isDirectory)
        if (!dir.isDirectory) return out

        // Sizes only. No hashing: a multi-gigabyte bundle would take minutes on
        // the phone, and nothing here is deciding anything — it is being looked
        // at.
        val files: WritableArray = Arguments.createArray()
        val zeroLength: WritableArray = Arguments.createArray()
        var totalBytes = 0L
        var count = 0
        dir.walkTopDown()
            .filter { it.isFile }
            .sortedBy { it.absolutePath }
            .forEach { file ->
                val size = file.length()
                totalBytes += size
                count++
                val rel = file.relativeTo(dir).path.replace(File.separatorChar, '/')
                if (size <= 0L) zeroLength.pushString(rel)
                if (count <= MAX_CACHE_ENTRIES) {
                    val entry = Arguments.createMap()
                    entry.putString("path", rel)
                    entry.putDouble("sizeBytes", size.toDouble())
                    files.pushMap(entry)
                }
            }
        out.putInt("fileCount", count)
        out.putDouble("totalBytes", totalBytes.toDouble())
        out.putArray("files", files)
        // Listed on their own because this is exactly the set checkBundle()
        // currently reads as "the download did not finish".
        out.putArray("zeroLengthFiles", zeroLength)
        return out
    }

    /**
     * Finds the array of model entries in a manifest whose exact shape we have
     * never seen.
     *
     * `models` first, because that is the field name the binary's own serde
     * metadata lists for ReleaseManifest. Failing that, the first top-level
     * array whose elements look like model entries — so a schema change
     * degrades to "found it anyway" rather than to "no models", which would be
     * indistinguishable from the answer we are actually testing for.
     */
    private fun findModelsArray(root: JSONObject): Pair<String, JSONArray>? {
        root.optJSONArray("models")?.let { return "models" to it }
        val keys = root.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val arr = root.optJSONArray(key) ?: continue
            val first = arr.optJSONObject(0) ?: continue
            if (first.has("id") || first.has("display_name")) return key to arr
        }
        return null
    }

    /**
     * What a cached manifest says about one model, without shipping the
     * manifest.
     *
     * The file is 311 KB; the question is three booleans and a handful of
     * entries. Parsing here rather than in JavaScript keeps the whole thing off
     * the bridge and out of logcat — and the last two rounds established that
     * an abbreviated dump answers nothing, so the way to stay compact is to
     * send less, not to truncate more.
     */
    private fun analyseManifest(
        text: String,
        needle: String,
        wantDisplayName: String,
        wantId: String,
    ): WritableMap {
        val out = Arguments.createMap()
        val root =
            try {
                JSONObject(text)
            } catch (e: Throwable) {
                out.putString("parseError", e.message ?: e.toString())
                return out
            }

        // Top-level version fields, whatever they are called. The release a
        // manifest came from is the thing this whole report is chasing.
        val versions = Arguments.createMap()
        val topKeys = Arguments.createArray()
        val keys = root.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            topKeys.pushString(key)
            if (key.contains("version", ignoreCase = true)) {
                versions.putString(key, root.opt(key)?.toString())
            }
        }
        out.putArray("topLevelKeys", topKeys)
        out.putMap("versionFields", versions)

        val found = findModelsArray(root)
        if (found == null) {
            out.putString("modelsKey", null)
            out.putInt("modelCount", 0)
            return out
        }
        val (modelsKey, models) = found
        out.putString("modelsKey", modelsKey)
        out.putInt("modelCount", models.length())

        var exactDisplayName = false
        var exactId = false
        val matches: WritableArray = Arguments.createArray()
        val summaries: WritableArray = Arguments.createArray()

        for (i in 0 until models.length()) {
            val entry = models.optJSONObject(i) ?: continue
            val id = entry.optString("id", "")
            val displayName = entry.optString("display_name", "")

            if (displayName.equals(wantDisplayName, ignoreCase = true)) {
                exactDisplayName = true
            }
            if (id.equals(wantId, ignoreCase = true)) exactId = true

            if (
                matches.size() < MAX_MANIFEST_MATCHES &&
                    (id.contains(needle, ignoreCase = true) ||
                        displayName.contains(needle, ignoreCase = true))
            ) {
                // The whole object: every field, including the ones we have
                // not thought to ask about. That is the point of looking — but
                // it is tens of kilobytes, so it goes only to logcat now. See
                // the summary beside it, and CacheDetail in npu-hub-probe.ts.
                val raw = entry.toString()
                matches.pushString(
                    if (raw.length <= MAX_MATCH_CHARS) raw
                    else raw.take(MAX_MATCH_CHARS) + "…(entry truncated)",
                )

                // The four fields a pull's manifest inference actually reads,
                // on one line each.
                //
                // `ManifestModelEntry { id, display_name, domain, manifest_urls,
                // supported_runtimes, supported_chipsets }` is the struct name
                // and field list out of libgeniex.so, and the runtime enum has
                // exactly two values there — RUNTIME_GENIEX_QAIRT and
                // RUNTIME_GENIE. This SDK consumes the first; the second is the
                // older Genie CLI workflow. So an entry the hub lists for this
                // chipset but which offers only RUNTIME_GENIE has nothing this
                // app can pull, and the inference that fails over it returns
                // GENIEX_ERROR_COMMON_UNKNOWN (-100000) — a code that names
                // nothing, which is why this line exists.
                summaries.pushString(
                    "id=" + id +
                        " display_name=" + displayName +
                        " domain=" + entry.optString("domain", "<none>") +
                        " runtimes=[" + joinArray(entry.optJSONArray("supported_runtimes")) +
                        "] chipsets=[" + joinArray(entry.optJSONArray("supported_chipsets")) +
                        "]",
                )
            }
        }

        out.putBoolean("exactDisplayName", exactDisplayName)
        out.putBoolean("exactId", exactId)
        out.putArray("matches", matches)
        out.putArray("matchSummaries", summaries)
        return out
    }

    /** A JSON string array as `a, b, c`. Bounded: these are short enum lists. */
    private fun joinArray(array: org.json.JSONArray?): String {
        if (array == null) return ""
        val parts = ArrayList<String>(array.length())
        for (i in 0 until array.length()) parts.add(array.optString(i, ""))
        return parts.joinToString(", ")
    }

    /**
     * Which models the hub actually distributes a pre-compiled bundle for.
     *
     * ## Why this cannot come from listHubModels()
     *
     * `HubModel` carries three fields — `name`, `model_type`, `chipsets` — and
     * `list_hub_models()` filters on the last two plus the supported runtime.
     * It never looks at whether an asset exists. So a model with no
     * distributable bundle is returned as compatible, LODNARB offers Download,
     * and the pull fails at the first thing `AiHubSource::plan()` does:
     *
     *     let release_assets_url = &entry.manifest_urls.release_assets;
     *     if release_assets_url.is_empty() {
     *         return Err(Error::Hub("No pre-compiled assets available … due to
     *             licensing restrictions … manually export the model"));
     *     }
     *
     * That error crosses the FFI as GENIEX_ERROR_COMMON_UNKNOWN (-100000) with
     * the sentence dropped, which is why a real Falcon3-7B-Instruct install
     * showed a bare code. There is no license-acceptance step to offer — the
     * asset is not distributed at all.
     *
     * ## Why it CAN come from here
     *
     * `manifest_urls` is a field of `ManifestModelEntry` in the release
     * manifest, and the runtime caches that manifest under OUR data directory.
     * It is a file we may simply read — no reflection, no internal classes, no
     * network, and no pull attempt. The emptiness of one string is the whole
     * classification, so that is all this returns.
     */
    @ReactMethod
    fun hubPullability(promise: Promise) {
        scope.launch {
            val out = Arguments.createMap()
            try {
                val manifest =
                    File(File(reactApplicationContext.filesDir, "geniex"), "aihub/manifest.json")
                out.putBoolean("manifestExists", manifest.isFile)
                if (!manifest.isFile) {
                    // Not an error: the manifest arrives with the first hub
                    // query. "We do not know yet" is a real answer and the
                    // caller must be able to tell it from "not distributed".
                    out.putString("error", "no cached manifest yet")
                    promise.resolve(out)
                    return@launch
                }

                val root = JSONObject(manifest.readText())
                val found = findModelsArray(root)
                if (found == null) {
                    out.putString("error", "no models array in the manifest")
                    promise.resolve(out)
                    return@launch
                }
                val (_, models) = found

                val entries: WritableArray = Arguments.createArray()
                for (i in 0 until models.length()) {
                    val entry = models.optJSONObject(i) ?: continue
                    val urls = entry.optJSONObject("manifest_urls")
                    val releaseAssets = urls?.optString("release_assets", "") ?: ""
                    val row = Arguments.createMap()
                    row.putString("id", entry.optString("id", ""))
                    row.putString("displayName", entry.optString("display_name", ""))
                    // The rule, and nothing around it. Non-empty means the hub
                    // publishes a bundle; empty means export it yourself.
                    row.putBoolean("hasReleaseAssets", releaseAssets.isNotBlank())
                    entries.pushMap(row)
                }
                out.putArray("models", entries)
                out.putInt("modelCount", models.length())
                promise.resolve(out)
            } catch (e: Throwable) {
                android.util.Log.w(TAG, "hubPullability failed", e)
                out.putString("error", e.message ?: e.toString())
                promise.resolve(out)
            }
        }
    }

    /**
     * Lists hub models, with the manifest's mtime and size taken immediately
     * before and after.
     *
     * If listHubModels() refreshes or replaces the file that pull() then reads,
     * these two stats differ — and that would explain a catalogue and a
     * download disagreeing about the same model without either being wrong.
     * That is the ONLY thing this adds over [hubModels], which is why it is one
     * call and not two: it asks the same question production asks, and watches
     * the file while it does.
     *
     * The chipset argument is the SDK's own, and means exactly what it means in
     * [hubModels] — absent is the unfiltered query, and a string must be a
     * platform.json key. It is kept because a caller holding a key the RUNTIME
     * supplied has a real question to ask with it; it is not a place to try
     * spellings. A guess is not a measurement, it is a failed call.
     */
    @ReactMethod
    fun hubListProbe(configJson: String, promise: Promise) {
        scope.launch {
            val out = Arguments.createMap()
            try {
                if (!ensureSdk()) {
                    out.putString("error", initError ?: "runtime unavailable")
                    promise.resolve(out)
                    return@launch
                }
                val config = JSONObject(configJson)
                // Absent means absent. A JSON null read with optString() comes
                // back as the string "null", and the runtime then looks for a
                // chipset by that name — "chipset \"null\" not found in
                // platform.json" is what that reads like on device. See
                // stringOrNull. Blank is folded into absent for the same reason
                // hubModels() does it: the runtime rejects "" outright
                // ("empty chipset"), so it cannot stand for "no filter".
                val chipset = config.stringOrNull("chipset")
                val relative =
                    config.optString("manifestPath", "").ifBlank { "aihub/manifest.json" }
                val manifest = File(File(reactApplicationContext.filesDir, "geniex"), relative)

                out.putString("chipset", chipset)
                out.putMap("before", statOf(manifest))
                val models = ModelManagerWrapper.listHubModels(chipset)
                out.putMap("after", statOf(manifest))

                out.putInt("count", models.size)
                val entries: WritableArray = Arguments.createArray()
                for (m in models) {
                    val entry = Arguments.createMap()
                    entry.putString("name", m.name)
                    entry.putString("modelType", m.model_type.name)
                    val chipsets = Arguments.createArray()
                    m.chipsets.forEach { chipsets.pushString(it) }
                    entry.putArray("chipsets", chipsets)
                    entries.pushMap(entry)
                }
                out.putArray("models", entries)
                promise.resolve(out)
            } catch (e: Throwable) {
                android.util.Log.w(TAG, "hubListProbe failed", e)
                out.putString("error", e.message ?: e.toString())
                promise.resolve(out)
            }
        }
    }

    private fun statOf(file: File): WritableMap {
        val out = Arguments.createMap()
        out.putBoolean("exists", file.isFile)
        out.putDouble("sizeBytes", if (file.isFile) file.length().toDouble() else -1.0)
        out.putDouble("modifiedAt", if (file.isFile) file.lastModified().toDouble() else -1.0)
        return out
    }

    /**
     * Everything this app can see about where the AI Hub data came from.
     *
     * The runtime caches its hub metadata under OUR data directory — the
     * binary carries "aihub cache mkdir", "aihub cache write", "aihub
     * info.json fetch for" and "aihub info.json parse for" — so the manifests
     * that listHubModels() and pull() actually consulted are files we own and
     * may simply read. No reflection, no internal classes, nothing inferred.
     *
     * This exists to answer one question the SDK exposes no API for: whether
     * the catalogue listing and the download are looking at the same release.
     * listHubModels() finds Qwen3-4B-Instruct-2507; pull() reports it missing.
     * Both cannot be true of one manifest.
     *
     * `GENIEX_HFTOKEN` is reported as set/unset and NEVER by value. Nothing
     * else here is a credential.
     */
    @ReactMethod
    fun hubCacheReport(configJson: String, promise: Promise) {
        scope.launch {
            val out = Arguments.createMap()
            try {
                val config = JSONObject(configJson)
                val needle = config.optString("needle", "").ifBlank { "qwen3" }
                val wantDisplayName = config.optString("displayName", "")
                val wantId = config.optString("id", "")

                // The endpoint and release the native side resolves from. Read
                // through the public System.getenv rather than guessed: an
                // unset value is itself the answer (the SDK's built-in default
                // applies), and it is what decides which manifest is fetched.
                val env = Arguments.createMap()
                env.putString("GENIEX_AIHUBBASEURL", System.getenv("GENIEX_AIHUBBASEURL"))
                env.putString("GENIEX_AIHUBVERSION", System.getenv("GENIEX_AIHUBVERSION"))
                env.putString("GENIEX_DATADIR", System.getenv("GENIEX_DATADIR"))
                env.putString(
                    "GENIEX_HFTOKEN",
                    if (System.getenv("GENIEX_HFTOKEN").isNullOrBlank()) "unset" else "set",
                )
                out.putMap("env", env)

                val dir = File(reactApplicationContext.filesDir, "geniex")
                out.putString("dataDir", dir.absolutePath)
                out.putBoolean("dataDirExists", dir.isDirectory)

                val files: WritableArray = Arguments.createArray()
                if (dir.isDirectory) {
                    dir.walkTopDown()
                        .filter { it.isFile }
                        .sortedBy { it.absolutePath }
                        .take(MAX_CACHE_ENTRIES)
                        .forEach { f ->
                            val entry = Arguments.createMap()
                            entry.putString(
                                "path",
                                f.relativeTo(dir).path.replace(File.separatorChar, '/'),
                            )
                            entry.putDouble("sizeBytes", f.length().toDouble())
                            entry.putDouble("modifiedAt", f.lastModified().toDouble())
                            // JSON is the metadata; the multi-gigabyte weights
                            // are not, and reading one into a bridge map would
                            // take the screen down.
                            if (f.name.endsWith(".json", ignoreCase = true)) {
                                val text = f.readText()
                                // A targeted answer instead of the file. The
                                // real manifest is 311 KB and the question is
                                // three booleans plus a few entries; shipping
                                // the rest would bury the answer in logcat.
                                entry.putMap(
                                    "analysis",
                                    analyseManifest(text, needle, wantDisplayName, wantId),
                                )
                                // Small files still go in whole — platform.json
                                // is where aihm_version lives.
                                if (f.length() <= MAX_JSON_BYTES) {
                                    entry.putString("content", text)
                                }
                            }
                            files.pushMap(entry)
                        }
                }
                out.putArray("files", files)
                promise.resolve(out)
            } catch (e: Throwable) {
                android.util.Log.w(TAG, "hubCacheReport failed", e)
                out.putString("error", e.message ?: e.toString())
                promise.resolve(out)
            }
        }
    }

    // ── Hub interrogation ────────────────────────────────────────────────
    //
    // Everything below asks the SAME source the pull itself resolves against,
    // rather than re-deriving Qualcomm's catalogue by hand. That distinction is
    // the whole reason these exist: an `rc=-100010` (hub model not found) is
    // unactionable without knowing what the hub DOES have, and a hand-written
    // answer to that question is stale the moment Qualcomm publishes anything.
    //
    // ## What is and is not callable
    //
    // `ModelManagerWrapper` is the public surface, and it is the whole of it:
    //
    //     listHubModels(chipset: String? = null)   ← used, with null
    //     resolveAlias(name)    : String?          ← used
    //     listChipsets()        : List<ChipsetInfo>← used (chipset identity)
    //     pullFlow(input)       : Flow<PullEvent>  ← used
    //     getPaths / getType / list / remove / clean / detectChipset / init
    //
    // `com.geniex.sdk.jni.ModelManager` carries two more that would be useful
    // here — `query(ModelPullInput)`, a dry run returning per-precision
    // candidates and sizes, and `lastErrorMessage()`, the native text behind a
    // code. Neither is reachable: the class is **internal** in the SDK's Kotlin
    // metadata, and `javap` does not show that, because Kotlin `internal`
    // compiles to JVM `public`. An earlier version of this file constructed one
    // directly on exactly that misreading and did not compile. The only
    // reference to the type anywhere in the wrapper's signatures is a synthetic
    // `access$getNative$p()` whose RETURN type is equally inaccessible, so there
    // is no supported path and reflection would be breaking an encapsulation
    // the vendor declared deliberately.
    //
    // So the dry run is assembled from what IS public: `listHubModels()` gives
    // the model names and the chipsets each is offered for, `resolveAlias()`
    // resolves a name the catalogue may list differently, and the resolution
    // itself happens in TypeScript (lib/models/npu-hub.ts) where it is
    // testable. What is lost is the per-precision size, which nothing depended
    // on. What is kept is the thing that mattered: knowing whether an asset
    // exists for this chip before spending gigabytes finding out.

    /**
     * One ModelPullInput, built once, used by both pull() and importBundle().
     *
     * Shared on purpose: a download and an import that resolved differently
     * would be two definitions of the same request.
     *
     * `hf_token` is left null here and is never read from the config: nothing
     * in LODNARB's NPU path uses a credential, and this keeps it impossible for
     * one to reach a log line.
     *
     * `model_type` used to be the constant `ModelType.LLM`, and that became a
     * falsehood the moment the Models screen started offering VLM rows: the
     * card said VLM and the ModelManager was told LLM. It is not a cosmetic
     * disagreement. The runtime writes the type into the installed bundle's own
     * manifest — `ModelManifest` carries `ModelType` beside `ModelName`,
     * `Precision` and the file list — and hands it back from `getType()`, so a
     * wrong value is recorded on disk beside several gigabytes of weights and
     * outlives the session that wrote it. It now comes from the caller, which
     * got it from the hub row, which got it from `listHubModels()`.
     */
    private fun pullInputFrom(config: JSONObject): ModelPullInput {
        val hub =
            try {
                HubSource.valueOf(config.optString("hub", "AIHUB").uppercase())
            } catch (e: IllegalArgumentException) {
                HubSource.AIHUB
            }
        return ModelPullInput(
            config.getString("modelName"),
            // Null lets GenieX pick the bundle's only precision. Read with
            // stringOrNull so a JSON null stays null instead of becoming the
            // literal precision "null" — see the helper for why optString
            // cannot do this.
            config.stringOrNull("precision"),
            hub,
            config.optString("localPath", "").ifBlank { null },
            null, // hf_token — never populated, never logged
            config.optString("chipset", "").ifBlank { null },
            config.optString("displayName", "").ifBlank { null },
            modelTypeFrom(config.stringOrNull("modelType")),
        )
    }

    /**
     * The declared model type, or the default that every caller used before
     * there was one.
     *
     * Two misses, treated differently on purpose:
     *
     *   ABSENT is legitimate and silent. LODNARB's curated catalog entries carry
     *   no type, and neither does a locally imported bundle — its type is
     *   inside an archive the manager has not unpacked yet. Both installed as
     *   LLM before this parameter existed and both still do.
     *
     *   UNRECOGNISED is a bug and says so. The only strings the app sends are
     *   the SDK enum's own member names (see wireModelType), and a row whose
     *   type this build has never seen cannot reach an install at all — the
     *   Models screen lists it as unloadable instead. So anything else arriving
     *   here means something upstream is wrong, and quietly calling it an LLM
     *   is the exact class of mistake this parameter exists to remove.
     *
     * Matched against `ModelType.values()` rather than `valueOf()`, because
     * `valueOf()` answers an unknown name with an exception and this has a
     * better answer than crashing an install.
     */
    private fun modelTypeFrom(declared: String?): ModelType {
        if (declared == null) return ModelType.LLM
        val wanted = declared.trim()
        val match = ModelType.values().firstOrNull { it.name.equals(wanted, ignoreCase = true) }
        if (match == null) {
            android.util.Log.w(
                TAG,
                "unrecognised model type \"$declared\"; pulling as ${ModelType.LLM.name}",
            )
            return ModelType.LLM
        }
        return match
    }

    /**
     * The whole request on one line, for the log.
     *
     * `model_type` is `ModelType?` in the SDK — parameter 7 of the constructor
     * carries `@Nullable` — so it is read with `?.` and reported as
     * "unspecified" when absent. `pullInputFrom` always resolves it to a real
     * member, so in practice it is never null; but the declared contract is
     * what this has to be written against, and `!!` on a value that is merely
     * expected is how a crash gets shipped. `hub` is NOT nullable (the compiler
     * accepts `input.hub.name`) and is read directly.
     *
     * This line is now the only place a pull's model type is observable from
     * outside, so `type=VLM` in logcat is how a Gemma or Intern install is
     * confirmed to have crossed the boundary as what it actually is.
     *
     * `display_name` is printed explicitly, and beside `model_name` rather than
     * at the end: the two together are the request GenieX resolves against, and
     * a failure quoting a name back (`model … not found on hub`) is only
     * readable when the log says which of the two it was echoing.
     */
    private fun describeRequest(input: ModelPullInput): String {
        val type = input.model_type?.name ?: "unspecified"
        return "model=${input.model_name} displayName=${input.display_name} " +
            "chipset=${input.chipset} " +
            "precision=${input.precision} hub=${input.hub.name} type=$type " +
            "runtime=${RuntimeIdValue.QAIRT.value} compute=${ComputeUnitValue.NPU.value}"
    }

    /**
     * Runs a pull flow to completion, emitting progress. Returns the failure as
     * `(rc, message)` or null on success.
     *
     * Shared by pull() and importBundle() so the progress events, the
     * cancellation behaviour and the error shape cannot diverge between them.
     */
    private suspend fun collectPull(
        input: ModelPullInput,
        modelName: String,
    ): Pair<Int, String>? {
        var failure: Pair<Int, String>? = null
        ModelManagerWrapper.pullFlow(input).collect { event ->
            when (event) {
                is ModelManagerWrapper.PullEvent.Progress -> {
                    var done = 0L
                    var total = 0L
                    val files = Arguments.createArray()
                    for (f in event.files) {
                        done += f.downloaded_bytes
                        if (f.total_bytes > 0) total += f.total_bytes
                        val entry = Arguments.createMap()
                        entry.putString("name", f.file_name)
                        entry.putDouble("downloaded", f.downloaded_bytes.toDouble())
                        entry.putDouble("total", f.total_bytes.toDouble())
                        files.pushMap(entry)
                    }
                    val payload = Arguments.createMap()
                    payload.putString("modelName", modelName)
                    payload.putDouble("downloaded", done.toDouble())
                    payload.putDouble("total", total.toDouble())
                    payload.putArray("files", files)
                    reactApplicationContext.emitDeviceEvent(EVENT_PULL, payload)
                }

                is ModelManagerWrapper.PullEvent.Completed -> Unit

                is ModelManagerWrapper.PullEvent.Error -> failure = event.code to event.message
            }
        }
        return failure
    }

    /**
     * A failure string that keeps the machine-readable parts machine-readable.
     *
     * `rc=<n>` first and always, because that is the only token that can be
     * looked up against Qualcomm's error definitions, and the TypeScript side
     * parses it back out to choose a readable sentence. The runtime's own
     * message follows, because `-100010` alone does not tell you WHICH model
     * the hub could not find.
     *
     * `PullEvent.Error(code, message)` is the whole public error surface here.
     * `ModelManager.lastErrorMessage()` would sometimes say more, but it lives
     * on an internal class — see the note on hub interrogation above — so the
     * flow's own message is what there is, and it is enough to identify the
     * request when read beside the `pull:` log line.
     */
    private fun formatPullFailure(rc: Int, message: String): String =
        if (message.isBlank()) "rc=$rc" else "rc=$rc: $message"

    /**
     * Every model the hub offers, with the chipsets it offers each one FOR.
     *
     * `HubModel.chipsets` is the authoritative answer to "can this device have
     * this model", in the hub's own vocabulary. Asking beats guessing: Android
     * says `SM8850`, GenieX's chipset table answers with a device name, and AI
     * Hub's release manifest keys on a third spelling. Only one of those
     * resolves an asset, and this is the call that says which.
     *
     * ## The parameter is a CHIPSET, and null is its supported default
     *
     * An earlier revision of this file called it `domain`, from the SDK's own
     * KDoc, and the diagnostics probe then spent two calls trying to work out
     * what it meant. It is not a domain — `domain` is a different field
     * entirely, on the release manifest's model entry, and the runtime has its
     * own error for it ("AI Hub model … has unsupported domain"). Read out of
     * geniex-android 0.4.0 rather than inferred:
     *
     *   LocalVariableTable of ModelManagerWrapper.listHubModels
     *     slot 1  name: chipset   Ljava/lang/String;
     *   RuntimeInvisibleParameterAnnotations
     *     parameter 0: org.jetbrains.annotations.Nullable
     *   listHubModels$default(…, String, Continuation, int, Object)
     *
     * So the Kotlin signature is `listHubModels(chipset: String? = null)`, and
     * null is not a loophole — it is the DECLARED DEFAULT, and it is the
     * unfiltered "everything the hub has" query. That is the production path
     * and it is proven on device: 19 models returned, of which 14 are
     * compatible after LODNARB filters them against this silicon in TypeScript
     * (npu-hub.breakDownHubModels). The SDK is asked for the catalogue; the
     * device question is answered here, where it is testable.
     *
     * A non-empty string is NOT free-form. `libgeniex.so` looks it up in
     * platform.json and fails the whole call when it is not a key there —
     * `chipset "…" not found in platform.json` — and rejects "" separately
     * ("empty chipset"). Since "" has no unfiltered meaning of its own,
     * `ifBlank { null }` maps it to the query that does.
     *
     * Nothing in LODNARB passes a chipset here, and nothing should without a key
     * that came from the runtime: `HubModel.chipsets` is AI Hub's asset key and
     * the SoC id is `SM8850`, and those are different vocabularies — see
     * CompatibleHubModel in npu-hub.ts.
     */
    @ReactMethod
    fun hubModels(chipset: String?, promise: Promise) {
        scope.launch {
            try {
                if (!ensureSdk()) {
                    promise.reject("NPU_UNAVAILABLE", initError ?: "No usable Qualcomm NPU runtime")
                    return@launch
                }
                val models = ModelManagerWrapper.listHubModels(chipset?.ifBlank { null })
                val entries: WritableArray = Arguments.createArray()
                for (m in models) {
                    val entry = Arguments.createMap()
                    entry.putString("name", m.name)
                    entry.putString("modelType", m.model_type.name)
                    val chipsets = Arguments.createArray()
                    m.chipsets.forEach { chipsets.pushString(it) }
                    entry.putArray("chipsets", chipsets)
                    entries.pushMap(entry)
                }
                android.util.Log.i(TAG, "listHubModels -> ${models.size} entries")
                val out = Arguments.createMap()
                out.putArray("models", entries)
                promise.resolve(out)
            } catch (e: Throwable) {
                // Resolved-with-error rather than rejected: "the hub could not
                // be reached" is an ANSWER the Models screen has to show, and
                // it is a different answer from "the hub does not have this".
                android.util.Log.w(TAG, "listHubModels failed", e)
                val out = Arguments.createMap()
                out.putString("error", e.message ?: e.toString())
                promise.resolve(out)
            }
        }
    }

    /**
     * The name the manager resolves an alias to. Null when it cannot, which is
     * itself worth knowing when a pull reports "model not found".
     */
    @ReactMethod
    fun resolveModelAlias(modelName: String, promise: Promise) {
        scope.launch {
            try {
                if (!ensureSdk()) {
                    promise.resolve(null)
                    return@launch
                }
                promise.resolve(ModelManagerWrapper.resolveAlias(modelName))
            } catch (e: Throwable) {
                promise.resolve(null)
            }
        }
    }

    @ReactMethod
    fun pull(configJson: String, promise: Promise) {
        if (pullJob?.isActive == true) {
            promise.reject("NPU_PULL_BUSY", "A bundle is already downloading")
            return
        }
        pullJob =
            scope.launch {
                try {
                    if (!ensureSdk()) {
                        promise.reject("NPU_UNAVAILABLE", initError ?: "No usable Qualcomm NPU runtime")
                        return@launch
                    }
                    val config = JSONObject(configJson)
                    val input = pullInputFrom(config)
                    val modelName = input.model_name

                    if (input.hub == HubSource.AIHUB && input.chipset == null) {
                        promise.reject(
                            "NPU_CHIPSET_REQUIRED",
                            "An AI Hub bundle cannot be pulled without a chipset.",
                        )
                        return@launch
                    }

                    // The whole request, before a byte moves. Without this an
                    // rc=-100010 is a number with no subject: it does not say
                    // which name, which chipset or which precision was asked
                    // for, and those are exactly the three things that decide
                    // whether an asset resolves.
                    android.util.Log.i(TAG, "pull: ${describeRequest(input)}")

                    val failure = collectPull(input, modelName)

                    if (failure != null) {
                        // The request again, at the moment it failed. A code on
                        // its own is not diagnosable: it does not say which
                        // name, which chipset or which precision was asked for,
                        // and those are the three things that decide whether an
                        // asset resolves. Logged adjacent to the rc so one
                        // logcat capture carries both.
                        android.util.Log.w(
                            TAG,
                            "pull FAILED rc=${failure.first} for ${describeRequest(input)} " +
                                "(Build.SOC_MODEL=${socModel()}) :: ${failure.second}",
                        )
                        promise.reject(
                            "NPU_PULL_FAILED",
                            formatPullFailure(failure.first, failure.second),
                        )
                        return@launch
                    }
                    // Completion is not "the flow ended" — it is "the manager now
                    // has paths for it". A pull that stopped mid-way leaves the
                    // model in .inflight/, which getPaths deliberately hides.
                    val paths = ModelManagerWrapper.getPaths(modelName)
                    if (paths == null) {
                        promise.reject(
                            "NPU_PULL_INCOMPLETE",
                            "The download ended without producing a complete bundle.",
                        )
                        return@launch
                    }
                    promise.resolve(describeBundle(modelName, paths))
                } catch (e: kotlinx.coroutines.CancellationException) {
                    promise.reject("NPU_PULL_CANCELED", "Download canceled")
                } catch (e: Throwable) {
                    promise.reject("NPU_PULL_FAILED", e.message, e)
                }
            }
    }

    /**
     * Registers a bundle the user already has, from a local directory or a
     * `.zip`, through the manager's own `LOCALFS` source.
     *
     * Deliberately the same code path as the AI Hub pull, differing only in
     * `hub` and `local_path`. The manager does the unpacking, the layout
     * validation and the `runtime_id` determination it always does, and the
     * result goes through `describeBundle()` — so an imported bundle is
     * measured, hashed and recorded EXACTLY like a downloaded one. A separate
     * hand-rolled importer would be a second definition of "valid bundle", and
     * the two would drift.
     *
     * This exists because the hub path can fail for reasons no amount of client
     * code can fix: an asset that is not published for this chipset yet. A user
     * who has exported one themselves with `qai-hub-models` should not be
     * blocked on Qualcomm's release schedule.
     *
     * ## Model type, and why this path still says nothing
     *
     * The pull path now carries the type the hub reported. An import has no
     * such source. The only statement of a bundle's type is `metadata.json`
     * inside the archive — `genie.supports_vision` — and at this point the
     * archive is an unopened `.zip` the user just picked; the manager unpacks it
     * as part of the very call being assembled here. Reading it first would mean
     * a second unzip, and a second opinion about a layout the manager is the
     * authority on.
     *
     * So the config carries no `modelType`, `pullInputFrom` resolves that to
     * `ModelType.LLM`, and the import behaves exactly as it did before. That is
     * correct for every bundle this path can currently be reached with — the
     * Import button lives only on curated catalog rows, all of which are LLMs.
     * Generalising it is a separate job, and it starts by deciding who reads
     * `metadata.json`, not by guessing here.
     */
    @ReactMethod
    fun importBundle(configJson: String, promise: Promise) {
        if (pullJob?.isActive == true) {
            promise.reject("NPU_PULL_BUSY", "A bundle is already being installed")
            return
        }
        pullJob =
            scope.launch {
                try {
                    if (!ensureSdk()) {
                        promise.reject("NPU_UNAVAILABLE", initError ?: "No usable Qualcomm NPU runtime")
                        return@launch
                    }
                    val config = JSONObject(configJson)
                    val localPath = config.optString("localPath", "").ifBlank { null }
                    if (localPath == null) {
                        promise.reject("NPU_IMPORT_NO_PATH", "No bundle path was given.")
                        return@launch
                    }
                    val source = File(stripScheme(localPath))
                    if (!source.exists()) {
                        // Checked here rather than left to the manager, because
                        // "that path does not exist" is a mistake the user can
                        // fix and deserves to be told in those words.
                        promise.reject(
                            "NPU_IMPORT_NOT_FOUND",
                            "Nothing at $localPath — pick the bundle directory or its .zip.",
                        )
                        return@launch
                    }

                    val input = pullInputFrom(
                        config
                            .put("hub", HubSource.LOCALFS.name)
                            // Expo copies to a file:// URI. LOCALFS opens an OS
                            // path, so pass the exact File checked above rather
                            // than letting it open the URI as a literal filename.
                            .put("localPath", source.absolutePath),
                    )
                    android.util.Log.i(
                        TAG,
                        "import: ${describeRequest(input)} from=${input.local_path}",
                    )

                    val failure = collectPull(input, input.model_name)
                    if (failure != null) {
                        promise.reject(
                            "NPU_IMPORT_FAILED",
                            formatPullFailure(failure.first, failure.second),
                        )
                        return@launch
                    }
                    val paths = ModelManagerWrapper.getPaths(input.model_name)
                    if (paths == null) {
                        promise.reject(
                            "NPU_IMPORT_INCOMPLETE",
                            "The import ended without producing a complete bundle.",
                        )
                        return@launch
                    }
                    promise.resolve(describeBundle(input.model_name, paths))
                } catch (e: kotlinx.coroutines.CancellationException) {
                    promise.reject("NPU_PULL_CANCELED", "Import canceled")
                } catch (e: Throwable) {
                    promise.reject("NPU_IMPORT_FAILED", e.message, e)
                }
            }
    }

    @ReactMethod
    fun cancelPull() {
        pullJob?.cancel()
        pullJob = null
    }

    /**
     * What is actually on disk for this bundle, measured rather than assumed:
     * every file, its real size, and a SHA-256 for the small ones.
     *
     * No digest is "known" here in the sense the GGUF path means it — GenieX
     * publishes none — so these are baselines recorded at install, exactly like
     * a user-supplied local GGUF. That is stated plainly in the UI rather than
     * dressed up as verification.
     */
    @ReactMethod
    fun bundleInfo(modelName: String, promise: Promise) {
        scope.launch {
            try {
                if (!ensureSdk()) {
                    promise.reject("NPU_UNAVAILABLE", initError ?: "No usable Qualcomm NPU runtime")
                    return@launch
                }
                val paths = ModelManagerWrapper.getPaths(modelName)
                if (paths == null) {
                    promise.resolve(null)
                    return@launch
                }
                promise.resolve(describeBundle(modelName, paths))
            } catch (e: Throwable) {
                promise.reject("NPU_BUNDLE_FAILED", e.message, e)
            }
        }
    }

    private fun describeBundle(modelName: String, paths: ModelPaths): WritableMap {
        val out = Arguments.createMap()
        out.putString("modelName", modelName)
        out.putString("resolvedName", paths.model_name)
        out.putString("modelPath", paths.model_path)
        out.putString("modelDir", paths.model_dir)
        out.putString("tokenizerPath", paths.tokenizer_path)
        out.putString("mmprojPath", paths.mmproj_path)
        // The manifest's own word on which runtime this is for. The TS side
        // refuses anything that is not "qairt" before a load is attempted.
        out.putString("runtimeId", paths.runtime_id)
        out.putString("modelType", paths.model_type.name)

        val dir = File(stripScheme(paths.model_dir))
        val files = Arguments.createArray()
        var totalBytes = 0L
        if (dir.isDirectory) {
            // Sorted so two installs of the same bundle produce the same list,
            // which is what makes a recorded manifest comparable later.
            dir.walkTopDown()
                .filter { it.isFile }
                .sortedBy { it.absolutePath }
                .forEach { file ->
                    val size = file.length()
                    totalBytes += size
                    val entry = Arguments.createMap()
                    entry.putString("path", file.relativeTo(dir).path.replace(File.separatorChar, '/'))
                    entry.putDouble("sizeBytes", size.toDouble())
                    if (size in 1..HASHABLE_MAX_BYTES) {
                        entry.putString("sha256", sha256Of(file))
                    }
                    files.pushMap(entry)
                }
        }
        out.putArray("files", files)
        out.putDouble("totalBytes", totalBytes.toDouble())
        return out
    }

    private fun sha256Of(file: File): String? =
        try {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read <= 0) break
                    digest.update(buffer, 0, read)
                }
            }
            digest.digest().joinToString("") { "%02x".format(it) }
        } catch (e: Throwable) {
            null
        }

    @ReactMethod
    fun removeBundle(modelName: String, promise: Promise) {
        scope.launch {
            try {
                if (!ensureSdk()) {
                    // Nothing to remove if the runtime never came up; that is not
                    // an error the user can act on.
                    promise.resolve(null)
                    return@launch
                }
                // Removing the files under a session that would not let go
                // is how a half-removed bundle happens. The refusal names the
                // reason; the existing runtime-fault retry is the way out.
                if (loadedModelName == modelName && !releaseLlmOrReject(promise)) return@launch
                val rc = ModelManagerWrapper.remove(modelName)
                if (rc != 0) {
                    promise.reject("NPU_REMOVE_FAILED", "GenieX could not remove $modelName (rc=$rc)")
                    return@launch
                }
                promise.resolve(null)
            } catch (e: Throwable) {
                promise.reject("NPU_REMOVE_FAILED", e.message, e)
            }
        }
    }

    // ── Load ─────────────────────────────────────────────────────────────

    /**
     * Creates the QAIRT/NPU session, or fails saying why. No fallback.
     */
    @ReactMethod
    fun load(configJson: String, promise: Promise) {
        scope.launch {
            try {
                if (!ensureSdk()) {
                    promise.reject("NPU_UNAVAILABLE", initError ?: "No usable Qualcomm NPU runtime on this device")
                    return@launch
                }
                val config = JSONObject(configJson)
                val modelName = config.stringOrNull("modelName")

                // A bundle is addressed by NAME, and the model manager resolves
                // it to paths. A raw path is accepted only as a fallback for a
                // bundle the manager does not know about.
                val paths = modelName?.let { ModelManagerWrapper.getPaths(it) }
                val modelPath = stripScheme(paths?.model_path ?: config.stringOrNull("modelPath") ?: "")
                val tokenizerPath =
                    stripScheme(
                        paths?.tokenizer_path?.takeIf { it.isNotBlank() }
                            ?: config.stringOrNull("tokenizerPath")
                            ?: defaultTokenizerPath(modelPath),
                    )

                // Everything the resolution used, printed once per attempt, so a
                // future load failure is answerable from logcat alone. GenieX's
                // own JNI log cannot tell an absent tokenizer_path from the
                // string "null" — that ambiguity cost a day — so absence is
                // spelled <absent> and every supplied value is quoted.
                android.util.Log.i(
                    TAG,
                    "load: asked=${quoted(modelName)} getPaths=${paths != null}" +
                        " | ModelPaths model_name=${quoted(paths?.model_name)}" +
                        " model_dir=${quoted(paths?.model_dir)}" +
                        " model_path=${quoted(paths?.model_path)}" +
                        " tokenizer_path=${quoted(paths?.tokenizer_path)}" +
                        " mmproj_path=${quoted(paths?.mmproj_path)}" +
                        " runtime_id=${quoted(paths?.runtime_id)}" +
                        " model_type=${quoted(paths?.model_type?.name)}" +
                        " | LlmCreateInput model_path=${quoted(modelPath)}" +
                        " tokenizer_path=${quoted(tokenizerPath)}" +
                        " runtime_id=${quoted(RuntimeIdValue.QAIRT.value)}" +
                        " compute_unit=${quoted(ComputeUnitValue.NPU.value)}",
                )

                if (modelPath.isBlank() || !File(modelPath).exists()) {
                    promise.reject(
                        "NPU_MODEL_MISSING",
                        "Model artifact not found: ${modelPath.ifBlank { modelName ?: "(no path)" }}",
                    )
                    return@launch
                }

                // The manifest's runtime_id is authoritative. Loading a
                // llama.cpp GGUF through this module would work — GenieX would
                // happily run it on its own CPU plugin — and would then be
                // reported as NPU. Refuse instead.
                val manifestRuntime = paths?.runtime_id?.takeIf { it.isNotBlank() }
                if (manifestRuntime != null && manifestRuntime != RuntimeIdValue.QAIRT.value) {
                    promise.reject(
                        "NPU_WRONG_RUNTIME",
                        "$modelName is a ${manifestRuntime} model, not a Qualcomm AI Engine Direct bundle.",
                    )
                    return@launch
                }

                if (!releaseLlmOrReject(promise)) return@launch

                // QAIRT rejects a non-zero n_ctx and n_gpu_layers: both are
                // fixed at compile time inside the bundle, and the Kotlin
                // defaults are non-zero. The plugin's own strings say so
                // ("--nctx (n_ctx) is not supported by the qairt plugin"), and
                // Qualcomm's sample zeroes them for exactly this reason.
                val modelConfig =
                    ModelConfig().apply {
                        nCtx = 0
                        nGpuLayers = 0
                    }

                val started = System.currentTimeMillis()
                val input =
                    LlmCreateInput(
                        modelPath,
                        tokenizerPath,
                        modelConfig,
                        RuntimeIdValue.QAIRT.value,
                        ComputeUnitValue.NPU.value,
                    )

                val built = LlmWrapper.builder().llmCreateInput(input).build()
                val wrapper =
                    built.getOrElse { error ->
                        // The runtime's failure names a bundle, not a file. Print
                        // what is actually in that bundle so the next reader does
                        // not have to guess which of its paths the plugin could
                        // not open. Read-only: names and sizes, nothing moved.
                        logBundleInventory(paths?.model_dir ?: File(modelPath).parent)
                        promise.reject(
                            "NPU_LOAD_FAILED",
                            error.message ?: "GenieX could not create a QAIRT/NPU session",
                            error,
                        )
                        return@launch
                    }
                llm = wrapper
                loadedModelName = modelName
                loadedRuntimeId = RuntimeIdValue.QAIRT.value
                loadedComputeUnit = ComputeUnitValue.NPU.value

                // Everything a diagnostics screen may claim about this session,
                // assembled at the moment it was created. Each field is something
                // that was REQUESTED or REPORTED, and is labelled as such on the
                // other side — GenieX exposes no post-hoc "this ran on the NPU"
                // attestation, and none is invented here.
                val attestation =
                    runtimeInfo {
                        it.putBoolean("available", true)
                        it.putString("modelPath", modelPath)
                        it.putString("tokenizerPath", tokenizerPath)
                        it.putString("manifestRuntimeId", manifestRuntime)
                        // The model manager's own answer, kept whole rather than
                        // reduced to the two paths the create used — a diagnostics
                        // screen comparing "what we asked for" with "what GenieX
                        // said" needs both halves.
                        it.putString("resolvedModelName", paths?.model_name)
                        it.putString("modelDir", paths?.model_dir)
                        it.putString("manifestModelPath", paths?.model_path)
                        it.putString("manifestTokenizerPath", paths?.tokenizer_path)
                        it.putString("manifestMmprojPath", paths?.mmproj_path)
                        it.putString("manifestModelType", paths?.model_type?.name)
                        // The bundle's OWN context capacity, read from the graph
                        // names in metadata.json rather than declared by LODNARB.
                        // -1 when the bundle could not be read; the caller must
                        // treat that as "unknown", never as a number.
                        it.putInt("bundleContextTokens", bundleContextTokens(paths?.model_dir ?: File(modelPath).parent))
                        it.putDouble("loadMs", (System.currentTimeMillis() - started).toDouble())
                    }
                promise.resolve(attestation)
            } catch (e: Throwable) {
                promise.reject("NPU_LOAD_FAILED", e.message, e)
            }
        }
    }

    // ── Load: the llama.cpp lane (SPIKE) ─────────────────────────────────

    /**
     * Creates a GenieX **llama.cpp** session over an imported GGUF.
     *
     * A separate entrypoint on purpose. [load] is the QAIRT path and its
     * settings are wrong here in both directions: QAIRT rejects a non-zero
     * `nCtx`/`nGpuLayers` because the bundle compiles them in, while llama.cpp
     * needs a real context size and needs `nGpuLayers` left at its own default
     * of -1 ("all layers"). Merging the two would mean one of them silently
     * getting the other's numbers.
     *
     * What this lane may and may not claim:
     *
     * - `runtime_id = llama_cpp`, and the manifest must agree. `ModelPaths`
     *   carries the manifest's own `plugin_id` — "llama_cpp" for a GGUF
     *   (`manifest_builder.rs` sets it literally), "qairt" for an AI Hub
     *   bundle — so a bundle that is not a GGUF is refused here rather than
     *   being run by the wrong plugin.
     * - `compute_unit` is sent EXPLICITLY, defaulting to `hybrid`. Never null:
     *   see [DEFAULT_LLAMA_CPP_COMPUTE_UNIT] for what null actually does.
     * - `hybrid` is HTP **and** CPU by design — llama.cpp's per-tensor
     *   scheduler — so nothing on this path may say "ran on the NPU". The
     *   device-selection lines captured below are what is actually known.
     *
     * No fallback: a failed create is reported, exactly as on the QAIRT path.
     */
    @ReactMethod
    fun loadLlamaCpp(configJson: String, promise: Promise) {
        scope.launch {
            try {
                if (!ensureSdk()) {
                    promise.reject(
                        "NPU_UNAVAILABLE",
                        initError ?: "No usable Qualcomm GenieX runtime on this device",
                    )
                    return@launch
                }

                // The llama.cpp plugin registers alongside QAIRT in
                // GenieXSdk.init() — it loops BOTH RuntimeIdValue entries — but
                // only if the .so is a real file, which is the same legacy
                // packaging requirement the QAIRT probe already checks for. A
                // missing file here means this lane cannot work at all, and
                // saying so beats a create that fails with a plugin error.
                val libDir = reactApplicationContext.applicationInfo.nativeLibraryDir
                if (!File(libDir, LLAMA_CPP_PLUGIN_LIB).exists()) {
                    promise.reject(
                        "NPU_LLAMA_CPP_PLUGIN_MISSING",
                        "$LLAMA_CPP_PLUGIN_LIB is not present as a file in $libDir.",
                    )
                    return@launch
                }

                val config = JSONObject(configJson)
                val modelName = config.stringOrNull("modelName")
                val requestedPath = config.stringOrNull("modelPath")
                // Exactly one address. A manager name and a path together would
                // leave it to this code to pick, and either pick is a load the
                // caller did not describe.
                if ((modelName == null) == (requestedPath == null)) {
                    promise.reject(
                        "NPU_LLAMA_CPP_NO_NAME",
                        "This lane loads either a model the GenieX model manager owns, by name, " +
                            "or an installed GGUF by path — exactly one of the two.",
                    )
                    return@launch
                }
                if (requestedPath != null) {
                    loadLlamaCppByPath(config, requestedPath, promise)
                    return@launch
                }
                // Reached only with a name: the path branch returned above.
                checkNotNull(modelName)

                // Same resolution as the QAIRT path: the manager owns the files
                // and answers with the paths AND the manifest's runtime.
                val paths = ModelManagerWrapper.getPaths(modelName)
                val modelPath = stripScheme(paths?.model_path ?: "")
                // A GGUF embeds its own tokenizer, so the manifest usually has
                // no tokenizer file and this stays null. Null is passed through
                // as null — defaultTokenizerPath() is a QAIRT-bundle rule and
                // guessing a sibling path here would hand the plugin a file
                // that does not exist.
                val tokenizerPath =
                    paths?.tokenizer_path?.takeIf { it.isNotBlank() }?.let { stripScheme(it) }

                val computeUnit =
                    (config.stringOrNull("computeUnit") ?: DEFAULT_LLAMA_CPP_COMPUTE_UNIT)
                        .trim()
                        .lowercase()
                if (computeUnit !in LLAMA_CPP_COMPUTE_UNITS) {
                    // Refused here rather than at the FFI, which answers this
                    // with a bare INVALID_DEVICE code and no list.
                    promise.reject(
                        "NPU_LLAMA_CPP_BAD_COMPUTE_UNIT",
                        "compute_unit '$computeUnit' is not one of " +
                            LLAMA_CPP_COMPUTE_UNITS.sorted().joinToString(", "),
                    )
                    return@launch
                }
                val contextSize =
                    config.optInt("contextSize", DEFAULT_LLAMA_CPP_CTX).coerceAtLeast(0)

                android.util.Log.i(
                    TAG,
                    "loadLlamaCpp: asked=${quoted(modelName)} getPaths=${paths != null}" +
                        " | ModelPaths model_name=${quoted(paths?.model_name)}" +
                        " model_dir=${quoted(paths?.model_dir)}" +
                        " model_path=${quoted(paths?.model_path)}" +
                        " tokenizer_path=${quoted(paths?.tokenizer_path)}" +
                        " runtime_id=${quoted(paths?.runtime_id)}" +
                        " model_type=${quoted(paths?.model_type?.name)}" +
                        " | LlmCreateInput model_path=${quoted(modelPath)}" +
                        " tokenizer_path=${quoted(tokenizerPath)}" +
                        " runtime_id=${quoted(RuntimeIdValue.LLAMA_CPP.value)}" +
                        " compute_unit=${quoted(computeUnit)} n_ctx=$contextSize",
                )

                if (paths == null) {
                    promise.reject(
                        "NPU_MODEL_MISSING",
                        "The GenieX model manager does not know $modelName — import it first.",
                    )
                    return@launch
                }
                if (modelPath.isBlank() || !File(modelPath).exists()) {
                    promise.reject(
                        "NPU_MODEL_MISSING",
                        "Model artifact not found: ${modelPath.ifBlank { modelName }}",
                    )
                    return@launch
                }

                // The manifest's own word, and the mirror image of the QAIRT
                // guard in [load]. Without it a QAIRT bundle handed to this
                // entrypoint would be created on the wrong plugin.
                val manifestRuntime = paths.runtime_id.takeIf { it.isNotBlank() }
                if (manifestRuntime != RuntimeIdValue.LLAMA_CPP.value) {
                    promise.reject(
                        "NPU_WRONG_RUNTIME",
                        "$modelName is a ${manifestRuntime ?: "runtime-less"} model, " +
                            "not a GenieX llama.cpp (GGUF) model.",
                    )
                    return@launch
                }

                // One LlmWrapper per process, whichever lane owns it. This is
                // also what keeps the two plugins off each other: llama.cpp and
                // QAIRT collide on the same CDSP domain, and the SDK only hands
                // HTP sessions over when no llama.cpp session is still holding
                // one (htp_session.cpp, release_sessions_if_idle).
                if (!releaseLlmOrReject(promise)) return@launch

                // llama.cpp's own defaults, stated where they differ from
                // QAIRT's: a real context, and nGpuLayers LEFT ALONE at -1.
                val modelConfig = ModelConfig().apply { nCtx = contextSize }

                // Written under GenieX's own tag so the capture below can find
                // where this load began, rather than reporting device lines
                // left in the ring buffer by an earlier one.
                val marker = "LODNARB_LLAMA_CPP_LOAD_${System.nanoTime()}"
                android.util.Log.i(GENIEX_LOG_TAG, marker)

                val started = System.currentTimeMillis()
                val input =
                    LlmCreateInput(
                        modelPath,
                        tokenizerPath,
                        modelConfig,
                        RuntimeIdValue.LLAMA_CPP.value,
                        computeUnit,
                    )
                val built = LlmWrapper.builder().llmCreateInput(input).build()
                val wrapper =
                    built.getOrElse { error ->
                        logBundleInventory(paths.model_dir)
                        promise.reject(
                            "NPU_LLAMA_CPP_LOAD_FAILED",
                            error.message
                                ?: "GenieX could not create a llama.cpp session",
                            error,
                        )
                        return@launch
                    }
                llm = wrapper
                loadedModelName = modelName
                loadedRuntimeId = RuntimeIdValue.LLAMA_CPP.value
                loadedComputeUnit = computeUnit

                val attestation =
                    runtimeInfo(RuntimeIdValue.LLAMA_CPP.value, computeUnit) {
                        it.putBoolean("available", true)
                        it.putString("modelPath", modelPath)
                        it.putString("tokenizerPath", tokenizerPath)
                        it.putString("manifestRuntimeId", manifestRuntime)
                        it.putString("loadSource", "manager")
                        it.putString("resolvedModelName", paths.model_name)
                        it.putString("modelDir", paths.model_dir)
                        it.putString("manifestModelPath", paths.model_path)
                        it.putString("manifestTokenizerPath", paths.tokenizer_path)
                        it.putString("manifestModelType", paths.model_type.name)
                        it.putInt("contextSize", contextSize)
                        it.putDouble("loadMs", (System.currentTimeMillis() - started).toDouble())
                        // What the runtime SAID about device binding, as
                        // opposed to what was asked for. The only evidence
                        // available on this path.
                        it.putMap("deviceSelection", deviceSelectionReport(marker))
                    }
                promise.resolve(attestation)
            } catch (e: Throwable) {
                promise.reject("NPU_LLAMA_CPP_LOAD_FAILED", e.message, e)
            }
        }
    }

    /**
     * G22-M1: a GenieX llama.cpp session over an INSTALLED GGUF, loaded in place.
     *
     * The registry's own file, addressed by path: nothing is copied, moved or
     * registered with the GenieX model manager. [GgufModelPathGuard] confines
     * the path to `<filesDir>/models` and checks it is a regular `.gguf` file
     * with GGUF magic; that check stands in for the manager's manifest, which a
     * path load does not have. The result says so (`loadSource`), and carries no
     * `manifestRuntimeId` — there is no manifest to report.
     *
     * Everything else is the manager path's: plugin present, known compute unit,
     * the one wrapper released first, the same device-selection capture, and no
     * fallback. Called on [scope] by [loadLlamaCpp] after the SDK and plugin
     * checks, so neither is repeated here.
     */
    private suspend fun loadLlamaCppByPath(config: JSONObject, requestedPath: String, promise: Promise) {
        val guard = GgufModelPathGuard(File(reactApplicationContext.filesDir, "models"))
        val verdict = guard.check(stripScheme(requestedPath))
        if (verdict is GgufModelPathGuard.Verdict.Refused) {
            promise.reject(verdict.code, verdict.reason)
            return
        }
        val accepted = verdict as GgufModelPathGuard.Verdict.Accepted
        val modelPath = accepted.file.path

        val computeUnit =
            (config.stringOrNull("computeUnit") ?: DEFAULT_LLAMA_CPP_COMPUTE_UNIT)
                .trim()
                .lowercase()
        if (computeUnit !in LLAMA_CPP_COMPUTE_UNITS) {
            promise.reject(
                "NPU_LLAMA_CPP_BAD_COMPUTE_UNIT",
                "compute_unit '$computeUnit' is not one of " +
                    LLAMA_CPP_COMPUTE_UNITS.sorted().joinToString(", "),
            )
            return
        }
        val contextSize =
            config.optInt("contextSize", DEFAULT_LLAMA_CPP_CTX).coerceAtLeast(0)

        android.util.Log.i(
            TAG,
            "loadLlamaCpp(path): model_path=${quoted(modelPath)} size=${accepted.sizeBytes}" +
                " runtime_id=${quoted(RuntimeIdValue.LLAMA_CPP.value)}" +
                " compute_unit=${quoted(computeUnit)} n_ctx=$contextSize",
        )

        if (!releaseLlmOrReject(promise)) return

        val modelConfig = ModelConfig().apply { nCtx = contextSize }
        val marker = "LODNARB_LLAMA_CPP_LOAD_${System.nanoTime()}"
        android.util.Log.i(GENIEX_LOG_TAG, marker)

        val started = System.currentTimeMillis()
        // A GGUF embeds its tokenizer: null, never a guessed sibling path.
        val input =
            LlmCreateInput(
                modelPath,
                null,
                modelConfig,
                RuntimeIdValue.LLAMA_CPP.value,
                computeUnit,
            )
        val built = LlmWrapper.builder().llmCreateInput(input).build()
        val wrapper =
            built.getOrElse { error ->
                promise.reject(
                    "NPU_LLAMA_CPP_LOAD_FAILED",
                    error.message ?: "GenieX could not create a llama.cpp session",
                    error,
                )
                return
            }
        llm = wrapper
        // Not a manager name, and shaped so it can never be mistaken for one
        // (`org/repo`): removeBundle compares against this.
        loadedModelName = "path:${accepted.file.name}"
        loadedRuntimeId = RuntimeIdValue.LLAMA_CPP.value
        loadedComputeUnit = computeUnit

        val attestation =
            runtimeInfo(RuntimeIdValue.LLAMA_CPP.value, computeUnit) {
                it.putBoolean("available", true)
                it.putString("modelPath", modelPath)
                it.putNull("tokenizerPath")
                it.putNull("manifestRuntimeId")
                it.putString("loadSource", "registry-path")
                it.putInt("contextSize", contextSize)
                it.putDouble("loadMs", (System.currentTimeMillis() - started).toDouble())
                it.putMap("deviceSelection", deviceSelectionReport(marker))
            }
        promise.resolve(attestation)
    }

    /**
     * The device-selection lines GenieX emitted during the load that wrote
     * [marker], and the two booleans worth reading off them.
     *
     * Diagnostic only, and deliberately not a gate: a load is not failed here
     * for want of an "HTP0". The ring buffer can roll, a device line can be
     * absent by design (hybrid logs none — see [DEVICE_LOG_MARKERS]), and
     * refusing a working session on missing evidence would be the same mistake
     * as claiming NPU on missing evidence. The screen shows what was seen.
     */
    private fun deviceSelectionReport(marker: String): WritableMap {
        val out = Arguments.createMap()
        val captured: WritableArray = Arguments.createArray()
        var sawHtpDevice = false
        var sawHexagonBackend = false
        var sawNoValidDevices = false
        var scoped = false
        try {
            val argv = arrayOf("logcat", "-d", "-v", "threadtime", "-s", "$GENIEX_LOG_TAG:V")
            val (raw, _) = readOwnLogcat(argv, MAX_LOG_LINES)
            val from = raw.indexOfLast { it.contains(marker) }
            scoped = from >= 0
            val window = if (scoped) raw.drop(from + 1) else raw
            val matched =
                window
                    .filter { line -> DEVICE_LOG_MARKERS.any { line.contains(it) } }
                    .takeLast(DEVICE_LOG_LINES)
            for (line in matched) {
                val safe = redactSecrets(line)
                captured.pushString(safe)
                if (HTP_DEVICE_NAME.containsMatchIn(safe)) sawHtpDevice = true
                if (safe.contains("ggml-hex: ")) sawHexagonBackend = true
                if (safe.contains("No valid devices found in ")) sawNoValidDevices = true
            }
        } catch (e: Throwable) {
            android.util.Log.w(TAG, "deviceSelectionReport failed", e)
            out.putString("error", e.message ?: e.toString())
        }
        out.putArray("lines", captured)
        out.putBoolean("sawHtpDevice", sawHtpDevice)
        out.putBoolean("sawHexagonBackend", sawHexagonBackend)
        out.putBoolean("sawNoValidDevices", sawNoValidDevices)
        // False means the capture could not be narrowed to this load — the
        // lines may predate it. Shown, so a stale "HTP0" is never read as fresh.
        out.putBoolean("scopedToThisLoad", scoped)
        return out
    }

    /**
     * A directory on this device that `adb push` can write and this app can
     * read without any runtime permission — app-specific external storage.
     *
     * For the llama.cpp spike only: the GGUF has to reach a path the model
     * manager can open, and `/data/local/tmp` is not one (SELinux keeps an
     * untrusted app out of `shell_data_file`). Returned rather than hardcoded
     * because the path contains the package name and the user id.
     */
    @ReactMethod
    fun externalImportDir(promise: Promise) {
        try {
            promise.resolve(reactApplicationContext.getExternalFilesDir(null)?.absolutePath)
        } catch (e: Throwable) {
            android.util.Log.w(TAG, "externalImportDir failed", e)
            promise.resolve(null)
        }
    }

    /**
     * Creates the spike's push directory under [externalImportDir] AS THIS APP, so a
     * later `adb push` lands in a directory the app owns (docs/BUGS.md #99).
     *
     * Native because expo-file-system cannot do it: its permission check asks
     * `File.canWrite()` of the path being created, which is false for any path that
     * does not exist yet outside the app's internal directories, so
     * `makeDirectoryAsync` refuses before calling mkdir (docs/BUGS.md #105).
     *
     * Only the one fixed name is accepted: this is not a general mkdir. An existing
     * entry, whoever owns it, is never removed, replaced or re-permissioned; it is
     * only reported. Resolves `{ path, state }` with state one of `present`,
     * `created`, `inaccessible` (exists but this uid cannot list it — the
     * `adb shell mkdir` case), `not-directory`, `failed`, or `unavailable` (no
     * external storage). Never rejects.
     */
    @ReactMethod
    fun ensureImportDir(name: String, promise: Promise) {
        val out = Arguments.createMap()
        try {
            if (name != GENIEX_SPIKE_IMPORT_DIR) {
                out.putString("state", "failed")
                out.putString("detail", "only $GENIEX_SPIKE_IMPORT_DIR may be created")
                promise.resolve(out)
                return
            }
            val root = reactApplicationContext.getExternalFilesDir(null)
            if (root == null) {
                out.putString("state", "unavailable")
                promise.resolve(out)
                return
            }
            val dir = File(root, name)
            out.putString("path", dir.absolutePath)
            val state = when {
                // The parent is this app's own directory, so the child's existence is
                // visible even when the child itself is not readable.
                dir.exists() && !dir.isDirectory -> "not-directory"
                dir.exists() -> if (dir.canRead() && dir.canExecute() && dir.list() != null) "present" else "inaccessible"
                dir.mkdir() -> "created"
                // Lost a race with another creator: report what is there now.
                dir.isDirectory -> if (dir.list() != null) "present" else "inaccessible"
                else -> "failed"
            }
            out.putString("state", state)
        } catch (e: Throwable) {
            android.util.Log.w(TAG, "ensureImportDir failed", e)
            out.putString("state", "failed")
        }
        promise.resolve(out)
    }

    // ── Generate ─────────────────────────────────────────────────────────

    @ReactMethod
    fun generate(messagesJson: String, optionsJson: String, promise: Promise) {
        val wrapper = llm
        if (wrapper == null) {
            promise.reject("NPU_NOT_LOADED", "No NPU model loaded")
            return
        }
        val job =
            scope.launch {
                try {
                    val options = JSONObject(optionsJson)
                    val messages = parseMessages(messagesJson)

                    // The runtime's own switch, the same contract as llama.rn's
                    // enable_thinking: assist mode suppresses reasoning AT
                    // GENERATION rather than stripping it afterwards.
                    val enableThinking = options.optBoolean("enableThinking", true)
                    val templated =
                        wrapper.applyChatTemplate(messages, null, enableThinking, true).getOrElse { error ->
                            promise.reject(
                                "NPU_TEMPLATE_FAILED",
                                error.message ?: "chat template failed",
                                error,
                            )
                            return@launch
                        }
                    val prompt = templated.formattedText

                    val generation =
                        GenerationConfig().apply {
                            maxTokens = options.optInt("maxTokens", 320)
                            samplerConfig =
                                SamplerConfig().apply {
                                    temperature = options.optDouble("temperature", 0.3).toFloat()
                                    if (options.has("topP")) topP = options.optDouble("topP").toFloat()
                                    if (options.has("topK")) topK = options.optInt("topK")
                                    if (options.has("minP")) minP = options.optDouble("minP").toFloat()
                                    if (options.has("seed")) seed = options.optInt("seed")
                                    // The only intra-generation loop control
                                    // either GenieX plugin exposes. Both read
                                    // it off this one field:
                                    //   qairt  -> apply_sampler_config() sets
                                    //            GenerationConfig.repetition_penalty
                                    //   llama  -> build_sampling_params() sets
                                    //            common_params_sampling.penalty_repeat
                                    // There is NO penalty-window field on
                                    // geniex_SamplerConfig, so llama.rn's
                                    // penalty_last_n has no counterpart here
                                    // and none is faked out of another knob.
                                    //
                                    // The `> 0` guard is the SDK's own
                                    // sentinel, not a LODNARB default: a 0 means
                                    // "defer to the bundle/plugin default", so
                                    // absent, null (optDouble -> NaN, which is
                                    // not > 0) and 0 all leave the field alone.
                                    val repeatPenalty =
                                        options.optDouble("repetitionPenalty", 0.0)
                                    if (repeatPenalty > 0.0) {
                                        repetitionPenalty = repeatPenalty.toFloat()
                                    }
                                }
                        }

                    partialText.setLength(0)
                    var profile: ProfilingData? = null
                    var failure: Throwable? = null
                    val emitTokens = options.optBoolean("streamTokens", true)

                    wrapper.generateStreamFlow(prompt, generation).collect { result ->
                        when (result) {
                            is LlmStreamResult.Token -> {
                                partialText.append(result.text)
                                if (emitTokens) {
                                    val payload = Arguments.createMap()
                                    payload.putString("token", result.text)
                                    reactApplicationContext.emitDeviceEvent(EVENT_TOKEN, payload)
                                }
                            }

                            // No else branch: LlmStreamResult is sealed over
                            // exactly these three, and the compiler says so.
                            // Adding one back would silently swallow a fourth
                            // case a future SDK introduces instead of failing
                            // the build, which is when we would want to know.
                            is LlmStreamResult.Completed -> profile = result.profile
                            is LlmStreamResult.Error -> failure = result.throwable
                        }
                    }

                    val error = failure
                    if (error != null) {
                        promise.reject("NPU_GENERATE_FAILED", error.message ?: "generation failed", error)
                        return@launch
                    }
                    promise.resolve(resultMap(partialText.toString(), profile, canceled = false))
                } catch (e: kotlinx.coroutines.CancellationException) {
                    // A user-cancelled turn is not a failure. Hand back what was
                    // produced so the caller can show it rather than an error —
                    // and say it was cancelled, so no one reads the (absent)
                    // profiling numbers as a completed run.
                    promise.resolve(resultMap(partialText.toString(), null, canceled = true))
                } catch (e: Throwable) {
                    promise.reject("NPU_GENERATE_FAILED", e.message, e)
                } finally {
                    partialText.setLength(0)
                }
            }
        generateJob = job
    }

    private fun resultMap(text: String, profile: ProfilingData?, canceled: Boolean): WritableMap {
        val map = Arguments.createMap()
        map.putString("text", text)
        map.putBoolean("canceled", canceled)
        // Only what the runtime actually reported. A caller that sees a missing
        // field must say "not reported", never substitute a plausible number.
        if (profile != null) {
            map.putDouble("ttftMs", profile.ttftMs)
            map.putDouble("promptTimeMs", profile.promptTimeMs)
            map.putDouble("decodeTimeMs", profile.decodeTimeMs)
            map.putDouble("promptTokens", profile.promptTokens.toDouble())
            map.putDouble("generatedTokens", profile.generatedTokens.toDouble())
            map.putDouble("prefillSpeed", profile.prefillSpeed)
            map.putDouble("decodeSpeed", profile.decodingSpeed)
            map.putString("stopReason", profile.stopReason)
        }
        return map
    }

    // ── Cancel / unload ──────────────────────────────────────────────────

    @ReactMethod
    fun cancel() {
        val wrapper = llm ?: return
        scope.launch {
            try {
                wrapper.stopStream()
            } catch (e: Throwable) {
                android.util.Log.w(TAG, "stopStream failed", e)
            }
            generateJob?.cancelAndJoin()
            generateJob = null
        }
    }

    /**
     * Drops the QAIRT conversation state WITHOUT unloading the model.
     *
     * `QairtLlm::reset` zeroes `n_past_` and restores `is_first_turn_`, which is
     * the only way to clear retained KV short of destroying the session. It
     * matters because the plugin's `apply_chat_template` is INCREMENTAL: on a
     * non-first turn it renders only the messages after the last assistant one,
     * because the KV is assumed to already hold the prefix. Nothing in GenieX
     * verifies that assumption — so when the history LODNARB sends stops being a
     * continuation of what the session holds (a different conversation, an
     * edited turn, a cancelled generation that left partial tokens resident),
     * the only correct move is to start the session over.
     *
     * Cheap: no weights are touched, no graphs are rebuilt. The cost lands on
     * the NEXT turn, which re-prefills the full prompt instead of a tail.
     */
    @ReactMethod
    fun resetSession(promise: Promise) {
        val wrapper = llm
        if (wrapper == null) {
            // Nothing loaded is not a failure: there is no state to clear, and
            // the caller's invariant ("the session holds nothing stale") holds.
            promise.resolve(null)
            return
        }
        scope.launch {
            try {
                val rc = wrapper.reset()
                if (rc != 0) {
                    promise.reject("NPU_RESET_FAILED", "Llm reset returned $rc")
                    return@launch
                }
                promise.resolve(null)
            } catch (e: Throwable) {
                promise.reject("NPU_RESET_FAILED", e.message, e)
            }
        }
    }

    /**
     * Tear down the session and SAY WHAT HAPPENED.
     *
     * Resolves a structured teardown report rather than `null`, because `null`
     * could only ever mean "no exception escaped" - and nothing escaped from
     * the old [releaseLlm] either: it caught a failed `destroy()`/`close()`,
     * logged it at WARN and nulled `llm` regardless. So `unload()` resolved
     * successfully over a wrapper that was still holding a multi-gigabyte
     * allocation, and every layer above read that resolution as proof of
     * release. The report is the proof instead, and the one field that decides
     * it is `ownershipEmpty`: this module answering a question about its own
     * session slot AFTER tearing down.
     *
     * Still resolves (never rejects) on a failed teardown. A rejection carries
     * a message and nothing else, and the caller needs the steps, the slot
     * state and the identity of what was loaded in order to refuse honestly.
     */
    @ReactMethod
    fun unload(promise: Promise) {
        scope.launch {
            try {
                promise.resolve(releaseLlm().toMap())
            } catch (e: Throwable) {
                // A throw from the teardown scaffolding itself, not from a
                // destroy this already reports on. Still an answer, not a
                // silence: the slot state is read and reported as it stands.
                val failure = Arguments.createMap()
                failure.putBoolean("attempted", true)
                failure.putString("proof", "native-ownership")
                failure.putBoolean("ownershipEmpty", llm == null)
                failure.putString("errorCode", "NPU_UNLOAD_FAILED")
                failure.putString("errorMessage", e.message ?: e.toString())
                failure.putArray("steps", Arguments.createArray())
                failure.putMap("details", Arguments.createMap())
                promise.resolve(failure)
            }
        }
    }

    /**
     * One teardown's outcome, assembled from the steps that were actually run.
     *
     * `ownershipEmpty` is read from `llm` after the attempt rather than assumed
     * from the absence of a throw, and it is the only thing the TypeScript side
     * treats as proof.
     */
    private class TeardownOutcome(
        val hadSession: Boolean,
        val ownershipEmpty: Boolean,
        val loadedModel: String?,
        val runtimeId: String?,
        val computeUnit: String?,
    ) {
        val steps = mutableListOf<Triple<String, Boolean, String?>>()
        var errorCode: String? = null
        var errorMessage: String? = null

        fun step(name: String, ok: Boolean, detail: String? = null) {
            steps.add(Triple(name, ok, detail))
        }

        fun toMap(): WritableMap {
            val map = Arguments.createMap()
            map.putBoolean("attempted", true)
            // This module holds the wrapper, so it can answer for its own slot.
            map.putString("proof", "native-ownership")
            map.putBoolean("ownershipEmpty", ownershipEmpty)
            map.putString("errorCode", errorCode)
            map.putString("errorMessage", errorMessage)
            val array = Arguments.createArray()
            for ((name, ok, detail) in steps) {
                val entry = Arguments.createMap()
                entry.putString("step", name)
                entry.putBoolean("ok", ok)
                entry.putString("detail", detail)
                array.pushMap(entry)
            }
            map.putArray("steps", array)
            val details = Arguments.createMap()
            // Identity of what was torn down, as THIS module recorded it at
            // load - so the receipt above can be matched against the session
            // the engine thought it had, instead of trusting that they agree.
            details.putBoolean("hadSession", hadSession)
            details.putString("loadedModel", loadedModel ?: "")
            details.putString("runtimeId", runtimeId ?: "")
            details.putString("computeUnit", computeUnit ?: "")
            map.putMap("details", details)
            return map
        }
    }

    /**
     * Destroys the session, keeping a wrapper that FAILED to destroy.
     *
     * `llm` is nulled only when `destroy()` and `close()` both came back
     * cleanly. Dropping the reference after a failed destroy is what made the
     * failure unobservable: the allocation stayed resident and every reader
     * above - `probe`'s `loaded`, the backends' `loadedRef`, the store's
     * `isLoaded()` - went on to describe an empty slot. Keeping it means
     * `ownershipEmpty` is false, the store raises its existing `runtimeFault`,
     * and a retried unload gets to attempt `destroy()` on the same wrapper
     * again, which is the only thing that can still free it.
     */
    private suspend fun releaseLlm(): TeardownOutcome {
        val wrapper = llm
        val hadSession = wrapper != null
        val wasModel = loadedModelName
        val wasRuntime = loadedRuntimeId
        val wasUnit = loadedComputeUnit
        try {
            generateJob?.let {
                it.cancelAndJoin()
                generateJob = null
            }
        } catch (e: Throwable) {
            // Recorded, not swallowed: a generation that would not join may
            // still be touching the KV this teardown is about to free, so the
            // wrapper is left exactly as it is and the failure is reported.
            val joinFailed = TeardownOutcome(hadSession, llm == null, wasModel, wasRuntime, wasUnit)
            joinFailed.step("cancel-and-join-generation", false, e.message ?: e.toString())
            joinFailed.errorCode = "NPU_UNLOAD_JOIN_FAILED"
            joinFailed.errorMessage = e.message ?: e.toString()
            return joinFailed
        }
        if (wrapper == null) {
            // Nothing was loaded. The markers are cleared and the slot is
            // empty, and that is reported as `hadSession = false` rather than
            // as a release - an empty slot is also what a failed teardown that
            // dropped its reference used to leave behind.
            loadedModelName = null
            loadedRuntimeId = null
            loadedComputeUnit = null
            val empty = TeardownOutcome(false, true, wasModel, wasRuntime, wasUnit)
            empty.step("cancel-and-join-generation", true)
            empty.step("destroy-and-close-llm", true, "No session was loaded.")
            return empty
        }
        var destroyed = true
        var failure: Throwable? = null
        try {
            wrapper.destroy()
            wrapper.close()
        } catch (e: Throwable) {
            android.util.Log.w(TAG, "destroy failed", e)
            destroyed = false
            failure = e
        }
        if (destroyed) {
            llm = null
            loadedModelName = null
            loadedRuntimeId = null
            loadedComputeUnit = null
        }
        val outcome = TeardownOutcome(true, llm == null, wasModel, wasRuntime, wasUnit)
        outcome.step("cancel-and-join-generation", true)
        outcome.step("destroy-and-close-llm", destroyed, failure?.let { it.message ?: it.toString() })
        if (!destroyed) {
            outcome.errorCode = "NPU_DESTROY_FAILED"
            outcome.errorMessage = failure?.let { it.message ?: it.toString() }
                ?: "GenieX destroy/close failed without a message"
        }
        return outcome
    }

    /**
     * Release before building a session, and REFUSE if the release failed.
     *
     * The three load paths called `releaseLlm()` for its effect and read
     * nothing back. With a wrapper now retained after a failed destroy, an
     * unchecked call would assign `llm = wrapper` straight over it and leak
     * the old allocation for the life of the process. Rejecting instead is the
     * existing contract - "Unknown/failed cleanup is terminal; do not open
     * another session" - enforced where the session would be created.
     */
    private suspend fun releaseLlmOrReject(promise: Promise): Boolean {
        val outcome = releaseLlm()
        if (!outcome.ownershipEmpty) {
            promise.reject(
                "NPU_CLEANUP_FAILED",
                "The previous GenieX session could not be released (" +
                    (outcome.errorMessage ?: "the runtime still reports ownership") +
                    "); refusing to create another on top of it.",
            )
            return false
        }
        return true
    }

    override fun invalidate() {
        // The NPU session holds a large allocation; a torn-down React context
        // must not leave it behind. Nothing to report to - the context is
        // going away - so the outcome is logged rather than returned.
        runBlocking {
            val outcome = releaseLlm()
            if (!outcome.ownershipEmpty) {
                android.util.Log.w(TAG, "invalidate: GenieX session was not released")
            }
        }
        super.invalidate()
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    private fun stripScheme(path: String): String =
        if (path.startsWith("file://")) path.removePrefix("file://") else path

    /**
     * A string the caller actually supplied, or null — which `optString` is not.
     *
     * Android's org.json maps a JSON `null` to the JSONObject.NULL sentinel, and
     * `optString(key, fallback)` returns `JSON.toString()` OF THAT SENTINEL —
     * the four-character string "null" — never the fallback. It is in the
     * platform's own bytecode: `JSONObject$1.toString()` is
     * `const-string v0, "null"`, and `optString` only takes the fallback branch
     * when `JSON.toString` returned a Java null.
     *
     * Every TypeScript caller here writes `x ?? null`, and `JSON.stringify`
     * keeps a null. So `optString(k, "").ifBlank { … }` read the literal "null"
     * as a real value, the fallback never ran, and `tokenizer_path` reached
     * QAIRT as the path "null" — which is exactly what
     * `qwen3::makePipeline failed: failed to open file: null` is: an fopen of a
     * file called "null", from geniex::Tokenizer::from_file.
     */
    private fun JSONObject.stringOrNull(key: String): String? =
        if (isNull(key)) null else optString(key, "").takeIf { it.isNotBlank() }

    /**
     * Prints what is on disk for a bundle, once, at WARN. Strictly read-only —
     * it lists and stats, and is only ever called after a failure that already
     * named the directory.
     */
    private fun logBundleInventory(dir: String?) {
        val root = dir?.let { File(stripScheme(it)) }
        if (root == null || !root.isDirectory) {
            android.util.Log.w(TAG, "load: bundle directory ${quoted(dir)} is not readable")
            return
        }
        val files =
            root.walkTopDown()
                .filter { it.isFile }
                .sortedBy { it.absolutePath }
                .map { "${it.relativeTo(root).path.replace(File.separatorChar, '/')} (${it.length()} bytes)" }
                .toList()
        android.util.Log.w(TAG, "load: ${root.absolutePath} holds ${files.size} file(s)")
        files.forEach { android.util.Log.w(TAG, "load:   $it") }
    }

    /**
     * The bundle's largest exported context length, or -1 when unknown.
     *
     * QAIRT does NOT take a context size: the plugin rejects a non-zero n_ctx
     * outright, because the limit is compiled into the exported graphs. GenieX
     * derives it by parsing each graph name for `cl<N>` and taking the largest
     * (`llm_spec_loader`'s `ar(\d+)_cl(\d+)_(\d+)_of_(\d+)`), then rejects any
     * prompt where `n_past + prompt > max_cl`. metadata.json's `model_files`
     * keys ARE those graph names, so the same number is readable here without
     * loading anything.
     *
     * Read rather than declared on purpose: LODNARB's own `contextSize` column is
     * a number a human typed, and a bundle that ships 2048 while the row says
     * 4096 fails at the runtime with no clue why.
     */
    private fun bundleContextTokens(dir: String?): Int {
        val root = dir?.let { File(stripScheme(it)) } ?: return -1
        val meta = File(root, "metadata.json")
        if (!meta.isFile) return -1
        return try {
            val files = JSONObject(meta.readText()).optJSONObject("model_files") ?: return -1
            val re = Regex("""(?:[a-zA-Z]+_)?ar\d+_cl(\d+)_\d+_of_\d+""")
            var best = -1
            for (key in files.keys()) {
                val cl = re.matchEntire(key)?.groupValues?.getOrNull(1)?.toIntOrNull() ?: continue
                if (cl > best) best = cl
            }
            best
        } catch (e: Throwable) {
            android.util.Log.w(TAG, "bundleContextTokens: cannot read ${meta.absolutePath}", e)
            -1
        }
    }

    /** Distinguishes an absent value from the STRING "null" in a log line. */
    private fun quoted(value: String?): String = if (value == null) "<absent>" else "\"" + value + "\""

    // A bundle ships its tokenizer beside the weights, under the name the
    // runtime looks for itself — "tokenizer.json" is a literal in both
    // libgeniex_core.so ("llm_spec_loader: tokenizer.json not found in ") and
    // libgeniex_plugin_qairt.so ("tokenizer.json not found in: {}"). Only fall
    // back to that convention when neither the manifest nor the caller said
    // where it is, and only name the file when it is REALLY THERE: an empty
    // tokenizer_path leaves the plugin to run that same search over the bundle
    // directory, which is a better answer than handing the runtime a path to a
    // file that does not exist.
    private fun defaultTokenizerPath(modelPath: String): String {
        if (modelPath.isBlank()) return ""
        val file = File(stripScheme(modelPath))
        val dir = if (file.isDirectory) file else file.parentFile ?: return ""
        return File(dir, "tokenizer.json").takeIf { it.isFile }?.absolutePath ?: ""
    }

    private fun parseMessages(json: String): Array<ChatMessage> {
        val array = JSONArray(json)
        return Array(array.length()) { i ->
            val item = array.getJSONObject(i)
            ChatMessage(item.optString("role", "user"), item.optString("content", ""))
        }
    }
}
