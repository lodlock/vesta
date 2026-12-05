// The router spike's error vocabulary.
//
// Mirrors the constants in LodnarbRouterService.kt and LodnarbRouterModule.kt. They
// are strings rather than numbers on purpose: they cross a Binder boundary, a
// React Native bridge and a JSON envelope, and at every one of those hops a
// number is something that could plausibly be a token count or a latency.
//
// Nothing here is part of LODNARB's production error handling: no chat turn, no
// orchestrator path and no tool dispatch reads these codes. It is reachable from
// the router developer screen and from the router backend adapters in
// `lib/router/backends/`, which translate a code into a normalized
// `RouterProposal` status so that nothing further up has to know this vocabulary
// exists.

/** Every failure the spike can report, from either side of the process boundary. */
export const ROUTER_ERRORS = {
  /** No failure. Present so an envelope always has a code. */
  OK: "OK",

  // ---- main process, before anything reaches :router ----
  /** The native module is absent — a build without LODNARB_ENABLE_ROUTER=1. */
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
  /**
   * The development artifact location exists but this app cannot open it — for
   * example a directory `adb shell mkdir` created as `shell` (docs/BUGS.md #99).
   * Not ERR_MODEL_MISSING: the file may well be there, and the fix differs.
   */
  ARTIFACT_INACCESSIBLE: "ERR_ARTIFACT_INACCESSIBLE",

  // ---- :router process ----
  //
  // Named after a STAGE, not after an engine, even though the names came from
  // Needle's C entry points. "The library did not load", "there is no artifact
  // there", "the artifact would not open" and "the tool surface was rejected" are
  // the same four questions whichever runtime is answering, and the answer is
  // per engine: the host checks the availability of the engine that was NAMED, so
  // an ERR_NATIVE_LIBRARY for one engine says nothing about the other.

  /** That engine's native library did not load — liblodnarb_needle_jni or liblitertlm_jni. */
  NATIVE_LIBRARY: "ERR_NATIVE_LIBRARY",
  /** No artifact at the path, or it could not be read. */
  MODEL_MISSING: "ERR_MODEL_MISSING",
  /** The artifact would not open: needle_load returned negative, or LiteRT-LM refused it. */
  MODEL_LOAD: "ERR_MODEL_LOAD",
  /** The tool surface was rejected: needle_init returned negative, or the schemas did not parse. */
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

  /**
   * The caller named a routing engine this build does not host, or one other
   * than the engine already resident in the process.
   *
   * Its own code because the recovery is unlike every other failure here: nothing
   * is wrong with the file, the device, the transport or the runtime. Either this
   * build does not carry that engine, or the process already has a different one
   * loaded and cannot unload it. Neither is retryable and neither is a fault.
   *
   * Emitted by BOTH sides. The main process rejects an unhosted engine before any
   * IPC, because the answer is a compile-time fact; the service checks again,
   * because it is the authority and a client that skipped the check must not get
   * further than one that did not.
   */
  ENGINE_UNSUPPORTED: "ERR_ENGINE_UNSUPPORTED",

  /**
   * The engine was hosted and loaded, and the run itself failed.
   *
   * The GENERAL form of an engine fault, for a host that runs an engine this
   * process knows nothing about. It says: the selection was right, the artifact
   * was there, the call was made, and inference or the runtime failed during the
   * turn.
   *
   * Its own code, and specifically NOT either of the two things it is easiest to
   * collapse it into:
   *
   *   - not `OK` with an empty `decision.calls`, because that is the shape of a
   *     successful classification of conversation. An engine that crashed and an
   *     engine that decided there was nothing to do are indistinguishable in that
   *     shape, and only one of them is a bug. LODNARB escalates both to the model,
   *     so the user sees no difference — but a diagnostics row, a bug report and
   *     an eval run all need to tell them apart, and after the fact nothing can.
   *   - not `ERR_ENGINE_UNSUPPORTED`, which asserts a compile-time fact about
   *     what this build hosts. Reporting a runtime fault as an unsupported engine
   *     sends a reader to the build configuration for a problem that is not there.
   *
   * The `ERR_NATIVE_LIBRARY` … `ERR_COMPLETE` codes above are the in-process
   * Needle host's SPECIFIC instances of this, named after the Needle C entry
   * point that returned negative. They are kept: a code that names the failing
   * call is strictly more useful than one that does not, and the device procedure
   * validated on 2026-09-22 reads them. A host with a different runtime has no
   * such vocabulary to borrow and reports this instead.
   *
   * Every one of them means the same thing to everything downstream — the
   * proposal is an `error`, and the turn escalates to the model route.
   */
  ENGINE_FAILED: "ERR_ENGINE_FAILED",

  /**
   * The REQUEST was unusable, so nothing was run.
   *
   * Protocol 3's addition, and it is about the CALLER rather than the engine, the
   * build, the artifact or the device. It covers a request that cannot be answered
   * as asked: a missing temporal context, a `referenceTime` with no offset or no
   * seconds, a `timeZone` that is not an IANA name, an offset that is not the one
   * that zone was at that instant, an unknown field, or empty text.
   *
   * Its own code because every existing alternative asserts something false:
   *
   *   - `ERR_ENGINE_UNSUPPORTED` asserts a build fact. Settings, `probe()` and the
   *     `hostedEngines` report all read it that way, so a bad request reported
   *     under it sends a reader to the build configuration for a problem that is
   *     not there.
   *   - `ERR_ENGINE_FAILED` asserts the engine was loaded and the run failed. Under
   *     this code nothing ran at all, and there is no runtime log to go and read.
   *   - `ERR_MALFORMED_OUTPUT` asserts inference COMPLETED and its output was
   *     unreadable, which sends a reader to the model, the prompt and the eval
   *     corpus — the three things that are innocent here.
   *   - `OK` with an empty `decision.calls` is the shape of a successful
   *     classification of conversation, which is the one thing this must never be
   *     confused with.
   *
   * Emitted by BOTH sides, like ERR_ENGINE_UNSUPPORTED. The main process validates
   * before any IPC because the answer needs no engine; the host validates again
   * because it is the authority and a client that skipped the check must not get
   * further than one that did not.
   *
   * Downstream it is an `error` and the turn escalates to the model route — but it
   * is a LODNARB bug rather than a condition a user can cause, because
   * `captureRouterTemporalContext` cannot produce a context that fails validation.
   */
  INVALID_REQUEST: "ERR_INVALID_REQUEST",

  // ---- this layer ----
  /** The router replied, but the envelope itself was not JSON. */
  MALFORMED_ENVELOPE: "ERR_MALFORMED_ENVELOPE",
  /**
   * Inference completed, and its output could not be read as a routing result.
   *
   * A finding about the ENGINE, not a transport failure: the call succeeded and
   * what came back was unusable. Distinct from `ERR_ENGINE_FAILED`, which is the
   * run failing, and distinct from `OK` with no calls, which is the engine
   * successfully saying there is nothing to do.
   *
   * Emitted by BOTH sides, for the same reason `ERR_ENGINE_UNSUPPORTED` is.
   * A host that normalizes parses its engine's output itself and reports this
   * when that parse fails, keeping the raw text in its own debug record. The
   * `needle` engine returns its output as `raw` under the documented
   * compatibility exception, so that parse happens here instead — and this layer
   * reports the same code, with the bytes attached, because in that one case
   * there is no other record of them.
   */
  MALFORMED_OUTPUT: "ERR_MALFORMED_OUTPUT",
  // Assigned in LODNARB's process, never by the host: the router session gate
  // (`lib/router/session-gate.ts`) refused to send, or refused an answer.
  SESSION_NOT_READY: "ERR_SESSION_NOT_READY",
  SESSION_STALE: "ERR_SESSION_STALE",
  // Host-control v1 (`lib/router/host-control.ts`, `RouterHostControl.kt`). Assigned
  // by the `:router` service to a refused `prepareSession`; each names what did not
  // hold. Lifecycle answers, never inference answers.
  HOST_CONTROL_UNSUPPORTED: "ERR_HOST_CONTROL_UNSUPPORTED",
  ARTIFACT_PATH: "ERR_ARTIFACT_PATH",
  ARTIFACT_MISMATCH: "ERR_ARTIFACT_MISMATCH",
  ARTIFACT_CHANGED: "ERR_ARTIFACT_CHANGED",
  CONTRACT_MISMATCH: "ERR_CONTRACT_MISMATCH",
  INSTANCE_RETIRED: "ERR_INSTANCE_RETIRED",
} as const;

