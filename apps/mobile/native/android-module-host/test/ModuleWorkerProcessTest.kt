package com.postcog.lodnarb

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

class ModuleWorkerProcessTest {

    @Test
    fun frameRoundTripPreservesBinaryImageBytes() {
        val out = ByteArrayOutputStream()
        val pixels = ByteArray(16 + 4 * 4 * 3) { i -> (i * 7 and 0xFF).toByte() }
        ModuleWorkerProtocol.writeFrame(out, ModuleWorkerProtocol.TYPE_RESULT_BLOB, 0, pixels)
        val decoded = ModuleWorkerProtocol.readFrame(ByteArrayInputStream(out.toByteArray()))
        assertNotNull(decoded)
        assertEquals(ModuleWorkerProtocol.TYPE_RESULT_BLOB, decoded!!.type)
        assertArrayEquals(pixels, decoded.payload)
    }

    @Test
    fun frameRejectsBadMagicAndOversizedPayload() {
        val badMagic = "NOPE\u0001\u0000\u0000\u0000\u0000\u0000\u0000\u0000".toByteArray(StandardCharsets.ISO_8859_1)
        var threw = false
        try {
            ModuleWorkerProtocol.readFrame(ByteArrayInputStream(badMagic))
        } catch (_: ModuleWorkerException) {
            threw = true
        }
        assertTrue("Expected bad magic rejection", threw)

        val out = ByteArrayOutputStream()
        out.write(ModuleWorkerProtocol.MAGIC)
        out.write(byteArrayOf(0x01, 0x00, 0x00, 0x00))
        // 256 MiB > MAX_FRAME_BYTES (128 MiB)
        out.write(byteArrayOf(0x00, 0x00, 0x00, 0x10))
        threw = false
        try {
            ModuleWorkerProtocol.readFrame(ByteArrayInputStream(out.toByteArray()))
        } catch (_: ModuleWorkerException) {
            threw = true
        }
        assertTrue("Expected oversized frame rejection", threw)
    }

    @Test
    fun launchRefusesToExecuteFromFilesDir() {
        val nativeDir = File("/data/app/lodnarb/lib/arm64")
        val badWorker = File("/data/user/0/com.postcog.lodnarb/files/liblodnarb_module_worker.so")
        var threw = false
        try {
            ModuleWorkerCommand.validateExecutable(badWorker, nativeDir)
        } catch (_: ModuleWorkerException) {
            threw = true
        }
        assertTrue("Worker outside nativeLibraryDir must be refused", threw)
    }

    @Test
    fun launchEnvironmentSetsSystemAndVendorLdLibraryPathAndAdspPath() {
        val env = ModuleWorkerCommand.environment(
            dspLibraryDir = File("/data/user/0/com.postcog.lodnarb/files/modules/img/1.0.0/dsp"),
            parentPid = 4321,
        )
        assertEquals("/system/lib64:/vendor/lib64", env["LD_LIBRARY_PATH"])
        assertEquals(
            "/data/user/0/com.postcog.lodnarb/files/modules/img/1.0.0/dsp",
            env["ADSP_LIBRARY_PATH"],
        )
        assertEquals("4321", env["LODNARB_PARENT_PID"])
    }

    @Test
    fun workerCrashDuringGenerateReturnsStructuredErrorWithoutCrashingHost() {
        val fake = FakePipeProcess { req, respOut ->
            when (req.type) {
                ModuleWorkerProtocol.TYPE_LOAD -> {
                    ModuleWorkerProtocol.writeJson(
                        respOut,
                        ModuleWorkerProtocol.TYPE_LOADED,
                        """{"ok":true,"status":0,"id":"lodnarb.test.pattern","version":"1.0.0","abiMajor":2,"abiMinor":1,"modalities":2,"backends":1,"flags":15}""",
                    )
                }
                ModuleWorkerProtocol.TYPE_GENERATE -> {
                    // Simulate SIGSEGV: abrupt stream EOF without RESULT_HEADER
                    respOut.close()
                }
            }
        }
        val worker = ModuleWorkerProcess(spawn = { _, _ -> fake.process })
        val launch = ModuleWorkerLaunch(
            workerExecutable = File("/data/app/lodnarb/lib/arm64/liblodnarb_module_worker.so"),
            nativeLibraryDir = File("/data/app/lodnarb/lib/arm64"),
            parentPid = 999,
        )
        val info = worker.load(
            launch = launch,
            moduleDir = File("/data/user/0/com.postcog.lodnarb/files/modules/lodnarb.test.pattern/1.0.0"),
            entryLibrary = "lib/libtest.so",
            loadOrder = emptyList(),
        )
        assertEquals("lodnarb.test.pattern", info.id)
        assertEquals("1.0.0", info.version)

        var caught: ModuleWorkerException? = null
        try {
            worker.generate(jobId = 1, requestJson = """{"prompt":"boom"}""", onProgress = {})
        } catch (e: ModuleWorkerException) {
            caught = e
        }
        assertNotNull("Expected structured exception on worker crash", caught)
        assertEquals(ModuleWorkerProcess.ERR_WORKER_CRASHED, caught!!.code)
        assertFalse(worker.isRunning())
    }

