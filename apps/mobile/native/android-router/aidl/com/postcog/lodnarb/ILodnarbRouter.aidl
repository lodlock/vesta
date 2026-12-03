package com.postcog.lodnarb;

import com.postcog.lodnarb.ILodnarbRouterCallback;

/**
 * The LODNARB main process talking to the :router process that hosts Needle.
 *
 * AIDL rather than a socket, an HTTP server or a file drop: Binder is the
 * mechanism Android actually supports for this, it carries process death as a
 * first-class signal (DeathRecipient), and it needs no port, no token and no
 * loopback surface — which matters for an offline-first app that must not grow
 * a network listener to talk to itself.
 *
 * The heavy operations are `oneway` with a callback. The cheap, instantly
 * answerable ones (pid, status) stay synchronous because a round trip that is
 * already sub-millisecond gains nothing from a callback and loses the ability
 * to be read straight into a diagnostics row.
 */
interface ILodnarbRouter {

    /** The Linux pid of the :router process. The main process compares it with its own. */
    int pid();

    /**
     * A JSON snapshot: pid, hosted engines, the loaded engine, the protocol
     * version, model loaded, initialized, prefix tokens, request count, last
     * error, last latency, and this process's own PSS/RSS. Also, since Phase 2A,
     * `hostControlVersion` and the `hostControl` identity: service instance,
     * initialization generation and the service-observed digests.
     * Synchronous because it touches no native state beyond reading flags.
     */
    String status();

    /**
     * Loads a model artifact into a NAMED engine.
     *
     * `engine` is protocol v2's central change and is not a convenience. v1 had
     * `loadModel(path)`, which loaded whatever engine this process happened to be
     * built around — correct while there is exactly one, and silently wrong the
     * moment there are two, because a request could be answered by an engine the
     * caller did not select and reported under the one it did.
     *
     * An engine this process does not host is refused with
     * ERR_ENGINE_UNSUPPORTED and nothing is loaded. There is no fallback to the
     * engine it does have. See RouterEngines.
     */
    oneway void loadModel(String engine, String modelPath, ILodnarbRouterCallback callback);

    /** Builds the static tool/prompt prefix in the named engine. */
    oneway void initRouter(String engine, String systemPrompt, String toolsJson, String toolIndexPath, ILodnarbRouterCallback callback);

    /**
     * One completion in the named engine. Serialized against every other native call.
     *
     * The engine is named on every call rather than remembered from the load,
     * because a remembered mode can drift from what the caller believes and a
     * parameter cannot. Asking for an engine other than the loaded one is refused,
     * not silently answered by the loaded one.
     *
     * `referenceTime` and `timeZone` are protocol v3's central change, and they are
     * parameters for the same reason `engine` is. The turn's instant is captured ONCE,
     * in the main process, and travels with the request; this process reads no clock,
     * no locale and no system timezone of its own. A completion that queued behind
     * another is still resolved against the instant of the turn it belongs to, which
     * is not true of anything a host reads for itself.
     *
     * `referenceTime` is offset-aware ISO 8601 with seconds (`2026-09-25T13:42:07+02:00`;
     * `Z` counts as `+00:00`). `timeZone` is an IANA name. The declared offset must be
     * the one that zone was at that instant. A context that is missing, naive, not an
     * IANA zone, or self-contradictory is refused with ERR_INVALID_REQUEST and nothing
     * runs — that code says the CALLER sent something unusable, and is never to be
     * collapsed into ERR_ENGINE_FAILED, ERR_MALFORMED_OUTPUT, ERR_ENGINE_UNSUPPORTED
     * or an OK with no calls.
     *
     * The host renders the context into the per-turn input itself (RouterTemporalContext),
     * so every engine it runs is given the identical block. `input` is the user's own
     * words and nothing else — the main process never folds a context into it, because
     * `text` is the haystack LODNARB's grounding screen searches for evidence that a
     * model-produced number came from the user.
     */
    oneway void complete(String engine, String input, String referenceTime, String timeZone, int maxNewTokens, int bufferCapacity, ILodnarbRouterCallback callback);

    /** needle_reset — clears turn state. Does not and cannot unload weights. */
    oneway void reset(ILodnarbRouterCallback callback);

    /**
     * Kills this process from the inside, after a short delay, WITHOUT
     * unbinding first. Models an unexpected death (an OOM kill) while a client
     * is still bound, so the spike can observe what Android does about a bound
     * service whose process vanished. The controlled unload path is the main
     * process calling Process.killProcess(pid) after unbinding — see
     * LodnarbRouterModule.killRouter.
     */
    oneway void simulateCrash(int delayMs);

    /**
     * Host-control v1: verify, load and initialize the selected artifact as ONE
     * operation on the router's native worker (RouterHostControl.kt).
     *
     * `requestJson` names the engine, the app-private artifact path with the verified
     * slot's size and SHA-256, the application contract's and the model manifest's
     * prompt and tool-surface digests, and the exact prompt and tool-surface strings.
     * The service hashes the file and both strings itself, compares every expected
     * value, loads, re-verifies the file, initializes, and only then publishes its
     * identity. Any failure leaves the host not prepared, with a specific code.
     *
     * Versioned independently of the inference protocol (`protocolVersion` 3), which
     * it does not change. Appended last so every earlier transaction code is unchanged.
     */
    oneway void prepareSession(String requestJson, ILodnarbRouterCallback callback);
}
