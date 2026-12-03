package com.postcog.lodnarb

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * The `:router` state machine, with the engines faked.
 *
 * Phase 2A's D1–D4 are statements about what the service REPORTS after an engine
 * step fails, and the service is an android.app.Service a JVM test cannot build.
 * `RouterHostCore` is the part that decides those reports, so it is tested here
 * against a driver that fails on command. Nothing here runs Needle or LiteRT-LM.
 */
class RouterHostCoreTest {

    @get:Rule
    val temp = TemporaryFolder()

    /** An engine pair that records calls and fails when told to. */
    private class FakeDriver : RouterEngineDriver {
        val calls = mutableListOf<String>()
        var loadFails: String? = null
        var initFails: String? = null
        var resetFails: String? = null
        var releasable = true
        var stuck = emptySet<String>()
        var duringLoad: (() -> Unit)? = null
        val released = mutableListOf<String>()

        override fun load(engine: String, path: String): JSONObject {
            calls += "load $engine"
            duringLoad?.invoke()
            loadFails?.let { throw RouterEngineFault(it, "fake load failure") }
            return JSONObject().put("compute", "CPU")
        }

        override fun init(engine: String, systemPrompt: String, toolsJson: String, toolIndexPath: String?): JSONObject {
            calls += "init $engine"
            initFails?.let { throw RouterEngineFault(it, "fake init failure") }
            return JSONObject().put("prefixTokens", 42)
        }

        override fun reset(engine: String) {
            calls += "reset $engine"
            resetFails?.let { throw RouterEngineFault(it, "fake reset failure") }
        }

        override fun release(engine: String): Boolean {
            calls += "release $engine"
            if (releasable) released += engine
            return releasable
        }

        override fun unreleasableResidents(): Set<String> = stuck
    }

    private lateinit var driver: FakeDriver
    private lateinit var root: File
    private lateinit var core: RouterHostCore
    private lateinit var artifact: File
    private lateinit var artifactSha: String

    private val prompt = "You are LODNARB's router."
    private val tools = """[{"name":"set_timer","description":"d","parameters":{}}]"""

    @Before
    fun setUp() {
        driver = FakeDriver()
        root = File(temp.root, "files/router")
        val dir = File(root, "functiongemma/models/0.1.0-exp.1")
        dir.mkdirs()
        artifact = File(dir, "vesta-router-0.1.0-exp.1.litertlm")
        artifact.writeBytes("LITERTLM".toByteArray() + ByteArray(4096) { (it % 251).toByte() })
        artifactSha = RouterSha256.ofFile(artifact).sha256
        core = RouterHostCore("instance-a", 4100, root, driver)
    }

    private fun request(
        version: Any? = RouterHostControl.VERSION,
        path: String = artifact.path,
        sha: String = artifactSha,
        size: Long = artifact.length(),
        contractPrompt: String = RouterSha256.ofUtf8(prompt),
        manifestPrompt: String = RouterSha256.ofUtf8(prompt),
        contractTools: String = RouterSha256.ofUtf8(tools),
        manifestTools: String = RouterSha256.ofUtf8(tools),
        engine: String = RouterEngines.FUNCTION_GEMMA,
    ): String = JSONObject().apply {
        if (version != null) put("hostControlVersion", version)
        put("requestId", "req-1")
        put("engine", engine)
        put("artifact", JSONObject().put("path", path).put("sha256", sha).put("sizeBytes", size))
        put("contract", JSONObject().put("systemPromptSha256", contractPrompt).put("toolSurfaceSha256", contractTools))
        put("manifestContract", JSONObject().put("systemPromptSha256", manifestPrompt).put("toolSurfaceSha256", manifestTools))
        put("systemPrompt", prompt)
        put("toolsJson", tools)
    }.toString()

    private fun prepared(): RouterResidentState.Snapshot {
        val reply = core.prepare(request())
        assertFalse(reply.toString(), reply.has("code"))
        return core.state.snapshot()
    }

    // ── D1 / D3: a failed load leaves nothing loaded and nothing initialized ─────