    @Test
    fun generateStreamsProgressAndReturnsRawImageBytes() {
        val expectedPixels = byteArrayOf(
            0x4C, 0x52, 0x47, 0x42, // "LRGB"
            1, 0, 0, 0,
            2, 0, 0, 0,
            2, 0, 0, 0,
            10, 20, 30, 40, 50, 60,
            70, 80, 90, 100, 110, 120,
        )
        val fake = FakePipeProcess { req, respOut ->
            when (req.type) {
                ModuleWorkerProtocol.TYPE_LOAD -> {
                    ModuleWorkerProtocol.writeJson(
                        respOut,
                        ModuleWorkerProtocol.TYPE_LOADED,
                        """{"ok":true,"status":0,"id":"lodnarb.test.pattern","version":"1.0.0","abiMajor":2,"abiMinor":1,"modalities":2,"backends":1,"flags":15}""",
                    )
                }
                ModuleWorkerProtocol.TYPE_GENERATE -> {
                    ModuleWorkerProtocol.writeJson(
                        respOut,
                        ModuleWorkerProtocol.TYPE_PROGRESS,
                        """{"jobId":7,"stageCode":2,"step":1,"totalSteps":2,"fraction":0.5,"elapsedUs":1000,"stage":"render","message":"step 1"}""",
                    )
                    ModuleWorkerProtocol.writeJson(
                        respOut,
                        ModuleWorkerProtocol.TYPE_RESULT_HEADER,
                        """{"jobId":7,"status":0,"durationUs":2500,"peakRamBytes":4096,"peakDeviceBytes":0,"mimeType":"application/x-lodnarb-rgb8","metaJson":"{\"width\":2,\"height\":2,\"channels\":3}","blobBytes":${expectedPixels.size}}""",
                    )
                    ModuleWorkerProtocol.writeFrame(respOut, ModuleWorkerProtocol.TYPE_RESULT_BLOB, 0, expectedPixels)
                }
                ModuleWorkerProtocol.TYPE_UNLOAD -> {
                    ModuleWorkerProtocol.writeJson(respOut, ModuleWorkerProtocol.TYPE_UNLOADED, """{"ok":true}""")
                }
            }
        }
        val worker = ModuleWorkerProcess(spawn = { _, _ -> fake.process })
        worker.load(
            launch = ModuleWorkerLaunch(
                workerExecutable = File("/data/app/lodnarb/lib/arm64/liblodnarb_module_worker.so"),
                nativeLibraryDir = File("/data/app/lodnarb/lib/arm64"),
                parentPid = 123,
            ),
            moduleDir = File("/data/user/0/com.postcog.lodnarb/files/modules/lodnarb.test.pattern/1.0.0"),
            entryLibrary = "lib/libtest.so",
            loadOrder = emptyList(),
        )
        val events = mutableListOf<WorkerProgress>()
        val result = worker.generate(jobId = 7, requestJson = """{"width":2,"height":2}""") { events.add(it) }
        assertEquals(1, events.size)
        assertEquals(1, events[0].step)
        assertEquals(2, events[0].totalSteps)
        assertEquals("application/x-lodnarb-rgb8", result.mimeType)
        assertArrayEquals(expectedPixels, result.blob)
        worker.unload()
        worker.stop()
    }

    @Test
    fun cancelBeforeLoadStartsPreventsGenerateFromRunning() {
        val worker = ModuleWorkerProcess(spawn = { _, _ -> error("spawn should not be called") })
        worker.requestCancel()
        var caught: ModuleWorkerException? = null
        try {
            worker.load(
                launch = ModuleWorkerLaunch(
                    workerExecutable = File("/data/app/lodnarb/lib/arm64/liblodnarb_module_worker.so"),
                    nativeLibraryDir = File("/data/app/lodnarb/lib/arm64"),
                    parentPid = 123,
                ),
                moduleDir = File("/data/user/0/com.postcog.lodnarb/files/modules/x/1.0.0"),
                entryLibrary = "lib/libtest.so",
                loadOrder = emptyList(),
            )
        } catch (e: ModuleWorkerException) {
            caught = e
        }
        assertNotNull(caught)
        assertEquals(ModuleWorkerProcess.ERR_CANCELLED, caught!!.code)
    }

