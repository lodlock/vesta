package com.postcog.lodnarb

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What FunctionGemma's output is allowed to become.
 *
 * This is the part of the lane that decides whether a device alarm gets armed from
 * a model's words, so it is the part that gets tested. Every case below is about
 * one of three distinctions that `docs/router-backends.md` §4a insists must never
 * collapse:
 *
 *   - "it ran and decided there was nothing to do"  → OK, empty calls
 *   - "it ran and produced something unreadable"    → ERR_MALFORMED_OUTPUT
 *   - "it did not run"                              → ERR_ENGINE_FAILED (elsewhere)
 *
 * Downstream all three escalate to the chat model and the user sees no difference,
 * which is exactly what makes collapsing them tempting and exactly why it is wrong:
 * afterwards nothing can separate them again.
 */
class FunctionGemmaDecisionTest {

    private fun call(name: String?, args: Map<String, Any?>?) =
        FunctionGemmaDecision.RawCall(name, args)

    private fun decisionOf(result: FunctionGemmaDecision.Result): JSONObject {
        assertTrue(
            "expected a readable decision, got $result",
            result is FunctionGemmaDecision.Result.Decision,
        )
        return (result as FunctionGemmaDecision.Result.Decision).json
    }

    private fun malformed(result: FunctionGemmaDecision.Result): String {
        assertTrue(
            "expected a refusal, got $result",
            result is FunctionGemmaDecision.Result.Malformed,
        )
        return (result as FunctionGemmaDecision.Result.Malformed).reason
    }

    // ---- the happy path, in LODNARB's own terms ---------------------------------

    @Test
    fun `a call becomes tool and parameters`() {
        val json = decisionOf(
            FunctionGemmaDecision.normalize(
                listOf(call("set_timer", mapOf("minutes" to 20))),
                null,
            ),
        )

        val calls = json.getJSONArray("calls")
        assertEquals(1, calls.length())
        val first = calls.getJSONObject(0)
        // `tool` and `parameters`, not `name` and `arguments`: the envelope reader
        // in lib/router/envelope.ts drops an entry with no string `tool`, so getting
        // this wrong is a silent no-call rather than an error.
        assertEquals("set_timer", first.getString("tool"))
        assertEquals(20, first.getJSONObject("parameters").getInt("minutes"))
        assertEquals(0, json.getJSONArray("withheldCalls").length())
    }

    @Test
    fun `a tool with no arguments is a legitimate call`() {
        // get_time and get_calendar_events have no required arguments at all, so an
        // empty parameter bag must not be mistaken for a broken one.
        val json = decisionOf(
            FunctionGemmaDecision.normalize(listOf(call("get_time", emptyMap())), null),
        )
        assertEquals("get_time", json.getJSONArray("calls").getJSONObject(0).getString("tool"))
        assertEquals(0, json.getJSONArray("calls").getJSONObject(0).getJSONObject("parameters").length())
    }

    @Test
    fun `several calls all survive`() {
        // LODNARB refuses a multi-call proposal, but it refuses it in decide.ts where
        // the refusal can say so. Dropping the extras here would make a two-action
        // proposal look like a one-action one that was simply acted on.
        val json = decisionOf(
            FunctionGemmaDecision.normalize(
                listOf(
                    call("set_timer", mapOf("minutes" to 5)),
                    call("set_alarm", mapOf("time" to "07:30")),
                ),
                null,
            ),
        )
        assertEquals(2, json.getJSONArray("calls").length())
    }

    @Test
    fun `values are passed through and never rewritten`() {
        // "two hours" arriving as minutes:2 is grounded and wrong by a factor of 60.
        // It is LODNARB's dispatcher that normalizes and the eval corpus that measures
        // it; a fix-up here would turn a measurable defect into a hidden one.
        val json = decisionOf(
            FunctionGemmaDecision.normalize(
                listOf(
                    call(
                        "send_sms",
                        mapOf(
                            "contact" to "+39 333 1234567",
                            "text" to "on my way",
                            "urgent" to true,
                            "retries" to 0,
                        ),
                    ),
                ),
                null,
            ),
        )
        val parameters = json.getJSONArray("calls").getJSONObject(0).getJSONObject("parameters")
        assertEquals("+39 333 1234567", parameters.getString("contact"))
        assertEquals("on my way", parameters.getString("text"))
        assertEquals(true, parameters.getBoolean("urgent"))
        assertEquals(0, parameters.getInt("retries"))
    }

    @Test
    fun `an unknown tool name travels unchanged`() {
        // No translation table, ever. A name this build cannot dispatch is a
        // model/app version skew, and the shared screen reports it as `unknown-tool`
        // — which blames the build rather than the user. Renaming it here would hide
        // the skew and dispatch something nobody asked for.
        val json = decisionOf(
            FunctionGemmaDecision.normalize(listOf(call("control_light", mapOf("room" to "kitchen"))), null),
        )
        assertEquals("control_light", json.getJSONArray("calls").getJSONObject(0).getString("tool"))
    }

    @Test
    fun `nested arguments survive as JSON`() {
        val json = decisionOf(
            FunctionGemmaDecision.normalize(
                listOf(call("create_event", mapOf("guests" to listOf("ana", "bo"), "meta" to mapOf("all_day" to false)))),
                null,
            ),
        )
        val parameters = json.getJSONArray("calls").getJSONObject(0).getJSONObject("parameters")
        assertEquals(2, parameters.getJSONArray("guests").length())
        assertEquals(false, parameters.getJSONObject("meta").getBoolean("all_day"))
    }