    @Test
    fun `a failed FunctionGemma load after a good one leaves no stale load or init`() {
        val before = prepared()
        assertTrue(before.modelLoaded && before.initialized && before.sessionPrepared)

        driver.loadFails = RouterResultCodes.ERR_MODEL_LOAD
        val reply = core.load(RouterEngines.FUNCTION_GEMMA, artifact.path)

        assertEquals(RouterResultCodes.ERR_MODEL_LOAD, reply.getString("code"))
        val after = core.state.snapshot()
        assertFalse(after.modelLoaded)
        assertNull(after.engine)
        assertNull(after.modelPath)
        assertNull(after.artifact)
        assertFalse(after.initialized)
        assertFalse(after.sessionPrepared)
        assertNull(after.systemPromptSha256)
        assertTrue(after.initGeneration > before.initGeneration)
    }

    @Test
    fun `a failed Needle load clears an earlier initialization`() {
        assertFalse(core.load(RouterEngines.NEEDLE, artifact.path).has("code"))
        assertFalse(core.init(RouterEngines.NEEDLE, prompt, tools, null).has("code"))
        assertTrue(core.state.snapshot().initialized)

        driver.loadFails = RouterResultCodes.ERR_MODEL_LOAD
        core.load(RouterEngines.NEEDLE, artifact.path)

        val after = core.state.snapshot()
        assertFalse(after.modelLoaded)
        assertFalse(after.initialized)
        assertEquals(-1, after.prefixTokens)
    }

    @Test
    fun `an unexpected throw during load still leaves the identity cleared`() {
        prepared()
        driver.duringLoad = { throw IllegalStateException("boom") }
        try {
            core.load(RouterEngines.FUNCTION_GEMMA, artifact.path)
        } catch (expected: IllegalStateException) {
            // The service maps this to ERR_BRIDGE; the state was cleared first.
        }
        val after = core.state.snapshot()
        assertFalse(after.modelLoaded)
        assertFalse(after.initialized)
    }

    // ── D2: a failed re-init never keeps the previous initialization ─────────────

    @Test
    fun `a failed re-init does not preserve the old prompt and tools`() {
        val before = prepared()
        driver.initFails = RouterResultCodes.ERR_INIT

        val reply = core.init(RouterEngines.FUNCTION_GEMMA, "another prompt", tools, null)

        assertEquals(RouterResultCodes.ERR_INIT, reply.getString("code"))
        val after = core.state.snapshot()
        assertTrue(after.modelLoaded)
        assertFalse(after.initialized)
        assertFalse(after.sessionPrepared)
        assertNull(after.systemPromptSha256)
        assertNull(after.toolSurfaceSha256)
        assertTrue(after.initGeneration > before.initGeneration)
    }

    @Test
    fun `an init refused for the wrong engine still invalidates the initialization`() {
        prepared()
        val reply = core.init(RouterEngines.NEEDLE, prompt, tools, null)
        assertEquals(RouterResultCodes.ERR_ENGINE_UNSUPPORTED, reply.getString("code"))
        assertFalse(core.state.snapshot().initialized)
    }

    // ── D4: every mutation moves the generation; the developer path never "prepares" ─

    @Test
    fun `every host mutation advances the generation`() {
        val generations = mutableListOf(core.state.snapshot().initGeneration)
        core.load(RouterEngines.FUNCTION_GEMMA, artifact.path); generations += core.state.snapshot().initGeneration
        core.init(RouterEngines.FUNCTION_GEMMA, prompt, tools, null); generations += core.state.snapshot().initGeneration
        core.reset(RouterEngines.FUNCTION_GEMMA); generations += core.state.snapshot().initGeneration
        core.prepare(request()); generations += core.state.snapshot().initGeneration
        assertEquals(generations.sorted().distinct(), generations)
    }

    @Test
    fun `a developer load and init report observed digests but never a prepared session`() {
        core.load(RouterEngines.FUNCTION_GEMMA, artifact.path)
        core.init(RouterEngines.FUNCTION_GEMMA, "toy prompt", "[]x", null)
        val s = core.state.snapshot()
        assertTrue(s.initialized)
        assertFalse(s.sessionPrepared)
        assertNull("the developer load hashes nothing", s.artifact)
        assertEquals(RouterSha256.ofUtf8("toy prompt"), s.systemPromptSha256)
    }

    @Test
    fun `a developer init after a preparation replaces its identity`() {
        val prepared = prepared()
        core.init(RouterEngines.FUNCTION_GEMMA, "toy prompt", tools, null)
        val after = core.state.snapshot()
        assertNotEquals(prepared.initGeneration, after.initGeneration)
        assertFalse(after.sessionPrepared)
        assertNotEquals(prepared.systemPromptSha256, after.systemPromptSha256)
    }

