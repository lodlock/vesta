package com.postcog.lodnarb

import org.json.JSONArray
import org.json.JSONObject

/**
 * FunctionGemma's output, turned into protocol v2's normalized `decision` block.
 *
 * WHY THIS IS A SEPARATE, PURE OBJECT
 *
 * Everything here is a function of its arguments: no Android, no LiteRT-LM, no
 * engine handle, no I/O. That is deliberate and it is the only reason the
 * normalization rules below are testable at all — `LodnarbRouterService` extends
 * android.app.Service and `FunctionGemmaNative` owns a native runtime, so neither
 * can be exercised in a JVM unit test. The rules that decide whether a real alarm
 * gets armed should not be the untested part of this lane.
 *
 * WHERE THE PARSE ACTUALLY HAPPENS, AND WHY IT IS NOT HERE
 *
 * FunctionGemma emits a special-token grammar:
 *
 *     <start_function_call>call:set_timer{minutes:20}<end_function_call>
 *
 * LiteRT-LM's own runtime tokenizes, decodes and parses that grammar and hands
 * the Kotlin API a structured `ToolCall(name, arguments)`. We use that parse
 * rather than writing a second one, for three reasons:
 *
 *   1. it is the runtime's own grammar, versioned with the runtime and with the
 *      `.litertlm` artifact's embedded prompt template — a hand-written copy in
 *      this file would be a second opinion that drifts the first time either moves;
 *   2. it is the same code path Google's own samples take, so a parse failure is
 *      reportable upstream rather than ours to guess at;
 *   3. it is verified: with `automaticToolCalling = false` the runtime returns the
 *      calls instead of executing them (see FunctionGemmaNative).
 *
 * So this object's job is the part that IS LODNARB's: turning the runtime's
 * `(name, Map<String, Any?>)` into `{tool, parameters}`, and deciding — strictly —
 * what is and is not readable.
 *
 * NO TRANSLATION TABLE, ON PURPOSE
 *
 * The tool names are LODNARB's own, because LODNARB's own tool schemas are what get
 * declared to the model (`FunctionGemmaNative.initRouter`). There is no mapping
 * from an engine vocabulary to LODNARB's here and there must never be one: a table
 * that renamed an engine's `timer` to LODNARB's `set_timer` would also be the place
 * someone later "fixes up" an argument, and `docs/router-backends.md` §5 is
 * explicit that unit fix-ups turn a measurable defect into a hidden one. A name
 * this build cannot dispatch travels unchanged and is refused by the shared screen
 * as `unknown-tool`, which is the honest answer to a model/app version skew.
 *
 * AND NO UNIT NORMALIZATION
 *
 * `"two hours"` arriving as `minutes: 2` is grounded and wrong by a factor of 60.
 * It is passed through exactly as the engine produced it: LODNARB's dispatcher
 * normalizes and the eval corpus measures. Nothing here rewrites a value.
 */
internal object FunctionGemmaDecision {

    /**
     * The markers FunctionGemma wraps a call in.
     *
     * Present here ONLY as a detector, never as a parser. If these appear in text
     * that came back as prose, the runtime failed to parse a call the model did
     * emit — and that is `ERR_MALFORMED_OUTPUT`, not "the model proposed nothing".
     * Collapsing those two is the failure `docs/router-backends.md` §4a rule 1
     * exists to prevent: downstream they look identical and only one is a bug.
     *
     * LODNARB does NOT then go and read the arguments out of the text itself.
     * Guessing at a time or a phone number that a parser has already choked on is
     * exactly the kind of confident wrongness this lane is built to refuse.
     */
    const val CALL_OPEN = "<start_function_call>"
    const val CALL_CLOSE = "<end_function_call>"

    /**
     * One call as the runtime handed it over.
     *
     * A plain data class rather than LiteRT-LM's `ToolCall` so that this file, and
     * the tests for it, depend on nothing from the runtime. `FunctionGemmaNative`
     * does the one-line conversion at the boundary.
     *
     * Both fields are nullable because they arrive from a JSON document produced
     * by a model: "the runtime always fills these in" is an assumption, and an
     * assumption that is wrong once arms a device alarm from a null.
     */
    data class RawCall(val name: String?, val arguments: Map<String, Any?>?)

    sealed interface Result {
        /** A readable decision block, ready to go on the wire as `decision`. */
        data class Decision(val json: JSONObject, val toolNames: List<String>) : Result

