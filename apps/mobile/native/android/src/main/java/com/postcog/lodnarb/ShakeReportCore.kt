package com.postcog.lodnarb

import kotlin.math.sqrt

/**
 * Pure JVM decision logic for shake-to-report.
 *
 * Uses a low-pass gravity estimate and requires repeated, spaced, alternating dynamic acceleration
 * peaks above a configurable threshold so walking, tilting, or setting the phone down do not open
 * the prompt. Also owns the enable/foreground/lock/prompt/cooldown rules.
 */
class ShakeReportCore(
    private val cooldownMs: Long = DEFAULT_COOLDOWN_MS,
) {
    enum class Sensitivity(val id: String, val thresholdG: Float) {
        LIGHT("light", 1.2f),
        NORMAL("normal", 1.8f),
        STRONG("strong", 2.6f);

        companion object {
            fun fromId(raw: String?): Sensitivity =
                entries.firstOrNull { it.id.equals(raw, ignoreCase = true) } ?: NORMAL
        }
    }

    var enabled: Boolean = true
        private set
    var foreground: Boolean = false
        private set
    var locked: Boolean = false
        private set
    var promptOpen: Boolean = false
        private set
    var sensitivity: Sensitivity = Sensitivity.NORMAL
        private set

    private var initialized = false
    private var gx = 0f
    private var gy = 0f
    private var gz = 0f
    private var lastSampleMs = Long.MIN_VALUE

    private var windowStartMs = Long.MIN_VALUE
    private var lastPeakMs = Long.MIN_VALUE
    private var prevPeakX = 0f
    private var prevPeakY = 0f
    private var prevPeakZ = 0f
    private var peakCount = 0
    private var sawReversal = false
    private var armed = true
    private var cooldownUntilMs = Long.MIN_VALUE

    /** True only while the accelerometer listener should be registered. */
    val shouldListen: Boolean
        get() = enabled && foreground && !locked

    /** Updates whether shaking should listen. Returns true when listening state changed. */
    fun updateState(
        enabled: Boolean = this.enabled,
        foreground: Boolean = this.foreground,
        locked: Boolean = this.locked,
        sensitivity: Sensitivity = this.sensitivity,
    ): Boolean {
        val wasListening = shouldListen
        val sensitivityChanged = this.sensitivity != sensitivity
        this.enabled = enabled
        this.foreground = foreground
        this.locked = locked
        this.sensitivity = sensitivity
        val nowListening = shouldListen
        if (!nowListening || !wasListening || sensitivityChanged) {
            resetDetector()
        }
        return wasListening != nowListening
    }

    fun setPromptOpen(open: Boolean, nowMs: Long) {
        val wasOpen = promptOpen
        promptOpen = open
        if (wasOpen && !open) {
            cooldownUntilMs = nowMs + cooldownMs
            resetDetector()
        }
    }

    fun resetDetector() {
        initialized = false
        gx = 0f
        gy = 0f
        gz = 0f
        lastSampleMs = Long.MIN_VALUE
        clearPeaks()
    }

    private fun clearPeaks() {
        windowStartMs = Long.MIN_VALUE
        lastPeakMs = Long.MIN_VALUE
        prevPeakX = 0f
        prevPeakY = 0f
        prevPeakZ = 0f
        peakCount = 0
        sawReversal = false
        armed = true
    }

    /**
     * Feeds one accelerometer reading in m/s^2 with a monotonic timestamp in milliseconds.
     * Returns true at most once per shake burst when the prompt should be shown.
     */
    fun onSample(x: Float, y: Float, z: Float, timestampMs: Long): Boolean {
        if (!shouldListen || promptOpen) return false
        if (timestampMs < cooldownUntilMs) return false
        if (!x.isFinite() || !y.isFinite() || !z.isFinite()) return false

        if (!initialized || (lastSampleMs != Long.MIN_VALUE && timestampMs - lastSampleMs > MAX_SAMPLE_GAP_MS)) {
            initialized = true
            gx = x
            gy = y
            gz = z
            lastSampleMs = timestampMs
            clearPeaks()
            return false
        }
        lastSampleMs = timestampMs

        gx = GRAVITY_ALPHA * gx + (1f - GRAVITY_ALPHA) * x
        gy = GRAVITY_ALPHA * gy + (1f - GRAVITY_ALPHA) * y
        gz = GRAVITY_ALPHA * gz + (1f - GRAVITY_ALPHA) * z

        val lx = x - gx
        val ly = y - gy
        val lz = z - gz
        val magG = sqrt(lx * lx + ly * ly + lz * lz) / GRAVITY_MS2
        val threshold = sensitivity.thresholdG

        if (peakCount > 0 && timestampMs - windowStartMs > SHAKE_WINDOW_MS) {
            clearPeaks()
        }

        if (magG < threshold * REARM_FRACTION) {
            armed = true
            return false
        }

        if (!armed || magG < threshold) return false
        if (lastPeakMs != Long.MIN_VALUE && timestampMs - lastPeakMs < MIN_PEAK_SPACING_MS) {
            return false
        }

        armed = false
        if (peakCount == 0) {
            windowStartMs = timestampMs
            peakCount = 1
            sawReversal = false
        } else {
            val dot = prevPeakX * lx + prevPeakY * ly + prevPeakZ * lz
            if (dot < 0f) sawReversal = true
            peakCount++
        }
        lastPeakMs = timestampMs
        prevPeakX = lx
        prevPeakY = ly
        prevPeakZ = lz

        if (peakCount >= MIN_PEAKS && sawReversal) {
            cooldownUntilMs = timestampMs + cooldownMs
            clearPeaks()
            return true
        }
        return false
    }

    companion object {
        const val GRAVITY_MS2 = 9.80665f
        const val GRAVITY_ALPHA = 0.8f
        const val REARM_FRACTION = 0.65f
        const val MIN_PEAKS = 3
        const val MIN_PEAK_SPACING_MS = 100L
        const val SHAKE_WINDOW_MS = 1_000L
        const val MAX_SAMPLE_GAP_MS = 500L
        const val DEFAULT_COOLDOWN_MS = 5_000L
    }
}
