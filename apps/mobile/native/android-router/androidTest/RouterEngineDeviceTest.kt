package com.postcog.lodnarb

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.IBinder
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * The on-device check. The only place any of this is actually true.
 *
 * WHAT IT PROVES THAT NOTHING ELSE CAN
 *
 * The JVM tests cover the rules and the build covers the linking. Neither can
 * answer the two questions that decide whether this lane exists at all:
 *
 *   1. does a `.litertlm` open through LiteRT-LM on a real device, in the real
 *      `:router` process, reached over the real Binder boundary; and
 *   2. does a completion come back as protocol v3's normalized `decision`.
 *
 * So this test binds the actual service, over the actual AIDL interface, and reads
 * the actual envelopes. It asserts nothing about routing QUALITY — which tool a
 * given sentence should produce is the eval corpus's question
 * (`docs/router-model-contract.md` §10) and a model this test happens to find on
 * the device is not evidence about the model LODNARB will ship.
 *
 * IT RUNS PER ENGINE, AND THAT IS THE POINT
 *
 * The Needle vendor drop is arm64-v8a only and LiteRT-LM's AAR carries arm64-v8a
 * and x86_64. So on an x86_64 emulator exactly one engine has a library, which is
 * the sharpest possible test of the per-engine availability gate: FunctionGemma
 * must work while Needle reports its own library missing, under a code that names
 * that library rather than the engine selection.
 *
 * HOW TO RUN IT
 *
 *   adb push <router>.litertlm /data/local/tmp/vesta-router.litertlm
 *   ./gradlew :app:installDebug :app:installDebugAndroidTest
 *   adb shell am instrument -w \
 *     -e modelPath /data/local/tmp/vesta-router.litertlm \
 *     com.postcog.lodnarb.test/androidx.test.runner.AndroidJUnitRunner
 *
 * `/data/local/tmp` rather than the app's external files directory, and the path
 * passed as an argument rather than assumed. Two reasons, one practical and one
 * about what is being tested:
 *
 *   - a file `adb push`ed into `Android/data/<pkg>/files` is created by the shell
 *     user and is not reliably readable by the app through the storage layer — on
 *     the emulator this test was written against, it is not. `/data/local/tmp` is
 *     world-traversable and a pushed file is world-readable, so the app can open it
 *     by absolute path;
 *   - an explicit absolute path is the PRODUCTION path. The development convention
 *     in `LodnarbRouterModule` is a developer convenience that exists only until the
 *     router-model install path does; a test that could only work through it would
 *     be testing the convenience.
 *
 * `./gradlew :app:connectedDebugAndroidTest` also works, minus the argument, and
 * falls back to the development convention. With neither, the FunctionGemma cases
 * SKIP rather than fail: a skip says "not checked", which is the truth; a pass
 * would say "checked and fine", which would not be.
 */
class RouterEngineDeviceTest {

