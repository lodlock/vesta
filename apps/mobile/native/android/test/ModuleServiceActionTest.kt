package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ModuleServiceActionTest {

    @Test
    fun moduleKeepAliveTransitionsForegroundStateIndependentlyOfChatAndMusic() {
        val state = ModuleForegroundState()
        assertFalse(state.shouldStayForeground())

        state.setModule(active = true, status = "Generating 2/8", progress = 25, canCancel = true)
        assertTrue(state.shouldStayForeground())
        assertEquals("Generating 2/8", state.displayStatus("chat ready", null))
        assertEquals(25, state.progressPercent)
        assertTrue(state.canCancel)

        // When music is active, music keeps foreground even if module stops
        state.setMusic(active = true, status = "Making music")
        state.setModule(active = false, status = null, progress = -1, canCancel = false)
        assertTrue(state.shouldStayForeground())
        assertEquals("Making music", state.displayStatus("chat ready", "Making music"))

        // When music also stops and chat is inactive, service may stop
        state.setMusic(active = false, status = null)
        assertFalse(state.shouldStayForeground())
    }

    @Test
    fun moduleProgressClampsToZeroToHundred() {
        val state = ModuleForegroundState()
        state.setModule(active = true, status = "Working", progress = 150, canCancel = true)
        assertEquals(100, state.progressPercent)
        state.setModule(active = true, status = "Starting", progress = -5, canCancel = true)
        assertEquals(-1, state.progressPercent)
    }

    @Test
    fun moduleOnlyForegroundDoesNotRequestStickyRestartAfterAppKill() {
        val state = ModuleForegroundState()
        state.setModule(active = true, status = "Generating 1/8", progress = 12, canCancel = true)
        assertFalse("Module-only keep-alive must not sticky-restart after kill", state.shouldRestartSticky())

        state.setChat(true)
        assertTrue(state.shouldRestartSticky())

        state.setChat(false)
        state.setMusic(active = true, status = "Making music")
        assertTrue(state.shouldRestartSticky())

        state.setMusic(active = false, status = null)
        assertFalse(state.shouldRestartSticky())
    }
}
