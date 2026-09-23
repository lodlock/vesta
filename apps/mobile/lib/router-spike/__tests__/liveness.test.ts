// "Router alive: no" about a router that was answering IPC.
//
// These tests exist because the device said that. The check behind the row was
// a /proc stat taken from the main process about another process, which
// Android 10+ does not permit, and `File.exists()` has no way to report "I was
// not allowed to look". The regression guarded here is not "get the /proc call
// right" — it is that an unreadable probe may never become a death claim.

import {
  isConfirmedDead,
  livenessLabel,
  resolveLiveness,
  type LivenessEvidence,
} from "../liveness";

/** No evidence at all, which is the honest starting point. */
const NOTHING: LivenessEvidence = {
  pid: null,
  binderAlive: null,
  processListAvailable: false,
  processListed: null,
  procEntryVisible: null,
  observedDeath: null,
};

describe("router liveness", () => {
  // ── the device case ───────────────────────────────────────────────────────

  it("calls a bound, answering router ALIVE even when /proc is unreadable", () => {
    // Exactly what the device reported: bound, pid known, IPC answering,
    // completions returning — and a /proc entry the app cannot stat.
    const verdict = resolveLiveness({
      ...NOTHING,
      pid: 9182,
      binderAlive: true,
      processListAvailable: true,
      processListed: true,
      procEntryVisible: false,
    });

    expect(verdict.state).toBe("alive");
    expect(livenessLabel(verdict.state)).toBe("yes");
  });

  it("never reports dead from a /proc miss alone", () => {
    const verdict = resolveLiveness({ ...NOTHING, pid: 9182, procEntryVisible: false });

    expect(verdict.state).toBe("unknown");
    expect(isConfirmedDead(verdict)).toBe(false);
    // And the row must not quietly render that as "no".
    expect(livenessLabel(verdict.state)).toBe("unknown");
  });

  // ── positives, each conclusive on its own ─────────────────────────────────

  it("accepts a live binder as proof of life", () => {
    const verdict = resolveLiveness({ ...NOTHING, pid: 7, binderAlive: true });
    expect(verdict.state).toBe("alive");
    expect(verdict.source).toContain("binder");
  });

  it("accepts the ActivityManager listing when nothing is bound", () => {
    const verdict = resolveLiveness({
      ...NOTHING,
      pid: 7,
      binderAlive: null,
      processListAvailable: true,
      processListed: true,
    });
    expect(verdict.state).toBe("alive");
    expect(verdict.source).toContain("ActivityManager");
  });

  it("accepts a visible /proc entry as proof of life, since a hit cannot be faked", () => {
    const verdict = resolveLiveness({ ...NOTHING, pid: 7, procEntryVisible: true });
    expect(verdict.state).toBe("alive");
  });

  // ── the only two things that mean dead ────────────────────────────────────

  it("reports dead when the process list ANSWERED and the pid was not in it", () => {
    const verdict = resolveLiveness({
      ...NOTHING,
      pid: 7,
      processListAvailable: true,
      processListed: false,
      procEntryVisible: false,
    });
    expect(verdict.state).toBe("dead");
  });

  it("reports dead from a death this process watched happen", () => {
    const verdict = resolveLiveness({
      ...NOTHING,
      pid: null,
      observedDeath: "killed by main process",
    });
    expect(verdict.state).toBe("dead");
    expect(verdict.source).toContain("killed by main process");
  });

  it("does not report dead when the list declined to answer", () => {
    // processListAvailable false is "no answer", not "answered none".
    const verdict = resolveLiveness({
      ...NOTHING,
      pid: 7,
      processListAvailable: false,
      processListed: null,
      procEntryVisible: false,
    });
    expect(verdict.state).toBe("unknown");
  });

  // ── ordering ──────────────────────────────────────────────────────────────

  it("lets a live binder override a stale recorded death", () => {
    // A crash followed by Android's own reconnect: the death is still on
    // record, and the router is nonetheless alive again.
    const verdict = resolveLiveness({
      ...NOTHING,
      pid: 9183,
      binderAlive: true,
      observedDeath: "service disconnected (process died while bound)",
    });
    expect(verdict.state).toBe("alive");
  });

  it("reports unknown before any router has ever been seen", () => {
    const verdict = resolveLiveness(NOTHING);
    expect(verdict.state).toBe("unknown");
    expect(verdict.source).toContain("no router pid");
  });

  it("gives every state a distinct label, and unknown is not 'no'", () => {
    expect(livenessLabel("alive")).toBe("yes");
    expect(livenessLabel("dead")).toBe("no");
    expect(livenessLabel("unknown")).toBe("unknown");
  });
});
