package com.postcog.lodnarb

/**
 * The Kotlin face of liblodnarb_needle_jni.so.
 *
 * Loaded ONLY in the :router process. Nothing in the LODNARB main process calls
 * into this object — if it did, Needle's weights would bind to the main process
 * and could never be released, which is the exact failure the :router process
 * exists to avoid.
 *
 * Every method here is private to LodnarbRouterService, which is what serializes
 * them onto one thread. The native side asserts that serialization with a
 * try_lock and reports ERR_CONCURRENT if it is ever violated.
 */
internal object NeedleNative {

    /** Bridge-level failure codes. Mirrors the constants in needle_jni.cpp. */
    const val ERR_CONCURRENT = -1001
    const val ERR_MODEL_MISSING = -1002
    const val ERR_MODEL_UNREADABLE = -1003
    const val ERR_BRIDGE_EXCEPTION = -1004
    const val ERR_BAD_ARGUMENT = -1005

    /** Set once, at class init. Null means the library loaded. */
    @Volatile
    var loadFailure: String? = null
        private set

    val available: Boolean
        get() = loadFailure == null

    init {
        // A System.loadLibrary failure must not take the process down with an
        // UnsatisfiedLinkError escaping a static initializer — the service has
        // to stay up long enough to report WHY it cannot work. So the failure
        // is captured and every call below turns into a structured error.
        loadFailure = try {
            System.loadLibrary("lodnarb_needle_jni")
            null
        } catch (e: Throwable) {
            android.util.Log.e("LodnarbNeedle", "native library did not load", e)
            e.message ?: e.javaClass.simpleName
        }
    }

    @JvmStatic
    external fun nativeLoad(modelPath: String): Int

    @JvmStatic
    external fun nativeInit(systemPrompt: String, toolsJson: String, toolIndexPath: String?): Int

    /**
     * Returns the engine's raw output buffer; rcOut[0] receives the return code.
     *
     * Raw on purpose: the spike must be able to record output that is NOT valid
     * JSON, so parsing happens later, in TypeScript, where a malformed envelope
     * is a recorded result rather than a thrown exception.
     */
    @JvmStatic
    external fun nativeComplete(
        input: String,
        maxNewTokens: Int,
        bufferCapacity: Int,
        rcOut: IntArray,
    ): String

    @JvmStatic
    external fun nativeReset(): Int

    @JvmStatic
    external fun nativeLastError(): String
}
