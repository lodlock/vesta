package com.postcog.lodnarb

import android.net.Uri
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.postcog.yue2.core.engine.ComputeDevice
import com.postcog.yue2.core.engine.EngineOptions
import com.postcog.yue2.core.engine.FaultMode
import com.postcog.yue2.core.engine.HeatMode
import com.postcog.yue2.core.engine.NpuPowerMode
import com.postcog.yue2.core.engine.NpuSessions
import com.postcog.yue2.core.models.ModelAsset
import com.postcog.yue2.core.models.ModelManifest
import com.postcog.yue2.core.protocol.Cot
import com.postcog.yue2.core.protocol.SongRequest
import com.postcog.yue2.runtime.models.ModelInstaller
import com.postcog.yue2.runtime.studio.Yue2Studio
import java.io.File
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

    @Volatile private var currentJobId: String? = null
    @Volatile private var trackedJobId: String? = null
    @Volatile private var trackedLibraryId: String? = null
    @Volatile private var trackedBeforeDirs: Set<String>? = null
    @Volatile private var trackedJobSucceeded: Boolean = false
    @Volatile private var currentRequestedDevice: String = "npu"
    @Volatile private var currentSecrets: Triple<String, String, String?>? = null
    @Volatile private var currentStartedAt: Long? = null
    @Volatile private var currentFinishedAt: Long? = null
    @Volatile private var listenerCount = 0

    private val studioListener: () -> Unit = {
        if (listenerCount > 0) {
            emitEvent("LodnarbMusicState", buildStateMap(currentJobId))
            emitEvent("LodnarbMusicModels", buildModelsSnapshotMap())
        }
    }

    @ReactMethod
    fun addListener(eventName: String) {
        synchronized(this) {
            if (listenerCount == 0) {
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
                studio.unlisten(studioListener)
            }
        }
    }

    /** Controls `Yue2Host.admit`: pass null when LODNARB has suspended/freed the chat model. */
    @ReactMethod
    fun setAdmitReason(reason: String?, promise: Promise) {
        LodnarbMusicHost.admitReason = reason?.takeIf { it.isNotBlank() }
        promise.resolve(null)
    }

    @ReactMethod
    fun start(requestMap: ReadableMap, promise: Promise) {
        val jobId = requestMap.getString("jobId") ?: ""
        val modelId = requestMap.getString("model") ?: ""
        val style = requestMap.getString("style") ?: ""
        val lyrics = requestMap.getString("lyrics") ?: ""
        val abc = if (requestMap.hasKey("abc") && !requestMap.isNull("abc")) requestMap.getString("abc") else null
        val score = requestMap.getString("score") ?: "full"
        val seconds = if (requestMap.hasKey("seconds")) requestMap.getDouble("seconds") else 60.0
        val seed = if (requestMap.hasKey("seed")) requestMap.getDouble("seed").toLong() else 0L
        val steps = if (requestMap.hasKey("steps")) requestMap.getInt("steps") else 32
        val guidance = if (requestMap.hasKey("guidance") && !requestMap.isNull("guidance")) requestMap.getDouble("guidance") else null
        val format = requestMap.getString("format") ?: "mp3"
        val device = requestMap.getString("device") ?: "npu"
        val power = requestMap.getString("power") ?: "sustained_high_performance"
        val npuSessions = requestMap.getString("npuSessions") ?: "auto"
        val cpuThreads = if (requestMap.hasKey("cpuThreads")) requestMap.getInt("cpuThreads") else 8
        val heat = requestMap.getString("heat") ?: "ease"
        val endWithScore = if (requestMap.hasKey("endWithScore")) requestMap.getBoolean("endWithScore") else true
        val faults = requestMap.getString("faults") ?: "ask"

        val validated = MusicBridgeCore.ValidatedRequest(
            modelId = modelId,
            style = style,
            lyrics = lyrics,
            abc = abc,
            score = score,
            seconds = seconds,
            seed = seed,
            steps = steps,
            guidance = guidance,
            format = format,
            device = device,
            power = power,
            npuSessions = npuSessions,
            cpuThreads = cpuThreads,
            heat = heat,
            endWithScore = endWithScore,
            faults = faults,
        )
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

        val options = try {
            EngineOptions(
                durationSeconds = seconds,
                steps = steps,
                outputFormat = format,
                cpuThreads = cpuThreads,
                device = ComputeDevice.fromWire(device),
                powerMode = NpuPowerMode.fromWire(power),
                npuSessions = NpuSessions.fromWire(npuSessions),
                endWithScore = endWithScore,
                faults = FaultMode.fromWire(faults),
                heat = HeatMode.fromWire(heat),
            )
        } catch (e: IllegalArgumentException) {
            promise.resolve(startErrorMap(jobId, "invalid_request", MusicBridgeCore.redactSongText(e.message, style, lyrics, abc)))
            return
        }

        // Reset any previous job's tracking BEFORE starting or failing validation, so a failed start
        // can never cause cleanup to delete an earlier completed song.
        trackedJobId = null
        trackedLibraryId = null
        trackedBeforeDirs = null
        trackedJobSucceeded = false

        val beforeDirs = studio.outputs.listFiles()?.map { it.name }?.toSet()
        currentJobId = jobId
        currentRequestedDevice = device
        currentSecrets = Triple(style, lyrics, abc)
        currentStartedAt = System.currentTimeMillis()
        currentFinishedAt = null

        val refusal = studio.generate(songRequest, options, backbone, ModelManifest.VAE_F32)
        if (refusal != null) {
            val code = MusicBridgeCore.mapRefusalErrorCode(refusal)
            promise.resolve(startErrorMap(jobId, code, MusicBridgeCore.redactSongText(refusal, style, lyrics, abc)))
            return
        }

        // Bind tracking strictly to THIS accepted jobId (null beforeDirs if listFiles() failed).
        trackedJobId = jobId
        trackedBeforeDirs = beforeDirs
        trackedLibraryId = null
        trackedJobSucceeded = false

        promise.resolve(Arguments.createMap().apply {
            putBoolean("ok", true)
            putString("jobId", jobId)
        })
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
    fun result(jobId: String, promise: Promise) {
        val snap = studio.snapshot()
        val gen = snap.generation
        val res = gen?.result
        if (res == null || !res.ok || res.audio == null || currentJobId != jobId) {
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
        val format = audio.extension.lowercase().let {
            when (it) {
                "mp3" -> "mp3"
                "flac" -> "flac16"
                "wav" -> "wav16"
                else -> "mp3"
            }
        }
        promise.resolve(Arguments.createMap().apply {
            putString("jobId", jobId)
            if (libraryId != null) putString("libraryId", libraryId) else putNull("libraryId")
            putString("filePath", audio.absolutePath)
            putString("format", format)
            putDouble("durationSeconds", res.seconds)
            putDouble("sizeBytes", audio.length().toDouble())
            putString("deviceUsed", deviceUsed)
            putBoolean("truncated", res.truncated)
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
            trackedBeforeDirs = null
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun cleanupCancelledJob(
        jobId: String?,
        beforeDirs: com.facebook.react.bridge.ReadableArray?,
        savedAudioPaths: com.facebook.react.bridge.ReadableArray?,
        promise: Promise,
    ) {
        worker.execute {
            try {
                val reqId = jobId ?: ""
                val explicitBefore: Set<String>? = beforeDirs?.let { arr ->
                    val s = mutableSetOf<String>()
                    for (i in 0 until arr.size()) {
                        arr.getString(i)?.let { s.add(it) }
                    }
                    s
                }
                val savedPaths = mutableSetOf<String>()
                if (savedAudioPaths != null) {
                    for (i in 0 until savedAudioPaths.size()) {
                        savedAudioPaths.getString(i)?.let { savedPaths.add(it) }
                    }
                }
                val afterDirs = studio.outputs.listFiles()?.map { it.name }?.toSet()
                val targets = MusicLibraryCleanup.selectCleanupTargets(
                    outputsDir = studio.outputs,
                    requestedJobId = reqId,
                    trackedJobId = trackedJobId,
                    trackedLibraryId = trackedLibraryId,
                    trackedBeforeDirs = trackedBeforeDirs,
                    trackedJobSucceeded = trackedJobSucceeded,
                    explicitBeforeDirs = explicitBefore,
                    afterDirs = afterDirs,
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
                    trackedBeforeDirs = null
                }
                promise.resolve(removed)
            } catch (_: Throwable) {
                promise.resolve(false)
            }
        }
    }

    override fun invalidate() {
        synchronized(this) {
            if (listenerCount > 0) {
                studio.unlisten(studioListener)
                listenerCount = 0
            }
        }
        worker.shutdown()
        super.invalidate()
    }

    private fun findMusicAsset(id: String): ModelAsset? =
        (ModelManifest.BACKBONES + ModelManifest.VAE_F32).firstOrNull { it.id == id }

    private fun buildStateMap(jobId: String?): WritableMap {
        val snap = studio.snapshot()
        val gen = snap.generation
        val res = gen?.result
        val deviceUsed = MusicBridgeCore.mapDeviceUsed(res?.device)
        val secrets = currentSecrets

        val status = when {
            snap.running -> "running"
            res == null -> "idle"
            res.ok -> {
                if (currentRequestedDevice == "npu" && deviceUsed != "npu") "failed" else "completed"
            }
            res.stage?.equals("cancelled", ignoreCase = true) == true -> "cancelled"
            else -> "failed"
        }

        if (!snap.running && res != null && currentFinishedAt == null) {
            currentFinishedAt = System.currentTimeMillis()
        }
        if (status == "completed" && jobId != null && trackedJobId == jobId) {
            trackedJobSucceeded = true
            trackedBeforeDirs = null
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
        for (asset in ModelManifest.BACKBONES + ModelManifest.VAE_F32) {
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
            (ModelManifest.BACKBONES + ModelManifest.VAE_F32).firstOrNull { transfer.label.contains(it.fileName) }?.id
        } else {
            null
        }
        if (activeId != null) putString("activeTransferId", activeId) else putNull("activeTransferId")
        if (transfer != null && transfer.finished) {
            val matchedId = (ModelManifest.BACKBONES + ModelManifest.VAE_F32)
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
