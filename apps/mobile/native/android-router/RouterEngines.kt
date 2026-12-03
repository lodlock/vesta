package com.postcog.lodnarb

/**
 * Which routing engines this APK's `:router` process can actually run.
 *
 * ONE LIST, READ BY BOTH PROCESSES
 *
 * The main process needs it to answer "is the backend the user selected
 * available?" without binding to anything, and the `:router` process needs it to
 * refuse a load for an engine it does not have. A constant in a file both source
 * sets compile is the only arrangement where those two answers cannot disagree:
 * two lists would eventually differ, and the failure would be a Settings row
 * offering a backend the service rejects.
 *
 * THIS LIST IS A BUILD FACT, NOT A WISH
 *
 * An engine belongs here only when its runtime is actually linked into `:router`
 * for this build. Naming an engine that is not there produces exactly the failure
 * the whole registry exists to prevent: the app reports the backend as available,
 * the user selects it, and the refusal arrives at the moment they try to use it —
 * or worse, a different engine answers and the result is attributed to the one
 * that was chosen.
 *
 * ADDING AN ENGINE
 *
 * Three things, and none of them is optional:
 *
 *   1. link the runtime into the `:router` process and give it a JNI bridge of
 *      its own, the way `NeedleNative` is one for Needle;
 *   2. teach `LodnarbRouterService` to dispatch this engine's name to that bridge;
 *   3. add the name here.
 *
 * Doing (3) without (1) and (2) is the failure above. The service refuses an
 * engine it has no bridge for even when this list names it, so the damage is
 * bounded to a misleading availability answer rather than a wrong result.
 *
 * NO FALLBACK, EVER
 *
 * There is no "nearest available engine". A host asked for an engine it does not
 * host answers ERR_ENGINE_UNSUPPORTED and loads nothing. This is the same rule
 * the NPU inference lane follows for a failed accelerated load: a result labelled
 * with a backend that did not produce it is worse than no result.
 */
object RouterEngines {

    /**
     * The router IPC/envelope contract version this build speaks.
     *
     * Mirrors `ROUTER_PROTOCOL_VERSION` in `lib/router/protocol.ts`, which carries
     * the reasoning. v2 is the version in which every engine-running call names its
     * engine; v3 is the version in which every completion carries the turn's frozen
     * `referenceTime` and `timeZone`, so that no host and no engine reads a clock.
     */
    const val PROTOCOL_VERSION = 3

    /** Cactus Needle. The `runtime.engine` string its manifests declare. */
    const val NEEDLE = "needle"

    /**
     * A FunctionGemma router, run by LiteRT-LM.
     *
     * Listed in [HOSTED] since the LiteRT-LM Android runtime
     * (`com.google.ai.edge.litertlm:litertlm-android`) was linked into `:router`
     * and `FunctionGemmaNative` was written against it. It was added here LAST, in
     * that order, on purpose: naming an engine before its branch and its adapter
     * exist is exactly the failure this file's header describes — the app reports a
     * backend as available and refuses it at the moment the user tries to use it.
     *
     * Note what being hosted does and does not claim. It says this build carries a
     * runtime that can run the engine. It does not say the runtime's native library
     * exists for the ABI in hand — the AAR ships arm64-v8a and x86_64 and nothing
     * else — and it does not say a model is installed. Both are runtime answers,
     * and both come back as their own refusal rather than as this one.
     */
    const val FUNCTION_GEMMA = "functiongemma"

    /**
     * Engines whose runtime is linked into `:router` in this build.
     *
     * Note that this list is a build fact about the APK and NOT about the device.
     * Per-engine, per-device availability — did that engine's native library load
     * on this ABI — is `RouterEngineAvailability`, in the `:router` process, and it
     * is a separate answer with a separate code.
     */
    val HOSTED: List<String> = listOf(NEEDLE, FUNCTION_GEMMA)

    fun hosts(engine: String?): Boolean = engine != null && HOSTED.contains(engine)

    /**
     * The message a refusal prints.
     *
     * Names what was asked for and what is actually here, because "unsupported
     * engine" on its own sends a developer to read this file to find out which
     * engines there are.
     */
    fun unsupportedMessage(engine: String?): String {
        val asked = if (engine.isNullOrBlank()) "no engine" else engine
        val have = if (HOSTED.isEmpty()) "none" else HOSTED.joinToString(", ")
        return "this build's router process does not host \"$asked\"; it hosts $have"
    }
}
