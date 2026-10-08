/**
 * Read-only cleanup reporting: what is loaded, and what the last teardown proved.
 *
 * Pure. Takes a supplied snapshot and answers the five questions a reader needs
 * before trusting that a lane is free:
 *
 *   1. What is currently loaded?             → `live`
 *   2. What was the last cleanup receipt?    → the per-receipt blocks
 *   3. Did native cleanup succeed?           → `outcome` + the native steps
 *   4. Was the receipt for the exact session? → the session serials, compared
 *   5. If unconfirmed, why?                  → `reasons`, as the deriver wrote them
 *
 * Nothing here releases, loads, probes or waits, and nothing here decides: the
 * authorization is `cleanupAuthorization` in lib/llm/cleanup-receipt.ts and
 * this only renders what it would read.
 */

import {
  CLEANUP_OUTCOME_LABELS,
  CLEANUP_PROOF_LABELS,
  cleanupAuthorization,
  describeSession,
  type BackendCleanupReceipt,
  type LoadedSessionIdentity,
} from "../llm/cleanup-receipt";

export interface CleanupSnapshot {
  /** The session the engine reports loaded right now, or null. */
  live: LoadedSessionIdentity | null;
  /** The most recent release's receipts, newest first. */
  receipts: readonly BackendCleanupReceipt[];
  /** The store's separate fault verdict, printed beside — never merged. */
  runtimeFault: string | null;
}

/** One line per receipt, short enough for the summary. */
export function cleanupSummaryLine(snapshot: CleanupSnapshot): string {
  const last = snapshot.receipts[0];
  return [
    `Loaded session: ${describeSession(snapshot.live)}`,
    last
      ? `Last cleanup: ${last.backend} — ${last.outcome}`
      : "Last cleanup: none recorded in this process",
  ].join("; ");
}

export function cleanupBlocks(
  snapshot: CleanupSnapshot,
): { key: string; title: string; text: string }[] {
  const { live, receipts, runtimeFault } = snapshot;
  const state = [
    "Read-only. Nothing here releases, loads or waits on a runtime.",
    `Currently loaded: ${live ? describeSession(live) : "nothing"}`,
    live
      ? "A live session is a fact about the present; no receipt overrides it."
      : "No live session is reported by the engine.",
    // The two verdicts, side by side and never combined. The fault is "the
    // runtime is in a state nobody can describe", which gates activation and
    // delete. A receipt is "was THIS teardown proved". A release that threw on
    // its way out but did let go raises no fault and still proves nothing, and
    // a reader that collapsed them would read one as the other.
    runtimeFault
      ? `Store runtime fault: ${runtimeFault}`
      : "Store runtime fault: none (a separate question from proof of teardown).",
    receipts.length
      ? `Cleanup receipts retained in this process: ${receipts.length} (newest first).`
      : "No cleanup receipt has been produced in this process. A missing receipt " +
        "is not a clean start: there is nothing to attest, so a future fallback " +
        "attempt refuses rather than assuming an empty slot.",
    // Serials are per process, so a reader must not compare one across a
    // restart. Said here because the numbers are printed below.
    "Session serials are issued per process and are never reused. They do not " +
      "survive a restart, so a receipt from an earlier launch can authorize nothing.",
  ].join("\n");

  return [
    { key: "cleanup/state", title: "Cleanup and loaded session", text: state },
    ...receipts.map((r, i) => {
      const applies = live
        ? // With something loaded, the only honest statement is that this
          // receipt does not describe the live session — otherwise the engine
          // and the receipt would be claiming opposite things about one serial.
          `Applies to the live session: ${
            r.session && r.session.serial === live.serial
              ? "NO — this receipt names the session the engine still reports loaded"
              : "no (the receipt is for a different session)"
          }`
        : r.session
          ? `Session released: serial ${r.session.serial}; the engine reports nothing loaded now.`
          : "No session was named by this receipt.";
      const auth = r.session ? cleanupAuthorization(r, r.session, live) : null;
      return {
        key: `cleanup/receipt/${i}`,
        title: `Cleanup receipt ${i + 1} — ${r.backend}`,
        text: [
          `Outcome: ${CLEANUP_OUTCOME_LABELS[r.outcome]}`,
          `Authoritatively released: ${r.released ? "yes" : "NO"}`,
          `Session: ${describeSession(r.session)}`,
          `Compute mode: ${r.computeUnit ?? "none"}`,
          `Requested: ${new Date(r.requestedAt).toISOString()}; completed: ${new Date(r.completedAt).toISOString()}`,
          // Printed on its own line because it is the field most likely to be
          // mistaken for the answer. It is not: a cleared reference is this
          // process's bookkeeping, and the derivation requires the runtime's
          // own report as well.
          `JS state cleared: ${r.jsStateCleared} — bookkeeping only, never proof of native release`,
          `Cancellation in force: ${r.cancellation}`,
          r.native
            ? [
                `Native attempted: ${r.native.attempted}`,
                `Attestation: ${CLEANUP_PROOF_LABELS[r.native.proof]}`,
                `Runtime reports its session slot empty: ${
                  r.native.ownershipEmpty === null ? "COULD NOT SAY" : r.native.ownershipEmpty
                }`,
                ...(r.native.errorCode ? [`Native error code: ${r.native.errorCode}`] : []),
                ...(r.native.errorMessage ? [`Native error: ${r.native.errorMessage}`] : []),
                ...r.native.steps.map(
                  (s) => `Step ${s.step}: ${s.ok ? "ok" : "FAILED"}${s.detail ? ` — ${s.detail}` : ""}`,
                ),
                ...Object.entries(r.native.details).map(([k, v]) => `Native ${k}: ${v}`),
              ].join("\n")
            : "No native teardown was reported for this receipt.",
          ...(r.reasons.length ? [`Not a release because: ${r.reasons.join(" ")}`] : []),
          ...Object.entries(r.details).map(([k, v]) => `${k}: ${v}`),
          applies,
          ...(auth
            ? [
                `Would authorize a next attempt for that exact session: ${
                  auth.authorized ? "yes" : "no"
                } — ${auth.reason}`,
              ]
            : []),
          "Fallback execution reads this gate and is not wired to any executor.",
        ].join("\n"),
      };
    }),
  ];
}