    @Test
    fun hungWorkerIsForceKilledAfterGraceTimeWithoutDeadlock() {
        val destroyed = AtomicBoolean(false)
        val fake = FakePipeProcess { req, respOut ->
            when (req.type) {
                ModuleWorkerProtocol.TYPE_LOAD -> {
                    ModuleWorkerProtocol.writeJson(
                        respOut,
                        ModuleWorkerProtocol.TYPE_LOADED,
                        """{"ok":true,"status":0,"id":"lodnarb.test.hang","version":"1.0.0","abiMajor":2,"abiMinor":1,"modalities":2,"backends":1,"flags":15}""",
                    )
                }
                ModuleWorkerProtocol.TYPE_GENERATE -> {
                    // Simulate hung module: never responds, ignores CANCEL
                    Thread.sleep(5000)
                }
            }
        }
        val wrapped = object : Process() {
            override fun getOutputStream(): OutputStream = fake.process.outputStream
            override fun getInputStream(): InputStream = fake.process.inputStream
            override fun getErrorStream(): InputStream = fake.process.errorStream
            override fun waitFor(): Int = fake.process.waitFor()
            override fun exitValue(): Int = fake.process.exitValue()
            override fun destroy() { destroyed.set(true); fake.process.destroy() }
            override fun destroyForcibly(): Process { destroyed.set(true); fake.process.destroy(); return this }
            override fun isAlive(): Boolean = fake.process.isAlive
        }
        val worker = ModuleWorkerProcess(spawn = { _, _ -> wrapped })
        worker.load(
            launch = ModuleWorkerLaunch(
                workerExecutable = File("/data/app/lodnarb/lib/arm64/liblodnarb_module_worker.so"),
                nativeLibraryDir = File("/data/app/lodnarb/lib/arm64"),
                parentPid = 123,
            ),
            moduleDir = File("/data/user/0/com.postcog.lodnarb/files/modules/lodnarb.test.hang/1.0.0"),
            entryLibrary = "lib/libtest.so",
            loadOrder = emptyList(),
        )
        val genThread = Thread {
            try {
                worker.generate(jobId = 99, requestJson = """{"prompt":"hang"}""") {}
            } catch (_: ModuleWorkerException) {}
        }.apply { start() }
        Thread.sleep(60)
        // Cancel with a short grace window (150ms) must kill the hung worker directly
        worker.cancelAndWaitOrKill(graceMs = 150)
        genThread.join(2000)
        assertTrue("Hung worker must be force-killed", destroyed.get())
        assertFalse(genThread.isAlive)
    }

    @Test
    fun v4FullBlockedPipeNeverDelaysKillTimer() {
        val destroyed = AtomicBoolean(false)
        val fake = FakePipeProcess { req, respOut ->
            when (req.type) {
                ModuleWorkerProtocol.TYPE_LOAD -> {
                    ModuleWorkerProtocol.writeJson(
                        respOut,
                        ModuleWorkerProtocol.TYPE_LOADED,
                        """{"ok":true,"status":0,"id":"lodnarb.test.fullpipe","version":"1.0.0","abiMajor":2,"abiMinor":1,"modalities":2,"backends":1,"flags":15}""",
                    )
                }
            }
        }
        val blockPipe = AtomicBoolean(false)
        val slowOut = object : OutputStream() {
            override fun write(b: Int) {
                if (blockPipe.get()) Thread.sleep(10_000)
                fake.process.outputStream.write(b)
            }
            override fun write(b: ByteArray, off: Int, len: Int) {
                if (blockPipe.get()) Thread.sleep(10_000)
                fake.process.outputStream.write(b, off, len)
            }
            override fun flush() { if (!blockPipe.get()) fake.process.outputStream.flush() }
            override fun close() { fake.process.outputStream.close() }
        }
        val wrapped = object : Process() {
            override fun getOutputStream(): OutputStream = slowOut
            override fun getInputStream(): InputStream = fake.process.inputStream
            override fun getErrorStream(): InputStream = fake.process.errorStream
            override fun waitFor(): Int = fake.process.waitFor()
            override fun exitValue(): Int = fake.process.exitValue()
            override fun destroy() { destroyed.set(true); fake.process.destroy() }
            override fun destroyForcibly(): Process { destroyed.set(true); fake.process.destroy(); return this }
            override fun isAlive(): Boolean = fake.process.isAlive
        }
        val worker = ModuleWorkerProcess(spawn = { _, _ -> wrapped })
        worker.load(
            launch = ModuleWorkerLaunch(
                workerExecutable = File("/data/app/lodnarb/lib/arm64/liblodnarb_module_worker.so"),
                nativeLibraryDir = File("/data/app/lodnarb/lib/arm64"),
                parentPid = 123,
            ),
            moduleDir = File("/data/user/0/com.postcog.lodnarb/files/modules/lodnarb.test.fullpipe/1.0.0"),
            entryLibrary = "lib/libtest.so",
            loadOrder = emptyList(),
        )
        blockPipe.set(true)
        val startNs = System.nanoTime()
        val dead = worker.cancelAndWaitOrKill(graceMs = 150)
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
        assertTrue("Worker must be killed even when pipe write blocks", dead && destroyed.get())
        assertTrue("Kill timer must not wait on blocked pipe (${elapsedMs}ms)", elapsedMs < 2000L)
    }