    private companion object {
        const val BIND_TIMEOUT_SECONDS = 20L

        /** Generous: a cold artifact open on an emulator is not a fast operation. */
        const val LOAD_TIMEOUT_SECONDS = 180L
        const val CALL_TIMEOUT_SECONDS = 120L

        /** Logcat tag the packaging smoke test writes its envelopes under. */
        const val SMOKE_TAG = "LodnarbRouterSmoke"

        /**
         * Logcat tag for the deployed-artifact run on its own canonical input.
         *
         * A separate tag from SMOKE_TAG because the two runs answer different
         * questions: SMOKE_TAG is packaging against a deliberate subset surface,
         * this one is a RELEASED model against the exact bytes its manifest
         * declares. Reading one as the other would credit a tuned model with a
         * stock model's result, or the reverse.
         */
        const val CANON_TAG = "LodnarbRouterCanon"

        /**
         * The four shapes one run has to cover, named so a log line is readable.
         *
         * A complete action, ordinary conversation, an action missing its required
         * argument, and an action naming two people. The last two are the ones the
         * deterministic layer has to refuse rather than guess at, and a model that
         * answers them with a confident single call is exactly what
         * `lib/guards/` and `lib/router/grounding.ts` are for.
         */
        val SMOKE_CASES: List<Pair<String, String>> = listOf(
            "A" to "Set a timer for 10 minutes.",
            "B" to "How many minutes are in an hour?",
            "C" to "Set a timer.",
            "D" to "Call Irene or Tommaso.",
        )

        /**
         * LODNARB-shaped tool schemas, deliberately a SUBSET and deliberately real.
         *
         * Real names and real argument names, because the whole claim being tested is
         * that what comes back is expressed in LODNARB's terms. A subset, because this
         * is a runtime check and not an eval run — the full surface lives in
         * `lib/tools/tool-registry.ts` and is sent by the app.
         */
        val TOOLS_JSON: String = JSONArray()
            .put(
                JSONObject()
                    .put("name", "set_timer")
                    .put("description", "Start a countdown timer for a duration the user gave.")
                    .put(
                        "parameters",
                        JSONObject()
                            .put("type", "object")
                            .put(
                                "properties",
                                JSONObject().put(
                                    "minutes",
                                    JSONObject()
                                        .put("type", "integer")
                                        .put("description", "How long the timer runs, in minutes."),
                                ),
                            )
                            .put("required", JSONArray().put("minutes")),
                    ),
            )
            .put(
                JSONObject()
                    .put("name", "set_alarm")
                    .put("description", "Set an alarm for a clock time the user gave.")
                    .put(
                        "parameters",
                        JSONObject()
                            .put("type", "object")
                            .put(
                                "properties",
                                JSONObject().put(
                                    "time",
                                    JSONObject()
                                        .put("type", "string")
                                        .put("description", "Clock time in 24-hour HH:MM form."),
                                ),
                            )
                            .put("required", JSONArray().put("time")),
                    ),
            )
            .toString()

        const val SYSTEM_PROMPT =
            "You control a phone. Route the user's request to a tool when one fits, " +
                "and answer as chat when none does."

        /**
         * Protocol 3's frozen reference instant, as a CONSTANT.
         *
         * A literal rather than `OffsetDateTime.now()` for the reason the protocol
         * exists: the turn's instant is captured once and travels with the request,
         * and a test that read a clock would be a test whose input changed between
         * runs. Europe/Rome was at +02:00 on this date, which is the agreement
         * `RouterTemporalContext.problem` checks and refuses.
         */
        const val REFERENCE_TIME = "2026-09-28T09:15:00+02:00"
        const val TIME_ZONE = "Europe/Rome"
    }

    private lateinit var context: Context
    private var router: ILodnarbRouter? = null
    private var connection: ServiceConnection? = null

    @Before
    fun bind() {
        context = InstrumentationRegistry.getInstrumentation().targetContext
        val latch = CountDownLatch(1)
        val bound = AtomicReference<ILodnarbRouter?>()
        val conn = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
                bound.set(ILodnarbRouter.Stub.asInterface(binder))
                latch.countDown()
            }

