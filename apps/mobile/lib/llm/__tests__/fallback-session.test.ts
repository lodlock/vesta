// The fallback-session claim: who owns the live session after a fallback took
// it, and for exactly how long.
//
// The property under test is the one that makes the feature maintainable: the
// claim is keyed by the engine's SESSION SERIAL, so nothing has to remember to
// clear it. Any later load, reload or unload mints a different serial (or no
// serial at all) and the claim stops applying on the next read.

import {
  activeFallbackSession,
  clearFallbackSession,
  fallbackSessionStillLive,
  markFallbackSession,
  markFallbackSessionStalled,
  releaseFallbackSessionClaim,
  __resetFallbackSessionForTests,
  type FallbackSessionClaim,
} from "../fallback-session";

const claim = (over: Partial<FallbackSessionClaim> = {}): FallbackSessionClaim => ({
  sessionSerial: 7,
  openedAt: 1_700_000_000_000,
  runId: "fb-test-run",
  primaryModelId: "qairt-row",
  primaryModelName: "Qwen3 4B Instruct 2507 (QAIRT)",
  primaryLane: "qairt",
  failureClass: "generation-failed-before-output",
  reason: "no tokens were produced",
  fallbackModelId: "geniex-gguf",
  fallbackModelName: "Qwen3 4B Instruct 2507 (GenieX GGUF)",
  fallbackBackend: "geniex_llama_cpp",
  fallbackComputeUnit: "hybrid",
  generated: true,
  stoppedAtStall: null,
  originConversationId: "conv-1",
  ...over,
});

beforeEach(() => {
  __resetFallbackSessionForTests();
});

describe("the staleness rule", () => {
  it("applies to the session it was opened for, and to no other", () => {
    expect(fallbackSessionStillLive(claim({ sessionSerial: 7 }), 7)).toBe(true);
    expect(fallbackSessionStillLive(claim({ sessionSerial: 7 }), 8)).toBe(false);
  });

  it("never applies when nothing is loaded", () => {
    // An unloaded session is not a fallback session; it is no session. Reading
    // a claim against null must not resurrect one.
    expect(fallbackSessionStillLive(claim(), null)).toBe(false);
  });

  it("is false with no claim at all", () => {
    expect(fallbackSessionStillLive(null, 7)).toBe(false);
    expect(fallbackSessionStillLive(null, null)).toBe(false);
  });
});

describe("the slot", () => {
  it("is empty until a fallback marks it", () => {
    expect(activeFallbackSession(7)).toBeNull();
  });

  it("returns the claim while the session it describes is loaded", () => {
    markFallbackSession(claim());
    expect(activeFallbackSession(7)).toMatchObject({
      primaryModelName: "Qwen3 4B Instruct 2507 (QAIRT)",
      fallbackBackend: "geniex_llama_cpp",
    });
    // Repeated reads are stable: reading is not consuming.
    expect(activeFallbackSession(7)).not.toBeNull();
  });

  it("DROPS the claim once another session is loaded, with no hook to call", () => {
    markFallbackSession(claim({ sessionSerial: 7 }));
    // The intended primary is re-activated: a new load, a new serial.
    expect(activeFallbackSession(8)).toBeNull();
    // And it stays dropped, so a later load that happens to reuse the serial
    // cannot inherit an explanation it did not earn.
    expect(activeFallbackSession(7)).toBeNull();
  });

  it("drops the claim on an unload", () => {
    markFallbackSession(claim());
    expect(activeFallbackSession(null)).toBeNull();
    expect(activeFallbackSession(7)).toBeNull();
  });

  it("replaces a claim when a second fallback opens another session", () => {
    markFallbackSession(claim({ sessionSerial: 7, primaryModelName: "first" }));
    markFallbackSession(claim({ sessionSerial: 9, primaryModelName: "second" }));
    expect(activeFallbackSession(7)).toBeNull();
    markFallbackSession(claim({ sessionSerial: 9, primaryModelName: "second" }));
    expect(activeFallbackSession(9)?.primaryModelName).toBe("second");
  });
});

describe("the provenance the stickiness policy reads", () => {
  it("carries the run, the primary's row and the originating conversation", () => {
    markFallbackSession(
      claim({ runId: "fb-xyz", primaryModelId: "qairt-row", originConversationId: "conv-a" }),
    );
    expect(activeFallbackSession(7)).toMatchObject({
      runId: "fb-xyz",
      primaryModelId: "qairt-row",
      originConversationId: "conv-a",
    });
  });

  // The whole of the staleness rule is the serial. The conversation is
  // provenance: there is ONE native session, so scoping reuse of it by
  // conversation would unload and reload multi-gigabyte weights on every
  // switch — and reload, each time, a primary just observed to fail.
  it("is not scoped by the conversation it came from", () => {
    markFallbackSession(claim({ originConversationId: "conv-a" }));
    expect(fallbackSessionStillLive(activeFallbackSession(7), 7)).toBe(true);
    // Nothing anywhere compares a conversation against this claim; the only
    // thing that can end it is the serial.
    expect(activeFallbackSession(7)?.originConversationId).toBe("conv-a");
  });

  it("is dropped outright by clearFallbackSession, for the retry command", () => {
    markFallbackSession(claim());
    clearFallbackSession();
    expect(activeFallbackSession(7)).toBeNull();
  });
});

describe("the serial-keyed release, for a confirmed teardown", () => {
  it("drops the claim for the session that was released", () => {
    markFallbackSession(claim());
    expect(releaseFallbackSessionClaim(7)).toBe(true);
    expect(activeFallbackSession(7)).toBeNull();
  });

  it("refuses a serial that is not the claimed one, and drops nothing", () => {
    markFallbackSession(claim());
    expect(releaseFallbackSessionClaim(8)).toBe(false);
    // The explanation for whatever IS loaded survives a stale clear.
    expect(activeFallbackSession(7)?.runId).toBe("fb-test-run");
  });

  it("answers false with no claim at all", () => {
    expect(releaseFallbackSessionClaim(7)).toBe(false);
  });

  it("takes the stall mark with it, so a released session bounds nothing", () => {
    markFallbackSession(claim());
    expect(
      markFallbackSessionStalled(7, {
        at: 2,
        waitedMs: 180_000,
        intervals: 1,
        progress: "lane-dispatch for 180.0s",
      }),
    ).toBe(true);
    expect(releaseFallbackSessionClaim(7)).toBe(true);
    // A later load mints a new serial and inherits neither the claim nor the
    // mark: the bound belonged to the session, not to the model.
    expect(activeFallbackSession(8)).toBeNull();
  });
});
