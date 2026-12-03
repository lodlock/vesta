package com.postcog.lodnarb

/**
 * The `:router` process's half of the envelope vocabulary, and the one mapping
 * that turns a FunctionGemma failure stage into it.
 *
 * WHY A FILE OF ITS OWN
 *
 * The codes themselves were already in `LodnarbRouterService` and have not changed a
 * character. What forced them out is [forStage]: it is the decision that says
 * whether a FunctionGemma turn is reported as a runtime fault or as unreadable
 * output, and `LodnarbRouterService` extends android.app.Service, so nothing inside
 * it can be exercised in a JVM unit test. A rule that important should not be the
 * untested part of the lane.
 *
 * The strings mirror `apps/mobile/lib/router-spike/errors.ts`, which carries the
 * reasoning for each one, and `docs/router-backends.md` §4a defines which a host
 * may put on the wire. They are strings rather than numbers because they cross a
 * Binder boundary, a React Native bridge and a JSON envelope, and at each of those
 * hops a number is something that could plausibly be a token count or a latency.
 */

/**
 * Where a FunctionGemma turn failed.
 *
 * Declared HERE rather than inside `FunctionGemmaNative` for one concrete reason:
 * that object's class initializer loads `liblitertlm_jni.so`, and the AAR's own
 * classes are Java 21 bytecode that a JDK 17 unit-test JVM cannot even load. A
 * stage enum nested inside it would drag the whole runtime into any test that
 * named a stage. Out here it is four words and a test can reach it.
 *
 * A stage rather than a code at the throw site so that the adapter holds no copy
 * of the protocol's strings: it reports what went wrong, [RouterResultCodes]
 * decides what that is called on the wire.
 */
internal enum class FunctionGemmaStage {
    /** `liblitertlm_jni.so` is not present for this ABI, or did not load. */
    LIBRARY,

    /** The `.litertlm` artifact would not open. */
    LOAD,

    /** The tool schema document was rejected. */
    INIT,

    /** The engine was loaded and the run itself failed. */
    INFERENCE,

    /** The run COMPLETED and its output could not be read as a routing result. */
    OUTPUT,

    /**
     * A second call reached the adapter while one was running. Serialization is
     * broken — the same finding Needle's JNI try_lock reports — and never a retry.
     */
    CONCURRENT,
}

internal object RouterResultCodes {

    const val OK = "OK"

    // ---- lifecycle, shared by every engine this process hosts ------------------
    //
    // Named after a stage rather than after Needle's C entry points, even though
    // that is where the names came from. "The library did not load", "there is no
    // artifact there", "the artifact would not open", "the tool surface was
    // rejected" are the same four questions for any runtime, and a code naming the
    // stage is strictly more useful to a reader than the general one.

    const val ERR_NATIVE_LIBRARY = "ERR_NATIVE_LIBRARY"
    const val ERR_MODEL_MISSING = "ERR_MODEL_MISSING"
    const val ERR_MODEL_LOAD = "ERR_MODEL_LOAD"
    const val ERR_INIT = "ERR_INIT"
    const val ERR_NOT_LOADED = "ERR_NOT_LOADED"
    const val ERR_NOT_INITIALIZED = "ERR_NOT_INITIALIZED"

    // ---- Needle's own, named after the call that returned negative --------------

    const val ERR_COMPLETE = "ERR_COMPLETE"
    const val ERR_RESET = "ERR_RESET"
    const val ERR_CONCURRENT = "ERR_CONCURRENT"

    // ---- the engine-neutral pair, and they are not interchangeable --------------

    /** The engine was hosted and loaded, and the run itself failed. */
    const val ERR_ENGINE_FAILED = "ERR_ENGINE_FAILED"

    /** Inference COMPLETED and its output could not be read as a routing result. */
    const val ERR_MALFORMED_OUTPUT = "ERR_MALFORMED_OUTPUT"

    /** An engine this build does not host, or one other than the resident engine. */
    const val ERR_ENGINE_UNSUPPORTED = "ERR_ENGINE_UNSUPPORTED"

    /**
     * The REQUEST was unusable, so nothing was run. Protocol 3.
     *
     * A statement about the CALLER, not about the engine, the artifact, the device or
     * the model. `apps/mobile/lib/router-spike/errors.ts` carries the full reasoning
     * and names the four codes it must never be collapsed into — every one of them
     * would send a reader somewhere innocent.
     */
    const val ERR_INVALID_REQUEST = "ERR_INVALID_REQUEST"

    /** An exception in the bridge or the service's own plumbing. */
    const val ERR_BRIDGE = "ERR_BRIDGE"

    // ---- host-control v1 (RouterHostControl.kt) --------------------------------
    //
    // Lifecycle answers, not inference answers. Each one names what did not hold,
    // because "the session could not be prepared" alone sends a reader nowhere.

    /** The caller spoke a host-control version this build does not, or none at all. */
    const val ERR_HOST_CONTROL_UNSUPPORTED = "ERR_HOST_CONTROL_UNSUPPORTED"

    /** The artifact path is outside app-private router storage, escapes it, or is a link. */
    const val ERR_ARTIFACT_PATH = "ERR_ARTIFACT_PATH"

    /** The file's observed size or SHA-256 is not the verified slot's. */
    const val ERR_ARTIFACT_MISMATCH = "ERR_ARTIFACT_MISMATCH"

    /** The file changed between verification and load, or during either. */
    const val ERR_ARTIFACT_CHANGED = "ERR_ARTIFACT_CHANGED"

    /** The prompt or tool-surface bytes handed over do not hash to the contract or the manifest. */
    const val ERR_CONTRACT_MISMATCH = "ERR_CONTRACT_MISMATCH"

    /** The service instance that would have run this was destroyed; nothing ran. */
    const val ERR_INSTANCE_RETIRED = "ERR_INSTANCE_RETIRED"

    /**
     * A FunctionGemma failure stage, as a wire code.
     *
     * A total `when` over the enum, so adding a stage is a compile error here
     * rather than a silent default that reports a new kind of failure as an old one.
     *
     * The last two rows are the ones that matter and
     * `docs/router-backends.md` §4a rule 3 is why they are separate: "it did not
     * run" sends a reader to this host's log and the runtime, "it ran and produced
     * nonsense" sends them to the model, the prompt and the eval corpus. One code
     * for both would send them to the wrong one half the time. Neither may ever be
     * reported as `OK` with an empty decision, which is the shape of a successful
     * classification of conversation.
     */
    fun forStage(stage: FunctionGemmaStage): String = when (stage) {
        FunctionGemmaStage.LIBRARY -> ERR_NATIVE_LIBRARY
        FunctionGemmaStage.LOAD -> ERR_MODEL_LOAD
        FunctionGemmaStage.INIT -> ERR_INIT
        FunctionGemmaStage.INFERENCE -> ERR_ENGINE_FAILED
        FunctionGemmaStage.OUTPUT -> ERR_MALFORMED_OUTPUT
        FunctionGemmaStage.CONCURRENT -> ERR_CONCURRENT
    }
}