    // ---- no call is an ANSWER, not a failure ----------------------------------

    @Test
    fun `no calls and ordinary prose is a successful classification of conversation`() {
        val json = decisionOf(
            FunctionGemmaDecision.normalize(emptyList(), "I can't help with historical records."),
        )
        assertEquals(0, json.getJSONArray("calls").length())
        assertEquals(0, json.getJSONArray("withheldCalls").length())
    }

    @Test
    fun `no calls and no text at all is still a decision`() {
        val json = decisionOf(FunctionGemmaDecision.normalize(emptyList(), null))
        assertEquals(0, json.getJSONArray("calls").length())
    }

    // ---- malformed output -----------------------------------------------------

    @Test
    fun `an unparsed function-call envelope in the prose is malformed output`() {
        // The runtime parses FunctionGemma's grammar. Seeing the markers come back
        // as text means that parse did not happen — the model DID try to call
        // something, so reporting "it proposed nothing" would be a lie about the one
        // fact that matters.
        val reason = malformed(
            FunctionGemmaDecision.normalize(
                emptyList(),
                "${FunctionGemmaDecision.CALL_OPEN}call:set_alarm{time:07:30${FunctionGemmaDecision.CALL_CLOSE}",
            ),
        )
        assertTrue(reason.contains("function-call envelope"))
    }

    @Test
    fun `a closing marker alone is enough to refuse`() {
        malformed(
            FunctionGemmaDecision.normalize(emptyList(), "sure${FunctionGemmaDecision.CALL_CLOSE}"),
        )
    }

    @Test
    fun `a nameless call refuses the whole reply`() {
        for (name in listOf(null, "", "   ")) {
            val reason = malformed(
                FunctionGemmaDecision.normalize(listOf(call(name, mapOf("minutes" to 5))), null),
            )
            assertTrue(reason.contains("no tool name"))
        }
    }

    @Test
    fun `a nameless call in second position refuses the first one too`() {
        // Keeping the readable call and dropping the broken one would turn a reply
        // we cannot trust into a shorter reply that looks fine. We have no way to
        // know what else it got wrong.
        malformed(
            FunctionGemmaDecision.normalize(
                listOf(call("set_timer", mapOf("minutes" to 5)), call(null, emptyMap())),
                null,
            ),
        )
    }

    @Test
    fun `a call with no argument map is malformed rather than empty`() {
        // Substituting {} would be the LENIENT reading: it would make a broken
        // argument bag indistinguishable from a tool that legitimately takes none.
        val reason = malformed(FunctionGemmaDecision.normalize(listOf(call("set_timer", null)), null))
        assertTrue(reason.contains("argument map"))
    }

    @Test
    fun `a blank argument name is malformed`() {
        malformed(
            FunctionGemmaDecision.normalize(listOf(call("set_timer", mapOf("" to 5))), null),
        )
    }

    @Test
    fun `an argument value JSON cannot carry is malformed, never dropped`() {
        // A dropped argument is the worst outcome available here: the call still
        // looks complete and the screen sees a different value than the model
        // produced, or none where there was one.
        val reason = malformed(
            FunctionGemmaDecision.normalize(
                listOf(call("set_alarm", mapOf("time" to Any()))),
                null,
            ),
        )
        assertTrue(reason.contains("cannot be represented in JSON"))
    }

    @Test
    fun `a bad value nested inside a list is malformed`() {
        malformed(
            FunctionGemmaDecision.normalize(
                listOf(call("create_event", mapOf("guests" to listOf("ana", Any())))),
                null,
            ),
        )
    }

    // ---- what is NOT on the wire ----------------------------------------------

    @Test
    fun `the decision block carries no confidence and no raw text`() {
        // There is nowhere to put a confidence score and that is deliberate: on
        // device a fabricated 07:00 alarm time for "Wake me up." arrived at 1.00 and
        // was emitted. Raw model text is the host's own debug record, not IPC.
        val json = decisionOf(
            FunctionGemmaDecision.normalize(
                listOf(call("set_timer", mapOf("minutes" to 20))),
                "${FunctionGemmaDecision.CALL_OPEN}call:set_timer{minutes:20}${FunctionGemmaDecision.CALL_CLOSE}",
            ),
        )
        val serialized = json.toString()
        assertTrue(serialized.contains("\"calls\""))
        assertEquals(setOf("calls", "withheldCalls"), json.keys().asSequence().toSet())
        assertTrue("no confidence anywhere in the block", !serialized.contains("confidence"))
        assertTrue("no raw model text in the block", !serialized.contains(FunctionGemmaDecision.CALL_OPEN))
    }

    @Test
    fun `markers in the text are ignored when the runtime did parse the calls`() {
        // The detector is only a fallback for the case where NO call came back. A
        // successful parse whose text happens to echo the envelope is not a fault.
        val json = decisionOf(
            FunctionGemmaDecision.normalize(
                listOf(call("set_timer", mapOf("minutes" to 20))),
                "${FunctionGemmaDecision.CALL_OPEN}call:set_timer{minutes:20}${FunctionGemmaDecision.CALL_CLOSE}",
            ),
        )
        assertEquals(1, json.getJSONArray("calls").length())
    }
}
