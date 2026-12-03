package com.postcog.lodnarb

/**
 * "Can THIS engine run in this process?" — asked per engine, never once for all.
 *
 * THE LINE THIS REPLACES
 *
 * `LodnarbRouterService.submit()` used to open with
 *
 *     if (!NeedleNative.available) { … ERR_NATIVE_LIBRARY … }
 *
 * and refuse every operation when Needle's JNI library had not loaded. That was
 * correct while Needle was the only hosted engine and it became wrong the moment
 * a second one existed: a build whose Needle library is missing would refuse calls
 * for an engine that is perfectly fine, under a code that names the wrong library.
 * `docs/router-backends.md` §5 item 2 names this as the one existing line that had
 * to change rather than a line to be added, and this file is where it went.
 *
 * It is not hypothetical. It is the ordinary case on any ABI Needle is not
 * vendored for: the Needle vendor drop is arm64-v8a only, so on an x86_64 device
 * `liblodnarb_needle_jni.so` is absent by construction while LiteRT-LM's x86_64
 * library is right there in the APK. The old gate turned that device into one
 * where no engine works; the correct answer is that one engine works and the other
 * says why it does not.
 *
 * LAZINESS IS PART OF THE CONTRACT, NOT AN OPTIMIZATION
 *
 * [resolve] takes SUPPLIERS rather than values, and asks exactly one of them.
 * Asking both would mean that a Needle request loads LiteRT-LM's ~20 MB JNI
 * library, and a FunctionGemma request runs `System.loadLibrary` for Needle — in
 * the `:router` process, whose entire reason for existing is that what gets loaded
 * into a process stays there. A test asserts the untouched supplier is never
 * invoked, because "it does not touch the other engine" is a claim that is
 * invisible from the outside and silently breakable by a one-word edit.
 *
 * NO FALLBACK LIVES HERE, EITHER
 *
 * An engine that is unavailable produces a refusal naming it. It never produces
 * "use the other one". That rule is the same one the NPU inference lane follows
 * for a failed accelerated load: a result labelled with a backend that did not
 * produce it is worse than no result.
 */
internal data class EngineAvailability(
    val available: Boolean,
    /** Why not, when not. Null exactly when [available] is true. */
    val failure: String?,
) {
    companion object {
        val OK = EngineAvailability(available = true, failure = null)

        fun unavailable(reason: String) = EngineAvailability(available = false, failure = reason)
    }
}

internal object RouterEngineAvailability {

    /**
     * The pure form: which supplier answers for this engine.
     *
     * An engine this build does not host does not reach either supplier. It is a
     * compile-time fact ([RouterEngines.HOSTED]) and the refusal says so, so that
     * "this build cannot run that" is never reported as "a library failed to load"
     * — two problems with two completely different fixes.
     */
    fun resolve(
        engine: String?,
        needle: () -> EngineAvailability,
        functionGemma: () -> EngineAvailability,
    ): EngineAvailability {
        if (!RouterEngines.hosts(engine)) {
            return EngineAvailability.unavailable(RouterEngines.unsupportedMessage(engine))
        }
        return when (engine) {
            RouterEngines.NEEDLE -> needle()
            RouterEngines.FUNCTION_GEMMA -> functionGemma()
            // Unreachable while HOSTED and this `when` agree, and a refusal rather
            // than a fall-through for the same reason the service's dispatch arms
            // are: two places that must agree will one day not, and the failure of
            // that disagreement must never be "whichever engine was written last".
            else -> EngineAvailability.unavailable(RouterEngines.unsupportedMessage(engine))
        }
    }

    /** The production form. Touches only the runtime belonging to [engine]. */
    fun forEngine(engine: String?): EngineAvailability =
        resolve(engine, ::needleAvailability, ::functionGemmaAvailability)

    private fun needleAvailability(): EngineAvailability =
        if (NeedleNative.available) EngineAvailability.OK
        else EngineAvailability.unavailable(
            NeedleNative.loadFailure ?: "liblodnarb_needle_jni did not load",
        )

    private fun functionGemmaAvailability(): EngineAvailability =
        if (FunctionGemmaNative.available) EngineAvailability.OK
        else EngineAvailability.unavailable(
            FunctionGemmaNative.loadFailure ?: "liblitertlm_jni did not load",
        )
}