    @Test
    fun `a successful reset keeps the initialization under a new generation`() {
        val before = prepared()
        assertFalse(core.reset(RouterEngines.FUNCTION_GEMMA).has("code"))
        val after = core.state.snapshot()
        assertTrue(after.initialized)
        assertTrue(after.sessionPrepared)
        assertEquals(before.systemPromptSha256, after.systemPromptSha256)
        assertTrue(after.initGeneration > before.initGeneration)
    }

    @Test
    fun `a failed reset leaves the host uninitialized`() {
        prepared()
        driver.resetFails = RouterResultCodes.ERR_RESET
        assertEquals(RouterResultCodes.ERR_RESET, core.reset(RouterEngines.FUNCTION_GEMMA).getString("code"))
        val after = core.state.snapshot()
        assertTrue(after.modelLoaded)
        assertFalse(after.initialized)
    }

    // ── service instance identity ────────────────────────────────────────────────

    @Test
    fun `a recreated service instance in the same process has a different identity`() {
        prepared()
        core.state.retire()
        val next = RouterHostCore("instance-b", 4100, root, driver)
        val a = core.state.snapshot()
        val b = next.state.snapshot()
        assertEquals(a.pid, b.pid)
        assertNotEquals(a.instanceId, b.instanceId)
        assertTrue(a.retired)
        assertFalse(a.initialized)
        assertFalse(b.modelLoaded)
    }

    @Test
    fun `a token from a superseded mutation cannot publish`() {
        val stale = core.state.beginLoad()
        core.state.beginLoad()
        assertFalse(core.state.publishLoaded(stale, RouterEngines.FUNCTION_GEMMA, artifact.path))
        assertFalse(core.state.snapshot().modelLoaded)
    }

    @Test
    fun `a retired instance publishes nothing`() {
        val token = core.state.beginLoad()
        core.state.retire()
        assertFalse(core.state.publishLoaded(token, RouterEngines.FUNCTION_GEMMA, artifact.path))
    }

    // ── host-control v1 prepare ───────────────────────────────────────────────────

    @Test
    fun `prepare verifies, loads and initializes, and reports what it observed`() {
        val reply = core.prepare(request())
        assertEquals("req-1", reply.getString("requestId"))
        assertTrue(reply.getBoolean("prepared"))
        assertEquals(listOf("load functiongemma", "init functiongemma"), driver.calls)

        val s = core.state.snapshot()
        assertEquals(RouterEngines.FUNCTION_GEMMA, s.engine)
        assertEquals(artifact.path, s.modelPath)
        assertEquals(artifactSha, s.artifact?.sha256)
        assertEquals(artifact.length(), s.artifact?.sizeBytes)
        assertEquals(RouterSha256.ofUtf8(prompt), s.systemPromptSha256)
        assertEquals(RouterSha256.ofUtf8(tools), s.toolSurfaceSha256)
        assertTrue(s.sessionPrepared)

        val json = s.toJson()
        assertEquals(1, json.getInt("version"))
        assertEquals("service-observed", json.getString("evidence"))
        assertEquals("instance-a", json.getString("instanceId"))
    }

    @Test
    fun `a missing or unsupported host-control version is refused before anything runs`() {
        for (version in listOf(null, 2, "1")) {
            val reply = core.prepare(request(version = version))
            assertEquals(RouterResultCodes.ERR_HOST_CONTROL_UNSUPPORTED, reply.getString("code"))
        }
        assertTrue(driver.calls.isEmpty())
    }

    @Test
    fun `prompt or tool bytes that do not hash to both contracts are refused before the file is read`() {
        val wrong = RouterSha256.ofUtf8("a different prompt")
        for (r in listOf(
            request(contractPrompt = wrong),
            request(manifestPrompt = wrong),
            request(contractTools = wrong),
            request(manifestTools = wrong),
        )) {
            assertEquals(RouterResultCodes.ERR_CONTRACT_MISMATCH, core.prepare(r).getString("code"))
        }
        assertTrue(driver.calls.isEmpty())
        assertFalse(core.state.snapshot().initialized)
    }