        /**
         * Inference completed and its output could not be read as a routing result.
         *
         * Carries a reason for the host's log and for the envelope's `error` field.
         * It never carries the model's text: `docs/router-backends.md` §4 keeps raw
         * output in the host's own debug record, not on a chat turn's IPC.
         */
        data class Malformed(val reason: String) : Result
    }

    /**
     * Turns what the engine produced into `decision`, or refuses it.
     *
     * Every branch fails closed. The one case that returns a *successful* empty
     * decision is the one that genuinely is one: no calls, and no sign in the text
     * that a call was attempted. That is a classification of conversation, and
     * `docs/router-backends.md` §4a is explicit that it must be `OK`, not an error.
     */
    fun normalize(calls: List<RawCall>, text: String?): Result {
        if (calls.isEmpty()) {
            if (text != null && (text.contains(CALL_OPEN) || text.contains(CALL_CLOSE))) {
                return Result.Malformed(
                    "the engine emitted a function-call envelope that the runtime returned as " +
                        "prose instead of a parsed call",
                )
            }
            return Result.Decision(emptyDecision(), emptyList())
        }

        val array = JSONArray()
        val names = ArrayList<String>(calls.size)
        for ((index, call) in calls.withIndex()) {
            val name = call.name
            if (name.isNullOrBlank()) {
                // Dropping it and carrying on would turn a broken reply into a
                // shorter valid-looking one. A call we cannot name is a fault in the
                // whole reply, because we have no way to know what else it got wrong.
                return Result.Malformed("call[$index] has no tool name")
            }
            val arguments = call.arguments
                ?: return Result.Malformed("call[$index] (\"$name\") has no argument map")

            val parameters = JSONObject()
            for ((key, value) in arguments) {
                if (key.isBlank()) {
                    return Result.Malformed("call[$index] (\"$name\") has a blank argument name")
                }
                val converted = convert(value)
                    ?: return Result.Malformed(
                        "call[$index] (\"$name\") argument \"$key\" is a " +
                            "${value?.javaClass?.name ?: "null"} that cannot be represented in JSON",
                    )
                parameters.put(key, converted)
            }

            array.put(JSONObject().apply {
                put("tool", name)
                put("parameters", parameters)
            })
            names.add(name)
        }

        return Result.Decision(
            JSONObject().apply {
                put("calls", array)
                // ALWAYS empty, and always present. FunctionGemma has no gate of its
                // own — nothing in this lane withholds a call before LODNARB's screen
                // sees it — so an absent field would leave a reader wondering whether
                // the host withheld something and forgot to say. See the field's
                // meaning in docs/router-backends.md §4.
                put("withheldCalls", JSONArray())
            },
            names,
        )
    }

    private fun emptyDecision(): JSONObject = JSONObject().apply {
        put("calls", JSONArray())
        put("withheldCalls", JSONArray())
    }

    /**
     * One argument value, in a form org.json will serialize faithfully.
     *
     * Returns null for anything it will not vouch for, which becomes
     * `ERR_MALFORMED_OUTPUT` above rather than a silently dropped argument. A
     * dropped argument is the worst possible outcome here: the call still looks
     * complete, the screen sees a required slot as missing or — worse — sees a
     * DIFFERENT value than the model produced.
     *
     * Numbers are passed through as the `Number` the runtime produced rather than
     * coerced to Int or Double. LiteRT-LM hands over gson's LazilyParsedNumber,
     * which prints the model's own digits; converting it would be this file
     * rewriting a value, which is the one thing it must not do.
     */
    private fun convert(value: Any?): Any? = when (value) {
        null -> JSONObject.NULL
        is String, is Boolean, is Number -> value
        is Map<*, *> -> {
            val nested = JSONObject()
            var ok = true
            for ((key, nestedValue) in value) {
                if (key !is String || key.isBlank()) {
                    ok = false
                    break
                }
                val converted = convert(nestedValue)
                if (converted == null) {
                    ok = false
                    break
                }
                nested.put(key, converted)
            }
            if (ok) nested else null
        }
        is Iterable<*> -> {
            val nested = JSONArray()
            var ok = true
            for (element in value) {
                val converted = convert(element)
                if (converted == null) {
                    ok = false
                    break
                }
                nested.put(converted)
            }
            if (ok) nested else null
        }
        else -> null
    }
}
