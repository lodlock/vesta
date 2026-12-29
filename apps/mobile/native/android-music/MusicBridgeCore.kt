package com.postcog.lodnarb

/**
 * Pure JVM mapping and guard helpers between LODNARB's JS `MusicEngine` contract
 * and YuE2's `Yue2Studio` API (version 2). No Android or React Native imports.
 */
internal object MusicBridgeCore {
    const val ENGINE_PROCESS_SUFFIX = ":yue2engine"
    const val MAX_SECONDS = 600.0
    const val MAX_STEPS = 200
    const val MAX_CPU_THREADS = 32
    const val MAX_GUIDANCE = 20.0

    val ALLOWED_FORMATS = setOf("mp3", "wav16", "wav24", "wav32", "flac16", "flac24")
    val ALLOWED_SCORES = setOf("full", "melody", "off")
    val ALLOWED_DEVICES = setOf("npu", "auto", "cpu")
    val ALLOWED_POWER = setOf("burst", "sustained_high_performance", "balanced")
    val ALLOWED_HEAT = setOf("ease", "cool", "full")
    val ALLOWED_FAULTS = setOf("ask", "auto")

    /** Returns true when running inside YuE2's isolated `:yue2engine` child process. */
    fun isYue2EngineProcess(processName: String?, packageName: String): Boolean {
        if (processName.isNullOrEmpty() || packageName.isEmpty()) return false
        return processName == "$packageName$ENGINE_PROCESS_SUFFIX"
    }

    /** Maps YuE2's English stage label to LODNARB's stable stage id. */
    fun mapStage(label: String?): String = when (label?.trim()?.lowercase()) {
        null, "", "starting" -> "start"
        "loading language model" -> "load_lm"
        "writing the score (abc)" -> "plan"
        "writing the music tokens" -> "semantic"
        "loading acoustic model" -> "load_nar"
        "shaping the sound (flow matching)" -> "nar"
        "loading audio decoder" -> "load_vae"
        "decoding audio" -> "vae"
        "done" -> "done"
        "failed" -> "failed"
        else -> "start"
    }

    /** Maps YuE2's reported execution device (`HTP0`, `CPU`, etc.) to `"npu" | "cpu" | null`. */
    fun mapDeviceUsed(raw: String?): String? {
        val norm = raw?.trim()?.uppercase() ?: return null
        if (norm.startsWith("HTP") || norm == "NPU") return "npu"
        if (norm == "CPU") return "cpu"
        return null
    }

    /**
     * Maps a finished YuE2 result into LODNARB's `MusicErrorCode`.
     * Enforces strict NPU rule: if the caller asked for `"npu"` and the engine ran on `"cpu"`,
     * returns `"unexpected_device_fallback"`.
     */
    fun mapResultErrorCode(
        ok: Boolean,
        stage: String?,
        requestedDevice: String,
        actualDevice: String?,
    ): String? {
        if (ok) {
            if (requestedDevice == "npu" && actualDevice != "npu") {
                return "unexpected_device_fallback"
            }
            return null
        }
        return when (stage?.trim()?.lowercase()) {
            "cancelled" -> "cancelled"
            "npu_library" -> "npu_library"
            "preflight", "device" -> "npu_unavailable"
            "request", "configure" -> "invalid_request"
            "busy" -> "busy"
            "memory" -> "engine_failed"
            else -> "engine_failed"
        }
    }

    /** Classifies a synchronous refusal string returned by `Yue2Studio.generate(...)`. */
    fun mapRefusalErrorCode(message: String): String {
        val lower = message.lowercase()
        return when {
            lower.contains("already being generated") || lower.contains("already running") || lower.contains("chat model") -> "busy"
            lower.contains("not installed") -> "model_missing"
            lower.contains("transfer") -> "busy"
            lower.contains("npu") -> "npu_unavailable"
            else -> "engine_failed"
        }
    }

    /** Classifies a transfer error string from `Yue2Studio.Transfer.error`. */
    fun mapTransferErrorCode(message: String?): String {
        val lower = (message ?: "").lowercase()
        return when {
            lower.contains("space") -> "insufficient_space"
            lower.contains("sha-256") || lower.contains("hash") || lower.contains("mismatch") -> "sha256_mismatch"
            lower.contains("unknown") || lower.contains("not a known") -> "unknown_model"
            lower.contains("cancel") -> "cancelled"
            else -> "engine_failed"
        }
    }

    /**
     * Strips any user-supplied song text (style, lyrics, ABC) from diagnostic messages before
     * crossing back to JavaScript.
     */
    fun redactSongText(raw: String?, style: String? = null, lyrics: String? = null, abc: String? = null): String {
        var out = raw ?: ""
        val secrets = listOfNotNull(style, lyrics, abc)
            .map { it.trim() }
            .filter { it.length >= 3 }
            .sortedByDescending { it.length }
        for (piece in secrets) {
            if (out.contains(piece)) out = out.replace(piece, "[redacted]")
        }
        return out
    }

    /** Validates a numeric request before passing it to YuE2's `EngineOptions` / `SongRequest`. */
    data class ValidatedRequest(
        val modelId: String,
        val style: String,
        val lyrics: String,
        val abc: String?,
        val score: String,
        val seconds: Double,
        val seed: Long,
        val steps: Int,
        val guidance: Double?,
        val format: String,
        val device: String,
        val power: String,
        val npuSessions: String,
        val cpuThreads: Int,
        val heat: String,
        val endWithScore: Boolean,
        val faults: String,
    )

    fun validateRequest(req: ValidatedRequest): String? {
        if (req.style.isBlank()) return "style is required"
        if (req.lyrics.isBlank()) return "lyrics are required"
        if (req.score !in ALLOWED_SCORES) return "invalid score mode"
        if (req.score == "off" && !req.abc.isNullOrBlank()) return "ABC is not allowed when score is off"
        if (!req.seconds.isFinite() || req.seconds <= 0.0 || req.seconds > MAX_SECONDS) return "duration out of range"
        if (req.seed < 0L) return "seed must be non-negative"
        if (req.steps !in 1..MAX_STEPS) return "steps out of range"
        if (req.guidance != null && (!req.guidance.isFinite() || req.guidance < 0.0 || req.guidance > MAX_GUIDANCE)) {
            return "guidance out of range"
        }
        if (req.format !in ALLOWED_FORMATS) return "invalid output format"
        if (req.device !in ALLOWED_DEVICES) return "invalid device"
        if (req.power !in ALLOWED_POWER) return "invalid power mode"
        if (req.cpuThreads !in 0..MAX_CPU_THREADS) return "cpuThreads out of range"
        if (req.heat !in ALLOWED_HEAT) return "invalid heat mode"
        if (req.faults !in ALLOWED_FAULTS) return "invalid fault mode"
        return null
    }
}