    @Test
    fun `a caller's expected digest is never reported as observed`() {
        // The request's digests are all the same value; the identity reports the
        // service's own hash of the bytes, which differs.
        val claimed = "0".repeat(64)
        core.prepare(request(contractPrompt = claimed, manifestPrompt = claimed))
        assertNull(core.state.snapshot().systemPromptSha256)
    }

    @Test
    fun `an artifact whose bytes are not the verified slot's is refused and not loaded`() {
        val reply = core.prepare(request(sha = "f".repeat(64)))
        assertEquals(RouterResultCodes.ERR_ARTIFACT_MISMATCH, reply.getString("code"))
        assertTrue(driver.calls.isEmpty())

        val sized = core.prepare(request(size = artifact.length() + 1))
        assertEquals(RouterResultCodes.ERR_ARTIFACT_MISMATCH, sized.getString("code"))
        assertTrue(driver.calls.isEmpty())
    }

    @Test
    fun `a path outside the router storage is refused`() {
        val outside = File(temp.root, "elsewhere.litertlm").apply { writeBytes(artifact.readBytes()) }
        val escaping = artifact.parentFile!!.path + File.separator + ".." + File.separator + artifact.name
        for (path in listOf(outside.path, escaping, "relative/path.litertlm", "file://${artifact.path}")) {
            assertEquals(path, RouterResultCodes.ERR_ARTIFACT_PATH, core.prepare(request(path = path)).getString("code"))
        }
        assertTrue(driver.calls.isEmpty())
    }

    @Test
    fun `an artifact for another engine's storage is refused`() {
        val reply = core.prepare(request(engine = RouterEngines.NEEDLE))
        assertEquals(RouterResultCodes.ERR_ARTIFACT_PATH, reply.getString("code"))
        assertTrue(driver.calls.isEmpty())
    }

    @Test
    fun `an artifact that changes while it loads is not published, and the engine is released`() {
        driver.duringLoad = { artifact.appendBytes(byteArrayOf(1, 2, 3)) }
        val reply = core.prepare(request())
        assertEquals(RouterResultCodes.ERR_ARTIFACT_CHANGED, reply.getString("code"))
        assertEquals(listOf(RouterEngines.FUNCTION_GEMMA), driver.released)
        val s = core.state.snapshot()
        assertFalse(s.modelLoaded)
        assertFalse(s.sessionPrepared)
    }

    @Test
    fun `an artifact that changes under an engine that cannot release stays loaded but unverified`() {
        driver.releasable = false
        driver.duringLoad = { artifact.writeBytes(artifact.readBytes().also { it[100] = (it[100] + 1).toByte() }) }
        assertEquals(RouterResultCodes.ERR_ARTIFACT_CHANGED, core.prepare(request()).getString("code"))
        val s = core.state.snapshot()
        assertTrue(s.modelLoaded)
        assertNull(s.artifact)
        assertFalse(s.initialized)
    }

    @Test
    fun `a failed init during prepare leaves a verified load and no session`() {
        driver.initFails = RouterResultCodes.ERR_INIT
        assertEquals(RouterResultCodes.ERR_INIT, core.prepare(request()).getString("code"))
        val s = core.state.snapshot()
        assertTrue(s.modelLoaded)
        assertEquals(artifactSha, s.artifact?.sha256)
        assertFalse(s.initialized)
        assertFalse(s.sessionPrepared)
    }

    @Test
    fun `a failed load during prepare reports the engine's code and nothing loaded`() {
        driver.loadFails = RouterResultCodes.ERR_MODEL_LOAD
        val reply = core.prepare(request())
        assertEquals(RouterResultCodes.ERR_MODEL_LOAD, reply.getString("code"))
        assertEquals("req-1", reply.getString("requestId"))
        assertFalse(core.state.snapshot().modelLoaded)
    }

    @Test
    fun `a process holding weights it cannot release is refused for preparation`() {
        driver.stuck = setOf(RouterEngines.NEEDLE)
        assertEquals(RouterResultCodes.ERR_ENGINE_UNSUPPORTED, core.prepare(request()).getString("code"))
        assertTrue(driver.calls.isEmpty())
    }

    @Test
    fun `a failed prepare invalidates an earlier prepared session`() {
        val before = prepared()
        core.prepare(request(sha = "f".repeat(64)))
        val after = core.state.snapshot()
        assertFalse(after.sessionPrepared)
        assertFalse(after.modelLoaded)
        assertTrue(after.initGeneration > before.initGeneration)
    }
}
