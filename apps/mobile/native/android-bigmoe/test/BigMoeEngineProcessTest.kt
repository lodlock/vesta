package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class BigMoeEngineProcessTest {
    @get:Rule val folder = TemporaryFolder()

    /** A process that ends when told to: at once, on `destroy`, or only when forced. */
    private class FakeProcess(output: String = "", private val stubborn: Boolean = false) : Process() {
        private val ended = CountDownLatch(1)
        @Volatile private var code = 0
        private val output = ByteArrayInputStream(output.toByteArray())
        fun end(with: Int) { code = with; ended.countDown() }
        override fun getInputStream(): InputStream = output
        override fun getErrorStream(): InputStream = ByteArrayInputStream(ByteArray(0))
        override fun getOutputStream(): OutputStream = OutputStream.nullOutputStream()
        override fun waitFor(): Int { ended.await(); return code }
        override fun waitFor(timeout: Long, unit: TimeUnit): Boolean = ended.await(if (stubborn) 20 else timeout, if (stubborn) TimeUnit.MILLISECONDS else unit)
        override fun exitValue(): Int = if (ended.count == 0L) code else throw IllegalThreadStateException()
        override fun isAlive(): Boolean = ended.count > 0
        override fun destroy() { if (!stubborn) end(143) }
        override fun destroyForcibly(): Process { end(137); return this }
    }

    private val careful = BigMoeOptions(fast = false, threads = 4, cacheMib = 1500, microBatch = 512)
    private val fast = BigMoeOptions(fast = true, threads = 4, cacheMib = 6200, microBatch = 2048)

    private fun launch(compute: String = "npu_reads", options: BigMoeOptions = careful): BigMoeLaunch {
        val root = folder.root
        return BigMoeLaunch(File(root, "lib/server.so"), File(root, "lib"), File(root, "data"), File(root, "models"),
            File(root, "port"), File(root, "key"), 4242, 4096, BigMoeCompute.parse(compute)!!, options)
    }

    private fun portOf(command: List<String>) = File(command[command.indexOf("--port-file") + 1])

    @Test fun `every mode names prefill device, devices and layers`() {
        fun placement(mode: String) = BigMoeCommand.arguments(launch(mode)).let { a ->
            listOf("--prefill-device", "--devices", "--gpu-layers").map { a[a.indexOf(it) + 1] }
        }
        assertEquals(listOf("HTP0", "auto", "0"), placement("npu_reads"))
        assertEquals(listOf("cpu", "HTP0", "99"), placement("npu_only"))
        assertEquals(listOf("cpu", "HTP0", "16"), placement("npu_layers:16"))
        assertEquals(listOf("cpu", "cpu", "0"), placement("cpu_only"))
        for (bad in listOf("", "gpu", "npu_layers:", "npu_layers:0", "npu_layers:x", "16")) assertEquals(null, BigMoeCompute.parse(bad))
    }

    @Test fun `the fast options are for the fast start only, and the shared slots for the NPU`() {
        fun tuned(mode: String, options: BigMoeOptions) = BigMoeTuning.arguments(launch(mode, options))
        val base = listOf("-t", "4", "--ubatch", "2048", "--cache-mb", "6200",
            "--moe-stream", "--overlap", "--predict-prefetch", "--dense-weights", "pinned")
        assertEquals(base + "--prefill-slots-on-demand", tuned("npu_reads", fast))
        assertEquals(base, tuned("cpu_only", fast))
        assertEquals(listOf("-t", "4", "--ubatch", "512", "--cache-mb", "1500"), tuned("npu_reads", careful))
        assertTrue(BigMoeCommand.arguments(launch("npu_reads", fast)).containsAll(base))
    }

    @Test fun `the user's own limit goes to the engine as the total, and only then`() {
        assertEquals(null, BigMoeCommand.environment(launch())["GGML_HEXAGON_MBUF"])
        assertEquals(",,6000", BigMoeCommand.environment(launch().copy(limitMib = 6000))["GGML_HEXAGON_MBUF"])
    }

    @Test fun `state-dir and state-keep flags follow validation rules`() {
        val stateDir = File(folder.root, "state")
        val noState = BigMoeCommand.arguments(launch())
        assertFalse(noState.contains("--state-dir"))
        assertFalse(noState.contains("--state-keep"))

        val withDir = BigMoeCommand.arguments(launch().copy(stateDir = stateDir))
        assertEquals(stateDir.path, withDir[withDir.indexOf("--state-dir") + 1])
        assertFalse(withDir.contains("--state-keep"))

        val withKeep = BigMoeCommand.arguments(launch().copy(stateDir = stateDir, stateKeep = "music-job1.bckp"))
        assertEquals(stateDir.path, withKeep[withKeep.indexOf("--state-dir") + 1])
        assertEquals("music-job1.bckp", withKeep[withKeep.indexOf("--state-keep") + 1])

        val badKeep = BigMoeCommand.arguments(launch().copy(stateDir = stateDir, stateKeep = "../escape"))
        assertFalse(badKeep.contains("--state-keep"))

        // What LodnarbBigMoeModule.start() actually builds with today's pin (supportsSuspend = false)
        // vs a pin declaring "suspend": true.
        val home = folder.root
        val offState = BigMoeStateSupport.resolve(supportsSuspend = false, homeDir = home, requestedKeep = "music-job1.bckp")
        val offArgs = BigMoeCommand.arguments(launch().copy(stateDir = offState.stateDir, stateKeep = offState.stateKeep))
        assertFalse(offArgs.contains("--state-dir"))
        assertFalse(offArgs.contains("--state-keep"))

        val onState = BigMoeStateSupport.resolve(supportsSuspend = true, homeDir = home, requestedKeep = "music-job1.bckp")
        val onArgs = BigMoeCommand.arguments(launch().copy(stateDir = onState.stateDir, stateKeep = onState.stateKeep))
        assertEquals(File(home, "state").path, onArgs[onArgs.indexOf("--state-dir") + 1])
        assertEquals("music-job1.bckp", onArgs[onArgs.indexOf("--state-keep") + 1])

        assertTrue(BigMoeStateName.isValid("music-123_a.bckp"))
        assertFalse(BigMoeStateName.isValid(""))
        assertFalse(BigMoeStateName.isValid(".hidden"))
        assertFalse(BigMoeStateName.isValid("a..b"))
        assertFalse(BigMoeStateName.isValid("a.tmp.1"))
        assertFalse(BigMoeStateName.isValid("dir/file"))
        assertFalse(BigMoeStateName.isValid("a".repeat(129)))
    }

    @Test fun `the command names the device in both modes and never the planner`() {
        val npu = BigMoeCommand.arguments(launch())
        val cpu = BigMoeCommand.arguments(launch("cpu_only"))
        assertEquals("HTP0", npu[npu.indexOf("--prefill-device") + 1])
        assertEquals("cpu", cpu[cpu.indexOf("--prefill-device") + 1])
        for (args in listOf(npu, cpu)) {
            assertEquals("127.0.0.1", args[args.indexOf("--host") + 1])
            assertTrue(args.contains("--no-auto"))
            assertFalse(args.contains("--prefill-best-effort"))
            assertEquals("4242", args[args.indexOf("--parent-pid") + 1])
        }
    }

    @Test fun `the environment has what the package requires and not the app's library folder`() {
        val env = BigMoeCommand.environment(launch())
        assertEquals("0", env["GGML_HEXAGON_DMA64"])
        assertEquals("120", env["GGML_HEXAGON_WAIT_LIMIT"])
        assertEquals("0", BigMoeCommand.environment(launch().copy(npuWaitSeconds = 0))["GGML_HEXAGON_WAIT_LIMIT"])
        for (mode in listOf("npu_reads", "npu_only", "npu_layers:16", "cpu_only")) {
            assertEquals("0", BigMoeCommand.environment(launch(mode))["GGML_HEXAGON_HOSTBUF"])
            assertEquals("2", BigMoeCommand.environment(launch(mode))["GGML_HEXAGON_MM_SELECT"])
            assertEquals("2", BigMoeCommand.environment(launch(mode))["GGML_HEXAGON_FA_SELECT"])
            val args = BigMoeCommand.arguments(launch(mode))
            assertEquals("1500", args[args.indexOf("--cache-mb") + 1])
        }
        assertEquals(launch().nativeDir.path, env["ADSP_LIBRARY_PATH"])
        assertEquals("/system/lib64:/vendor/lib64", env["LD_LIBRARY_PATH"])
    }

    @Test fun `start reads the new port, not an old one, and keeps the key out of the log`() {
        val l = launch()
        l.portFile.writeText("1111\n")
        var key = ""
        val process = FakeProcess()
        val engine = BigMoeEngineProcess(spawn = { command, _ ->
            assertFalse("an old port file must be gone", l.portFile.exists())
            key = l.keyFile.readText()
            portOf(command).writeText("40123\n")
            process
        })
        val started = engine.start(l)
        assertEquals(40123, started.port)
        assertEquals(key, started.key)
        assertEquals(64, key.length)
        assertTrue(engine.isRunning())
        engine.stop()
    }

    @Test fun `the log never shows the key`() {
        val l = launch()
        val engine = BigMoeEngineProcess(spawn = { command, _ ->
            portOf(command).writeText("40123\n")
            FakeProcess("key is ${l.keyFile.readText()}\nprefill device 'HTP0' did not open\n")
        })
        val started = engine.start(l)
        val until = System.currentTimeMillis() + 2000
        while (engine.logLines().size < 2 && System.currentTimeMillis() < until) Thread.sleep(5)
        assertFalse(engine.logLines().any { it.contains(started.key) })
        assertEquals(listOf("prefill device 'HTP0' did not open"), engine.npuLines())
        engine.stop()
    }

    @Test fun `a second start is refused while one runs`() {
        val engine = BigMoeEngineProcess(spawn = { command, _ -> portOf(command).writeText("40123\n"); FakeProcess() })
        engine.start(launch())
        expect(BigMoeEngineProcess.ERR_ALREADY_RUNNING) { engine.start(launch()) }
        engine.stop()
    }

    @Test fun `an engine that ends while starting is a failure with its last words`() {
        val engine = BigMoeEngineProcess(spawn = { _, _ -> FakeProcess("bad value for -c\n").apply { end(2) } })
        val e = expect(BigMoeEngineProcess.ERR_START_FAILED) { engine.start(launch()) }
        assertTrue(e.message!!.contains("code 2") && e.message!!.contains("bad value for -c"))
        assertFalse(engine.isRunning())
    }

    @Test fun `a taken port has its own code`() {
        val engine = BigMoeEngineProcess(spawn = { _, _ ->
            FakeProcess("bmoe-server: cannot listen on 127.0.0.1:8765 (in use?)\n").apply { end(1) }
        })
        expect(BigMoeEngineProcess.ERR_PORT_IN_USE) { engine.start(launch()) }
    }

    @Test fun `an engine that never answers is ended`() {
        val process = FakeProcess()
        val engine = BigMoeEngineProcess(spawn = { _, _ -> process })
        expect(BigMoeEngineProcess.ERR_START_TIMEOUT) { engine.start(launch(), timeoutMs = 100) }
        assertFalse(process.isAlive)
    }

    @Test fun `stop is polite first and forced second`() {
        for (stubborn in listOf(false, true)) {
            val engine = BigMoeEngineProcess(spawn = { command, _ ->
                portOf(command).writeText("40123\n"); FakeProcess(stubborn = stubborn)
            })
            engine.start(launch())
            val stopped = engine.stop()
            assertTrue(stopped.wasRunning && stopped.gone)
            assertEquals(stubborn, stopped.forced)
            assertFalse(engine.stop().wasRunning)
        }
    }

    @Test fun `a kill from outside is told apart from a stop`() {
        val process = FakeProcess()
        val engine = BigMoeEngineProcess(spawn = { command, _ -> portOf(command).writeText("40123\n"); process })
        engine.start(launch())
        process.end(137)
        val until = System.currentTimeMillis() + 2000
        while (engine.lastExit() == null && System.currentTimeMillis() < until) Thread.sleep(5)
        assertEquals(9, engine.lastExit()!!.signal)
        assertFalse(engine.lastExit()!!.requested)
        assertFalse(engine.isRunning())
    }

    private fun guarded(free: java.util.concurrent.atomic.AtomicLong) =
        launch("npu_only").copy(guard = BigMoeGuard({ free.get() }, floorMb = 800))

    private fun until(done: () -> Boolean) {
        val end = System.currentTimeMillis() + 5000
        while (!done() && System.currentTimeMillis() < end) Thread.sleep(5)
    }

    @Test fun `the guard gives the engine a second to give up by itself, then ends it by force`() {
        val free = java.util.concurrent.atomic.AtomicLong(9000)
        // It does not react to the polite way, like an engine that is stuck in the driver.
        val process = FakeProcess(stubborn = true)
        val engine = BigMoeEngineProcess(spawn = { command, _ -> portOf(command).writeText("40123\n"); process })
        engine.start(guarded(free))
        free.set(800)
        Thread.sleep(1300)
        assertTrue("exactly at the limit nothing happens", process.isAlive)
        free.set(799)
        Thread.sleep(400)
        assertTrue("the engine may still say why", process.isAlive)
        until { engine.lastExit() != null }
        assertEquals(BigMoeShortage(799, 800), engine.lastShortage())
        assertEquals(9, engine.lastExit()!!.signal)
        assertFalse(engine.lastExit()!!.requested)
    }

    @Test fun `a short dip during a load does not end it, also when it comes back`() {
        val free = java.util.concurrent.atomic.AtomicLong(9000)
        val process = FakeProcess()
        val engine = BigMoeEngineProcess(spawn = { command, _ -> portOf(command).writeText("40123\n"); process })
        engine.start(guarded(free))
        repeat(3) {
            free.set(700)
            Thread.sleep(500)
            free.set(850)
            Thread.sleep(200)
        }
        assertTrue(process.isAlive)
        assertEquals(null, engine.lastShortage())
        engine.stop()
    }

    @Test fun `without the figure nothing that uses the NPU starts`() {
        val blind = { mode: String -> launch(mode).copy(guard = BigMoeGuard({ null }, floorMb = 800)) }
        val engine = BigMoeEngineProcess(spawn = { command, _ -> portOf(command).writeText("40123\n"); FakeProcess() })
        expect(BigMoeEngineProcess.ERR_START_FAILED) { engine.start(blind("npu_reads")) }
        engine.start(blind("cpu_only"))
        assertTrue(engine.isRunning())
        engine.stop()
    }

    @Test fun `half of the limit ends it at once, loading or loaded`() {
        for (loaded in listOf(false, true)) {
            val free = java.util.concurrent.atomic.AtomicLong(9000)
            val process = FakeProcess()
            val engine = BigMoeEngineProcess(spawn = { command, _ -> portOf(command).writeText("40123\n"); process })
            engine.start(guarded(free))
            if (loaded) engine.markLoaded()
            free.set(399)
            val began = System.currentTimeMillis()
            until { engine.lastExit() != null }
            assertTrue(System.currentTimeMillis() - began < 900)
        }
    }

    @Test fun `once loaded a short dip does not end it`() {
        val free = java.util.concurrent.atomic.AtomicLong(9000)
        val process = FakeProcess()
        val engine = BigMoeEngineProcess(spawn = { command, _ -> portOf(command).writeText("40123\n"); process })
        engine.start(guarded(free))
        engine.markLoaded()
        Thread.sleep(120)
        free.set(700)
        Thread.sleep(600)
        assertTrue("one or two looks are a dip", process.isAlive)
        until { engine.lastExit() != null }
        assertEquals(BigMoeShortage(700, 800), engine.lastShortage())
    }

    @Test fun `a shortage while the engine starts has its own code`() {
        val free = java.util.concurrent.atomic.AtomicLong(100)
        val engine = BigMoeEngineProcess(spawn = { _, _ -> FakeProcess() })
        expect(BigMoeEngineProcess.ERR_LOW_MEMORY) { engine.start(guarded(free)) }
        assertFalse(engine.isRunning())
    }

    @Test fun `the limit is a twentieth of the phone's memory, and never under 512 MB`() {
        assertEquals(listOf(512L, 512L, 792L), listOf(0L, 7000L, 15850L).map(BigMoeGuard::criticalMb))
        assertEquals(listOf(true, true, true, false), listOf("npu_reads", "npu_only", "npu_layers:9", "cpu_only").map { BigMoeCompute.parse(it)!!.usesNpu })
    }

    @Test fun `the window test runs alone, and gives the engine's code and record`() {
        val free = java.util.concurrent.atomic.AtomicLong(9000)
        val guard = BigMoeGuard({ free.get() }, floorMb = 800)
        val exe = File(folder.root, "lib/server.so")
        var command = emptyList<String>()
        var environment = emptyMap<String, String>()
        fun run(process: FakeProcess, timeoutMs: Long = 30_000) =
            BigMoeWindow(spawn = { c, e -> command = c; environment = e; process }).measure(exe, exe.parentFile!!, guard, timeoutMs)
        val record = "bestagon-npu-window-1;window=3489660928;kind=measured;date=x"
        assertEquals(BigMoeWindow.Result(0, record), run(FakeProcess("ggml-hex: a line\n$record\n").apply { end(0) }))
        assertEquals(listOf(exe.path, "--measure-npu-window"), command)
        assertEquals("0", environment["GGML_HEXAGON_DMA64"])
        assertEquals(3, run(FakeProcess().apply { end(3) }).code)
        assertEquals("Android took the memory", 1, run(FakeProcess().apply { end(137) }).code)
        val hanging = FakeProcess(stubborn = true)
        assertEquals(BigMoeWindow.Result(2, null), run(hanging, timeoutMs = 200))
        assertFalse(hanging.isAlive)
        free.set(300)
        val hungry = FakeProcess()
        assertEquals(BigMoeWindow.Result(1, null), run(hungry))
        assertFalse(hungry.isAlive)
        assertEquals(1, BigMoeWindow(spawn = { _, _ -> error("not started") }).measure(exe, exe.parentFile!!, guard.copy(availableMb = { null })).code)
    }

    @Test fun `the free memory is read from the kernel's own list`() {
        val file = folder.newFile()
        file.writeText("MemTotal:       16252928 kB\nMemFree:          512000 kB\nMemAvailable:    2097152 kB\n")
        assertEquals(2048L, BigMoeGuard.read(file, "MemAvailable"))
        file.writeText("MemTotal: 1 kB\n")
        assertNull(BigMoeGuard.read(file, "MemAvailable"))
        assertNull(BigMoeGuard.read(File(folder.root, "none"), "MemAvailable"))
    }

    @Test fun `half a port file is not a port`() {
        val file = folder.newFile()
        file.writeText("401")
        assertNull(BigMoeEngineProcess.readPort(file))
        file.writeText("40123\n")
        assertEquals(40123, BigMoeEngineProcess.readPort(file))
    }

    @Test fun `B4 hash cancel gate cancels only matching token and allows later hash`() {
        val gate = BigMoeHashCancelGate()
        val first = gate.begin()
        assertFalse(gate.isCancelled(first))
        gate.cancel()
        assertTrue(gate.isCancelled(first))
        val second = gate.begin()
        assertTrue(gate.isCancelled(first))
        assertFalse(gate.isCancelled(second))
        gate.cancel()
        assertTrue(gate.isCancelled(second))
    }

    private fun expect(code: String, block: () -> Unit): BigMoeException {
        try {
            block()
        } catch (e: BigMoeException) {
            assertEquals(code, e.code)
            return e
        }
        fail("expected $code")
        throw AssertionError()
    }
}