    @Test
    fun v5LoadTimeoutKillsWorkerAndFailsCleanly() {
        val destroyed = AtomicBoolean(false)
        val fake = FakePipeProcess { req, _ ->
            if (req.type == ModuleWorkerProtocol.TYPE_LOAD) {
                Thread.sleep(5000) // never responds to LOAD
            }
        }
        val wrapped = object : Process() {
            override fun getOutputStream(): OutputStream = fake.process.outputStream
            override fun getInputStream(): InputStream = fake.process.inputStream
            override fun getErrorStream(): InputStream = fake.process.errorStream
            override fun waitFor(): Int = fake.process.waitFor()
            override fun exitValue(): Int = fake.process.exitValue()
            override fun destroy() { destroyed.set(true); fake.process.destroy() }
            override fun destroyForcibly(): Process { destroyed.set(true); fake.process.destroy(); return this }
            override fun isAlive(): Boolean = fake.process.isAlive
        }
        val worker = ModuleWorkerProcess(spawn = { _, _ -> wrapped })
        var caught: ModuleWorkerException? = null
        try {
            worker.load(
                launch = ModuleWorkerLaunch(
                    workerExecutable = File("/data/app/lodnarb/lib/arm64/liblodnarb_module_worker.so"),
                    nativeLibraryDir = File("/data/app/lodnarb/lib/arm64"),
                    parentPid = 123,
                ),
                moduleDir = File("/data/user/0/com.postcog.lodnarb/files/modules/x/1.0.0"),
                entryLibrary = "lib/libtest.so",
                loadOrder = emptyList(),
                timeoutMs = 200L,
            )
        } catch (e: ModuleWorkerException) {
            caught = e
        }
        assertNotNull("Expected timeout exception on hung LOAD", caught)
        assertTrue("Hung LOAD worker must be killed", destroyed.get())
    }

    private class FakePipeProcess(
        handler: (ModuleWorkerFrame, OutputStream) -> Unit,
    ) {
        private val hostToWorkerOut = PipedOutputStream()
        private val workerIn = PipedInputStream(hostToWorkerOut, 65536)
        private val workerOut = PipedOutputStream()
        private val workerToHostIn = PipedInputStream(workerOut, 65536)
        private val stderrIn = ByteArrayInputStream(ByteArray(0))
        @Volatile private var alive = true

        init {
            Thread {
                try {
                    while (alive) {
                        val frame = ModuleWorkerProtocol.readFrame(workerIn) ?: break
                        handler(frame, workerOut)
                    }
                } catch (_: Throwable) {
                    // simulated exit/crash
                } finally {
                    alive = false
                    try { workerOut.close() } catch (_: Throwable) {}
                }
            }.apply { isDaemon = true; start() }
        }

        val process: Process = object : Process() {
            override fun getOutputStream(): OutputStream = hostToWorkerOut
            override fun getInputStream(): InputStream = workerToHostIn
            override fun getErrorStream(): InputStream = stderrIn
            override fun waitFor(): Int = 0
            override fun exitValue(): Int = if (alive) throw IllegalThreadStateException() else 139
            override fun destroy() { alive = false; try { workerOut.close() } catch (_: Throwable) {} }
            override fun isAlive(): Boolean = alive
        }
    }
}
