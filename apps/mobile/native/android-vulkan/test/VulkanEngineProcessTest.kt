package com.postcog.lodnarb

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VulkanEngineProcessTest {
    private val launch = VulkanLaunch(
        File("/lib/server"), File("/models/a.gguf"), File("/key"), 42, "Vulkan0", 4096, 16, 4, null,
    )

    @Test
    fun readsThePortFromTheLog() {
        assertEquals(40123, VulkanEngineProcess.portIn("0.01.234.567 I srv  on_listening: listening on http://127.0.0.1:40123"))
        assertNull(VulkanEngineProcess.portIn("listening on http://0.0.0.0:40123"))
        assertNull(VulkanEngineProcess.portIn("loading model"))
    }

    @Test
    fun namesTheUsersChoicesAndStaysOnThisPhone() {
        val line = VulkanCommand.arguments(launch).joinToString(" ")
        for (part in listOf("--host 127.0.0.1", "--port 0", "--offline", "--device Vulkan0", "--n-gpu-layers 16",
            "--ctx-size 4096", "--fit off", "--cache-ram 0")) assertTrue(part, line.contains(part))
        assertEquals("42", VulkanCommand.environment(42)["LODNARB_PARENT_PID"])
    }

    @Test
    fun namesASignal() {
        assertEquals(11, VulkanEngineProcess.signalOf(139))
        assertNull(VulkanEngineProcess.signalOf(1))
    }
}
