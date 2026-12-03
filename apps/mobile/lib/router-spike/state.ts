// The router client's state machine, as a pure reducer.
//
// Pure because it is the one part of this spike that can be tested without a
// device. Everything else — the Binder hop, the JNI call, Needle itself — needs
// arm64 hardware and a 34 MB model; the rules about what may follow what do
// not, and those rules are where a process-lifecycle bug would actually live.
//
// THE INVARIANT THIS EXISTS TO ENFORCE
//
//   Process death resets EVERYTHING about the model.
//
// Needle's weights live in the :router process and cannot be unloaded from it,
// so when that process dies the weights die with it. A UI that kept showing
// "model loaded" across a restart would not be cosmetically wrong, it would be
// asserting the opposite of the property the spike is testing. Every path that
// loses the process therefore clears modelLoaded and initialized together.

export type RouterPhase =
  /** No native module: a build without LODNARB_ENABLE_ROUTER=1. */
  | "unavailable"
  /** Module present, not bound. */
  | "unbound"
  | "binding"
  /** Bound, nothing loaded. */
  | "bound"
  | "loading"
  /** Weights in the process, no tool prefix yet. */
  | "loaded"
  | "initializing"
  /** Loaded and initialized: completions may be issued. */
  | "ready"
  /** A completion (or reset) is in flight. */
  | "busy"
  /** The process went away while we were bound. */
  | "dead";

export interface RouterState {
  phase: RouterPhase;
  mainPid: number | null;
  routerPid: number | null;
  modelLoaded: boolean;
  initialized: boolean;
  /** needle_init's return: the tokenized static prefix length. */
  prefixTokens: number | null;
  /** Completions issued since this process started. Reset when it dies. */
  requestCount: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastBindMs: number | null;
  lastLoadMs: number | null;
  lastInitMs: number | null;
  lastCallMs: number | null;
  /** How many calls have come back reporting they waited behind another. */
  serializedCount: number;
}

export const INITIAL_STATE: RouterState = {
  phase: "unbound",
  mainPid: null,
  routerPid: null,
  modelLoaded: false,
  initialized: false,
  prefixTokens: null,
  requestCount: 0,
  lastErrorCode: null,
  lastErrorMessage: null,
  lastBindMs: null,
  lastLoadMs: null,
  lastInitMs: null,
  lastCallMs: null,
  serializedCount: 0,
};

export type RouterEvent =
  | { type: "MODULE_ABSENT" }
  | { type: "BIND_START" }
  | { type: "BIND_OK"; mainPid: number; routerPid: number; bindMs: number | null }
  | { type: "BIND_FAIL"; code: string; message: string }
  | { type: "LOAD_START" }
  | { type: "LOAD_OK"; loadMs: number | null }
  | { type: "LOAD_FAIL"; code: string; message: string }
  | { type: "INIT_START" }
  | { type: "INIT_OK"; prefixTokens: number | null; initMs: number | null }
  | { type: "INIT_FAIL"; code: string; message: string }
  | { type: "CALL_START" }
  | { type: "CALL_OK"; callMs: number | null; serialized: boolean }
  | { type: "CALL_FAIL"; code: string; message: string }
  | { type: "RESET_OK" }
  /** The process went away: killed by us, crashed, or OOM-killed. */
  | { type: "DIED"; reason: string }
  /** A clean unbind we asked for. */
  | { type: "UNBOUND" };

/** All the model facts, cleared. The one place that knows what death costs. */
const MODEL_CLEARED = {
  modelLoaded: false,
  initialized: false,
  prefixTokens: null,
  requestCount: 0,
} as const;

