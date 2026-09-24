package com.cosmico.vesta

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
 *   2. teach `VestaRouterService` to dispatch this engine's name to that bridge;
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
     * the reasoning. v2 is the version in which every engine-running call names
     * its engine.
     */
    const val PROTOCOL_VERSION = 2

    /** Cactus Needle. The `runtime.engine` string its manifests declare. */
    const val NEEDLE = "needle"

    /**
     * A FunctionGemma router.
     *
     * Declared as a NAME here and deliberately absent from [HOSTED]: this build
     * links no FunctionGemma runtime into `:router`, so the honest answer to "is
     * it available" is no, with a reason. The constant exists so that the name on
     * the wire and the name a refusal prints come from one place rather than from
     * two string literals that could drift.
     */
    const val FUNCTION_GEMMA = "functiongemma"

    /** Engines whose runtime is linked into `:router` in this build. */
    val HOSTED: List<String> = listOf(NEEDLE)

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
