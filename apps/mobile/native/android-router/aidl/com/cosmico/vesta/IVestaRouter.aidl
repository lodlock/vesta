package com.cosmico.vesta;

import com.cosmico.vesta.IVestaRouterCallback;

/**
 * The Vesta main process talking to the :router process that hosts Needle.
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
interface IVestaRouter {

    /** The Linux pid of the :router process. The main process compares it with its own. */
    int pid();

    /**
     * A JSON snapshot: pid, hosted engines, the loaded engine, the protocol
     * version, model loaded, initialized, prefix tokens, request count, last
     * error, last latency, and this process's own PSS/RSS.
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
    oneway void loadModel(String engine, String modelPath, IVestaRouterCallback callback);

    /** Builds the static tool/prompt prefix in the named engine. */
    oneway void initRouter(String engine, String systemPrompt, String toolsJson, String toolIndexPath, IVestaRouterCallback callback);

    /**
     * One completion in the named engine. Serialized against every other native call.
     *
     * The engine is named on every call rather than remembered from the load,
     * because a remembered mode can drift from what the caller believes and a
     * parameter cannot. Asking for an engine other than the loaded one is refused,
     * not silently answered by the loaded one.
     */
    oneway void complete(String engine, String input, int maxNewTokens, int bufferCapacity, IVestaRouterCallback callback);

    /** needle_reset — clears turn state. Does not and cannot unload weights. */
    oneway void reset(IVestaRouterCallback callback);

    /**
     * Kills this process from the inside, after a short delay, WITHOUT
     * unbinding first. Models an unexpected death (an OOM kill) while a client
     * is still bound, so the spike can observe what Android does about a bound
     * service whose process vanished. The controlled unload path is the main
     * process calling Process.killProcess(pid) after unbinding — see
     * VestaRouterModule.killRouter.
     */
    oneway void simulateCrash(int delayMs);
}
