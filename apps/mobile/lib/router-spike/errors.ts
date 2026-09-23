// The router spike's error vocabulary.
//
// Mirrors the constants in VestaRouterService.kt and VestaRouterModule.kt. They
// are strings rather than numbers on purpose: they cross a Binder boundary, a
// React Native bridge and a JSON envelope, and at every one of those hops a
// number is something that could plausibly be a token count or a latency.
//
// Nothing here is part of Vesta's production error handling. This module is
// reachable only from the router-spike debug screen.

/** Every failure the spike can report, from either side of the process boundary. */
export const ROUTER_ERRORS = {
  /** No failure. Present so an envelope always has a code. */
  OK: "OK",

  // ---- main process, before anything reaches :router ----
  /** The native module is absent — a build without VESTA_ENABLE_ROUTER=1. */
  MODULE_ABSENT: "ERR_MODULE_ABSENT",
  /** Not bound, or the binding went away. */
  SERVICE_UNAVAILABLE: "ERR_SERVICE_UNAVAILABLE",
  /** bindService refused outright. */
  BIND_FAILED: "ERR_BIND_FAILED",
  /** The :router process died; in-flight calls were failed explicitly. */
  SERVICE_DIED: "ERR_SERVICE_DIED",
  /**
   * No result inside the deadline.
   *
   * Does NOT mean the work stopped. Needle has no cancellation entry point, so
   * a timed-out completion is still running inside :router — which is exactly
   * why this is a distinct code from SERVICE_DIED, and why the honest recovery
   * from a repeated timeout is to kill the process rather than to retry.
   */
  TIMEOUT: "ERR_TIMEOUT",
  /** A RemoteException on dispatch that was not process death. */
  REMOTE: "ERR_REMOTE",

  // ---- :router process ----
  /** libvesta_needle_jni.so did not load. */
  NATIVE_LIBRARY: "ERR_NATIVE_LIBRARY",
  /** No .cact at the path, or it could not be read. */
  MODEL_MISSING: "ERR_MODEL_MISSING",
  /** needle_load returned negative. */
  MODEL_LOAD: "ERR_MODEL_LOAD",
  /** needle_init returned negative. */
  INIT: "ERR_INIT",
  /** complete/init before a model was loaded. */
  NOT_LOADED: "ERR_NOT_LOADED",
  /** complete before init. */
  NOT_INITIALIZED: "ERR_NOT_INITIALIZED",
  /** needle_complete returned negative. */
  COMPLETE: "ERR_COMPLETE",
  /** needle_reset returned negative. */
  RESET: "ERR_RESET",
  /**
   * Two native calls overlapped.
   *
   * Should be unreachable: the service funnels everything through one thread,
   * and the JNI try_lock exists as an assertion on that, not as a queueing
   * strategy. If this is ever seen, the serialization is broken — it is a bug
   * report, not a retryable condition.
   */
  CONCURRENT: "ERR_CONCURRENT",
  /** An exception inside the JNI bridge or the service's own plumbing. */
  BRIDGE: "ERR_BRIDGE",

  // ---- this layer ----
  /** The router replied, but the envelope itself was not JSON. */
  MALFORMED_ENVELOPE: "ERR_MALFORMED_ENVELOPE",
  /**
   * The envelope was fine; Needle's own output was not parseable JSON.
   *
   * A finding, not a transport failure — the raw text is kept and shown.
   */
  MALFORMED_OUTPUT: "ERR_MALFORMED_OUTPUT",
} as const;

export type RouterErrorCode = (typeof ROUTER_ERRORS)[keyof typeof ROUTER_ERRORS];

/** One line a developer can act on, per code. */
const EXPLANATIONS: Record<string, string> = {
  [ROUTER_ERRORS.MODULE_ABSENT]:
    "This build has no router module. Rebuild with VESTA_ENABLE_ROUTER=1.",
  [ROUTER_ERRORS.SERVICE_UNAVAILABLE]: "Bind to the router service first.",
  [ROUTER_ERRORS.BIND_FAILED]:
    "Android refused the binding — check that VestaRouterService is in the manifest.",
  [ROUTER_ERRORS.SERVICE_DIED]: "The :router process went away. Rebind, then reload the model.",
  [ROUTER_ERRORS.TIMEOUT]:
    "No reply in time. The native call may still be running; killing :router is the only way to stop it.",
  [ROUTER_ERRORS.REMOTE]: "The Binder call failed on dispatch.",
  [ROUTER_ERRORS.NATIVE_LIBRARY]:
    "libvesta_needle_jni.so did not load — the vendor drop or the CMake build is missing.",
  [ROUTER_ERRORS.MODEL_MISSING]:
    "No .cact at that path. adb push needle3.cact into the app's external files dir.",
  [ROUTER_ERRORS.MODEL_LOAD]: "needle_load rejected the archive.",
  [ROUTER_ERRORS.INIT]:
    "needle_init failed — most often the system prompt plus tool schemas exceed the context window.",
  [ROUTER_ERRORS.NOT_LOADED]: "Load a model before this call.",
  [ROUTER_ERRORS.NOT_INITIALIZED]: "Initialize the router before completing.",
  [ROUTER_ERRORS.COMPLETE]: "needle_complete failed.",
  [ROUTER_ERRORS.RESET]: "needle_reset failed.",
  [ROUTER_ERRORS.CONCURRENT]:
    "Two native calls overlapped. Serialization is broken — this is a bug, not a retry.",
  [ROUTER_ERRORS.BRIDGE]: "The JNI bridge or the service plumbing threw.",
  [ROUTER_ERRORS.MALFORMED_ENVELOPE]: "The router's own reply was not JSON.",
  [ROUTER_ERRORS.MALFORMED_OUTPUT]: "Needle produced output that is not JSON. The raw text is kept.",
};

export function explain(code: string): string | undefined {
  return EXPLANATIONS[code];
}

/**
 * Whether rebinding could plausibly help.
 *
 * TIMEOUT is deliberately NOT recoverable-by-retry: the previous call is still
 * running in the router, so a retry would queue behind it and time out too.
 */
export function needsRebind(code: string): boolean {
  return code === ROUTER_ERRORS.SERVICE_DIED || code === ROUTER_ERRORS.SERVICE_UNAVAILABLE;
}
