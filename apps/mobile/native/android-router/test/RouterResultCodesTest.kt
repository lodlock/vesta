package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

/**
 * Which failure gets reported as what.
 *
 * Downstream every one of these codes has the same effect — `RouterProposal.status`
 * becomes `"error"` and the turn escalates to the chat model — so nothing a USER
 * sees depends on getting this right. Everything a DEVELOPER sees does: a
 * diagnostics row, a bug report and an eval run all read the code, and once a turn
 * is over nothing can recover the distinction the code threw away.
 *
 * `docs/router-backends.md` §4a states the three rules these assertions enforce.
 */
class RouterResultCodesTest {

    /** A `.litertlm` that would not open. */
    @Test
    fun `a load failure is a load failure`() {
        assertEquals("ERR_MODEL_LOAD", RouterResultCodes.forStage(FunctionGemmaStage.LOAD))
    }

    /** The runtime's library is not present for this ABI. */
    @Test
    fun `a missing native library names the library, not the engine choice`() {
        // NOT ERR_ENGINE_UNSUPPORTED. That code asserts something about what the
        // BUILD hosts, and Settings, probe() and the hostedEngines report all read
        // it that way — reporting a device/ABI fact under it sends a reader to the
        // build configuration for a problem that is not there (§4a rule 2).
        assertEquals("ERR_NATIVE_LIBRARY", RouterResultCodes.forStage(FunctionGemmaStage.LIBRARY))
        assertNotEquals(
            RouterResultCodes.ERR_ENGINE_UNSUPPORTED,
            RouterResultCodes.forStage(FunctionGemmaStage.LIBRARY),
        )
    }

    @Test
    fun `a rejected tool schema is an init failure`() {
        assertEquals("ERR_INIT", RouterResultCodes.forStage(FunctionGemmaStage.INIT))
    }

    /** The engine was loaded and the run itself failed. */
    @Test
    fun `a runtime failure is ERR_ENGINE_FAILED`() {
        assertEquals("ERR_ENGINE_FAILED", RouterResultCodes.forStage(FunctionGemmaStage.INFERENCE))
    }

    /** It ran, and what came back could not be read. */
    @Test
    fun `unreadable output is ERR_MALFORMED_OUTPUT`() {
        assertEquals("ERR_MALFORMED_OUTPUT", RouterResultCodes.forStage(FunctionGemmaStage.OUTPUT))
    }

    /**
     * The rule that is easiest to break by accident.
     *
     * "It did not run" and "it ran and produced nonsense" lead to different
     * investigations: the first to the host's log and the runtime, the second to the
     * model, the prompt and the eval corpus.
     */
    @Test
    fun `a failed run and unreadable output are never the same code`() {
        assertNotEquals(
            RouterResultCodes.forStage(FunctionGemmaStage.INFERENCE),
            RouterResultCodes.forStage(FunctionGemmaStage.OUTPUT),
        )
    }

    /**
     * And none of them is OK.
     *
     * A failed run reported as `OK` with an empty decision is indistinguishable from
     * a successful classification of conversation, and only one of them is a bug
     * (§4a rule 1).
     */
    @Test
    fun `no failure stage is ever reported as success`() {
        for (stage in FunctionGemmaStage.entries) {
            assertNotEquals(
                "stage $stage must not report success",
                RouterResultCodes.OK,
                RouterResultCodes.forStage(stage),
            )
        }
    }

    @Test
    fun `every stage has a code`() {
        // The mapping is a total `when`, so this is really a guard on the enum: a
        // stage added without a code is a compile error, and a stage added without a
        // TEST is this assertion failing on the count.
        assertEquals(6, FunctionGemmaStage.entries.size)
    }

    /** Two calls inside the adapter at once: serialization is broken, never a retry. */
    @Test
    fun `an overlapping FunctionGemma call is ERR_CONCURRENT, as Needle's is`() {
        assertEquals("ERR_CONCURRENT", RouterResultCodes.forStage(FunctionGemmaStage.CONCURRENT))
        assertEquals(RouterResultCodes.ERR_CONCURRENT, RouterResultCodes.forStage(FunctionGemmaStage.CONCURRENT))
    }
}
