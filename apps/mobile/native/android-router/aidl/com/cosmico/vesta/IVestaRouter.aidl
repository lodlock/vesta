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
     * A JSON snapshot: pid, model loaded, initialized, prefix tokens, request
     * count, last error, last latency, and this process's own PSS/RSS.
     * Synchronous because it touches no native state beyond reading flags.
     */
    String status();

    /** Reads a .cact from an absolute path and calls needle_load. */
    oneway void loadModel(String modelPath, IVestaRouterCallback callback);

    /** Calls needle_init with the system prompt and tool schemas. */
    oneway void initRouter(String systemPrompt, String toolsJson, String toolIndexPath, IVestaRouterCallback callback);

    /** One needle_complete. Serialized against every other native call. */
    oneway void complete(String input, int maxNewTokens, int bufferCapacity, IVestaRouterCallback callback);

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
