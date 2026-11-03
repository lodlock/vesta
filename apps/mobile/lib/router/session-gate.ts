// May this request reach the router at all? The one question asked before IPC.
//
// `routeRequest` used to call the selected backend's `propose` directly, so a chat
// turn was answered by whatever `:router` happened to hold: nothing (and an
// ERR_SERVICE_UNAVAILABLE), or a host the developer screen had initialized with the
// spike's toy tool surface. Neither is the model the user selected, verified and
// activated, and the second one could produce a proposal against a tool surface no
// manifest was evaluated on.
//
// This is the seam that closes that. It is a PORT, declared here and implemented by
// the router session coordinator (`lib/router-lifecycle/session.ts`), because the
// import direction is fixed: the lifecycle depends on the routing lane, never the
// reverse. The app registers the device coordinator once, at startup
// (`lib/router-lifecycle/session-device.ts`); nothing on this side knows what a slot,
// an artifact or a load is.
//
// FAIL CLOSED
//
// With no gate registered, nothing is sent. That is the right default for a lane
// whose whole safety argument is "only a verified, prepared session answers": a
// process that forgot to register the gate must not get the old behaviour back.
//
// TWO CHECKS, BEFORE AND AFTER
//
// `admit` runs before the call and never loads anything — a turn that finds no ready
// session escalates to the chat model at once rather than waiting ~11 s for a load.
// `settle` runs after it, against the pid the host reported for the answer, because
// the process can die and respawn between the two and an answer from a respawned
// process is an answer from a host nobody initialized.

import type { RouterHostControlIdentity } from "./host-control";
import type { RouterBackendId } from "./types";

/** What `admit` hands back for a request it lets through. Opaque to the routing lane. */
export interface RouterSessionTicket {
  backend: RouterBackendId;
  /** The coordinator's generation when it admitted, so a later invalidation is visible. */
  generation: number;
}

export type RouterSessionAdmission =
  | { ok: true; ticket: RouterSessionTicket }
  | { ok: false; code: string; reason: string };

/** What the host said about the call that was made under a ticket. */
export interface RouterCallEvidence {
  /** The host's status code for the call. */
  code: string | null;
  /** The pid the host reported for the process that answered, when it reported one. */
  routerPid: number | null;
  /**
   * The host-control identity the answer was produced under (service instance,
   * initialization generation, artifact, contract digests), or null when the host
   * sent none this build can read. An OK answer without one is refused.
   */
  execution: RouterHostControlIdentity | null;
}

export type RouterSessionSettlement = { ok: true } | { ok: false; code: string; reason: string };

export interface RouterSessionGate {
  /** Before the call. Cheap, and never loads, binds or initializes anything. */
  admit(backend: RouterBackendId): Promise<RouterSessionAdmission>;
  /** After the call: is the answer from the session that was admitted? */
  settle(ticket: RouterSessionTicket, evidence: RouterCallEvidence): RouterSessionSettlement;
}

let registered: RouterSessionGate | null = null;

/** Registers the process's gate. The app does this once; tests do it per case. */
export function setRouterSessionGate(gate: RouterSessionGate | null): void {
  registered = gate;
}

/** The registered gate, or null — which `routeRequest` reads as "not ready". */
export function routerSessionGate(): RouterSessionGate | null {
  return registered;
}