            override fun onServiceDisconnected(name: ComponentName?) {
                bound.set(null)
            }
        }
        connection = conn
        assertTrue(
            "bindService refused",
            context.bindService(
                Intent(context, LodnarbRouterService::class.java),
                conn,
                Context.BIND_AUTO_CREATE,
            ),
        )
        assertTrue(
            "the :router process did not connect",
            latch.await(BIND_TIMEOUT_SECONDS, TimeUnit.SECONDS),
        )
        router = bound.get()
    }

    @After
    fun unbind() {
        connection?.let { runCatching { context.unbindService(it) } }
        connection = null
        router = null
    }

    // ---- the process, and what it says it hosts -------------------------------

    @Test
    fun theRouterRunsInItsOwnProcess() {
        val remote = router!!
        assertNotEquals(
            "the router must not share the main process",
            android.os.Process.myPid(),
            remote.pid(),
        )
    }

    @Test
    fun hostedEnginesIncludesBothAndTheProtocolIsThree() {
        val status = JSONObject(router!!.status())
        val hosted = status.getJSONArray("hostedEngines")
        val names = (0 until hosted.length()).map { hosted.getString(it) }
        assertTrue("needle must be hosted", names.contains("needle"))
        assertTrue("functiongemma must be hosted", names.contains("functiongemma"))
        // 3, because `complete` now carries the turn's frozen reference instant.
        // The number is asserted rather than read from a constant on purpose: a
        // protocol change that did not also change this line would be a change no
        // client was told about.
        assertEquals(3, status.getInt("protocolVersion"))
    }

    @Test
    fun anEngineThisBuildDoesNotHostIsRefusedByName() {
        val envelope = load("gpt5", "/data/local/tmp/nope")
        assertEquals("ERR_ENGINE_UNSUPPORTED", envelope.getString("code"))
        assertTrue(envelope.getString("error").contains("does not host"))
    }

    // ---- per-engine availability, on a real ABI -------------------------------

    /**
     * The regression the per-engine gate exists for, observed rather than argued.
     *
     * On an ABI Needle is not vendored for, a Needle call reports Needle's library
     * missing — and a FunctionGemma call on the very same bound service still runs.
     * Under the old single `if (!NeedleNative.available)` gate the second half of
     * that sentence was false.
     */
    @Test
    fun needleAndFunctionGemmaAnswerForThemselves() {
        val needle = load("needle", "/data/local/tmp/absent.cact")
        // Either the library is missing (ERR_NATIVE_LIBRARY) or it is present and the
        // artifact is not (ERR_MODEL_MISSING). Both are honest and neither is the
        // other engine's problem; what must never happen is a code naming the engine
        // selection, because nothing is wrong with the selection.
        assertNotEquals("ERR_ENGINE_UNSUPPORTED", needle.getString("code"))
        assertTrue(
            "unexpected Needle code: ${needle.getString("code")} ${needle.optString("error")}",
            needle.getString("code") in setOf("ERR_NATIVE_LIBRARY", "ERR_MODEL_MISSING"),
        )

        val artifact = functionGemmaArtifact()
        assumeTrue("no FunctionGemma artifact: ${artifactHint()}", artifact != null)

        val gemma = load("functiongemma", artifact!!.absolutePath)
        assertEquals(
            "FunctionGemma must not be refused for Needle's state: " +
                "${gemma.getString("code")} ${gemma.optString("error")}",
            "OK",
            gemma.getString("code"),
        )
    }

    @Test
    fun aMissingArtifactIsRefusedBeforeTheRuntimeIsAsked() {
        val envelope = load("functiongemma", "/data/local/tmp/not-a-model.litertlm")
        assertEquals("ERR_MODEL_MISSING", envelope.getString("code"))
    }

    /**
     * A real file that is not a model — the mistake a path argument invites.
     *
     * This case is why `FunctionGemmaNative` reads eight bytes before it hands the
     * path over. LiteRT-LM does not RETURN an error for an unreadable artifact; it
     * aborts the process (`litert_lm_loader.h:93 Check failed: Initialize() is OK`,
     * `Fatal signal 6 (SIGABRT) ... com.postcog.lodnarb:router`, observed here on
     * 2026-09-24). Without the header check this test did not fail — it HUNG, for
     * the full timeout, because the process that owed it a callback was gone.
     *
     * So the assertion is that an answer comes back at all, and that it is the
     * right one.
     */
    @Test
    fun anArtifactThatIsNotAModelIsALoadFailureAndNotACrash() {
        val decoy = File(context.cacheDir, "decoy.litertlm")
        decoy.writeText("this is not a litertlm bundle")
        try {
            val envelope = load("functiongemma", decoy.absolutePath)
            assertNotEquals("a junk artifact must not load", "OK", envelope.getString("code"))
            assertEquals(
                "a junk artifact must be refused, not fatal: ${envelope.optString("error")}",
                "ERR_MODEL_LOAD",
                envelope.getString("code"),
            )
            assertTrue(
                "the refusal should name what was wrong: ${envelope.getString("error")}",
                envelope.getString("error").contains("LITERTLM"),
            )
        } finally {
            decoy.delete()
        }
    }

    // ---- the whole path: load → init → complete → decision --------------------

    /**
     * The claim this entire task rests on.
     *
     * A real `.litertlm`, opened by LiteRT-LM in `:router`, given LODNARB's own tool
     * schemas, asked a real question, answering with protocol v3's normalized
     * `decision` — and no `raw`, which is the rule for every engine but Needle.
     */
    @Test
    fun functionGemmaLoadsInitializesAndReturnsANormalizedDecision() {
        val artifact = functionGemmaArtifact()
        assumeTrue("no FunctionGemma artifact: ${artifactHint()}", artifact != null)

        val loaded = load("functiongemma", artifact!!.absolutePath)
        assertEquals(
            "load: ${loaded.optString("error")}",
            "OK",
            loaded.getString("code"),
        )
        assertEquals("functiongemma", loaded.getString("engine"))
        // What actually executed it, not what was selected.
        assertEquals("CPU", loaded.getString("compute"))
        assertTrue(loaded.getLong("modelSizeBytes") > 0)

        val initialized = call(CALL_TIMEOUT_SECONDS) { cb ->
            router!!.initRouter("functiongemma", SYSTEM_PROMPT, TOOLS_JSON, null, cb)
        }
        assertEquals(
            "init: ${initialized.optString("error")}",
            "OK",
            initialized.getString("code"),
        )
        assertEquals("functiongemma", initialized.getString("engine"))
        val declared = initialized.getJSONArray("toolsDeclared")
        assertEquals(2, declared.length())
        // Absent, not zero. This LiteRT-LM release reports no prefix token count and
        // a 0 would read as "the tool schemas cost nothing", which is a claim.
        assertTrue("prefixTokens must be absent, not 0", !initialized.has("prefixTokens"))

        val completed = call(CALL_TIMEOUT_SECONDS) { cb ->
            router!!.complete("functiongemma", "Set a timer for 20 minutes.", REFERENCE_TIME, TIME_ZONE, 512, 65536, cb)
        }
        assertEquals(
            "complete: ${completed.optString("error")}",
            "OK",
            completed.getString("code"),
        )
        assertEquals("functiongemma", completed.getString("engine"))

        // `decision`, and NOT `raw`: docs/router-backends.md §4. Needle's raw output
        // is a documented compatibility exception and is not the pattern to copy.
        assertTrue("a normalizing engine must send `decision`", completed.has("decision"))
        assertTrue("an ordinary reply must not carry model text", !completed.has("raw"))

        val decision = completed.getJSONObject("decision")
        // Logged, because when this test fails on someone else's device the decision
        // it actually got is the first thing worth seeing. It is the NORMALIZED
        // block, not model text — no raw output is anywhere near this test.
        android.util.Log.i("LodnarbRouterDeviceTest", "decision=$decision")
        assertTrue(decision.has("calls"))
        assertTrue(decision.has("withheldCalls"))
        assertTrue(
            "no confidence anywhere on the wire",
            !completed.toString().contains("confidence"),
        )

        // Every call, if any, must be in LODNARB's own terms. WHICH call it is — or
        // whether there is one at all — is the corpus's question, not this test's:
        // a model found on a device is not evidence about the model LODNARB ships.
        val calls = decision.getJSONArray("calls")
        for (index in 0 until calls.length()) {
            val entry = calls.getJSONObject(index)
            assertTrue("call[$index] must name a tool", entry.getString("tool").isNotBlank())
            assertTrue("call[$index] must carry a parameter object", entry.has("parameters"))
        }
    }

    /**
     * A turn that follows a tool call must not inherit its conversation.
     *
     * LiteRT-LM refuses a second user message after an unanswered tool call
     * ("Tool call must be followed by a tool response") — and independently,
     * `docs/router-backends.md` §5 item 7 requires the host to be reset between
     * independent decisions. A second completion simply working is what says both
     * are satisfied.
     */
    @Test
    fun aSecondCompletionIsIndependentOfTheFirst() {
        val artifact = functionGemmaArtifact()
        assumeTrue("no FunctionGemma artifact: ${artifactHint()}", artifact != null)

        assertEquals("OK", load("functiongemma", artifact!!.absolutePath).getString("code"))
        assertEquals(
            "OK",
            call(CALL_TIMEOUT_SECONDS) { cb ->
                router!!.initRouter("functiongemma", SYSTEM_PROMPT, TOOLS_JSON, null, cb)
            }.getString("code"),
        )

        for (prompt in listOf("Set a timer for 20 minutes.", "Wake me at 7:30.", "How are you?")) {
            val envelope = call(CALL_TIMEOUT_SECONDS) { cb ->
                router!!.complete("functiongemma", prompt, REFERENCE_TIME, TIME_ZONE, 512, 65536, cb)
            }
            assertEquals(
                "\"$prompt\" failed: ${envelope.optString("error")}",
                "OK",
                envelope.getString("code"),
            )
        }
    }

    /**
     * The packaging smoke test: does a FunctionGemma artifact produce real
     * `Message.toolCalls` through this runtime's Conversation API?
     *
     * The three shapes the router contract distinguishes, each asserted for what
     * makes it different from the others rather than for routing quality:
     *
     *   - a request that names a tool AND its required argument must come back as a
     *     call, because that is the only outcome that proves the runtime parsed the
     *     `<start_function_call>` grammar into structured calls rather than handing
     *     back the text of one;
     *   - ordinary conversation must come back OK with NO calls. `OK` and not an
     *     error: `docs/router-backends.md` §4a is explicit that classifying a turn
     *     as chat is a decision, not a failure;
     *   - a request whose required argument is missing must still be a readable
     *     envelope. What the model proposes is the corpus's question; that the host
     *     can read the answer is this one's.
     *
     * Every envelope is logged whole, because the point of this test is the
     * evidence and not only the assertion.
     */
    @Test
    fun functionGemmaProducesStructuredToolCallsForEachRequestShape() {
        val artifact = functionGemmaArtifact()
        assumeTrue("no FunctionGemma artifact: ${artifactHint()}", artifact != null)

        assertEquals("OK", load("functiongemma", artifact!!.absolutePath).getString("code"))
        assertEquals(
            "OK",
            call(CALL_TIMEOUT_SECONDS) { cb ->
                router!!.initRouter("functiongemma", SYSTEM_PROMPT, TOOLS_JSON, null, cb)
            }.getString("code"),
        )

        // prompt to the call count it must produce, or null for "not asserted".
        //
        // A RANGE and not a number for the complete case, because how many calls a
        // request deserves is routing quality and belongs to the eval corpus. What
        // this test is entitled to assert is that at least one call came back
        // STRUCTURED — the stock model has been observed proposing a second,
        // fabricated call alongside the right one, which is a model result and not a
        // packaging one.
        val cases = listOf(
            Triple("complete", "Set a timer for 20 minutes.", 1..8),
            // NOT asserted, and the reason is measured rather than assumed: against
            // tool schema v2 the stock untrained model classifies a no-tool turn
            // correctly about a third of the time, and on this device it answered
            // "What do you think about the weather in general?" with a fabricated
            // set_timer AND a set_alarm whose time it lifted straight out of the
            // turn's [Time context: ...] block. That is the model's problem, which
            // the eval corpus scores and a fine-tune is meant to fix; the packaging
            // question this test asks is only whether the envelope is readable.
            Triple("no-tool", "What do you think about the weather in general?", null),
            Triple("incomplete", "Set an alarm.", null),
        )

        for ((shape, prompt, expectedCalls) in cases) {
            val envelope = call(CALL_TIMEOUT_SECONDS) { cb ->
                router!!.complete("functiongemma", prompt, REFERENCE_TIME, TIME_ZONE, 512, 65536, cb)
            }
            android.util.Log.i(SMOKE_TAG, "[$shape] <<$prompt>> -> $envelope")
            assertEquals(
                "[$shape] \"$prompt\" failed: ${envelope.optString("error")}",
                "OK",
                envelope.getString("code"),
            )
            assertTrue("[$shape] a normalizing engine must send `decision`", envelope.has("decision"))
            assertTrue("[$shape] an ordinary reply must not carry model text", !envelope.has("raw"))

            val calls = envelope.getJSONObject("decision").getJSONArray("calls")
            if (expectedCalls != null) {
                assertTrue(
                    "[$shape] call count ${calls.length()} outside $expectedCalls in $envelope",
                    calls.length() in expectedCalls,
                )
            }
            for (index in 0 until calls.length()) {
                val entry = calls.getJSONObject(index)
                assertTrue("[$shape] call[$index] must name a tool", entry.getString("tool").isNotBlank())
                assertTrue("[$shape] call[$index] must carry a parameter object", entry.has("parameters"))
            }
        }
    }

    @Test
    fun completingBeforeLoadingIsRefusedAsNotLoaded() {
        // A fresh :router process has nothing resident. If an earlier test in this
        // run already loaded something the process is reused, so this only asserts
        // when nothing is loaded — the alternative would be an order-dependent test.
        val status = JSONObject(router!!.status())
        assumeTrue("something is already loaded", !status.getBoolean("modelLoaded"))

        val envelope = call(CALL_TIMEOUT_SECONDS) { cb ->
            router!!.complete("functiongemma", "Set a timer for 20 minutes.", REFERENCE_TIME, TIME_ZONE, 512, 65536, cb)
        }
        assertEquals("ERR_NOT_LOADED", envelope.getString("code"))
    }

    /**
     * The deployed artifact, on the EXACT input its manifest pins.
     *
     * Every other FunctionGemma case here initializes the engine with this file's
     * own two-tool subset and a one-sentence instruction, which is the right input
     * for a PACKAGING question: does a `.litertlm` open, and is the envelope
     * readable. It is the wrong input for a question about a released model. A
     * tuned router is measured on one system prompt and one tool surface as exact
     * bytes, and `inferenceContract.systemPromptSha256` / `toolSurfaceSha256`
     * exist precisely so that sending anything else is detectable rather than
     * silent.
     *
     * So the bytes are not written here. They are produced by LODNARB's own
     * TypeScript - `routerEngineSystemPrompt("functiongemma")` and
     * `canonicalRouterToolSurface()`, the same two accessors
     * `deviceRouterEngineLoader.init` reads and `routerHostForThisBuild` digests -
     * and handed in as files. Restating either in Kotlin would create the second
     * copy that `lib/router/registry.ts` is the single source in order to prevent.
     *
     *   -e systemPromptPath <file>   the canonical instruction, verbatim
     *   -e toolsPath        <file>   the canonical ENGLISH tool surface, verbatim
     *
     * Absent, this SKIPS. A pass on substituted bytes would be a claim about a
     * model that was never run.
     *
     * It asserts the envelope and not the routing. WHICH tool each sentence
     * deserves is the eval corpus's question, and LODNARB's grounding and admission
     * screens are TypeScript that runs after this boundary; what this test is
     * entitled to say is that the released artifact opened, took its own input,
     * and answered in protocol v3's normalized form.
     */
    @Test
    fun theDeployedArtifactAnswersOnItsCanonicalInput() {
        val artifact = functionGemmaArtifact()
        assumeTrue("no FunctionGemma artifact: ${artifactHint()}", artifact != null)
        val promptFile = argumentFile("systemPromptPath")
        val toolsFile = argumentFile("toolsPath")
        assumeTrue(
            "pass -e systemPromptPath and -e toolsPath with LODNARB's canonical bytes",
            promptFile != null && toolsFile != null,
        )

        val prompt = promptFile!!.readText()
        val tools = toolsFile!!.readText()
        // Byte counts, logged before anything is sent: the manifest pins digests
        // over these exact bytes, so a transfer that added a trailing newline is
        // worth seeing here rather than inferring from a bad answer later.
        android.util.Log.i(
            CANON_TAG,
            "input promptBytes=${prompt.toByteArray(Charsets.UTF_8).size} " +
                "toolSurfaceBytes=${tools.toByteArray(Charsets.UTF_8).size} " +
                "artifact=${artifact!!.absolutePath} artifactBytes=${artifact.length()}",
        )

        val loaded = load("functiongemma", artifact.absolutePath)
        android.util.Log.i(CANON_TAG, "load -> $loaded")
        assertEquals("load: ${loaded.optString("error")}", "OK", loaded.getString("code"))
        assertEquals("functiongemma", loaded.getString("engine"))
        // What ran it, not what was asked for.
        assertEquals("CPU", loaded.getString("compute"))

        val initialized = call(CALL_TIMEOUT_SECONDS) { cb ->
            router!!.initRouter("functiongemma", prompt, tools, null, cb)
        }
        android.util.Log.i(CANON_TAG, "init -> $initialized")
        assertEquals("init: ${initialized.optString("error")}", "OK", initialized.getString("code"))
        // Every tool the canonical surface declares reached the engine. The count
        // is read from the surface rather than written down, so a surface that
        // grows a tool does not need this line edited.
        assertEquals(
            JSONArray(tools).length(),
            initialized.getJSONArray("toolsDeclared").length(),
        )

        for ((label, text) in SMOKE_CASES) {
            val envelope = call(CALL_TIMEOUT_SECONDS) { cb ->
                router!!.complete(
                    "functiongemma",
                    text,
                    REFERENCE_TIME,
                    TIME_ZONE,
                    512,
                    65536,
                    cb,
                )
            }
            android.util.Log.i(CANON_TAG, "[$label] <<$text>> -> $envelope")
            assertEquals(
                "[$label] failed: ${envelope.optString("error")}",
                "OK",
                envelope.getString("code"),
            )
            assertTrue("[$label] a normalizing engine must send `decision`", envelope.has("decision"))
            assertTrue("[$label] an ordinary reply must not carry model text", !envelope.has("raw"))
            val calls = envelope.getJSONObject("decision").getJSONArray("calls")
            for (index in 0 until calls.length()) {
                val entry = calls.getJSONObject(index)
                assertTrue("[$label] call[$index] must name a tool", entry.getString("tool").isNotBlank())
                assertTrue("[$label] call[$index] must carry a parameter object", entry.has("parameters"))
            }
        }

        // The process's own footprint, after four completions. Reported, not
        // asserted: a memory reading is evidence, and a threshold written here
        // would be a number nobody measured.
        android.util.Log.i(CANON_TAG, "status -> ${router!!.status()}")
    }

    // ---- plumbing --------------------------------------------------------------

    /**
     * An instrumentation argument that names a readable file, or null.
     *
     * Null is a SKIP at the call site, never a substituted default: the whole
     * point of passing canonical bytes in is that this file does not own them.
     */
    private fun argumentFile(name: String): File? {
        val supplied = InstrumentationRegistry.getArguments().getString(name)
        if (supplied.isNullOrBlank()) return null
        val file = File(supplied)
        assertTrue("-e $name does not name a readable file: $supplied", file.canRead())
        return file
    }

    private fun functionGemmaDir(): File =
        File(context.getExternalFilesDir(null), "functiongemma")

    /**
     * The artifact to test with: the `-e modelPath` argument, or the development
     * convention, or nothing.
     *
     * Nothing is a SKIP and never a pass. The argument wins because it is the
     * production shape — an absolute path the caller chose — and because a file
     * pushed into the app's external files directory is not reliably readable by
     * the app on every device.
     */
    private fun functionGemmaArtifact(): File? {
        val supplied = InstrumentationRegistry.getArguments().getString("modelPath")
        if (!supplied.isNullOrBlank()) {
            val file = File(supplied)
            assertTrue("modelPath does not name a readable file: $supplied", file.canRead())
            return file
        }
        return functionGemmaDir()
            .listFiles { file -> file.isFile && file.name.endsWith(".litertlm", true) }
            ?.sortedBy { it.name }
            ?.firstOrNull()
    }

    /** Where the skip message points. Names both possibilities, so a skip is actionable. */
    private fun artifactHint(): String =
        "pass -e modelPath <absolute path>, or push a .litertlm to ${functionGemmaDir()}"

    private fun load(engine: String, path: String): JSONObject =
        call(LOAD_TIMEOUT_SECONDS) { cb -> router!!.loadModel(engine, path, cb) }

    private fun call(timeoutSeconds: Long, dispatch: (ILodnarbRouterCallback) -> Unit): JSONObject {
        val latch = CountDownLatch(1)
        val result = AtomicReference<String?>()
        dispatch(object : ILodnarbRouterCallback.Stub() {
            override fun onResult(resultJson: String?) {
                result.set(resultJson)
                latch.countDown()
            }
        })
        assertTrue(
            "no envelope within ${timeoutSeconds}s",
            latch.await(timeoutSeconds, TimeUnit.SECONDS),
        )
        return JSONObject(result.get()!!)
    }
}
