// What "bind latency" is allowed to mean.
//
// The spike's first instrumentation reported a bind latency of 75,926 ms on a
// device where nothing had felt slow. It was not measuring a bind. The client
// stamped a start time when IT called bindService and computed the elapsed time
// in onServiceConnected — but onServiceConnected also fires when ANDROID
// reconnects a still-live binding after the service process died. On that path
// the start stamp was minutes old, so the number was the wall-clock gap between
// a manual bind and a later crash recovery: two events with nothing between
// them worth timing.
//
// The rule this module enforces:
//
//     a bind latency is the interval from a bind WE requested to the connection
//     that answered THAT request, and nothing else is a bind latency.
//
// An automatic reconnection is a different measurement with a different name
// (`reconnectMs`, measured from the disconnection it recovered from), and a
// connection with no cause in the log is reported as `unknown` rather than
// attributed to whichever stamp happened to be lying around.
//
// The Kotlin side therefore records EVENTS with monotonic timestamps and
// derives nothing; this fold is the whole measurement, and it is testable
// without a device — which the original, written inline in a ServiceConnection
// callback, was not.

export type ConnectEventKind =
  /** The main process called bindService(). */
  | "bind_requested"
  /** bindService returned false, or the bind timed out. */
  | "bind_failed"
  /** onServiceConnected fired — from our bind, or Android's own reconnect. */
  | "connected"
  /** onServiceDisconnected or binderDied: the process went away under a live binding. */
  | "disconnected"
  /** We unbound deliberately. */
  | "unbound";

export interface ConnectEvent {
  kind: ConnectEventKind;
  /** SystemClock.elapsedRealtime() in the main process. Monotonic across sleep. */
  at: number;
}

/** How the most recent connection came about. */
export type ConnectCause = "bind" | "auto-reconnect" | "unknown";

export interface ConnectTimings {
  /**
   * The duration of the most recent connection that answered a bind we asked
   * for. Null until one has happened.
   *
   * Never written by an automatic reconnection — that is the bug this exists
   * to prevent, so a reconnect leaves the last real bind latency standing.
   */
  lastBindMs: number | null;
  /** The most recent automatic reconnection, measured from its disconnection. */
  lastReconnectMs: number | null;
  /** What caused the most recent connection. */
  lastConnectCause: ConnectCause | null;
  /** Connections whose cause could not be established, usually after truncation. */
  unattributedConnects: number;
}

export const EMPTY_TIMINGS: ConnectTimings = {
  lastBindMs: null,
  lastReconnectMs: null,
  lastConnectCause: null,
  unattributedConnects: 0,
};

/**
 * Folds the connection log into timings.
 *
 * `truncated` says the log lost its oldest entries to the ring buffer. It
 * matters for exactly one case: the first `connected` in a truncated log has no
 * visible cause, and guessing "auto-reconnect" there would invent the same kind
 * of claim the 75-second reading was. It is counted as unattributed instead.
 */
export function summarizeConnectLog(
  events: readonly ConnectEvent[],
  truncated = false,
): ConnectTimings {
  const out: ConnectTimings = { ...EMPTY_TIMINGS };

  /** A bind we asked for that has not yet been answered by a connection. */
  let pendingBindAt: number | null = null;
  /** The disconnection a reconnection would be recovering from. */
  let disconnectedAt: number | null = null;
  let seenAnything = !truncated;

  for (const event of events) {
    switch (event.kind) {
      case "bind_requested":
        pendingBindAt = event.at;
        seenAnything = true;
        break;

      case "bind_failed":
        // The request is over and was never answered. Leaving the stamp in
        // place is how a later, unrelated connection acquires a start time.
        pendingBindAt = null;
        seenAnything = true;
        break;

      case "connected":
        if (pendingBindAt !== null) {
          out.lastBindMs = Math.max(0, event.at - pendingBindAt);
          out.lastConnectCause = "bind";
          pendingBindAt = null;
        } else if (disconnectedAt !== null) {
          out.lastReconnectMs = Math.max(0, event.at - disconnectedAt);
          out.lastConnectCause = "auto-reconnect";
        } else if (seenAnything) {
          // A connection with no request and no preceding death in a log we can
          // see the start of. Nothing to measure it against.
          out.lastConnectCause = "unknown";
          out.unattributedConnects += 1;
        } else {
          // The log's start was dropped, so the cause is off the front of it.
          out.lastConnectCause = "unknown";
          out.unattributedConnects += 1;
        }
        disconnectedAt = null;
        seenAnything = true;
        break;

      case "disconnected":
        disconnectedAt = event.at;
        seenAnything = true;
        break;

      case "unbound":
        // A deliberate unbind is not a death, so nothing may later be measured
        // as a recovery from it.
        pendingBindAt = null;
        disconnectedAt = null;
        seenAnything = true;
        break;
    }
  }

  return out;
}
