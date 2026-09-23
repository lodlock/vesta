// A bind latency of 75,926 ms on a device where nothing took 75 seconds.
//
// The number was real arithmetic over the wrong two events: a bind the user
// asked for, and a connection Android made by itself minutes later to recover a
// crashed process. These tests pin the boundaries so a duration is only ever
// reported between events that are actually a pair.

import { summarizeConnectLog, type ConnectEvent } from "../connect";

const at = (kind: ConnectEvent["kind"], ms: number): ConnectEvent => ({ kind, at: ms });

describe("connection timings", () => {
  it("times a bind from the request that caused it", () => {
    const timings = summarizeConnectLog([at("bind_requested", 1_000), at("connected", 1_118)]);

    expect(timings.lastBindMs).toBe(118);
    expect(timings.lastConnectCause).toBe("bind");
    expect(timings.lastReconnectMs).toBeNull();
  });

  // ── the device reading, reproduced and refused ────────────────────────────

  it("does not charge an automatic reconnection to the last manual bind", () => {
    // The exact shape behind the 75,926 ms reading: bind, a long quiet period
    // in which the router served calls, a crash, and Android's own reconnect.
    const timings = summarizeConnectLog([
      at("bind_requested", 100_000),
      at("connected", 100_118),
      at("disconnected", 175_700),
      at("connected", 175_926),
    ]);

    // The bind latency is the bind's, and it stands.
    expect(timings.lastBindMs).toBe(118);
    // The recovery is its own measurement, from the death it recovered from.
    expect(timings.lastReconnectMs).toBe(226);
    expect(timings.lastConnectCause).toBe("auto-reconnect");
    // And in particular: nothing anywhere reports 75,926.
    expect(Object.values(timings)).not.toContain(75_926);
  });

  it("keeps reporting the last real bind after several reconnections", () => {
    const timings = summarizeConnectLog([
      at("bind_requested", 0),
      at("connected", 90),
      at("disconnected", 5_000),
      at("connected", 5_300),
      at("disconnected", 9_000),
      at("connected", 9_400),
    ]);

    expect(timings.lastBindMs).toBe(90);
    expect(timings.lastReconnectMs).toBe(400);
  });

  // ── requests that were never answered ─────────────────────────────────────

  it("discards the stamp of a bind that failed", () => {
    // Otherwise a later connection inherits a start time from a request that
    // was never answered — the same defect in a different disguise.
    const timings = summarizeConnectLog([
      at("bind_requested", 0),
      at("bind_failed", 10_000),
      at("disconnected", 11_000),
      at("connected", 11_200),
    ]);

    expect(timings.lastBindMs).toBeNull();
    expect(timings.lastConnectCause).toBe("auto-reconnect");
    expect(timings.lastReconnectMs).toBe(200);
  });

  it("discards the stamp of a bind that timed out", () => {
    // The timeout path records bind_failed too, so a connection arriving after
    // the deadline is not measured against the request it missed.
    const timings = summarizeConnectLog([
      at("bind_requested", 0),
      at("bind_failed", 10_000),
      at("connected", 10_400),
    ]);

    expect(timings.lastBindMs).toBeNull();
    expect(timings.lastConnectCause).toBe("unknown");
    expect(timings.unattributedConnects).toBe(1);
  });

  // ── a deliberate unbind is not a death ────────────────────────────────────

  it("does not measure a fresh bind as a recovery from an unbind", () => {
    const timings = summarizeConnectLog([
      at("bind_requested", 0),
      at("connected", 100),
      at("unbound", 60_000),
      at("bind_requested", 120_000),
      at("connected", 120_140),
    ]);

    expect(timings.lastBindMs).toBe(140);
    expect(timings.lastConnectCause).toBe("bind");
    expect(timings.lastReconnectMs).toBeNull();
  });

  it("does not let a kill's unbind become the start of a later reconnection", () => {
    const timings = summarizeConnectLog([
      at("bind_requested", 0),
      at("connected", 100),
      at("unbound", 1_000), // killRouter unbinds, then kills
      at("connected", 400_000), // could only be spurious; nothing to measure
    ]);

    expect(timings.lastReconnectMs).toBeNull();
    expect(timings.lastConnectCause).toBe("unknown");
  });

  // ── absence stays absence ─────────────────────────────────────────────────

  it("reports nothing for an empty log rather than zero", () => {
    const timings = summarizeConnectLog([]);
    expect(timings.lastBindMs).toBeNull();
    expect(timings.lastReconnectMs).toBeNull();
    expect(timings.lastConnectCause).toBeNull();
  });

  it("refuses to attribute a connection whose cause fell off a truncated log", () => {
    const timings = summarizeConnectLog([at("connected", 500)], true);

    expect(timings.lastConnectCause).toBe("unknown");
    expect(timings.unattributedConnects).toBe(1);
    expect(timings.lastBindMs).toBeNull();
    expect(timings.lastReconnectMs).toBeNull();
  });

  it("never reports a negative duration if timestamps arrive out of order", () => {
    const timings = summarizeConnectLog([at("bind_requested", 5_000), at("connected", 4_900)]);
    expect(timings.lastBindMs).toBe(0);
  });
});