export type RouterErrorCode = (typeof ROUTER_ERRORS)[keyof typeof ROUTER_ERRORS];

/** One line a developer can act on, per code. */
const EXPLANATIONS: Record<string, string> = {
  [ROUTER_ERRORS.MODULE_ABSENT]:
    "This build has no router module. Rebuild with LODNARB_ENABLE_ROUTER=1.",
  [ROUTER_ERRORS.SERVICE_UNAVAILABLE]: "Bind to the router service first.",
  [ROUTER_ERRORS.BIND_FAILED]:
    "Android refused the binding — check that LodnarbRouterService is in the manifest.",
  [ROUTER_ERRORS.SERVICE_DIED]: "The :router process went away. Rebind, then reload the model.",
  [ROUTER_ERRORS.TIMEOUT]:
    "No reply in time. The native call may still be running; killing :router is the only way to stop it.",
  [ROUTER_ERRORS.REMOTE]: "The Binder call failed on dispatch.",
  [ROUTER_ERRORS.ARTIFACT_INACCESSIBLE]:
    "The artifact's directory exists but this app cannot open it — usually one created by " +
    "`adb shell mkdir`. See docs/router-device-testing.md §3 for the provisioning procedure.",
  [ROUTER_ERRORS.NATIVE_LIBRARY]:
    "That engine's native library did not load on this ABI. Needle is vendored for " +
    "arm64-v8a only; LiteRT-LM ships arm64-v8a and x86_64. The other engine is unaffected.",
  [ROUTER_ERRORS.MODEL_MISSING]: "No artifact at that path.",
  [ROUTER_ERRORS.MODEL_LOAD]: "The runtime rejected the artifact.",
  [ROUTER_ERRORS.INIT]:
    "The tool surface was rejected — for Needle, most often the system prompt plus tool " +
    "schemas exceeding the context window; for FunctionGemma, a schema document that did not parse.",
  [ROUTER_ERRORS.NOT_LOADED]: "Load a model before this call.",
  [ROUTER_ERRORS.NOT_INITIALIZED]: "Initialize the router before completing.",
  [ROUTER_ERRORS.COMPLETE]: "needle_complete failed.",
  [ROUTER_ERRORS.RESET]: "needle_reset failed.",
  [ROUTER_ERRORS.CONCURRENT]:
    "Two native calls overlapped. Serialization is broken — this is a bug, not a retry.",
  [ROUTER_ERRORS.BRIDGE]: "The JNI bridge or the service plumbing threw.",
  [ROUTER_ERRORS.MALFORMED_ENVELOPE]: "The router's own reply was not JSON.",
  [ROUTER_ERRORS.MALFORMED_OUTPUT]:
    "The engine ran and its output could not be read as a routing result. " +
    "The raw text is in the host's debug record, or attached here for an engine that returns it.",
  [ROUTER_ERRORS.ENGINE_FAILED]:
    "The engine was loaded and the run failed. Not a configuration problem — " +
    "the host's log has the runtime's own error.",
  [ROUTER_ERRORS.INVALID_REQUEST]:
    "The request itself was unusable, so nothing ran. Protocol 3 requires an " +
    "offset-aware referenceTime with seconds and an IANA timeZone whose offset at that " +
    "instant matches. Nothing is wrong with the engine, the artifact or the device.",
  [ROUTER_ERRORS.SESSION_NOT_READY]:
    "No prepared router session matches the selected backend and its active, verified " +
    "model, so nothing was sent to the router. The turn went to the chat model.",
  [ROUTER_ERRORS.SESSION_STALE]:
    "The router answered, but the process or host state that answered is no longer the " +
    "prepared session, so the answer was discarded and the session invalidated.",
  [ROUTER_ERRORS.HOST_CONTROL_UNSUPPORTED]:
    "The router host does not speak host-control v1, so no session can be prepared. " +
    "Nothing falls back to a separate load and init.",
  [ROUTER_ERRORS.ARTIFACT_PATH]:
    "The artifact is not a regular file in this app's private router storage " +
    "(router/<engine>/models/<version>/<file>), or a symbolic link or '..' is in the way.",
  [ROUTER_ERRORS.ARTIFACT_MISMATCH]:
    "The file's size or SHA-256, as the router service measured it, is not the verified slot's. Nothing was loaded.",
  [ROUTER_ERRORS.ARTIFACT_CHANGED]:
    "The artifact changed while it was being verified or loaded. The session was not prepared.",
  [ROUTER_ERRORS.CONTRACT_MISMATCH]:
    "The prompt or tool-surface bytes do not hash to both this build's contract and the model's manifest. Nothing was loaded.",
  [ROUTER_ERRORS.INSTANCE_RETIRED]:
    "The router service instance that queued this call was destroyed before it ran, so nothing ran.",
  [ROUTER_ERRORS.ENGINE_UNSUPPORTED]:
    "This build's router process does not host that engine, or it already has a different one loaded. Killing and restarting :router is the only way to change the resident engine.",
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
