package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The gate that used to be `if (!NeedleNative.available)`.
 *
 * Everything here is about one property: **one engine's absence must not answer
 * for another**. That property is invisible from outside the process — a refusal
 * looks the same whichever engine produced it — and it is breakable by a one-word
 * edit, which is exactly the combination that earns a test.
 */
class RouterEngineAvailabilityTest {

    private val needleOk = { EngineAvailability.OK }
    private val needleBroken = { EngineAvailability.unavailable("liblodnarb_needle_jni not loaded") }
    private val gemmaOk = { EngineAvailability.OK }
    private val gemmaBroken = { EngineAvailability.unavailable("liblitertlm_jni not loaded") }

    @Test
    fun `a needle request is answered by needle`() {
        val result = RouterEngineAvailability.resolve(RouterEngines.NEEDLE, needleOk, gemmaBroken)
        assertTrue(result.available)
        assertNull(result.failure)
    }

    @Test
    fun `a functiongemma request is answered by functiongemma`() {
        val result = RouterEngineAvailability.resolve(
            RouterEngines.FUNCTION_GEMMA,
            needleBroken,
            gemmaOk,
        )
        assertTrue(result.available)
        assertNull(result.failure)
    }

    /**
     * The regression this whole file exists for.
     *
     * The Needle vendor drop is arm64-v8a only, so on any other ABI
     * `liblodnarb_needle_jni.so` is absent by construction while LiteRT-LM's own
     * library is right there in the APK. Under the old global gate that device had
     * no working router at all, and the refusal named the wrong library.
     */
    @Test
    fun `needle being unavailable does not block functiongemma`() {
        val result = RouterEngineAvailability.resolve(
            RouterEngines.FUNCTION_GEMMA,
            needleBroken,
            gemmaOk,
        )
        assertTrue("FunctionGemma must not be refused for Needle's absence", result.available)
    }

    @Test
    fun `functiongemma being unavailable does not block needle`() {
        val result = RouterEngineAvailability.resolve(RouterEngines.NEEDLE, needleOk, gemmaBroken)
        assertTrue("Needle must not be refused for FunctionGemma's absence", result.available)
    }

    @Test
    fun `an unavailable engine reports its own reason`() {
        val result = RouterEngineAvailability.resolve(
            RouterEngines.FUNCTION_GEMMA,
            needleOk,
            gemmaBroken,
        )
        assertFalse(result.available)
        assertEquals("liblitertlm_jni not loaded", result.failure)
    }

    /**
     * Not merely an efficiency claim.
     *
     * Reading a member of either adapter runs its class initializer, which loads a
     * native library into `:router` — the process whose entire reason for existing
     * is that what loads there stays there for its lifetime. A gate that asked both
     * would put LiteRT-LM's ~20 MB library into every Needle-only session.
     */
    @Test
    fun `resolving one engine never touches the other runtime`() {
        var needleAsked = 0
        var gemmaAsked = 0

        RouterEngineAvailability.resolve(
            RouterEngines.NEEDLE,
            { needleAsked++; EngineAvailability.OK },
            { gemmaAsked++; EngineAvailability.OK },
        )
        assertEquals(1, needleAsked)
        assertEquals("FunctionGemma's runtime must not be probed for a Needle call", 0, gemmaAsked)

        RouterEngineAvailability.resolve(
            RouterEngines.FUNCTION_GEMMA,
            { needleAsked++; EngineAvailability.OK },
            { gemmaAsked++; EngineAvailability.OK },
        )
        assertEquals(1, needleAsked)
        assertEquals(1, gemmaAsked)
    }

    /**
     * An engine this build does not host is a COMPILE-TIME fact.
     *
     * It must not reach either runtime, and its refusal must not read as a library
     * failure: one sends a reader to the build configuration, the other to the
     * device, and only one of them is ever right.
     */
    @Test
    fun `an unhosted engine is refused without asking any runtime`() {
        var asked = 0
        val bump = { asked++; EngineAvailability.OK }

        for (engine in listOf("gpt5", "", null)) {
            val result = RouterEngineAvailability.resolve(engine, bump, bump)
            assertFalse(result.available)
            assertTrue(
                "the refusal must name what was asked for and what is hosted: ${result.failure}",
                result.failure!!.contains("does not host"),
            )
        }
        assertEquals(0, asked)
    }

    @Test
    fun `both engines this build ships are hosted`() {
        // Guards the other direction of the same list: an engine with a dispatch
        // branch and an adapter that was never added to HOSTED is refused at the
        // door, and the refusal is indistinguishable from a build that has neither.
        assertTrue(RouterEngines.hosts(RouterEngines.NEEDLE))
        assertTrue(RouterEngines.hosts(RouterEngines.FUNCTION_GEMMA))
        assertEquals(2, RouterEngines.HOSTED.size)
    }
}
