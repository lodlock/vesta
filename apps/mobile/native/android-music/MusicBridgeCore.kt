package com.postcog.lodnarb

/**
 * Pure JVM mapping and guard helpers between LODNARB's JS `MusicEngine` contract
 * and YuE2's `Yue2Studio` API (version 3). No Android or React Native imports.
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
    val ALLOWED_ADHERENCE = setOf("creative", "guided", "score_fidelity")
    val ALLOWED_LENGTH_MODES = setOf("auto", "fixed")
    private val CONTEXT_EXCEEDED_RE = Regex("prefix\\s+\\d+.*\\+\\s*budget\\s+\\d+.*exceeds\\s+context", RegexOption.IGNORE_CASE)

    /** True when the engine failed because text + score + music exceeded the context window. */
    fun isContextExceededError(message: String?): Boolean =
        !message.isNullOrBlank() && CONTEXT_EXCEEDED_RE.containsMatchIn(message)

    /** True when a polled state matches the active queued job and reached a terminal state. */
    fun isMissedQueueTerminalState(expectedJobId: String?, reportedJobId: String?, status: String?): Boolean {
        if (expectedJobId.isNullOrBlank() || reportedJobId != expectedJobId) return false
        return status == "completed" || status == "failed" || status == "cancelled" || status == "paused"
    }

    /**
     * Picks the queued job id to admit. When an explicit `nowId` was requested, returns it only
     * if it is still queued — never silently falls back to the first item in the queue.
     */
    fun selectQueueCandidate(nowId: String?, queuedIds: List<String>): String? {
        val clean = nowId?.trim()?.takeIf { it.isNotEmpty() }
        if (clean != null) return queuedIds.firstOrNull { it == clean }
        return queuedIds.firstOrNull()
    }

    /**
     * Uses the larger of `SongPreflight.lengthCapForScore(score)` and the finished song's real
     * length (capped at 600 s), never the high automatic limit it was started with. If the real
     * length is unknown, falls back to the job's saved limit (and then the score cap).
     */
    fun resolveFixDurationSeconds(
        songRealSeconds: Double?,
        baseDurationSeconds: Double?,
        fallbackCapSeconds: Double,
    ): Double {
        val scoreCap = fallbackCapSeconds.takeIf { it.isFinite() && it > 0.0 } ?: 0.0
        val real = songRealSeconds?.takeIf { it.isFinite() && it > 0.0 }
        val known = real ?: baseDurationSeconds?.takeIf { it.isFinite() && it > 0.0 } ?: 0.0
        return maxOf(scoreCap, known).coerceAtMost(MAX_SECONDS)
    }

    /** The first bytes of a song's file that [audioFormat] needs. */
    const val AUDIO_HEAD_BYTES = 36

    /** The format a song's file really has, with its depth, from the file's ending and its first bytes. */
    fun audioFormat(extension: String, head: ByteArray): String {
        fun at(i: Int) = head.getOrElse(i) { 0 }.toInt() and 0xFF
        fun starts(text: String) = head.size >= text.length && text.indices.all { head[it] == text[it].code.toByte() }
        val bits = when {
            starts("fLaC") -> (((at(20) and 1) shl 4) or (at(21) shr 4)) + 1 // STREAMINFO is always the first block
            starts("RIFF") -> at(34) or (at(35) shl 8)
            else -> 16
        }
        val ending = extension.lowercase()
        return when (ending) {
            "flac" -> if (bits == 24) "flac24" else "flac16"
            "wav" -> if (bits == 24 || bits == 32) "wav$bits" else "wav16"
            else -> "mp3"
        }
    }

    private val STANDARD_TAG_KEYS = setOf(
        "TITLE", "ARTIST", "ALBUM", "ALBUMARTIST", "TRACKNUMBER",
        "DISCNUMBER", "DATE", "GENRE", "COMPOSER", "COMMENT",
    )
    private val RESERVED_TAG_KEYS = STANDARD_TAG_KEYS + setOf("LYRICS", "UNSYNCEDLYRICS", "YEAR", "YUE2_RECIPE")
    private val CUSTOM_TAG_KEY_RE = Regex("[A-Za-z0-9 _.-]{1,40}")

    /** Mirrors YuE2's `SongTags.validKey`. */
    fun isValidCustomTagKey(key: String): Boolean =
        CUSTOM_TAG_KEY_RE.matches(key) && key.trim() == key && key.uppercase() !in RESERVED_TAG_KEYS

    /** Validates title and custom field names before calling `SongLibrary.retag`. */
    fun validateTags(title: String, customKeys: List<String>): String? {
        if (title.isBlank()) return "A song needs a title."
        val bad = customKeys.firstOrNull { !isValidCustomTagKey(it) }
        if (bad != null) return "Invalid field name: use letters, digits, spaces, _ . or -, and not a standard field name."
        if (customKeys.map { it.lowercase() }.toSet().size < customKeys.size) {
            return "Each field name can be used once."
        }
        return null
    }

    data class SamplingOverride(
        val temperature: Double,
        val topP: Double,
        val topK: Int,
        val repetitionPenalty: Double,
        val penaltyWindow: Int,
    )

    val SEMANTIC_GUIDED = SamplingOverride(0.75, 0.9, 50, 1.15, 50)
    val SEMANTIC_FIDELITY = SamplingOverride(0.4, 0.85, 20, 1.1, 50)

    fun validateSampling(s: SamplingOverride, label: String): String? {
        if (!s.temperature.isFinite() || s.temperature < 0.0 || s.temperature > 5.0) return "$label temperature out of range"
        if (!s.topP.isFinite() || s.topP <= 0.0 || s.topP > 1.0) return "$label topP out of range"
        if (s.topK < 1) return "$label topK out of range"
        if (!s.repetitionPenalty.isFinite() || s.repetitionPenalty <= 0.0) return "$label repetitionPenalty out of range"
        if (s.penaltyWindow !in 1..100) return "$label penaltyWindow out of range"
        return null
    }

    /** Matches YuE2's EngineSections.options(): custom override wins; otherwise preset by adherence mode. */
    fun resolveSemanticSampling(adherenceMode: String, custom: SamplingOverride?): SamplingOverride? {
        if (custom != null) return custom
        return when (adherenceMode) {
            "score_fidelity" -> SEMANTIC_FIDELITY
            "guided" -> SEMANTIC_GUIDED
            else -> null
        }
    }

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
            "nothing_to_fix" -> "nothing_to_fix"
            else -> "engine_failed"
        }
    }

    /** Computes LODNARB job status, preserving `"paused"` when a pause-requested job exits as cancelled. */
    fun mapJobStatus(
        running: Boolean,
        ok: Boolean,
        stage: String?,
        paused: Boolean,
        requestedDevice: String,
        actualDevice: String?,
    ): String = when {
        running -> "running"
        ok -> if (requestedDevice == "npu" && actualDevice != "npu") "failed" else "completed"
        paused && stage?.equals("cancelled", ignoreCase = true) == true -> "paused"
        stage?.equals("cancelled", ignoreCase = true) == true -> "cancelled"
        else -> "failed"
    }

    /** Matches YuE2's EngineSections unfinished progress text without exposing song text. */
    fun formatUnfinishedProgress(
        musicSeconds: Double,
        musicDone: Boolean,
        soundSteps: Int,
        totalSteps: Int,
        hasCheckpoint: Boolean,
    ): String = when {
        soundSteps > 0 -> "music written, sound step $soundSteps of $totalSteps"
        musicDone -> "music written"
        musicSeconds > 0.0 -> "${musicSeconds.toInt()} s of music written"
        hasCheckpoint -> "part of its score written"
        else -> "stopped before any music was written"
    }

    /** True only when LODNARB may suspend the chat model and let the next queued song start. */
    fun shouldAdmitQueue(
        hasQueued: Boolean,
        held: Boolean,
        running: Boolean,
        isCool: Boolean,
        forceStart: Boolean,
        chatBusy: Boolean,
    ): Boolean = hasQueued && !running && !chatBusy && (forceStart || (!held && isCool))

    /** Android PowerManager thermal status labels matching YuE2 Lab. */
    private val THERMAL_LABELS = listOf(
        "no heat",
        "light",
        "moderate",
        "severe",
        "critical",
        "emergency",
        "shutdown",
    )

    fun thermalStatusLabel(status: Int): String =
        THERMAL_LABELS.getOrElse(status) { "status $status" }

    /** True when the phone is hot enough (moderate+) to warn before starting a song. */
    fun shouldWarnHotStart(thermalStatus: Int): Boolean = thermalStatus >= 2

    /** True when a long (>= 90 s) NPU Burst song is started while charging. */
    fun shouldWarnChargingLongBurst(device: String, power: String, seconds: Double, charging: Boolean): Boolean =
        device != "cpu" && power == "burst" && seconds >= 90.0 && charging

    /** True only when the next queued song can start immediately without restoring chat in between. */
    fun shouldKeepChatSuspendedAfterSong(
        hasMoreQueued: Boolean,
        held: Boolean,
        isCool: Boolean,
        outcomeStatus: String,
    ): Boolean = outcomeStatus == "completed" && hasMoreQueued && !held && isCool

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
        val adherenceMode: String = "creative",
        val lmSeed: Long? = null,
        val abcSampling: SamplingOverride? = null,
        val semanticSampling: SamplingOverride? = null,
        val lengthMode: String = "auto",
    )

    fun validateRequest(req: ValidatedRequest): String? {
        if (req.style.isBlank()) return "style is required"
        if (req.lyrics.isBlank()) return "lyrics are required"
        if (req.score !in ALLOWED_SCORES) return "invalid score mode"
        if (req.score == "off" && !req.abc.isNullOrBlank()) return "ABC is not allowed when score is off"
        if (req.lengthMode !in ALLOWED_LENGTH_MODES) return "invalid length mode"
        if (req.lengthMode == "fixed" && (!req.seconds.isFinite() || req.seconds <= 0.0 || req.seconds > MAX_SECONDS)) {
            return "duration out of range"
        }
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
        if (req.adherenceMode !in ALLOWED_ADHERENCE) return "invalid adherence mode"
        if (req.lmSeed != null && req.lmSeed < 0L) return "lmSeed must be non-negative"
        req.abcSampling?.let { validateSampling(it, "abcSampling")?.let { err -> return err } }
        req.semanticSampling?.let { validateSampling(it, "semanticSampling")?.let { err -> return err } }
        return null
    }

    /**
     * One-shot named admission gate for `Yue2Host.admit`.
     *
     * Closed by default so YuE2 cannot start a queued song behind LODNARB's back
     * (for example while restoring the chat model or after a Create song finishes).
     * Opening for a named job allows only the bounded synchronous `admit()` calls
     * made by that launch (`1` for `start`/`resume`, `2` for `checkQueue` -> `generate`),
     * and closes automatically once consumed or when `close()` runs in `finally`.
     */
    class OneShotAdmission(defaultReason: String = DEFAULT_ADMIT_REASON) {
        companion object {
            const val DEFAULT_ADMIT_REASON = "waiting for the chat model"
        }

        private val lock = Any()
        private var admittedJobId: String? = null
        private var remainingChecks: Int = 0
        private var waitReason: String? = defaultReason

        val currentJobId: String?
            get() = synchronized(lock) { admittedJobId }

        val currentReason: String?
            get() = synchronized(lock) { if (remainingChecks > 0) null else waitReason }

        val isOpen: Boolean
            get() = synchronized(lock) { remainingChecks > 0 }

        fun openFor(jobId: String, maxChecks: Int = 2) {
            require(jobId.isNotBlank()) { "jobId must not be blank" }
            require(maxChecks >= 1) { "maxChecks must be at least 1" }
            synchronized(lock) {
                admittedJobId = jobId
                remainingChecks = maxChecks
                waitReason = null
            }
        }

        fun close(reason: String? = DEFAULT_ADMIT_REASON) {
            synchronized(lock) {
                admittedJobId = null
                remainingChecks = 0
                waitReason = reason?.takeIf { it.isNotBlank() } ?: DEFAULT_ADMIT_REASON
            }
        }

        /** Returns null if admitted for the current named job, or the wait reason if closed. */
        fun admit(): String? = synchronized(lock) {
            if (remainingChecks > 0) {
                remainingChecks -= 1
                if (remainingChecks == 0) {
                    admittedJobId = null
                    waitReason = DEFAULT_ADMIT_REASON
                }
                null
            } else {
                waitReason ?: DEFAULT_ADMIT_REASON
            }
        }
    }
}
