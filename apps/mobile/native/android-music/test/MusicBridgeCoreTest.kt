package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MusicBridgeCoreTest {
    private fun validReq() = MusicBridgeCore.ValidatedRequest(
        modelId = "yue2-3b-q5_k_m",
        style = "Warm indie folk guitar",
        lyrics = "[Verse]\nSecret lyric line",
        abc = null,
        score = "full",
        seconds = 60.0,
        seed = 42L,
        steps = 32,
        guidance = null,
        format = "mp3",
        device = "npu",
        power = "sustained_high_performance",
        npuSessions = "auto",
        cpuThreads = 8,
        heat = "ease",
        endWithScore = true,
        faults = "ask",
    )

    @Test fun `detects only the yue2engine child process`() {
        assertTrue(MusicBridgeCore.isYue2EngineProcess("com.postcog.lodnarb:yue2engine", "com.postcog.lodnarb"))
        assertFalse(MusicBridgeCore.isYue2EngineProcess("com.postcog.lodnarb", "com.postcog.lodnarb"))
        assertFalse(MusicBridgeCore.isYue2EngineProcess("com.postcog.lodnarb:other", "com.postcog.lodnarb"))
        assertFalse(MusicBridgeCore.isYue2EngineProcess(null, "com.postcog.lodnarb"))
        assertFalse(MusicBridgeCore.isYue2EngineProcess("com.other:yue2engine", "com.postcog.lodnarb"))
    }

    @Test fun `maps stage labels and execution devices`() {
        assertEquals("start", MusicBridgeCore.mapStage("Starting"))
        assertEquals("load_lm", MusicBridgeCore.mapStage("Loading language model"))
        assertEquals("plan", MusicBridgeCore.mapStage("Writing the score (ABC)"))
        assertEquals("semantic", MusicBridgeCore.mapStage("Writing the music tokens"))
        assertEquals("load_nar", MusicBridgeCore.mapStage("Loading acoustic model"))
        assertEquals("nar", MusicBridgeCore.mapStage("Shaping the sound (flow matching)"))
        assertEquals("load_vae", MusicBridgeCore.mapStage("Loading audio decoder"))
        assertEquals("vae", MusicBridgeCore.mapStage("Decoding audio"))
        assertEquals("done", MusicBridgeCore.mapStage("done"))
        assertEquals("failed", MusicBridgeCore.mapStage("failed"))

        assertEquals("npu", MusicBridgeCore.mapDeviceUsed("HTP0"))
        assertEquals("npu", MusicBridgeCore.mapDeviceUsed("HTP1"))
        assertEquals("cpu", MusicBridgeCore.mapDeviceUsed("CPU"))
        assertNull(MusicBridgeCore.mapDeviceUsed(null))
    }

    @Test fun `enforces strict NPU rule and maps failure stages`() {
        assertNull(MusicBridgeCore.mapResultErrorCode(true, "done", "npu", "npu"))
        assertEquals("unexpected_device_fallback", MusicBridgeCore.mapResultErrorCode(true, "done", "npu", "cpu"))
        assertEquals("unexpected_device_fallback", MusicBridgeCore.mapResultErrorCode(true, "done", "npu", null))
        assertNull(MusicBridgeCore.mapResultErrorCode(true, "done", "auto", "cpu"))

        assertEquals("cancelled", MusicBridgeCore.mapResultErrorCode(false, "cancelled", "npu", null))
        assertEquals("npu_unavailable", MusicBridgeCore.mapResultErrorCode(false, "device", "npu", null))
        assertEquals("npu_unavailable", MusicBridgeCore.mapResultErrorCode(false, "preflight", "npu", null))
        assertEquals("npu_library", MusicBridgeCore.mapResultErrorCode(false, "npu_library", "auto", null))
        assertEquals("invalid_request", MusicBridgeCore.mapResultErrorCode(false, "request", "npu", null))
        assertEquals("busy", MusicBridgeCore.mapResultErrorCode(false, "busy", "npu", null))
        assertEquals("engine_failed", MusicBridgeCore.mapResultErrorCode(false, "memory", "npu", null))
    }

    @Test fun `maps refusal and transfer error messages`() {
        assertEquals("busy", MusicBridgeCore.mapRefusalErrorCode("a song is already being generated"))
        assertEquals("busy", MusicBridgeCore.mapRefusalErrorCode("waiting for the chat model"))
        assertEquals("model_missing", MusicBridgeCore.mapRefusalErrorCode("YuE2-3B-Q5_K_M.gguf is not installed and verified"))
        assertEquals("insufficient_space", MusicBridgeCore.mapTransferErrorCode("not enough free space"))
        assertEquals("sha256_mismatch", MusicBridgeCore.mapTransferErrorCode("SHA-256 mismatch"))
        assertEquals("unknown_model", MusicBridgeCore.mapTransferErrorCode("not a known model file"))
        assertEquals("cancelled", MusicBridgeCore.mapTransferErrorCode("cancelled"))
    }

    @Test fun `redacts style lyrics and abc from error messages`() {
        val redacted = MusicBridgeCore.redactSongText(
            "Failed near Secret lyric line and X:1 CDEF",
            style = "Warm indie folk",
            lyrics = "Secret lyric line",
            abc = "X:1 CDEF",
        )
        assertFalse(redacted.contains("Secret lyric line"))
        assertFalse(redacted.contains("X:1 CDEF"))
        assertTrue(redacted.contains("[redacted]"))
    }

    @Test fun `validates request bounds and score off rule`() {
        assertNull(MusicBridgeCore.validateRequest(validReq()))
        assertNull(MusicBridgeCore.validateRequest(validReq().copy(seed = 9007199254740991L)))
        assertEquals("seed must be non-negative", MusicBridgeCore.validateRequest(validReq().copy(seed = -1L)))
        assertEquals("ABC is not allowed when score is off", MusicBridgeCore.validateRequest(validReq().copy(score = "off", abc = "X:1")))
        assertEquals("duration out of range", MusicBridgeCore.validateRequest(validReq().copy(lengthMode = "fixed", seconds = 601.0)))
        assertEquals("steps out of range", MusicBridgeCore.validateRequest(validReq().copy(steps = 0)))
        assertEquals("invalid device", MusicBridgeCore.validateRequest(validReq().copy(device = "gpu")))
        assertNull(MusicBridgeCore.validateRequest(validReq().copy(lyrics = "", score = "off")))
        assertNull(MusicBridgeCore.validateRequest(validReq().copy(lyrics = "   ", score = "melody")))
        assertNull(MusicBridgeCore.validateRequest(validReq().copy(lyrics = "", score = "full")))
        assertEquals("style is required", MusicBridgeCore.validateRequest(validReq().copy(style = "  ", lyrics = "")))
    }

    @Test fun `B7 wake lock acquires with timeout, handles on-off-on-twice, and releases on destroy`() {
        var held = false
        var acquires = 0
        var releases = 0
        var lastTimeout = 0L
        val fake = object : WakeLockHandle {
            override val isHeld: Boolean get() = held
            override fun acquire(timeoutMs: Long) {
                held = true
                acquires += 1
                lastTimeout = timeoutMs
            }
            override fun release() {
                held = false
                releases += 1
            }
        }
        val controller = MusicWakeLockController(fake)
        assertFalse(fake.isHeld)

        // on -> acquires once with positive upper bound
        controller.setActive(true)
        assertTrue(fake.isHeld)
        assertEquals(1, acquires)
        assertEquals(MusicWakeLockController.DEFAULT_MAX_HOLD_MS, lastTimeout)
        assertTrue(lastTimeout > 0L)

        // on twice -> still only 1 acquire
        controller.setActive(true)
        assertTrue(fake.isHeld)
        assertEquals(1, acquires)

        // off -> released
        controller.setActive(false)
        assertFalse(fake.isHeld)
        assertEquals(1, releases)

        // off again -> no extra release
        controller.setActive(false)
        assertFalse(fake.isHeld)
        assertEquals(1, releases)

        // on twice, then service destroyed -> never left held
        controller.setActive(true)
        controller.setActive(true)
        assertTrue(fake.isHeld)
        assertEquals(2, acquires)
        controller.release()
        assertFalse(fake.isHeld)
        assertEquals(2, releases)
    }

    @Test fun `validates Part A adherence mode, lmSeed, and sampling overrides`() {
        assertNull(MusicBridgeCore.validateRequest(validReq().copy(adherenceMode = "creative")))
        assertNull(MusicBridgeCore.validateRequest(validReq().copy(adherenceMode = "guided")))
        assertNull(MusicBridgeCore.validateRequest(validReq().copy(adherenceMode = "score_fidelity")))
        assertEquals("invalid adherence mode", MusicBridgeCore.validateRequest(validReq().copy(adherenceMode = "strict_invalid")))
        assertEquals("lmSeed must be non-negative", MusicBridgeCore.validateRequest(validReq().copy(lmSeed = -1L)))
        assertNull(MusicBridgeCore.validateRequest(validReq().copy(lmSeed = 12345L)))

        val goodSampling = MusicBridgeCore.SamplingOverride(0.7, 0.9, 30, 1.05, 50)
        assertNull(MusicBridgeCore.validateRequest(validReq().copy(abcSampling = goodSampling, semanticSampling = goodSampling)))
        assertEquals("abcSampling temperature out of range", MusicBridgeCore.validateRequest(validReq().copy(abcSampling = goodSampling.copy(temperature = 5.1))))
        assertEquals("abcSampling topP out of range", MusicBridgeCore.validateRequest(validReq().copy(abcSampling = goodSampling.copy(topP = 0.0))))
        assertEquals("semanticSampling topK out of range", MusicBridgeCore.validateRequest(validReq().copy(semanticSampling = goodSampling.copy(topK = 0))))
        assertEquals("semanticSampling repetitionPenalty out of range", MusicBridgeCore.validateRequest(validReq().copy(semanticSampling = goodSampling.copy(repetitionPenalty = 0.0))))
        assertEquals("semanticSampling penaltyWindow out of range", MusicBridgeCore.validateRequest(validReq().copy(semanticSampling = goodSampling.copy(penaltyWindow = 101))))

        assertNull(MusicBridgeCore.resolveSemanticSampling("creative", null))
        assertEquals(0.75, MusicBridgeCore.resolveSemanticSampling("guided", null)!!.temperature, 1e-9)
        assertEquals(0.4, MusicBridgeCore.resolveSemanticSampling("score_fidelity", null)!!.temperature, 1e-9)
        assertEquals(0.88, MusicBridgeCore.resolveSemanticSampling("score_fidelity", goodSampling.copy(temperature = 0.88))!!.temperature, 1e-9)
    }

    @Test fun `validates Part B custom tag keys and song tag updates`() {
        assertTrue(MusicBridgeCore.isValidCustomTagKey("Mood"))
        assertTrue(MusicBridgeCore.isValidCustomTagKey("Band_Role-1.0"))
        assertFalse(MusicBridgeCore.isValidCustomTagKey(""))
        assertFalse(MusicBridgeCore.isValidCustomTagKey("TITLE"))
        assertFalse(MusicBridgeCore.isValidCustomTagKey("artist"))
        assertFalse(MusicBridgeCore.isValidCustomTagKey("YUE2_RECIPE"))
        assertFalse(MusicBridgeCore.isValidCustomTagKey("bad/key"))
        assertNull(MusicBridgeCore.validateTags("My Song", listOf("Mood", "Session")))
        assertEquals("A song needs a title.", MusicBridgeCore.validateTags("   ", emptyList()))
        assertTrue(MusicBridgeCore.validateTags("My Song", listOf("ARTIST"))!!.contains("field name"))
        assertEquals("Each field name can be used once.", MusicBridgeCore.validateTags("My Song", listOf("Mood", "mood")))
    }

    @Test fun `formats Part C unfinished progress and preserves paused status`() {
        assertEquals("paused", MusicBridgeCore.mapJobStatus(running = false, ok = false, stage = "cancelled", paused = true, requestedDevice = "npu", actualDevice = null))
        assertEquals("cancelled", MusicBridgeCore.mapJobStatus(running = false, ok = false, stage = "cancelled", paused = false, requestedDevice = "npu", actualDevice = null))
        assertEquals("completed", MusicBridgeCore.mapJobStatus(running = false, ok = true, stage = "done", paused = false, requestedDevice = "npu", actualDevice = "npu"))
        assertEquals("failed", MusicBridgeCore.mapJobStatus(running = false, ok = true, stage = "done", paused = false, requestedDevice = "npu", actualDevice = "cpu"))
        assertEquals("nothing_to_fix", MusicBridgeCore.mapResultErrorCode(false, "nothing_to_fix", "npu", null))
        assertEquals("music written, sound step 12 of 32", MusicBridgeCore.formatUnfinishedProgress(60.0, true, 12, 32, true))
        assertEquals("music written", MusicBridgeCore.formatUnfinishedProgress(60.0, true, 0, 32, true))
        assertEquals("14 s of music written", MusicBridgeCore.formatUnfinishedProgress(14.2, false, 0, 32, true))
        assertEquals("part of its score written", MusicBridgeCore.formatUnfinishedProgress(0.0, false, 0, 32, true))
        assertEquals("stopped before any music was written", MusicBridgeCore.formatUnfinishedProgress(0.0, false, 0, 32, false))
    }

    @Test fun `decides Part D queue admission and chat retention cleanly`() {
        assertTrue(MusicBridgeCore.shouldAdmitQueue(hasQueued = true, held = false, running = false, isCool = true, forceStart = false, chatBusy = false))
        assertFalse(MusicBridgeCore.shouldAdmitQueue(hasQueued = true, held = false, running = false, isCool = true, forceStart = false, chatBusy = true))
        assertFalse(MusicBridgeCore.shouldAdmitQueue(hasQueued = true, held = true, running = false, isCool = true, forceStart = false, chatBusy = false))
        assertTrue(MusicBridgeCore.shouldAdmitQueue(hasQueued = true, held = true, running = false, isCool = false, forceStart = true, chatBusy = false))
        assertFalse(MusicBridgeCore.shouldAdmitQueue(hasQueued = true, held = false, running = true, isCool = true, forceStart = true, chatBusy = false))
        assertFalse(MusicBridgeCore.shouldAdmitQueue(hasQueued = false, held = false, running = false, isCool = true, forceStart = true, chatBusy = false))

        assertTrue(MusicBridgeCore.shouldKeepChatSuspendedAfterSong(hasMoreQueued = true, held = false, isCool = true, outcomeStatus = "completed"))
        assertFalse(MusicBridgeCore.shouldKeepChatSuspendedAfterSong(hasMoreQueued = true, held = true, isCool = true, outcomeStatus = "completed"))
        assertFalse(MusicBridgeCore.shouldKeepChatSuspendedAfterSong(hasMoreQueued = true, held = false, isCool = false, outcomeStatus = "completed"))
        assertFalse(MusicBridgeCore.shouldKeepChatSuspendedAfterSong(hasMoreQueued = false, held = false, isCool = true, outcomeStatus = "completed"))
        assertFalse(MusicBridgeCore.shouldKeepChatSuspendedAfterSong(hasMoreQueued = true, held = false, isCool = true, outcomeStatus = "failed"))
        assertFalse(MusicBridgeCore.shouldKeepChatSuspendedAfterSong(hasMoreQueued = true, held = false, isCool = true, outcomeStatus = "cancelled"))
        assertFalse(MusicBridgeCore.shouldKeepChatSuspendedAfterSong(hasMoreQueued = true, held = false, isCool = true, outcomeStatus = "paused"))
    }

    @Test fun `D2 one-shot admission closes automatically after bounded checks and on close`() {
        val gate = MusicBridgeCore.OneShotAdmission()
        assertFalse(gate.isOpen)
        assertEquals(MusicBridgeCore.OneShotAdmission.DEFAULT_ADMIT_REASON, gate.admit())

        // checkQueue() -> generate() calls admit() twice synchronously for one named job.
        gate.openFor("q-1", maxChecks = 2)
        assertTrue(gate.isOpen)
        assertEquals("q-1", gate.currentJobId)
        assertNull(gate.admit()) // checkQueue check
        assertTrue(gate.isOpen)
        assertNull(gate.admit()) // generate check
        assertFalse(gate.isOpen) // automatically closed!
        assertNull(gate.currentJobId)
        assertEquals(MusicBridgeCore.OneShotAdmission.DEFAULT_ADMIT_REASON, gate.admit())

        // Refusal or early exit closes immediately even with remaining checks.
        gate.openFor("q-2", maxChecks = 2)
        assertNull(gate.admit())
        gate.close("waiting for the current chat answer to finish")
        assertFalse(gate.isOpen)
        assertEquals("waiting for the current chat answer to finish", gate.admit())

        // start() / resume() only needs 1 check and stays closed during the whole song.
        gate.openFor("song-1", maxChecks = 1)
        assertNull(gate.admit())
        assertFalse(gate.isOpen)
        assertEquals(MusicBridgeCore.OneShotAdmission.DEFAULT_ADMIT_REASON, gate.admit())
    }

    @Test fun `Part F thermal labels and pre-start heat warnings match YuE2`() {
        assertEquals("no heat", MusicBridgeCore.thermalStatusLabel(0))
        assertEquals("light", MusicBridgeCore.thermalStatusLabel(1))
        assertEquals("moderate", MusicBridgeCore.thermalStatusLabel(2))
        assertEquals("severe", MusicBridgeCore.thermalStatusLabel(3))
        assertEquals("status 9", MusicBridgeCore.thermalStatusLabel(9))

        assertFalse(MusicBridgeCore.shouldWarnHotStart(0))
        assertFalse(MusicBridgeCore.shouldWarnHotStart(1))
        assertTrue(MusicBridgeCore.shouldWarnHotStart(2))
        assertTrue(MusicBridgeCore.shouldWarnHotStart(3))

        assertTrue(MusicBridgeCore.shouldWarnChargingLongBurst("npu", "burst", 90.0, true))
        assertTrue(MusicBridgeCore.shouldWarnChargingLongBurst("auto", "burst", 120.0, true))
        assertFalse(MusicBridgeCore.shouldWarnChargingLongBurst("cpu", "burst", 180.0, true))
        assertFalse(MusicBridgeCore.shouldWarnChargingLongBurst("npu", "sustained_high_performance", 180.0, true))
        assertFalse(MusicBridgeCore.shouldWarnChargingLongBurst("npu", "burst", 60.0, true))
        assertFalse(MusicBridgeCore.shouldWarnChargingLongBurst("npu", "burst", 180.0, false))
    }

    @Test fun `brief 085 lengthMode, fix real duration, and context-exceeded matching`() {
        val autoReq = MusicBridgeCore.ValidatedRequest(
            modelId = "yue2-3b-q5_k_m",
            style = "Folk",
            lyrics = "[Verse]\nHi",
            abc = null,
            score = "full",
            seconds = 0.0,
            seed = 1L,
            steps = 32,
            guidance = null,
            format = "mp3",
            device = "npu",
            power = "sustained_high_performance",
            npuSessions = "auto",
            cpuThreads = 8,
            heat = "ease",
            endWithScore = true,
            faults = "ask",
            lengthMode = "auto",
        )
        assertNull(MusicBridgeCore.validateRequest(autoReq))
        assertEquals("duration out of range", MusicBridgeCore.validateRequest(autoReq.copy(lengthMode = "fixed")))
        assertEquals("invalid length mode", MusicBridgeCore.validateRequest(autoReq.copy(lengthMode = "weird")))

        // A repaired song keeps the format of its file.
        fun flac(bits: Int) = "fLaC".toByteArray() + ByteArray(16) + byteArrayOf((0x02 or ((bits - 1) shr 4)).toByte(), (((bits - 1) and 15) shl 4).toByte())
        fun wav(bits: Int) = "RIFF".toByteArray() + ByteArray(30) + byteArrayOf(bits.toByte(), 0)
        for (bits in listOf(16, 24)) assertEquals("flac$bits", MusicBridgeCore.audioFormat("flac", flac(bits)))
        for (bits in listOf(16, 24, 32)) assertEquals("wav$bits", MusicBridgeCore.audioFormat("WAV", wav(bits)))
        assertEquals("mp3", MusicBridgeCore.audioFormat("mp3", "ID3".toByteArray()))
        assertEquals("flac16", MusicBridgeCore.audioFormat("flac", ByteArray(0)))

        // Fix/New ending uses max(scoreCap, realLength) capped at 600s; falls back to saved limit when real length is unknown.
        assertEquals(300.0, MusicBridgeCore.resolveFixDurationSeconds(94.5, 480.0, 300.0), 1e-6)   // below score cap
        assertEquals(300.0, MusicBridgeCore.resolveFixDurationSeconds(300.0, 480.0, 300.0), 1e-6)  // equal to score cap
        assertEquals(340.0, MusicBridgeCore.resolveFixDurationSeconds(340.0, 480.0, 300.0), 1e-6)  // above score cap
        assertEquals(600.0, MusicBridgeCore.resolveFixDurationSeconds(650.0, 650.0, 300.0), 1e-6)  // capped at 600s
        assertEquals(420.0, MusicBridgeCore.resolveFixDurationSeconds(null, 420.0, 300.0), 1e-6)   // unknown real, saved > cap
        assertEquals(300.0, MusicBridgeCore.resolveFixDurationSeconds(null, 112.0, 300.0), 1e-6)   // unknown real, saved < cap
        assertEquals(300.0, MusicBridgeCore.resolveFixDurationSeconds(0.0, null, 300.0), 1e-6)     // both unknown

        assertTrue(MusicBridgeCore.isContextExceededError("prefix 1200 + budget 4000 exceeds context 4096"))
        assertFalse(MusicBridgeCore.isContextExceededError("network timeout"))
    }

    @Test fun `brief 092 missed queue terminal state and missing Start now id`() {
        // Item 1: missed queued song end detection.
        assertTrue(MusicBridgeCore.isMissedQueueTerminalState("q-1", "q-1", "completed"))
        assertTrue(MusicBridgeCore.isMissedQueueTerminalState("q-1", "q-1", "failed"))
        assertTrue(MusicBridgeCore.isMissedQueueTerminalState("q-1", "q-1", "cancelled"))
        assertTrue(MusicBridgeCore.isMissedQueueTerminalState("q-1", "q-1", "paused"))
        assertFalse(MusicBridgeCore.isMissedQueueTerminalState("q-1", "q-1", "running"))
        assertFalse(MusicBridgeCore.isMissedQueueTerminalState("q-1", "q-2", "completed"))

        // Item 4: Start now with a missing id must return null, never the first queued song.
        assertEquals("q-2", MusicBridgeCore.selectQueueCandidate("q-2", listOf("q-1", "q-2")))
        assertNull(MusicBridgeCore.selectQueueCandidate("missing", listOf("q-1", "q-2")))
        assertEquals("q-1", MusicBridgeCore.selectQueueCandidate(null, listOf("q-1", "q-2")))
        assertEquals("q-1", MusicBridgeCore.selectQueueCandidate("  ", listOf("q-1", "q-2")))
        assertNull(MusicBridgeCore.selectQueueCandidate(null, emptyList()))
    }
}