export function reduce(state: RouterState, event: RouterEvent): RouterState {
  switch (event.type) {
    case "MODULE_ABSENT":
      return { ...state, ...MODEL_CLEARED, phase: "unavailable", routerPid: null };

    case "BIND_START":
      // A bind from `dead` is the restart path and must start from nothing
      // known, not from whatever the previous process had reported.
      return { ...state, ...MODEL_CLEARED, phase: "binding", routerPid: null };

    case "BIND_OK":
      return {
        ...state,
        ...MODEL_CLEARED,
        phase: "bound",
        mainPid: event.mainPid,
        routerPid: event.routerPid,
        lastBindMs: event.bindMs,
        lastErrorCode: null,
        lastErrorMessage: null,
      };

    case "BIND_FAIL":
      return {
        ...state,
        ...MODEL_CLEARED,
        phase: "unbound",
        routerPid: null,
        lastErrorCode: event.code,
        lastErrorMessage: event.message,
      };

    case "LOAD_START":
      return { ...state, phase: "loading" };

    case "LOAD_OK":
      // Loading weights invalidates any prefix built for the previous ones —
      // the service says so too, and the two must not disagree.
      return {
        ...state,
        phase: "loaded",
        modelLoaded: true,
        initialized: false,
        prefixTokens: null,
        lastLoadMs: event.loadMs,
        lastErrorCode: null,
        lastErrorMessage: null,
      };

    case "LOAD_FAIL":
      return {
        ...state,
        phase: "bound",
        modelLoaded: false,
        initialized: false,
        prefixTokens: null,
        lastErrorCode: event.code,
        lastErrorMessage: event.message,
      };

    case "INIT_START":
      return { ...state, phase: "initializing" };

    case "INIT_OK":
      return {
        ...state,
        phase: "ready",
        initialized: true,
        prefixTokens: event.prefixTokens,
        lastInitMs: event.initMs,
        lastErrorCode: null,
        lastErrorMessage: null,
      };

    case "INIT_FAIL":
      return {
        ...state,
        // Back to `loaded`, not `bound`: needle_init failing does not unload
        // the weights, and nothing can.
        phase: "loaded",
        initialized: false,
        prefixTokens: null,
        lastErrorCode: event.code,
        lastErrorMessage: event.message,
      };

    case "CALL_START":
      return { ...state, phase: "busy" };

    case "CALL_OK":
      return {
        ...state,
        phase: "ready",
        requestCount: state.requestCount + 1,
        lastCallMs: event.callMs,
        serializedCount: state.serializedCount + (event.serialized ? 1 : 0),
        lastErrorCode: null,
        lastErrorMessage: null,
      };

    case "CALL_FAIL":
      return {
        ...state,
        // A failed call still consumed a turn as far as the engine is
        // concerned, so it counts. Reporting 20 successes out of 20 attempts
        // when one failed is the sort of quiet arithmetic this spike must not do.
        requestCount: state.requestCount + 1,
        phase: state.initialized ? "ready" : "loaded",
        lastErrorCode: event.code,
        lastErrorMessage: event.message,
      };

    case "RESET_OK":
      // Explicitly does NOT clear modelLoaded or initialized. needle_reset
      // rewinds the conversation and keeps the tools loaded; claiming it
      // unloaded anything would be the most misleading thing this reducer
      // could say, given the whole spike is about what unloading costs.
      return { ...state, phase: "ready", lastErrorCode: null, lastErrorMessage: null };

    case "DIED":
      return {
        ...state,
        ...MODEL_CLEARED,
        phase: "dead",
        routerPid: null,
        lastErrorCode: "ERR_SERVICE_DIED",
        lastErrorMessage: event.reason,
      };

    case "UNBOUND":
      return { ...state, ...MODEL_CLEARED, phase: "unbound", routerPid: null };

    default:
      return state;
  }
}

/** Whether a completion may be issued right now. */
export function canComplete(state: RouterState): boolean {
  return state.phase === "ready";
}

/** Whether the process is separate from LODNARB's — the spike's central claim. */
export function isProcessSeparated(state: RouterState): boolean {
  return (
    state.mainPid !== null &&
    state.routerPid !== null &&
    state.mainPid > 0 &&
    state.routerPid > 0 &&
    state.mainPid !== state.routerPid
  );
}
