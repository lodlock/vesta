package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.sin

class ShakeReportCoreTest {
    private val g = ShakeReportCore.GRAVITY_MS2

    private fun readyCore(
        sensitivity: ShakeReportCore.Sensitivity = ShakeReportCore.Sensitivity.NORMAL,
        enabled: Boolean = true,
        foreground: Boolean = true,
        locked: Boolean = false,
    ): ShakeReportCore = ShakeReportCore().also {
        it.updateState(enabled = enabled, foreground = foreground, locked = locked, sensitivity = sensitivity)
        // Baseline reading: phone resting flat on a table.
        assertFalse(it.onSample(0f, 0f, g, 0L))
    }

    /** Alternating horizontal shake at 20 ms (50 Hz) spacing with peak acceleration `peakG`. */
    private fun feedShake(core: ShakeReportCore, startMs: Long, peakG: Float, cycles: Int = 3): Boolean {
        var t = startMs
        var triggered = false
        for (i in 0 until cycles) {
            // Half-cycle +X, brief return near 0, half-cycle -X
            val steps = listOf(peakG, 0f, -peakG, 0f)
            for (s in steps) {
                t += 60L
                if (core.onSample(s * g, 0f, g, t)) triggered = true
            }
        }
        return triggered
    }

    @Test fun `detects a normal shake`() {
        val core = readyCore(ShakeReportCore.Sensitivity.NORMAL)
        assertTrue(feedShake(core, 20L, peakG = 2.6f))
    }

    @Test fun `ignores walking motion at every sensitivity`() {
        for (sens in ShakeReportCore.Sensitivity.entries) {
            val core = readyCore(sens)
            var triggered = false
            // 6 seconds of walking: ~2 Hz, ~0.45 g vertical and ~0.25 g lateral bounce.
            for (i in 1..300) {
                val t = i * 20L
                val phase = 2.0 * PI * 2.0 * (t / 1000.0)
                val x = (0.25 * sin(phase)).toFloat() * g
                val z = g + (0.45 * sin(phase)).toFloat() * g
                if (core.onSample(x, 0f, z, t)) triggered = true
            }
            assertFalse("walking triggered at $sens", triggered)
        }
    }

    @Test fun `ignores putting the phone down (single bump then stillness)`() {
        for (sens in ShakeReportCore.Sensitivity.entries) {
            val core = readyCore(sens)
            var triggered = false
            val samples = listOf(
                0.2f, 0.8f, 1.5f, 2.8f, 1.2f, 0.3f, 0.0f, 0.0f, 0.0f, 0.0f,
            )
            samples.forEachIndexed { idx, az ->
                if (core.onSample(0f, 0f, g + az * g, (idx + 1) * 20L)) triggered = true
            }
            assertFalse("putting down triggered at $sens", triggered)
        }
    }

    @Test fun `ignores steady tilted orientation`() {
        val core = readyCore(ShakeReportCore.Sensitivity.LIGHT)
        for (i in 1..50) {
            assertFalse(core.onSample(0.6f * g, 0.5f * g, 0.62f * g, i * 20L))
        }
    }

    @Test fun `respects sensitivity levels`() {
        // Medium shake (~1.75 g peak) triggers light, not strong.
        val light = readyCore(ShakeReportCore.Sensitivity.LIGHT)
        assertTrue(feedShake(light, 20L, peakG = 1.9f))

        val normal = readyCore(ShakeReportCore.Sensitivity.NORMAL)
        assertFalse(feedShake(normal, 20L, peakG = 1.9f))

        val strong = readyCore(ShakeReportCore.Sensitivity.STRONG)
        assertFalse(feedShake(strong, 20L, peakG = 2.6f))
        assertTrue(feedShake(strong, 1_500L, peakG = 3.8f))
    }

    @Test fun `enforces cooldown pause and single prompt at a time`() {
        val core = readyCore(ShakeReportCore.Sensitivity.NORMAL)
        assertTrue(feedShake(core, 20L, peakG = 2.8f))
        // Immediately shaking again during cooldown must not fire.
        assertFalse(feedShake(core, 1_000L, peakG = 3.2f))
        // Even after cooldown, while prompt is open, must not fire.
        core.setPromptOpen(true, 1_500L)
        assertFalse(feedShake(core, 8_000L, peakG = 3.2f))
        // Closing prompt starts a fresh cooldown pause.
        core.setPromptOpen(false, 8_500L)
        assertFalse(feedShake(core, 10_000L, peakG = 3.2f))
        // After cooldown elapses, a new shake fires again.
        assertTrue(feedShake(core, 14_000L, peakG = 3.2f))
    }

    @Test fun `shouldListen tracks switch, foreground, and lock screen`() {
        val core = ShakeReportCore()
        assertFalse(core.shouldListen)

        assertTrue(core.updateState(enabled = true, foreground = true, locked = false))
        assertTrue(core.shouldListen)

        // Backgrounding stops listening.
        assertTrue(core.updateState(foreground = false))
        assertFalse(core.shouldListen)

        // Resuming starts listening.
        assertTrue(core.updateState(foreground = true))
        assertTrue(core.shouldListen)

        // Lock screen stops listening.
        assertTrue(core.updateState(locked = true))
        assertFalse(core.shouldListen)

        // Disabling switch stops listening even when unlocked and in foreground.
        assertTrue(core.updateState(locked = false))
        assertTrue(core.shouldListen)
        assertTrue(core.updateState(enabled = false))
        assertFalse(core.shouldListen)
        assertFalse(core.onSample(3f * g, 0f, g, 100L))
    }

    @Test fun `parses sensitivity names safely`() {
        assertEquals(ShakeReportCore.Sensitivity.LIGHT, ShakeReportCore.Sensitivity.fromId("light"))
        assertEquals(ShakeReportCore.Sensitivity.NORMAL, ShakeReportCore.Sensitivity.fromId("normal"))
        assertEquals(ShakeReportCore.Sensitivity.STRONG, ShakeReportCore.Sensitivity.fromId("STRONG"))
        assertEquals(ShakeReportCore.Sensitivity.NORMAL, ShakeReportCore.Sensitivity.fromId("invalid"))
        assertEquals(ShakeReportCore.Sensitivity.NORMAL, ShakeReportCore.Sensitivity.fromId(null))
    }
}
