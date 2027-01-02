package com.postcog.lodnarb

import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.postcog.yue2.core.Samples
import com.postcog.yue2.core.abc.AbcException
import com.postcog.yue2.core.abc.AbcInputNormalizer
import com.postcog.yue2.core.abc.MidiFile
import com.postcog.yue2.core.abc.NativeAbc
import com.postcog.yue2.core.abc.convert.AbcConverter
import com.postcog.yue2.core.abc.convert.ArrangementMode
import com.postcog.yue2.core.abc.convert.ConversionOptions
import com.postcog.yue2.core.abc.convert.ConversionPolicy
import com.postcog.yue2.core.abc.convert.OutroOption
import com.postcog.yue2.core.abc.convert.ScoreComparison
import com.postcog.yue2.core.engine.AutomaticLength
import com.postcog.yue2.core.engine.ComputeDevice
import com.postcog.yue2.core.engine.CoolDown
import com.postcog.yue2.core.engine.EndingPlan
import com.postcog.yue2.core.engine.EngineOptions
import com.postcog.yue2.core.engine.EngineRequest
import com.postcog.yue2.core.engine.FaultMode
import com.postcog.yue2.core.engine.HeatMode
import com.postcog.yue2.core.engine.NpuMemoryCheck
import com.postcog.yue2.core.engine.NpuPowerMode
import com.postcog.yue2.core.engine.NpuSessions
import com.postcog.yue2.core.engine.SamplingParams
import com.postcog.yue2.core.engine.ScoreAdherenceMode
import com.postcog.yue2.core.engine.SongFix
import com.postcog.yue2.core.models.ModelAsset
import com.postcog.yue2.core.models.ModelManifest
import com.postcog.yue2.core.preflight.AbcInLyricsCheck
import com.postcog.yue2.core.preflight.ScoreDuration
import com.postcog.yue2.core.preflight.ScoreSourceStatus
import com.postcog.yue2.core.preflight.SongPreflight
import com.postcog.yue2.core.protocol.Cot
import com.postcog.yue2.core.protocol.SongRequest
import com.postcog.yue2.core.song.SongTags
import com.postcog.yue2.runtime.library.SongDetails
import com.postcog.yue2.runtime.models.ModelInstaller
import com.postcog.yue2.runtime.studio.Yue2Studio
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Thin React Native bridge (`LodnarbMusic`) to YuE2's `Yue2Studio` (API v2).
 *
 * Present only in a build made with `LODNARB_ENABLE_MUSIC=1` (`plugins/with-music-engine.js`).
 * Without it, `SystemActionsPackage` omits this module and JS reports the engine is not in this app.
 *
 * Privacy: never logs style, lyrics, or ABC. Redacts them from error strings before emitting to JS.
 */
class LodnarbMusicModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "LodnarbMusic"

    private val studio: Yue2Studio by lazy { LodnarbMusicHost.getOrCreate(reactApplicationContext) }
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "lodnarb-music-bridge") }
    private val mainHandler = Handler(Looper.getMainLooper())

    /**
     * Runs `Yue2Studio` calls that interact with its main-thread queue tick (`checkQueue`,
     * `generate`, `resume`, `enqueue`, `holdQueue`, `speedTest`) strictly on the Android main
     * thread and answers the promise from there (Brief 079 D2 follow-up #1).
     */
    private fun runOnMainThread(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    @Volatile private var currentJobId: String? = null
    @Volatile private var trackedJobId: String? = null
    @Volatile private var trackedLibraryId: String? = null
    @Volatile private var trackedJobSucceeded: Boolean = false
    @Volatile private var currentRequestedDevice: String = "npu"
    @Volatile private var currentSecrets: Triple<String, String, String?>? = null
    @Volatile private var currentStartedAt: Long? = null
    @Volatile private var currentFinishedAt: Long? = null
    @Volatile private var listenerCount = 0

    private val studioListener: () -> Unit = {
        if (listenerCount > 0) {
            emitEvent("LodnarbMusicState", buildStateMap(currentJobId, admitRequested = false))
            emitEvent("LodnarbMusicModels", buildModelsSnapshotMap())
        }
    }

    private val admitAskedListener: (String) -> Unit = { _ ->
        if (listenerCount > 0) {
            emitEvent("LodnarbMusicState", buildStateMap(currentJobId, admitRequested = true))
        }
    }

    @ReactMethod
    fun addListener(eventName: String) {
        synchronized(this) {
            if (listenerCount == 0) {
                LodnarbMusicHost.onAdmitAsked = admitAskedListener
                studio.listen(studioListener)
            }
            listenerCount++
        }
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        synchronized(this) {
            listenerCount = (listenerCount - count).coerceAtLeast(0)
            if (listenerCount == 0) {
                LodnarbMusicHost.onAdmitAsked = null
                studio.unlisten(studioListener)
            }
        }
    }

    /**
     * Closes `Yue2Host.admit` whenever a non-null wait reason is supplied.
     * Passing `null` never leaves admission wide open across a song: each launch
     * (`start`, `startFix`, `resume`, `checkQueue`) opens a one-shot named ticket
     * inside `LodnarbMusicHost.withAdmission` and closes it as soon as it returns.
     */
    @ReactMethod
    fun setAdmitReason(reason: String?, promise: Promise) {
        val clean = reason?.takeIf { it.isNotBlank() }
        if (clean != null) {
            LodnarbMusicHost.closeAdmission(clean)
        }
        promise.resolve(null)
    }

    private fun readSamplingOverride(map: ReadableMap, key: String): MusicBridgeCore.SamplingOverride? {
        if (!map.hasKey(key) || map.isNull(key)) return null
        val sub = map.getMap(key) ?: return null
        if (!sub.hasKey("temperature") || !sub.hasKey("topP") || !sub.hasKey("topK") ||
            !sub.hasKey("repetitionPenalty") || !sub.hasKey("penaltyWindow")
        ) return null
        return MusicBridgeCore.SamplingOverride(
            temperature = sub.getDouble("temperature"),
            topP = sub.getDouble("topP"),
            topK = sub.getInt("topK"),
            repetitionPenalty = sub.getDouble("repetitionPenalty"),
            penaltyWindow = sub.getInt("penaltyWindow"),
        )
    }

    private fun toSamplingParams(s: MusicBridgeCore.SamplingOverride): SamplingParams =
        SamplingParams(
            temperature = s.temperature,
            topP = s.topP,
            topK = s.topK,
            repetitionPenalty = s.repetitionPenalty,
            penaltyWindow = s.penaltyWindow,
        )

    private fun readValidatedRequest(requestMap: ReadableMap): MusicBridgeCore.ValidatedRequest {
        val abc = if (requestMap.hasKey("abc") && !requestMap.isNull("abc")) requestMap.getString("abc") else null
        val guidance = if (requestMap.hasKey("guidance") && !requestMap.isNull("guidance")) requestMap.getDouble("guidance") else null
        val adherenceMode = if (requestMap.hasKey("adherenceMode") && !requestMap.isNull("adherenceMode")) {
            requestMap.getString("adherenceMode") ?: "creative"
        } else {
            "creative"
        }
        val lmSeed = if (requestMap.hasKey("lmSeed") && !requestMap.isNull("lmSeed")) {
            requestMap.getDouble("lmSeed").toLong()
        } else {
            null
        }
        val abcSampling = readSamplingOverride(requestMap, "abcSampling")
        val rawSemanticSampling = readSamplingOverride(requestMap, "semanticSampling")
        val effectiveSemanticSampling = MusicBridgeCore.resolveSemanticSampling(adherenceMode, rawSemanticSampling)
        val rawEndWithScore = if (requestMap.hasKey("endWithScore")) requestMap.getBoolean("endWithScore") else true
        val endWithScore = if (adherenceMode == "score_fidelity" && !abc.isNullOrBlank()) true else rawEndWithScore
        val lengthMode = if (requestMap.hasKey("lengthMode") && !requestMap.isNull("lengthMode")) {
            requestMap.getString("lengthMode") ?: "auto"
        } else {
            "auto"
        }
        return MusicBridgeCore.ValidatedRequest(
            modelId = requestMap.getString("model") ?: "",
            style = requestMap.getString("style") ?: "",
            lyrics = requestMap.getString("lyrics") ?: "",
            abc = abc,
            score = requestMap.getString("score") ?: "full",
            seconds = if (requestMap.hasKey("seconds")) requestMap.getDouble("seconds") else 60.0,
            seed = if (requestMap.hasKey("seed")) requestMap.getDouble("seed").toLong() else 0L,
            steps = if (requestMap.hasKey("steps")) requestMap.getInt("steps") else 32,
            guidance = guidance,
            format = requestMap.getString("format") ?: "mp3",
            device = requestMap.getString("device") ?: "npu",
            power = requestMap.getString("power") ?: "sustained_high_performance",
            npuSessions = requestMap.getString("npuSessions") ?: "auto",
            cpuThreads = if (requestMap.hasKey("cpuThreads")) requestMap.getInt("cpuThreads") else 8,
            heat = requestMap.getString("heat") ?: "ease",
            endWithScore = endWithScore,
            faults = requestMap.getString("faults") ?: "ask",
            adherenceMode = adherenceMode,
            lmSeed = lmSeed,
            abcSampling = abcSampling,
            semanticSampling = effectiveSemanticSampling,
            lengthMode = lengthMode,
        )
    }

    private fun resolveLengthOptions(
        songRequest: SongRequest,
        options: EngineOptions,
        backbone: ModelAsset,
        lengthMode: String,
    ): Pair<EngineOptions, AutomaticLength.Estimate?> {
        if (lengthMode != "auto") {
            return options to null
        }
        val modelBytes = try {
            studio.installer.file(backbone)?.length()?.takeIf { it > 0L } ?: backbone.sizeBytes
        } catch (_: Throwable) {
            backbone.sizeBytes
        }
        val est = AutomaticLength.estimate(songRequest, options, modelBytes)
        return est.options to est
    }

    @ReactMethod
    fun start(requestMap: ReadableMap, promise: Promise) {
        val jobId = requestMap.getString("jobId") ?: ""
        val validated = readValidatedRequest(requestMap)
        val modelId = validated.modelId
        val style = validated.style
        val lyrics = validated.lyrics
        val abc = validated.abc
        val score = validated.score
        val seconds = validated.seconds
        val seed = validated.seed
        val steps = validated.steps
        val guidance = validated.guidance
        val format = validated.format
        val device = validated.device
        val power = validated.power
        val npuSessions = validated.npuSessions
        val cpuThreads = validated.cpuThreads
        val heat = validated.heat
        val endWithScore = validated.endWithScore
        val faults = validated.faults

        val validationError = MusicBridgeCore.validateRequest(validated)
        if (validationError != null) {
            promise.resolve(startErrorMap(jobId, "invalid_request", validationError))
            return
        }

        val backbone = ModelManifest.BACKBONES.firstOrNull { it.id == modelId }
        if (backbone == null) {
            promise.resolve(startErrorMap(jobId, "unknown_model", "Unknown model id"))
            return
        }

        val songRequest = try {
            SongRequest(
                style = style,
                lyrics = lyrics,
                cot = Cot.fromWire(score),
                seed = seed,
                abc = abc?.takeIf { it.isNotBlank() },
                cfgScale = guidance,
                id = jobId.takeIf { it.matches(Regex("[A-Za-z0-9][A-Za-z0-9_.-]{0,179}")) } ?: "song",
            )
        } catch (e: IllegalArgumentException) {
            promise.resolve(startErrorMap(jobId, "invalid_request", MusicBridgeCore.redactSongText(e.message, style, lyrics, abc)))
            return
        }

        val safeSeconds = if (validated.lengthMode == "auto") {
            if (validated.seconds.isFinite()) validated.seconds.coerceIn(1.0, 600.0) else 60.0
        } else {
            validated.seconds
        }
        val options = try {
            EngineOptions(
                durationSeconds = safeSeconds,
                steps = steps,
                outputFormat = format,
                cpuThreads = cpuThreads,
                device = ComputeDevice.fromWire(device),
                powerMode = NpuPowerMode.fromWire(power),
                npuSessions = NpuSessions.fromWire(npuSessions),
                endWithScore = endWithScore,
                faults = FaultMode.fromWire(faults),
                heat = HeatMode.fromWire(heat),
                adherenceMode = ScoreAdherenceMode.fromWire(validated.adherenceMode),
                abcSampling = validated.abcSampling?.let(::toSamplingParams),
                semanticSampling = validated.semanticSampling?.let(::toSamplingParams),
                lmSeed = validated.lmSeed,
            )
        } catch (e: IllegalArgumentException) {
            promise.resolve(startErrorMap(jobId, "invalid_request", MusicBridgeCore.redactSongText(e.message, style, lyrics, abc)))
            return
        }

        val (effectiveOptions, _) = resolveLengthOptions(songRequest, options, backbone, validated.lengthMode)

        runOnMainThread {
            // Reset any previous job's tracking BEFORE starting or failing validation, so a failed start
            // can never cause cleanup to delete an earlier completed song.
            trackedJobId = null
            trackedLibraryId = null
            trackedJobSucceeded = false

            currentJobId = jobId
            currentRequestedDevice = device
            currentSecrets = Triple(style, lyrics, abc)
            currentStartedAt = System.currentTimeMillis()
            currentFinishedAt = null

            val refusal = LodnarbMusicHost.withAdmission(jobId, maxChecks = 1) {
                studio.generate(songRequest, effectiveOptions, backbone, ModelManifest.VAE_F32)
            }
            if (refusal != null) {
                val code = MusicBridgeCore.mapRefusalErrorCode(refusal)
                promise.resolve(startErrorMap(jobId, code, MusicBridgeCore.redactSongText(refusal, style, lyrics, abc)))
                return@runOnMainThread
            }

            // Bind tracking strictly to THIS accepted jobId; libraryId stays null unless known for certain.
            trackedJobId = jobId
            trackedLibraryId = null
            trackedJobSucceeded = false

            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", true)
                putString("jobId", jobId)
            })
        }
    }

    /** Quick speed test (5 s, 8 steps, HeatMode.FULL, speedTest=true — not saved in library). */
    @ReactMethod
    fun speedTest(
        jobId: String,
        backboneId: String,
        device: String,
        power: String,
        npuSessions: String,
        cpuThreads: Int,
        promise: Promise,
    ) {
        val backbone = ModelManifest.BACKBONES.firstOrNull { it.id == backboneId }
        if (backbone == null) {
            promise.resolve(startErrorMap(jobId, "unknown_model", "Unknown model id"))
            return
        }
        val req = SongRequest(Samples.STYLE, Samples.LYRICS, Cot.FULL, abc = Samples.ABC)
        val opt = try {
            EngineOptions(
                durationSeconds = 5.0,
                steps = 8,
                outputFormat = "mp3",
                cpuThreads = cpuThreads,
                device = ComputeDevice.fromWire(device),
                powerMode = NpuPowerMode.fromWire(power),
                npuSessions = NpuSessions.fromWire(npuSessions),
                heat = HeatMode.FULL,
            )
        } catch (_: IllegalArgumentException) {
            promise.resolve(startErrorMap(jobId, "invalid_request", "Invalid speed test settings."))
            return
        }
        runOnMainThread {
            trackedJobId = null
            trackedLibraryId = null
            trackedJobSucceeded = false
            currentJobId = jobId
            currentRequestedDevice = device
            currentSecrets = Triple(Samples.STYLE, Samples.LYRICS, Samples.ABC)
            currentStartedAt = System.currentTimeMillis()
            currentFinishedAt = null
            val refusal = LodnarbMusicHost.withAdmission(jobId, maxChecks = 1) {
                studio.generate(req, opt, backbone, ModelManifest.VAE_F32, speedTest = true)
            }
            if (refusal != null) {
                val code = MusicBridgeCore.mapRefusalErrorCode(refusal)
                promise.resolve(startErrorMap(jobId, code, MusicBridgeCore.redactSongText(refusal, Samples.STYLE, Samples.LYRICS, Samples.ABC)))
                return@runOnMainThread
            }
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", true)
                putString("jobId", jobId)
            })
        }
    }

    @ReactMethod
    fun getHeatNow(promise: Promise) {
        try {
            val (status, battery) = studio.heatNow()
            val plugged = reactApplicationContext
                .registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                ?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
            promise.resolve(Arguments.createMap().apply {
                putInt("thermalStatus", status)
                putString("thermalLabel", MusicBridgeCore.thermalStatusLabel(status))
                if (!battery.isNaN()) putDouble("batteryC", battery) else putNull("batteryC")
                putBoolean("charging", plugged != 0)
                putBoolean("cool", CoolDown.cool(status, battery))
            })
        } catch (_: Throwable) {
            promise.resolve(Arguments.createMap().apply {
                putInt("thermalStatus", 0)
                putString("thermalLabel", MusicBridgeCore.thermalStatusLabel(0))
                putNull("batteryC")
                putBoolean("charging", false)
                putBoolean("cool", true)
            })
        }
    }

    @ReactMethod
    fun describeScoreSource(score: String, abc: String?, lyrics: String?, promise: Promise) {
        try {
            val info = ScoreSourceStatus.describe(Cot.fromWire(score), abc, lyrics)
            val normNote = if (!abc.isNullOrBlank()) {
                val norm = AbcInputNormalizer.normalize(abc)
                if (norm.wasModified) norm.describe() else null
            } else {
                null
            }
            promise.resolve(Arguments.createMap().apply {
                putString("kind", info.kind.name)
                putString("label", MusicBridgeCore.redactSongText(info.label, abc = abc, lyrics = lyrics))
                putString("detail", MusicBridgeCore.redactSongText(info.detail, abc = abc, lyrics = lyrics))
                putBoolean("abcInLyricsDetected", info.abcInLyricsDetected)
                if (normNote != null) putString("normalizedNote", normNote) else putNull("normalizedNote")
            })
        } catch (_: Throwable) {
            promise.resolve(Arguments.createMap().apply {
                putString("kind", "NONE")
                putString("label", "Score source: unavailable")
                putString("detail", "")
                putBoolean("abcInLyricsDetected", false)
                putNull("normalizedNote")
            })
        }
    }

    /** Transcribes a recording or song without a score to native ABC on CPU (optional SheetSage2 + MERT models). */
    @ReactMethod
    fun transcribe(recordingUri: String, jobId: String, cpuThreads: Int, promise: Promise) {
        val uri = try {
            val raw = recordingUri.trim()
            when {
                raw.startsWith("content://") || raw.startsWith("file://") -> Uri.parse(raw)
                raw.isNotEmpty() -> Uri.fromFile(File(raw))
                else -> null
            }
        } catch (_: Throwable) {
            null
        }
        if (uri == null) {
            promise.resolve(startErrorMap(jobId, "invalid_request", "Invalid audio file."))
            return
        }
        runOnMainThread {
            trackedJobId = null
            trackedLibraryId = null
            trackedJobSucceeded = false
            currentJobId = jobId
            currentRequestedDevice = "cpu"
            currentSecrets = null
            currentStartedAt = System.currentTimeMillis()
            currentFinishedAt = null
            val refusal = LodnarbMusicHost.withAdmission(jobId, maxChecks = 1) {
                studio.transcribe(uri, cpuThreads)
            }
            if (refusal != null) {
                val code = MusicBridgeCore.mapRefusalErrorCode(refusal)
                promise.resolve(startErrorMap(jobId, code, MusicBridgeCore.redactSongText(refusal)))
                return@runOnMainThread
            }
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", true)
                putString("jobId", jobId)
            })
        }
    }

    @ReactMethod
    fun validateAbc(text: String, arrangement: String, policy: String, outro: String, promise: Promise) {
        worker.execute {
            try {
                val opts = ConversionOptions(
                    arrangement = ArrangementMode.entries.firstOrNull { it.name == arrangement } ?: ArrangementMode.INSTRUMENTAL,
                    policy = ConversionPolicy.entries.firstOrNull { it.name == policy } ?: ConversionPolicy.STRICT,
                    outro = OutroOption.entries.firstOrNull { it.name == outro } ?: OutroOption.NONE,
                )
                val res = AbcConverter.validate(text, opts)
                val warnings = Arguments.createArray()
                res.diagnostics.forEach { warnings.pushString(MusicBridgeCore.redactSongText(it.message, abc = text)) }
                promise.resolve(Arguments.createMap().apply {
                    putString("dialect", res.dialect.name)
                    putBoolean("nativeValid", res.nativeValid)
                    putString("summary", MusicBridgeCore.redactSongText(res.formatSummary(), abc = text))
                    putArray("warnings", warnings)
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply {
                    putString("dialect", "UNKNOWN")
                    putBoolean("nativeValid", false)
                    putString("summary", "Could not validate ABC.")
                    putArray("warnings", Arguments.createArray())
                })
            }
        }
    }

    @ReactMethod
    fun convertAbc(text: String, arrangement: String, policy: String, outro: String, promise: Promise) {
        worker.execute {
            try {
                val opts = ConversionOptions(
                    arrangement = ArrangementMode.entries.firstOrNull { it.name == arrangement } ?: ArrangementMode.INSTRUMENTAL,
                    policy = ConversionPolicy.entries.firstOrNull { it.name == policy } ?: ConversionPolicy.STRICT,
                    outro = OutroOption.entries.firstOrNull { it.name == outro } ?: OutroOption.NONE,
                )
                val res = AbcConverter.convert(text, opts)
                val warnings = Arguments.createArray()
                res.diagnostics
                    .filter { it.severity.name == "WARNING" || it.severity.name == "ERROR" }
                    .forEach { warnings.pushString(MusicBridgeCore.redactSongText(it.message, abc = text)) }
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", res.ok)
                    putString("dialect", res.sourceDialect.name)
                    val outAbc = res.convertedAbc
                    if (outAbc != null) putString("convertedAbc", outAbc) else putNull("convertedAbc")
                    putBoolean("nativeValidationPassed", res.nativeValidationPassed)
                    putBoolean("lossless", res.lossless)
                    putBoolean("isAlreadyNative", res.isAlreadyNative)
                    val cot = res.recommendation?.suggestedCot
                    if (cot != null) putString("suggestedCot", cot) else putNull("suggestedCot")
                    putString("summary", MusicBridgeCore.redactSongText(res.formatSummary(), abc = text))
                    putArray("warnings", warnings)
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putString("dialect", "UNKNOWN")
                    putNull("convertedAbc")
                    putBoolean("nativeValidationPassed", false)
                    putBoolean("lossless", false)
                    putBoolean("isAlreadyNative", false)
                    putNull("suggestedCot")
                    putString("summary", "Could not convert ABC.")
                    putArray("warnings", Arguments.createArray())
                })
            }
        }
    }

    @ReactMethod
    fun setRestingDim(dim: Boolean, promise: Promise) {
        runOnMainThread {
            try {
                val window = reactApplicationContext.currentActivity?.window
                if (window != null) {
                    val attrs = window.attributes
                    attrs.screenBrightness = if (dim) 0.01f else WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                    window.attributes = attrs
                }
            } catch (_: Throwable) {
                // Non-fatal: brightness hint is best-effort.
            }
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun getSongRecordMeta(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
                if (safeDir == null) {
                    promise.resolve(Arguments.createMap().apply { putBoolean("ok", false) })
                    return@execute
                }
                val song = studio.library.list().firstOrNull { it.id == libraryId }
                val base = studio.library.base(libraryId)
                if (base == null && song?.info == null) {
                    promise.resolve(Arguments.createMap().apply { putBoolean("ok", false) })
                    return@execute
                }
                val backboneId = ModelManifest.BACKBONES
                    .firstOrNull { it.fileName == song?.info?.backbone || it.id == song?.info?.backbone }
                    ?.id
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", true)
                    if (backboneId != null) putString("modelId", backboneId) else putNull("modelId")
                    if (base != null) putDouble("seed", base.request.seed.toDouble()) else putNull("seed")
                    if (song?.info?.steps != null && song.info!!.steps > 0) putInt("steps", song.info!!.steps) else putNull("steps")
                    if (base != null) putString("score", base.request.cot.wire) else putNull("score")
                    if (base?.request?.cfgScale != null) putDouble("guidance", base.request.cfgScale!!) else putNull("guidance")
                    putInt("styleBytes", base?.request?.style?.toByteArray(Charsets.UTF_8)?.size ?: 0)
                    putInt("lyricsBytes", base?.request?.lyrics?.toByteArray(Charsets.UTF_8)?.size ?: 0)
                    putInt("abcBytes", base?.request?.abc?.toByteArray(Charsets.UTF_8)?.size ?: 0)
                    if (song?.info?.endedItself != null) putBoolean("endedItself", song.info!!.endedItself) else putNull("endedItself")
                    val endedBy = song?.info?.endedBy
                    if (endedBy != null) putString("endedBy", endedBy) else putNull("endedBy")
                    if (song?.info != null) putBoolean("automaticLength", song.info!!.automaticLength) else putNull("automaticLength")
                    putDouble("restedSeconds", song?.info?.restedSeconds ?: 0.0)
                    putBoolean("scoreGenerated", song?.info?.scoreGenerated == true)
                    putBoolean("speedTest", song?.info?.speedTest == true)
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply { putBoolean("ok", false) })
            }
        }
    }

    @ReactMethod
    fun state(jobId: String?, promise: Promise) {
        promise.resolve(buildStateMap(jobId ?: currentJobId))
    }

    @ReactMethod
    fun cancel(jobId: String, promise: Promise) {
        if (currentJobId == null || currentJobId == jobId) {
            studio.cancelGeneration()
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun pause(jobId: String, promise: Promise) {
        if (currentJobId == null || currentJobId == jobId) {
            studio.pauseGeneration()
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun checkFix(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
                if (safeDir == null) {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("canFix", false)
                        putString("fixReason", "Song not found.")
                        putBoolean("canNewEnding", false)
                        putString("newEndingReason", "Song not found.")
                        putArray("faults", Arguments.createArray())
                    })
                    return@execute
                }
                val song = studio.library.list().firstOrNull { it.id == libraryId }
                val base = studio.library.base(libraryId)
                val faultsArr = Arguments.createArray()
                song?.info?.faults?.forEach { f ->
                    faultsArr.pushMap(Arguments.createMap().apply {
                        putString("kind", f.kind)
                        putDouble("seconds", f.seconds)
                        putString("description", f.describe())
                    })
                }
                if (base == null || base.tokens.isBlank()) {
                    val reason = "This song's music tokens were not kept or were deleted."
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("canFix", false)
                        putString("fixReason", reason)
                        putBoolean("canNewEnding", false)
                        putString("newEndingReason", reason)
                        putArray("faults", faultsArr)
                    })
                    return@execute
                }
                val score = try { NativeAbc.parse(base.request.abc.orEmpty()) } catch (_: AbcException) { null }
                if (score == null) {
                    val reason = "This song has no readable score to check against."
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("canFix", false)
                        putString("fixReason", reason)
                        putBoolean("canNewEnding", false)
                        putString("newEndingReason", reason)
                        putArray("faults", faultsArr)
                    })
                    return@execute
                }
                val duration = MusicBridgeCore.resolveFixDurationSeconds(
                    songRealSeconds = song?.info?.seconds,
                    baseDurationSeconds = base.durationSeconds,
                    fallbackCapSeconds = SongPreflight.lengthCapForScore(score.nominalSeconds).toDouble(),
                )
                val opt = EngineOptions(
                    durationSeconds = duration,
                    steps = song?.info?.steps?.takeIf { it > 0 } ?: 32,
                    endWithScore = true,
                )
                val plan = EndingPlan.of(base.request, opt)
                val hasOutro = plan != null && plan.outroStartFrame > 0
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("canFix", true)
                    putNull("fixReason")
                    putBoolean("canNewEnding", hasOutro)
                    if (hasOutro) putNull("newEndingReason")
                    else putString("newEndingReason", "This song's score has no instrumental outro to play again.")
                    putArray("faults", faultsArr)
                })
            } catch (_: Throwable) {
                val reason = "Could not inspect this song for fixing."
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("canFix", false)
                    putString("fixReason", reason)
                    putBoolean("canNewEnding", false)
                    putString("newEndingReason", reason)
                    putArray("faults", Arguments.createArray())
                })
            }
        }
    }

    @ReactMethod
    fun startFix(
        libraryId: String,
        newEnding: Boolean,
        jobId: String,
        heat: String,
        npuSessions: String,
        power: String,
        device: String,
        cpuThreads: Int,
        promise: Promise,
    ) {
        val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
        if (safeDir == null) {
            promise.resolve(startErrorMap(jobId, "not_found", "Song not found."))
            return
        }
        val song = studio.library.list().firstOrNull { it.id == libraryId }
        val base = studio.library.base(libraryId)
        if (base == null || base.tokens.isBlank()) {
            promise.resolve(startErrorMap(jobId, "invalid_request", "This song's music tokens were not kept or were deleted."))
            return
        }
        val score = try { NativeAbc.parse(base.request.abc.orEmpty()) } catch (_: AbcException) { null }
        if (score == null) {
            promise.resolve(startErrorMap(jobId, "invalid_request", "This song has no readable score to check against."))
            return
        }
        val duration = MusicBridgeCore.resolveFixDurationSeconds(
            songRealSeconds = song?.info?.seconds,
            baseDurationSeconds = base.durationSeconds,
            fallbackCapSeconds = SongPreflight.lengthCapForScore(score.nominalSeconds).toDouble(),
        )
        val opt = try {
            EngineOptions(
                durationSeconds = duration,
                steps = song?.info?.steps?.takeIf { it > 0 } ?: 32,
                outputFormat = song?.let { audioFormat(it.audio) } ?: "mp3",
                cpuThreads = cpuThreads,
                device = ComputeDevice.fromWire(device),
                powerMode = NpuPowerMode.fromWire(power),
                npuSessions = NpuSessions.fromWire(npuSessions),
                endWithScore = true,
                heat = HeatMode.fromWire(heat),
            )
        } catch (e: IllegalArgumentException) {
            promise.resolve(startErrorMap(jobId, "invalid_request", "Invalid engine settings for fix."))
            return
        }
        val plan = EndingPlan.of(base.request, opt)
        if (newEnding && (plan == null || plan.outroStartFrame == 0)) {
            promise.resolve(startErrorMap(jobId, "invalid_request", "This song's score has no instrumental outro to play again."))
            return
        }
        runOnMainThread {
            val model = ModelManifest.BACKBONES.firstOrNull { it.fileName == song?.info?.backbone }
                ?: ModelManifest.BACKBONES.first()
            trackedJobId = null
            trackedLibraryId = null
            trackedJobSucceeded = false
            currentJobId = jobId
            currentRequestedDevice = device
            currentSecrets = Triple(base.request.style, base.request.lyrics, base.request.abc)
            currentStartedAt = System.currentTimeMillis()
            currentFinishedAt = null
            val fix = SongFix(base.tokens, newEnding, (System.currentTimeMillis() / 1000 % 100_000).toInt())
            val refusal = LodnarbMusicHost.withAdmission(jobId, maxChecks = 1) {
                studio.generate(base.request, opt, model, ModelManifest.VAE_F32, fix = fix, versionOf = libraryId)
            }
            if (refusal != null) {
                val code = MusicBridgeCore.mapRefusalErrorCode(refusal)
                promise.resolve(startErrorMap(jobId, code, MusicBridgeCore.redactSongText(refusal, base.request.style, base.request.lyrics, base.request.abc)))
                return@runOnMainThread
            }
            trackedJobId = jobId
            trackedLibraryId = null
            trackedJobSucceeded = false
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", true)
                putString("jobId", jobId)
            })
        }
    }

    @ReactMethod
    fun listUnfinished(promise: Promise) {
        worker.execute {
            try {
                val arr = Arguments.createArray()
                for (u in studio.library.unfinished()) {
                    val hasCkpt = studio.library.hasCheckpoint(u.id)
                    arr.pushMap(Arguments.createMap().apply {
                        putString("id", u.id)
                        putDouble("seconds", u.job.options.durationSeconds)
                        putDouble("musicSeconds", u.musicSeconds)
                        putBoolean("musicDone", u.musicDone)
                        putInt("soundSteps", u.soundSteps)
                        putInt("steps", u.job.options.steps)
                        putBoolean("hasCheckpoint", hasCkpt)
                        putString("modelId", u.job.backbone)
                        putString("format", u.job.options.outputFormat)
                        putString("score", u.job.request.cot.wire)
                        putBoolean("isFix", u.job.fix != null)
                        putBoolean("newEnding", u.job.fix?.newEnding == true)
                        putString(
                            "progressText",
                            MusicBridgeCore.formatUnfinishedProgress(
                                u.musicSeconds,
                                u.musicDone,
                                u.soundSteps,
                                u.job.options.steps,
                                hasCkpt,
                            ),
                        )
                    })
                }
                promise.resolve(arr)
            } catch (_: Throwable) {
                promise.resolve(Arguments.createArray())
            }
        }
    }

    @ReactMethod
    fun resume(libraryId: String, jobId: String, heat: String, promise: Promise) {
        val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
        if (safeDir == null) {
            promise.resolve(startErrorMap(jobId, "not_found", "This song can no longer be continued."))
            return
        }
        runOnMainThread {
            val unfinished = studio.library.unfinished().firstOrNull { it.id == libraryId }
            if (unfinished == null) {
                promise.resolve(startErrorMap(jobId, "not_found", "This song can no longer be continued."))
                return@runOnMainThread
            }
            trackedJobId = null
            trackedLibraryId = libraryId
            trackedJobSucceeded = false
            currentJobId = jobId
            currentRequestedDevice = unfinished.job.options.device.wire
            currentSecrets = Triple(unfinished.job.request.style, unfinished.job.request.lyrics, unfinished.job.request.abc)
            currentStartedAt = System.currentTimeMillis()
            currentFinishedAt = null
            val refusal = LodnarbMusicHost.withAdmission(jobId, maxChecks = 1) {
                studio.resume(libraryId, HeatMode.fromWire(heat))
            }
            if (refusal != null) {
                val code = MusicBridgeCore.mapRefusalErrorCode(refusal)
                promise.resolve(startErrorMap(jobId, code, MusicBridgeCore.redactSongText(refusal, unfinished.job.request.style, unfinished.job.request.lyrics, unfinished.job.request.abc)))
                return@runOnMainThread
            }
            trackedJobId = jobId
            trackedLibraryId = libraryId
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", true)
                putString("jobId", jobId)
            })
        }
    }

    @ReactMethod
    fun deleteUnfinished(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
                if (safeDir == null) {
                    promise.resolve(false)
                    return@execute
                }
                val ok = try { studio.library.delete(libraryId) } catch (_: Throwable) { false }
                promise.resolve(ok)
            } catch (_: Throwable) {
                promise.resolve(false)
            }
        }
    }

    @ReactMethod
    fun enqueue(requestMap: ReadableMap, promise: Promise) {
        val validated = readValidatedRequest(requestMap)
        val validationError = MusicBridgeCore.validateRequest(validated)
        if (validationError != null) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("id")
                putString("errorMessage", validationError)
            })
            return
        }
        val backbone = ModelManifest.BACKBONES.firstOrNull { it.id == validated.modelId }
        if (backbone == null) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("id")
                putString("errorMessage", "Unknown model id")
            })
            return
        }
        val songRequest = try {
            SongRequest(
                style = validated.style,
                lyrics = validated.lyrics,
                cot = Cot.fromWire(validated.score),
                seed = validated.seed,
                abc = validated.abc?.takeIf { it.isNotBlank() },
                cfgScale = validated.guidance,
            )
        } catch (e: IllegalArgumentException) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("id")
                putString("errorMessage", MusicBridgeCore.redactSongText(e.message, validated.style, validated.lyrics, validated.abc))
            })
            return
        }
        val safeSeconds = if (validated.lengthMode == "auto") {
            if (validated.seconds.isFinite()) validated.seconds.coerceIn(1.0, 600.0) else 60.0
        } else {
            validated.seconds
        }
        val options = try {
            EngineOptions(
                durationSeconds = safeSeconds,
                steps = validated.steps,
                outputFormat = validated.format,
                cpuThreads = validated.cpuThreads,
                device = ComputeDevice.fromWire(validated.device),
                powerMode = NpuPowerMode.fromWire(validated.power),
                npuSessions = NpuSessions.fromWire(validated.npuSessions),
                endWithScore = validated.endWithScore,
                faults = FaultMode.fromWire(validated.faults),
                heat = HeatMode.fromWire(validated.heat),
                adherenceMode = ScoreAdherenceMode.fromWire(validated.adherenceMode),
                abcSampling = validated.abcSampling?.let(::toSamplingParams),
                semanticSampling = validated.semanticSampling?.let(::toSamplingParams),
                lmSeed = validated.lmSeed,
            )
        } catch (e: IllegalArgumentException) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("id")
                putString("errorMessage", "Invalid engine settings.")
            })
            return
        }
        val (effectiveOptions, _) = resolveLengthOptions(songRequest, options, backbone, validated.lengthMode)
        runOnMainThread {
            val err = LodnarbMusicHost.withSuppressedAdmitEvent {
                studio.enqueue(songRequest, effectiveOptions, backbone)
            }
            if (err != null) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putNull("id")
                    putString("errorMessage", MusicBridgeCore.redactSongText(err, validated.style, validated.lyrics, validated.abc))
                })
                return@runOnMainThread
            }
            val newestId = studio.library.queued().lastOrNull()?.first
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", true)
                if (newestId != null) putString("id", newestId) else putNull("id")
                putNull("errorMessage")
            })
        }
    }

    @ReactMethod
    fun enqueueFix(
        libraryId: String,
        newEnding: Boolean,
        heat: String,
        npuSessions: String,
        power: String,
        device: String,
        cpuThreads: Int,
        promise: Promise,
    ) {
        val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
        if (safeDir == null) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("id")
                putString("errorMessage", "Song not found.")
            })
            return
        }
        val song = studio.library.list().firstOrNull { it.id == libraryId }
        val base = studio.library.base(libraryId)
        if (base == null || base.tokens.isBlank()) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("id")
                putString("errorMessage", "This song's music tokens were not kept or were deleted.")
            })
            return
        }
        val score = try { NativeAbc.parse(base.request.abc.orEmpty()) } catch (_: AbcException) { null }
        if (score == null) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("id")
                putString("errorMessage", "This song has no readable score to check against.")
            })
            return
        }
        val duration = MusicBridgeCore.resolveFixDurationSeconds(
            songRealSeconds = song?.info?.seconds,
            baseDurationSeconds = base.durationSeconds,
            fallbackCapSeconds = SongPreflight.lengthCapForScore(score.nominalSeconds).toDouble(),
        )
        val opt = try {
            EngineOptions(
                durationSeconds = duration,
                steps = song?.info?.steps?.takeIf { it > 0 } ?: 32,
                outputFormat = song?.let { audioFormat(it.audio) } ?: "mp3",
                cpuThreads = cpuThreads,
                device = ComputeDevice.fromWire(device),
                powerMode = NpuPowerMode.fromWire(power),
                npuSessions = NpuSessions.fromWire(npuSessions),
                endWithScore = true,
                heat = HeatMode.fromWire(heat),
            )
        } catch (_: IllegalArgumentException) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("id")
                putString("errorMessage", "Invalid engine settings for fix.")
            })
            return
        }
        val plan = EndingPlan.of(base.request, opt)
        if (newEnding && (plan == null || plan.outroStartFrame == 0)) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("id")
                putString("errorMessage", "This song's score has no instrumental outro to play again.")
            })
            return
        }
        val model = ModelManifest.BACKBONES.firstOrNull { it.fileName == song?.info?.backbone }
            ?: ModelManifest.BACKBONES.first()
        runOnMainThread {
            val fix = SongFix(base.tokens, newEnding, (System.currentTimeMillis() / 1000 % 100_000).toInt())
            val err = LodnarbMusicHost.withSuppressedAdmitEvent {
                studio.enqueue(base.request, opt, model, fix = fix, versionOf = libraryId)
            }
            if (err != null) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putNull("id")
                    putString("errorMessage", MusicBridgeCore.redactSongText(err, base.request.style, base.request.lyrics, base.request.abc))
                })
                return@runOnMainThread
            }
            val newestId = studio.library.queued().lastOrNull()?.first
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", true)
                if (newestId != null) putString("id", newestId) else putNull("id")
                putNull("errorMessage")
            })
        }
    }

    private fun performRemoveQueued(libraryId: String): Pair<Boolean, String?> {
        val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
            ?: return false to "not_queued"
        val wasQueued = studio.library.queued().any { it.first == libraryId }
        val runningThisSong =
            currentJobId == libraryId ||
                (trackedJobId == libraryId && !trackedJobSucceeded) ||
                (studio.generationRunning && java.io.File(safeDir, "job.json").isFile)
        if (!wasQueued) {
            val outcome = MusicLibraryCleanup.evaluateRemoveQueued(
                wasQueued = false,
                stillQueued = false,
                runningThisSong = runningThisSong,
            )
            return false to outcome.wire
        }
        studio.removeQueued(libraryId)
        val stillQueued = studio.library.queued().any { it.first == libraryId }
        val outcome = MusicLibraryCleanup.evaluateRemoveQueued(
            wasQueued = true,
            stillQueued = stillQueued,
            runningThisSong = runningThisSong,
        )
        return (outcome == MusicLibraryCleanup.RemoveQueuedOutcome.REMOVED) to outcome.wire
    }

    @ReactMethod
    fun removeQueued(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val (ok, _) = performRemoveQueued(libraryId)
                promise.resolve(ok)
            } catch (_: Throwable) {
                promise.resolve(false)
            }
        }
    }

    @ReactMethod
    fun removeQueuedDetailed(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val (ok, reason) = performRemoveQueued(libraryId)
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", ok)
                    if (reason != null) putString("reason", reason) else putNull("reason")
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putString("reason", "failed")
                })
            }
        }
    }

    @ReactMethod
    fun holdQueue(hold: Boolean, promise: Promise) {
        runOnMainThread {
            studio.holdQueue(hold)
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun checkQueue(nowId: String?, promise: Promise) {
        runOnMainThread {
            val cleanNow = nowId?.takeIf { it.isNotBlank() }
            val queueBefore = studio.library.queued()
            val candidateIdSelected = MusicBridgeCore.selectQueueCandidate(cleanNow, queueBefore.map { it.first })
            val candidate = candidateIdSelected?.let { id -> queueBefore.firstOrNull { it.first == id } }
            if (candidate == null) {
                LodnarbMusicHost.closeAdmission()
                val noteOverride = if (cleanNow != null) "That queued song is no longer in the queue." else null
                promise.resolve(buildCheckQueueResult(started = false, jobId = null, noteOverride = noteOverride))
                return@runOnMainThread
            }
            val candidateId = candidate.first
            val candidateJob = candidate.second
            val prevJobId = currentJobId
            val prevDevice = currentRequestedDevice
            val prevSecrets = currentSecrets
            val prevStartedAt = currentStartedAt
            val prevFinishedAt = currentFinishedAt
            val prevTrackedJobId = trackedJobId
            val prevTrackedLibraryId = trackedLibraryId
            val prevTrackedJobSucceeded = trackedJobSucceeded

            currentJobId = candidateId
            currentRequestedDevice = candidateJob.options.device.wire
            currentSecrets = Triple(candidateJob.request.style, candidateJob.request.lyrics, candidateJob.request.abc)
            currentStartedAt = System.currentTimeMillis()
            currentFinishedAt = null
            trackedJobId = candidateId
            trackedLibraryId = candidateId
            trackedJobSucceeded = false

            val started = try {
                LodnarbMusicHost.withAdmission(candidateId, maxChecks = 2) {
                    studio.checkQueue(cleanNow)
                }
                studio.generationRunning && studio.library.queued().none { it.first == candidateId }
            } catch (_: Throwable) {
                false
            }
            if (!started) {
                LodnarbMusicHost.closeAdmission()
                currentJobId = prevJobId
                currentRequestedDevice = prevDevice
                currentSecrets = prevSecrets
                currentStartedAt = prevStartedAt
                currentFinishedAt = prevFinishedAt
                trackedJobId = prevTrackedJobId
                trackedLibraryId = prevTrackedLibraryId
                trackedJobSucceeded = prevTrackedJobSucceeded
            }
            promise.resolve(buildCheckQueueResult(started = started, jobId = if (started) candidateId else null))
        }
    }

    private fun audioFormat(audio: File): String {
        val head = try {
            audio.inputStream().use { input -> ByteArray(MusicBridgeCore.AUDIO_HEAD_BYTES).let { it.copyOf(input.read(it).coerceAtLeast(0)) } }
        } catch (_: java.io.IOException) {
            ByteArray(0)
        }
        return MusicBridgeCore.audioFormat(audio.extension, head)
    }

    private fun buildCheckQueueResult(started: Boolean, jobId: String?, noteOverride: String? = null): WritableMap = Arguments.createMap().apply {
        putBoolean("started", started)
        if (jobId != null) putString("jobId", jobId) else putNull("jobId")
        putBoolean("held", studio.queueHeld)
        val note = noteOverride ?: studio.queueNote
        if (note != null) putString("note", note) else putNull("note")
        val wait = studio.queueHostWait
        if (wait != null) putString("hostWait", wait) else putNull("hostWait")
    }

    @ReactMethod
    fun getQueueState(promise: Promise) {
        worker.execute {
            try {
                val arr = Arguments.createArray()
                for ((id, job) in studio.library.queued()) {
                    arr.pushMap(Arguments.createMap().apply {
                        putString("id", id)
                        putDouble("seconds", job.options.durationSeconds)
                        putString("modelId", job.backbone)
                        putString("format", job.options.outputFormat)
                        putString("score", job.request.cot.wire)
                        putDouble("seed", job.request.seed.toDouble())
                        putInt("steps", job.options.steps)
                        val g = job.request.cfgScale
                        if (g != null) putDouble("guidance", g) else putNull("guidance")
                        putInt("styleBytes", job.request.style.toByteArray(Charsets.UTF_8).size)
                        putInt("lyricsBytes", job.request.lyrics.toByteArray(Charsets.UTF_8).size)
                        putInt("abcBytes", job.request.abc?.toByteArray(Charsets.UTF_8)?.size ?: 0)
                        putBoolean("isFix", job.fix != null)
                        putBoolean("newEnding", job.fix?.newEnding == true)
                        putString("lengthMode", if (job.options.automaticLength) "auto" else "fixed")
                        val ver = job.versionOf
                        if (ver != null) putString("versionOf", ver) else putNull("versionOf")
                    })
                }
                val (status, battery) = studio.heatNow()
                promise.resolve(Arguments.createMap().apply {
                    putArray("items", arr)
                    putBoolean("held", studio.queueHeld)
                    val wait = studio.queueHostWait
                    if (wait != null) putString("hostWait", wait) else putNull("hostWait")
                    val note = studio.queueNote
                    if (note != null) putString("note", note) else putNull("note")
                    putInt("thermalStatus", status)
                    if (!battery.isNaN()) putDouble("batteryC", battery) else putNull("batteryC")
                    putBoolean("cool", CoolDown.cool(status, battery))
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply {
                    putArray("items", Arguments.createArray())
                    putBoolean("held", studio.queueHeld)
                    putNull("hostWait")
                    putNull("note")
                    putInt("thermalStatus", 0)
                    putNull("batteryC")
                    putBoolean("cool", true)
                })
            }
        }
    }

    @ReactMethod
    fun result(jobId: String, promise: Promise) {
        val snap = studio.snapshot()
        val gen = snap.generation
        val res = gen?.result
        if (res == null || !res.ok || currentJobId != jobId) {
            promise.resolve(null)
            return
        }
        if (gen.transcription) {
            val scoreFile = res.score?.takeIf { it.isFile }
            if (scoreFile == null) {
                promise.resolve(null)
                return
            }
            val scoreText = runCatching { scoreFile.readText(Charsets.UTF_8) }.getOrNull()
            promise.resolve(Arguments.createMap().apply {
                putString("jobId", jobId)
                putNull("libraryId")
                putString("filePath", scoreFile.absolutePath)
                putString("format", "mp3")
                putDouble("durationSeconds", res.seconds)
                putDouble("sizeBytes", scoreFile.length().toDouble())
                putString("deviceUsed", "cpu")
                putBoolean("truncated", false)
                putDouble("restedSeconds", 0.0)
                putDouble("fadedSeconds", 0.0)
                putBoolean("scoreGenerated", false)
                putString("timingSummary", MusicBridgeCore.redactSongText(res.timingSummary))
                if (scoreText != null) putString("transcriptionScore", scoreText) else putNull("transcriptionScore")
                putArray("faults", Arguments.createArray())
            })
            return
        }
        if (res.audio == null) {
            promise.resolve(null)
            return
        }
        val audio = res.audio!!
        val libraryId = try {
            val parent = audio.parentFile?.canonicalFile
            if (parent != null && parent.parentFile == studio.outputs.canonicalFile) parent.name else null
        } catch (_: Throwable) {
            null
        }
        if (trackedJobId == jobId) {
            trackedLibraryId = libraryId
        }
        val deviceUsed = MusicBridgeCore.mapDeviceUsed(res.device) ?: "cpu"
        val format = audioFormat(audio)
        promise.resolve(Arguments.createMap().apply {
            putString("jobId", jobId)
            if (libraryId != null) putString("libraryId", libraryId) else putNull("libraryId")
            putString("filePath", audio.absolutePath)
            putString("format", format)
            putDouble("durationSeconds", res.seconds)
            putDouble("sizeBytes", audio.length().toDouble())
            putString("deviceUsed", deviceUsed)
            putBoolean("truncated", res.truncated)
            putDouble("restedSeconds", res.restedSeconds)
            putDouble("fadedSeconds", res.fadedSeconds)
            putBoolean("scoreGenerated", res.scoreGenerated)
            val endedBy = res.endedBy
            if (endedBy != null) putString("endedBy", endedBy) else putNull("endedBy")
            if (res.limitSeconds > 0) putInt("limitSeconds", res.limitSeconds) else putNull("limitSeconds")
            val secrets = currentSecrets
            putString("timingSummary", MusicBridgeCore.redactSongText(res.timingSummary, secrets?.first, secrets?.second, secrets?.third))
            putArray("faults", Arguments.createArray().apply {
                res.faults.forEach { fault ->
                    pushMap(Arguments.createMap().apply {
                        putString("kind", fault.kind)
                        putDouble("seconds", fault.seconds)
                    })
                }
            })
        })
    }

    @ReactMethod
    fun measureScoreDuration(abc: String, promise: Promise) {
        val res = ScoreDuration.resolveFromAbc(abc)
        val normNote = if (abc.isNotBlank()) {
            val norm = AbcInputNormalizer.normalize(abc)
            if (norm.wasModified) norm.describe() else null
        } else {
            null
        }
        promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", res.ok)
            if (res.nominalSeconds != null) putDouble("nominalSeconds", res.nominalSeconds!!) else putNull("nominalSeconds")
            if (res.suggestedCapSeconds != null) putInt("suggestedCapSeconds", res.suggestedCapSeconds!!) else putNull("suggestedCapSeconds")
            if (res.measureCount != null) putInt("measureCount", res.measureCount!!) else putNull("measureCount")
            if (res.bpm != null) putInt("bpm", res.bpm!!) else putNull("bpm")
            putBoolean("clampedToLimit", res.clampedToLimit)
            if (res.scoreSha256 != null) putString("scoreSha256", res.scoreSha256) else putNull("scoreSha256")
            if (normNote != null) putString("normalizedNote", normNote) else putNull("normalizedNote")
            val err = res.errorMessage?.let { MusicBridgeCore.redactSongText(it, abc = abc) }
            if (err != null) putString("errorMessage", err) else putNull("errorMessage")
            putString("infoMessage", MusicBridgeCore.redactSongText(res.infoMessage, abc = abc))
        })
    }

    @ReactMethod
    fun estimateMemory(requestMap: ReadableMap, promise: Promise) {
        val validated = readValidatedRequest(requestMap)
        val backbone = ModelManifest.BACKBONES.firstOrNull { it.id == validated.modelId }
        if (backbone == null) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putString("errorMessage", "Unknown model id")
            })
            return
        }
        val pf = SongPreflight.check(
            style = validated.style,
            lyrics = validated.lyrics,
            cot = Cot.fromWire(validated.score),
            seed = validated.seed,
            abc = validated.abc?.takeIf { it.isNotBlank() },
            cfgScale = validated.guidance,
        )
        val req = pf.request
        if (req == null) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putString("errorMessage", "Check the song first: it is not valid yet.")
            })
            return
        }
        val safeSeconds = if (validated.lengthMode == "auto") {
            if (validated.seconds.isFinite()) validated.seconds.coerceIn(1.0, 600.0) else 60.0
        } else {
            validated.seconds
        }
        val opt = try {
            EngineOptions(
                durationSeconds = safeSeconds,
                steps = validated.steps,
                outputFormat = validated.format,
                cpuThreads = validated.cpuThreads,
                device = ComputeDevice.fromWire(validated.device),
                powerMode = NpuPowerMode.fromWire(validated.power),
                npuSessions = NpuSessions.fromWire(validated.npuSessions),
                endWithScore = validated.endWithScore,
                faults = FaultMode.fromWire(validated.faults),
                heat = HeatMode.fromWire(validated.heat),
                adherenceMode = ScoreAdherenceMode.fromWire(validated.adherenceMode),
                abcSampling = validated.abcSampling?.let(::toSamplingParams),
                semanticSampling = validated.semanticSampling?.let(::toSamplingParams),
                lmSeed = validated.lmSeed,
            )
        } catch (e: IllegalArgumentException) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putString("errorMessage", MusicBridgeCore.redactSongText(e.message, validated.style, validated.lyrics, validated.abc))
            })
            return
        }
        val (effectiveOpt, _) = resolveLengthOptions(req, opt, backbone, validated.lengthMode)
        val maxSeq = EngineRequest.maxSeq(req, effectiveOpt)
        val plan = NpuMemoryCheck.plan(req, effectiveOpt, backbone.sizeBytes)
        val longest = if (plan.fits) effectiveOpt.durationSeconds.toInt() else NpuMemoryCheck.longestFittingSeconds(req, effectiveOpt, backbone.sizeBytes)
        val two = plan.two
        promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", true)
            putInt("maxSeq", maxSeq)
            putInt("sessions", plan.sessions)
            putInt("splitLayer", plan.splitLayer)
            putBoolean("fits", plan.fits)
            putInt("lmMb", plan.one.lmMb)
            if (two != null) putInt("firstSessionMb", two.firstMb) else putNull("firstSessionMb")
            if (two != null) putInt("secondSessionMb", two.secondMb) else putNull("secondSessionMb")
            putInt("kvMb", two?.kvMb ?: plan.one.kvMb)
            putInt("kvSets", two?.kvSets ?: plan.one.kvSets)
            putInt("marginMb", two?.marginMb ?: plan.one.marginMb)
            putInt("windowMb", two?.windowMb ?: plan.one.windowMb)
            if (two == null) putInt("headroomMb", plan.one.headroomMb) else putNull("headroomMb")
            putInt("longestFittingSeconds", longest)
            putString("description", MusicBridgeCore.redactSongText(plan.describe(), validated.style, validated.lyrics, validated.abc))
            putNull("errorMessage")
        })
    }

    @ReactMethod
    fun estimateAutoLength(requestMap: ReadableMap, promise: Promise) {
        val validated = readValidatedRequest(requestMap)
        val backbone = ModelManifest.BACKBONES.firstOrNull { it.id == validated.modelId }
        if (backbone == null) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putString("errorMessage", "Unknown model id")
            })
            return
        }
        val req = try {
            SongRequest(
                style = validated.style,
                lyrics = validated.lyrics,
                cot = Cot.fromWire(validated.score),
                seed = validated.seed,
                abc = validated.abc?.takeIf { it.isNotBlank() },
                cfgScale = validated.guidance,
            )
        } catch (e: IllegalArgumentException) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putString("errorMessage", MusicBridgeCore.redactSongText(e.message, validated.style, validated.lyrics, validated.abc))
            })
            return
        }
        val safeSeconds = if (validated.seconds.isFinite()) validated.seconds.coerceIn(1.0, 600.0) else 60.0
        val opt = try {
            EngineOptions(
                durationSeconds = safeSeconds,
                steps = validated.steps,
                outputFormat = validated.format,
                cpuThreads = validated.cpuThreads,
                device = ComputeDevice.fromWire(validated.device),
                powerMode = NpuPowerMode.fromWire(validated.power),
                npuSessions = NpuSessions.fromWire(validated.npuSessions),
                endWithScore = validated.endWithScore,
                faults = FaultMode.fromWire(validated.faults),
                heat = HeatMode.fromWire(validated.heat),
                adherenceMode = ScoreAdherenceMode.fromWire(validated.adherenceMode),
                abcSampling = validated.abcSampling?.let(::toSamplingParams),
                semanticSampling = validated.semanticSampling?.let(::toSamplingParams),
                lmSeed = validated.lmSeed,
            )
        } catch (e: IllegalArgumentException) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putString("errorMessage", MusicBridgeCore.redactSongText(e.message, validated.style, validated.lyrics, validated.abc))
            })
            return
        }
        val modelBytes = try {
            studio.installer.file(backbone)?.length()?.takeIf { it > 0L } ?: backbone.sizeBytes
        } catch (_: Throwable) {
            backbone.sizeBytes
        }
        val est = AutomaticLength.estimate(req, opt, modelBytes)
        promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", true)
            putInt("likelySeconds", est.likelySeconds)
            putInt("capSeconds", est.capSeconds)
            putBoolean("fromScore", est.fromScore)
            putBoolean("limitedByMemory", est.limitedByMemory)
            putString("reason", MusicBridgeCore.redactSongText(est.reason, validated.style, validated.lyrics, validated.abc))
            putBoolean("fits", est.fits)
            putNull("errorMessage")
        })
    }

    @ReactMethod
    fun preflightCheck(requestMap: ReadableMap, promise: Promise) {
        val validated = readValidatedRequest(requestMap)
        val abc = validated.abc?.takeIf { it.isNotBlank() }
        val pf = SongPreflight.check(
            style = validated.style,
            lyrics = validated.lyrics,
            cot = Cot.fromWire(validated.score),
            seed = validated.seed,
            abc = abc,
            cfgScale = validated.guidance,
        )
        val abcInLyrics = AbcInLyricsCheck.inspect(validated.lyrics, abc)
        val findingsArr = Arguments.createArray()
        for (f in pf.findings) {
            findingsArr.pushMap(Arguments.createMap().apply {
                putString("severity", f.severity.name)
                putString("code", f.code)
                putString("message", MusicBridgeCore.redactSongText(f.message, validated.style, validated.lyrics, abc))
            })
        }
        val dur = pf.score?.let { ScoreDuration.resolveFromAbc(abc) }
        promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", pf.ok)
            putArray("findings", findingsArr)
            putBoolean("abcInLyrics", abcInLyrics.looksLikeAbc)
            if (dur?.nominalSeconds != null) putDouble("scoreNominalSeconds", dur.nominalSeconds!!) else putNull("scoreNominalSeconds")
            if (dur?.suggestedCapSeconds != null) putInt("scoreSuggestedCapSeconds", dur.suggestedCapSeconds!!) else putNull("scoreSuggestedCapSeconds")
        })
    }

    @ReactMethod
    fun modelsList(promise: Promise) {
        worker.execute {
            try {
                promise.resolve(buildModelsArray())
            } catch (e: Throwable) {
                promise.reject("MUSIC_MODELS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    fun modelsFreeBytes(promise: Promise) {
        worker.execute {
            try {
                promise.resolve(studio.installer.freeBytes().toDouble())
            } catch (_: Throwable) {
                promise.resolve(null)
            }
        }
    }

    @ReactMethod
    fun modelDownload(modelId: String, resume: Boolean, promise: Promise) {
        val asset = findMusicAsset(modelId)
        if (asset == null) {
            promise.resolve(modelActionError("unknown_model", "Unknown model id"))
            return
        }
        if (studio.transferRunning) {
            promise.resolve(modelActionError("busy", "Another transfer is running"))
            return
        }
        studio.download(asset)
        promise.resolve(modelActionOk(asset.id))
    }

    @ReactMethod
    fun modelImport(uriString: String, expectedModelId: String?, promise: Promise) {
        if (studio.transferRunning) {
            promise.resolve(modelActionError("busy", "Another transfer is running"))
            return
        }
        try {
            studio.import(Uri.parse(uriString))
            promise.resolve(modelActionOk(expectedModelId))
        } catch (e: Throwable) {
            promise.resolve(modelActionError("engine_failed", e.message ?: "Import failed"))
        }
    }

    @ReactMethod
    fun modelVerify(modelId: String, promise: Promise) {
        val asset = findMusicAsset(modelId)
        if (asset == null) {
            promise.resolve(modelActionError("unknown_model", "Unknown model id"))
            return
        }
        if (studio.transferRunning) {
            promise.resolve(modelActionError("busy", "Another transfer is running"))
            return
        }
        studio.verify(asset)
        promise.resolve(modelActionOk(asset.id))
    }

    @ReactMethod
    fun modelCancelTransfer(promise: Promise) {
        studio.cancelTransfer()
        promise.resolve(null)
    }

    @ReactMethod
    fun modelDelete(modelId: String, promise: Promise) {
        val asset = findMusicAsset(modelId)
        if (asset == null) {
            promise.resolve(modelActionError("unknown_model", "Unknown model id"))
            return
        }
        if (studio.transferRunning || studio.generationRunning) {
            promise.resolve(modelActionError("busy", "A song or model transfer is running"))
            return
        }
        studio.delete(asset)
        promise.resolve(modelActionOk(asset.id))
    }

    @ReactMethod
    fun getSongDetails(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
                if (safeDir == null) {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("ok", false)
                        putString("text", "")
                        putArray("items", Arguments.createArray())
                        putBoolean("hasScore", false)
                        putBoolean("hasLyrics", false)
                        putBoolean("textsMissing", true)
                        putString("errorMessage", "Song not found.")
                    })
                    return@execute
                }
                val song = studio.library.list().firstOrNull { it.id == libraryId }
                if (song == null) {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("ok", false)
                        putString("text", "")
                        putArray("items", Arguments.createArray())
                        putBoolean("hasScore", false)
                        putBoolean("hasLyrics", false)
                        putBoolean("textsMissing", true)
                        putString("errorMessage", "Song not found.")
                    })
                    return@execute
                }
                val base = studio.library.base(libraryId)
                val details = SongDetails.of(song.id, song.info, base, song.audio.extension)
                val items = Arguments.createArray()
                for ((label, value) in details) {
                    items.pushMap(Arguments.createMap().apply {
                        putString("label", label)
                        putString("value", value)
                    })
                }
                val hasScore = song.score?.isFile == true || !base?.request?.abc.isNullOrBlank()
                val hasLyrics = !base?.request?.lyrics.isNullOrBlank()
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", true)
                    putString("text", SongDetails.text(details))
                    putArray("items", items)
                    putBoolean("hasScore", hasScore)
                    putBoolean("hasLyrics", hasLyrics)
                    putBoolean("textsMissing", base == null)
                    putNull("errorMessage")
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putString("text", "")
                    putArray("items", Arguments.createArray())
                    putBoolean("hasScore", false)
                    putBoolean("hasLyrics", false)
                    putBoolean("textsMissing", true)
                    putString("errorMessage", "Could not read song details.")
                })
            }
        }
    }

    @ReactMethod
    fun getSongScore(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
                if (safeDir == null) {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("ok", false)
                        putNull("abc")
                        putNull("inputAbc")
                        putNull("scoreGenerated")
                        putBoolean("textsMissing", true)
                        putString("errorMessage", "Song not found.")
                    })
                    return@execute
                }
                val song = studio.library.list().firstOrNull { it.id == libraryId }
                val base = studio.library.base(libraryId)
                val scoreFileAbc = song?.score?.takeIf { it.isFile }?.let {
                    runCatching { it.readText(Charsets.UTF_8) }.getOrNull()
                }
                val inputAbc = base?.request?.abc?.takeIf { it.isNotBlank() }
                val abc = scoreFileAbc?.takeIf { it.isNotBlank() } ?: inputAbc
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", true)
                    if (abc != null) putString("abc", abc) else putNull("abc")
                    if (inputAbc != null) putString("inputAbc", inputAbc) else putNull("inputAbc")
                    putBoolean("hasOutputScore", !scoreFileAbc.isNullOrBlank())
                    if (song?.info?.scoreGenerated != null) putBoolean("scoreGenerated", song.info!!.scoreGenerated!!) else putNull("scoreGenerated")
                    putBoolean("textsMissing", abc == null && base == null)
                    putNull("errorMessage")
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putNull("abc")
                    putNull("inputAbc")
                    putNull("scoreGenerated")
                    putBoolean("textsMissing", true)
                    putString("errorMessage", "Could not read song score.")
                })
            }
        }
    }

    @ReactMethod
    fun stripChords(abc: String, promise: Promise) {
        try {
            val norm = AbcInputNormalizer.normalize(abc)
            val stripped = NativeAbc.stripChords(norm.normalized)
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", true)
                putString("abc", stripped)
                putNull("errorMessage")
            })
        } catch (e: AbcException) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putNull("abc")
                putString("errorMessage", MusicBridgeCore.redactSongText(e.message, abc = abc))
            })
        }
    }

    @ReactMethod
    fun renderMelodyMidi(abc: String, promise: Promise) {
        worker.execute {
            try {
                val score = NativeAbc.parse(AbcInputNormalizer.normalize(abc).normalized)
                if (score.voices.values.all { it.notes.isEmpty() && it.chords.isEmpty() }) {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("ok", false)
                        putNull("filePath")
                        putString("errorMessage", "The score has no notes.")
                    })
                    return@execute
                }
                val hash = MessageDigest.getInstance("SHA-256")
                    .digest(abc.toByteArray(Charsets.UTF_8))
                    .take(8)
                    .joinToString("") { "%02x".format(it) }
                val cache = reactApplicationContext.cacheDir
                val file = File(cache, "melody-$hash.mid")
                cache.listFiles { f -> f.name.startsWith("melody-") && f != file }?.forEach { it.delete() }
                if (!file.isFile) {
                    file.writeBytes(MidiFile.of(score))
                }
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", true)
                    putString("filePath", file.absolutePath)
                    putNull("errorMessage")
                })
            } catch (e: AbcException) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putNull("filePath")
                    putString("errorMessage", MusicBridgeCore.redactSongText(e.message, abc = abc))
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putNull("filePath")
                    putString("errorMessage", "Could not build melody preview.")
                })
            }
        }
    }

    @ReactMethod
    fun compareScores(inputAbc: String, outputAbc: String, promise: Promise) {
        try {
            val report = ScoreComparison.compare(inputAbc, outputAbc)
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", true)
                putBoolean("match", report.match)
                putString("summary", MusicBridgeCore.redactSongText(report.formatSummary(), abc = outputAbc))
                putNull("errorMessage")
            })
        } catch (e: Throwable) {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("ok", false)
                putBoolean("match", false)
                putString("summary", "")
                putString("errorMessage", "Could not compare scores.")
            })
        }
    }

    @ReactMethod
    fun getSongTags(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
                if (safeDir == null) {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("ok", false)
                        putNull("tags")
                        putString("errorMessage", "Song not found.")
                    })
                    return@execute
                }
                val song = studio.library.list().firstOrNull { it.id == libraryId }
                if (song == null) {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("ok", false)
                        putNull("tags")
                        putString("errorMessage", "Song not found.")
                    })
                    return@execute
                }
                val tags = song.info?.songTags() ?: SongTags(studio.library.title(song))
                val customArr = Arguments.createArray()
                for ((k, v) in tags.custom) {
                    customArr.pushMap(Arguments.createMap().apply {
                        putString("key", k)
                        putString("value", v)
                    })
                }
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", true)
                    putMap("tags", Arguments.createMap().apply {
                        putString("title", tags.title)
                        putString("artist", tags.artist)
                        putString("album", tags.album)
                        putString("albumArtist", tags.albumArtist)
                        putString("track", tags.track)
                        putString("disc", tags.disc)
                        putString("year", tags.year)
                        putString("genre", tags.genre)
                        putString("composer", tags.composer)
                        putString("comment", tags.comment)
                        putArray("custom", customArr)
                    })
                    putNull("errorMessage")
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putNull("tags")
                    putString("errorMessage", "Could not read song tags.")
                })
            }
        }
    }

    @ReactMethod
    fun retagSong(libraryId: String, tagsMap: ReadableMap, promise: Promise) {
        worker.execute {
            try {
                val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
                if (safeDir == null) {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("ok", false)
                        putNull("title")
                        putString("errorMessage", "Song not found.")
                    })
                    return@execute
                }
                val title = (tagsMap.getString("title") ?: "").trim()
                val customPairs = mutableListOf<Pair<String, String>>()
                if (tagsMap.hasKey("custom") && !tagsMap.isNull("custom")) {
                    val arr = tagsMap.getArray("custom")
                    if (arr != null) {
                        for (i in 0 until arr.size()) {
                            val row = arr.getMap(i) ?: continue
                            val k = (row.getString("key") ?: "").trim()
                            val v = row.getString("value") ?: ""
                            if (k.isEmpty() && v.trim().isNotEmpty()) {
                                promise.resolve(Arguments.createMap().apply {
                                    putBoolean("ok", false)
                                    putNull("title")
                                    putString("errorMessage", "A custom field with a value needs a name.")
                                })
                                return@execute
                            }
                            if (k.isNotEmpty()) customPairs += k to v
                        }
                    }
                }
                val validationErr = MusicBridgeCore.validateTags(title, customPairs.map { it.first })
                if (validationErr != null || customPairs.any { !SongTags.validKey(it.first) }) {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("ok", false)
                        putNull("title")
                        putString("errorMessage", validationErr ?: "Invalid field name.")
                    })
                    return@execute
                }
                val tags = SongTags(
                    title = title,
                    artist = (tagsMap.getString("artist") ?: "").trim(),
                    album = (tagsMap.getString("album") ?: "").trim(),
                    albumArtist = (tagsMap.getString("albumArtist") ?: "").trim(),
                    track = (tagsMap.getString("track") ?: "").trim(),
                    disc = (tagsMap.getString("disc") ?: "").trim(),
                    year = (tagsMap.getString("year") ?: "").trim(),
                    genre = (tagsMap.getString("genre") ?: "").trim(),
                    composer = (tagsMap.getString("composer") ?: "").trim(),
                    comment = (tagsMap.getString("comment") ?: "").trim(),
                    custom = customPairs.toMap(),
                )
                // LodnarbMusicHost.inputsInAudioFile is false, so retag writes ONLY the tags the user set.
                studio.library.retag(libraryId, tags)
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", true)
                    putString("title", tags.title)
                    putNull("errorMessage")
                })
            } catch (_: Throwable) {
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("ok", false)
                    putNull("title")
                    putString("errorMessage", "Could not save tags.")
                })
            }
        }
    }

    @ReactMethod
    fun deleteSong(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
                if (safeDir == null) {
                    promise.resolve(false)
                    return@execute
                }
                val deletedByLib = try { studio.library.delete(libraryId) } catch (_: Throwable) { false }
                val deletedByDir = MusicLibraryCleanup.removeJobAndCheckpoints(safeDir)
                promise.resolve(deletedByLib || deletedByDir)
            } catch (_: Throwable) {
                promise.resolve(false)
            }
        }
    }

    @ReactMethod
    fun scrubSongTexts(libraryId: String, promise: Promise) {
        worker.execute {
            try {
                val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, libraryId)
                if (safeDir == null) {
                    promise.resolve(false)
                    return@execute
                }
                // Wait briefly and re-check in case YuE2's async embedRecipe thread writes tags after completion.
                val res = MusicLibraryCleanup.scrubSongTexts(safeDir, recheckDelayMs = 600L)
                promise.resolve(res.scrubbed && !res.failed)
            } catch (_: Throwable) {
                promise.resolve(false)
            }
        }
    }

    @ReactMethod
    fun scrubAllSongTexts(promise: Promise) {
        worker.execute {
            try {
                if (studio.generationRunning) {
                    // Never touch output folders while YuE2 is actively generating a song.
                    promise.resolve(0)
                    return@execute
                }
                val res = MusicLibraryCleanup.scrubAllSongTexts(studio.outputs)
                promise.resolve(res.scrubbedFolders)
            } catch (_: Throwable) {
                promise.resolve(0)
            }
        }
    }

    @ReactMethod
    fun snapshotOutputDirs(promise: Promise) {
        worker.execute {
            try {
                val files = studio.outputs.listFiles()
                if (files == null) {
                    promise.resolve(null)
                    return@execute
                }
                val arr = Arguments.createArray()
                for (f in files) {
                    if (f.isDirectory) arr.pushString(f.name)
                }
                promise.resolve(arr)
            } catch (_: Throwable) {
                promise.resolve(null)
            }
        }
    }

    @ReactMethod
    fun markJobFinished(jobId: String, promise: Promise) {
        if (trackedJobId == jobId) {
            trackedJobSucceeded = true
            trackedLibraryId = null
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun cleanupCancelledJob(
        jobId: String?,
        @Suppress("UNUSED_PARAMETER") beforeDirs: com.facebook.react.bridge.ReadableArray?,
        savedAudioPaths: com.facebook.react.bridge.ReadableArray?,
        promise: Promise,
    ) {
        worker.execute {
            try {
                val reqId = jobId ?: ""
                val savedPaths = mutableSetOf<String>()
                if (savedAudioPaths != null) {
                    for (i in 0 until savedAudioPaths.size()) {
                        savedAudioPaths.getString(i)?.let { savedPaths.add(it) }
                    }
                }
                val targets = MusicLibraryCleanup.selectCleanupTargets(
                    outputsDir = studio.outputs,
                    requestedJobId = reqId,
                    trackedJobId = trackedJobId,
                    trackedLibraryId = trackedLibraryId,
                    trackedJobSucceeded = trackedJobSucceeded,
                    savedAudioPaths = savedPaths,
                )
                var removed = false
                for (id in targets) {
                    val safeDir = MusicLibraryCleanup.resolveSafeSongDir(studio.outputs, id) ?: continue
                    val byLib = try { studio.library.delete(id) } catch (_: Throwable) { false }
                    val byDir = MusicLibraryCleanup.removeJobAndCheckpoints(safeDir)
                    if (byLib || byDir) removed = true
                }
                if (reqId.isNotBlank() && trackedJobId == reqId && !trackedJobSucceeded) {
                    trackedJobId = null
                    trackedLibraryId = null
                }
                promise.resolve(removed)
            } catch (_: Throwable) {
                promise.resolve(false)
            }
        }
    }

    override fun invalidate() {
        synchronized(this) {
            LodnarbMusicHost.onAdmitAsked = null
            if (listenerCount > 0) {
                studio.unlisten(studioListener)
                listenerCount = 0
            }
        }
        worker.shutdown()
        super.invalidate()
    }

    private fun findMusicAsset(id: String): ModelAsset? =
        (ModelManifest.BACKBONES + ModelManifest.VAE_F32 + ModelManifest.TRANSCRIBER).firstOrNull { it.id == id }

    private fun buildStateMap(jobId: String?, admitRequested: Boolean = false): WritableMap {
        val snap = studio.snapshot()
        val gen = snap.generation
        val res = gen?.result
        val deviceUsed = MusicBridgeCore.mapDeviceUsed(res?.device)
        val secrets = currentSecrets

        val status = if (!snap.running && res == null) {
            "idle"
        } else {
            MusicBridgeCore.mapJobStatus(
                running = snap.running,
                ok = res?.ok == true,
                stage = res?.stage,
                paused = gen?.paused == true,
                requestedDevice = currentRequestedDevice,
                actualDevice = deviceUsed,
            )
        }

        if (!snap.running && res != null && currentFinishedAt == null) {
            currentFinishedAt = System.currentTimeMillis()
        }
        if (status == "completed" && jobId != null && trackedJobId == jobId) {
            trackedJobSucceeded = true
        }

        val errCode = if (status == "failed" && res != null) {
            MusicBridgeCore.mapResultErrorCode(res.ok, res.stage, currentRequestedDevice, deviceUsed) ?: "engine_failed"
        } else if (status == "cancelled") {
            "cancelled"
        } else {
            null
        }

        return Arguments.createMap().apply {
            putString("status", status)
            putBoolean("admitRequested", admitRequested)
            putBoolean("paused", gen?.paused == true)
            putBoolean("pausable", gen?.pausable == true)
            if (jobId != null) putString("jobId", jobId) else putNull("jobId")
            if (gen != null) {
                putMap("progress", Arguments.createMap().apply {
                    putString("stage", MusicBridgeCore.mapStage(gen.stage))
                    if (gen.fraction != null) {
                        putDouble("done", gen.fraction!! * 100.0)
                        putDouble("total", 100.0)
                    } else {
                        putNull("done")
                        putNull("total")
                    }
                    putDouble("elapsedMs", (System.currentTimeMillis() - (currentStartedAt ?: System.currentTimeMillis())).toDouble().coerceAtLeast(0.0))
                })
            } else {
                putNull("progress")
            }
            if (deviceUsed != null) putString("deviceUsed", deviceUsed) else putNull("deviceUsed")
            val heat = gen?.heat?.takeIf { it.isNotBlank() }
            if (heat != null) putString("heat", heat) else putNull("heat")
            val statusLine = studio.statusLine()?.takeIf { it.isNotBlank() }
            if (statusLine != null) {
                putString("statusLine", MusicBridgeCore.redactSongText(statusLine, secrets?.first, secrets?.second, secrets?.third))
            } else {
                putNull("statusLine")
            }
            if (errCode != null) {
                val safeDetail = MusicBridgeCore.redactSongText(
                    res?.error ?: if (errCode == "unexpected_device_fallback") "Engine used unexpected device" else null,
                    secrets?.first,
                    secrets?.second,
                    secrets?.third,
                )
                putMap("error", Arguments.createMap().apply {
                    putString("code", errCode)
                    if (safeDetail.isNotEmpty()) putString("detail", safeDetail)
                })
            } else {
                putNull("error")
            }
            if (currentStartedAt != null) putDouble("startedAt", currentStartedAt!!.toDouble()) else putNull("startedAt")
            if (currentFinishedAt != null) putDouble("finishedAt", currentFinishedAt!!.toDouble()) else putNull("finishedAt")
        }
    }

    private fun buildModelsArray() = Arguments.createArray().apply {
        val snap = studio.snapshot()
        val transfer = snap.transfer
        for (asset in ModelManifest.BACKBONES + ModelManifest.VAE_F32 + ModelManifest.TRANSCRIBER) {
            val st = studio.installer.status(asset)
            val isTransferTarget = transfer != null && !transfer.finished && transfer.label.contains(asset.fileName)
            val statusStr = when {
                isTransferTarget && transfer!!.phase.contains("SHA-256", ignoreCase = true) -> "verifying"
                isTransferTarget -> "downloading"
                st is ModelInstaller.Status.Installed -> "installed"
                st is ModelInstaller.Status.Partial -> "paused"
                st is ModelInstaller.Status.Unverified -> "paused"
                transfer != null && transfer.finished && transfer.error != null && transfer.label.contains(asset.fileName) -> "failed"
                else -> "not_installed"
            }
            val downloaded = when {
                isTransferTarget -> transfer!!.done.coerceAtLeast(0L)
                st is ModelInstaller.Status.Installed -> asset.sizeBytes
                st is ModelInstaller.Status.Partial -> st.bytes
                st is ModelInstaller.Status.Unverified -> studio.installer.file(asset).length()
                else -> 0L
            }
            pushMap(Arguments.createMap().apply {
                putString("modelId", asset.id)
                putString("status", statusStr)
                putDouble("bytesDownloaded", downloaded.toDouble())
                putBoolean("verified", st is ModelInstaller.Status.Installed)
                putBoolean("resumable", st is ModelInstaller.Status.Partial || statusStr == "downloading")
                val f: File = studio.installer.file(asset)
                if ((st is ModelInstaller.Status.Installed || st is ModelInstaller.Status.Unverified) && f.isFile) putString("filePath", f.absolutePath) else putNull("filePath")
                if (statusStr == "failed" && transfer?.error != null) {
                    putMap("error", Arguments.createMap().apply {
                        putString("code", MusicBridgeCore.mapTransferErrorCode(transfer.error))
                        putString("detail", transfer.error)
                    })
                } else {
                    putNull("error")
                }
            })
        }
    }

    private fun buildModelsSnapshotMap(): WritableMap = Arguments.createMap().apply {
        putArray("models", buildModelsArray())
        putDouble("freeBytes", studio.installer.freeBytes().toDouble())
        val transfer = studio.snapshot().transfer
        val activeId = if (transfer != null && !transfer.finished) {
            (ModelManifest.BACKBONES + ModelManifest.VAE_F32 + ModelManifest.TRANSCRIBER).firstOrNull { transfer.label.contains(it.fileName) }?.id
        } else {
            null
        }
        if (activeId != null) putString("activeTransferId", activeId) else putNull("activeTransferId")
        if (transfer != null && transfer.finished) {
            val matchedId = (ModelManifest.BACKBONES + ModelManifest.VAE_F32 + ModelManifest.TRANSCRIBER)
                .firstOrNull { transfer.label.contains(it.fileName) }?.id
            val errMsg = transfer.error
            val errCode = errMsg?.let { MusicBridgeCore.mapTransferErrorCode(it) }
            val isCancelled = errCode == "cancelled"
            putMap("lastTransfer", Arguments.createMap().apply {
                putBoolean("finished", true)
                putBoolean("cancelled", isCancelled)
                if (matchedId != null) putString("modelId", matchedId) else putNull("modelId")
                if (errMsg != null && !isCancelled) {
                    putMap("error", Arguments.createMap().apply {
                        putString("code", errCode ?: "engine_failed")
                        putString("detail", errMsg)
                    })
                } else {
                    putNull("error")
                }
            })
        } else {
            putNull("lastTransfer")
        }
    }

    private fun startErrorMap(jobId: String, code: String, detail: String): WritableMap = Arguments.createMap().apply {
        putBoolean("ok", false)
        putString("jobId", jobId)
        putMap("error", Arguments.createMap().apply {
            putString("code", code)
            putString("detail", detail)
        })
    }

    private fun modelActionOk(modelId: String?): WritableMap = Arguments.createMap().apply {
        putBoolean("ok", true)
        if (modelId != null) putString("modelId", modelId) else putNull("modelId")
    }

    private fun modelActionError(code: String, detail: String): WritableMap = Arguments.createMap().apply {
        putBoolean("ok", false)
        putNull("modelId")
        putMap("error", Arguments.createMap().apply {
            putString("code", code)
            putString("detail", detail)
        })
    }

    private fun emitEvent(name: String, payload: WritableMap) {
        if (!reactApplicationContext.hasActiveReactInstance()) return
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(name, payload)
    }
}
