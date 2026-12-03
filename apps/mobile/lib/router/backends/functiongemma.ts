// The FunctionGemma routing backend — LODNARB's side of it, and only that.
//
// WHAT IS DELIBERATELY NOT HERE
//
// No model filename. No `.litertlm` path. No prompt template. No parser for
// FunctionGemma's output, no tool-call format, no special-case argument fix-up,
// no tokenizer assumption, no LiteRT detail of any kind. That work belongs to the
// router runtime, and putting any of it here would be the exact mistake this
// registry exists to prevent: an app that has to be rebuilt every time a second
// engine changes its output shape.
//
// AND NO RAW MODEL TEXT IN THE ORDINARY PATH
//
// LODNARB does not ask for the engine's native output and does not need it. A chat
// turn has no use for it and nowhere to put it, so `includeRawOutput` is off on
// every call the orchestrator makes; the host is free to omit `raw` entirely from
// a production reply and this adapter treats its absence as normal rather than as
// a fault.
//
// The raw text, the parse status and the parse errors are the ROUTER RUNTIME's
// record to keep, in its own debug and evaluation store where they can be
// correlated with a corpus case. That is the right home for them: they are
// evidence about the engine, they are only useful next to the input that produced
// them, and shipping them across a Binder boundary on every turn would put model
// text one careless render away from a chat bubble.
//
// The division, stated once:
//
//   The ROUTER HOST owns running FunctionGemma and turning whatever it emits into
//   the normalized envelope described in `docs/router-backends.md`.
//
//   LODNARB owns choosing this backend, transmitting that choice explicitly,
//   screening what comes back against the user's own words, and executing.
//
// So this adapter is the same shape as the Needle one and does less: it asks the
// host whether it hosts `functiongemma`, and it speaks the same envelope. When the
// host does host it, this file does not change.
//
// WHY IT EXISTS BEFORE THE RUNTIME DOES
//
// Because the alternative is a Settings control with one option in it. A backend
// that is declared, offerable and honestly unavailable is a better description of
// the world than a backend that is absent: it makes the missing piece nameable in
// the UI and in a bug report, and it makes the seam real rather than intended —
// `routeRequest` already has two backends to choose between, so adding a third is
// a table entry and an adapter, not an architectural change.
//
// IT DOES NOT FALL BACK TO NEEDLE
//
// Selecting FunctionGemma on a host that cannot run it is answered with
// `unavailable` and a reason. It is never quietly answered by the other backend.
// A routing result attributed to an engine that did not produce it is worse than
// no result, and that rule is the same one the NPU inference lane follows.

import { completeRouter, isRouterAvailable, routerStatus } from "../../native/router-spike";
import { ROUTER_ERRORS, explain } from "../../router-spike/errors";
import { parseNormalizedDecision } from "../envelope";
import { executionField } from "../host-control";
import { routerBackendDescriptor } from "../registry";
import type {
  RouterBackend,
  RouterBackendAvailability,
  RouterBackendDescriptor,
  RouterProposal,
  RouterRequest,
  RouterTransport,
} from "../types";

const DESCRIPTOR = routerBackendDescriptor("functiongemma") as RouterBackendDescriptor;

/**
 * Whether the router host runs FunctionGemma.
 *
 * Fails closed at every step, and each refusal names the thing that was missing
 * rather than reporting a generic unavailability. "This build has no router
 * module", "the host did not answer", "the host hosts needle and not
 * functiongemma" are three different problems with three different fixes, and a
 * single "not available" would hide which one applies.
 */
async function probe(): Promise<RouterBackendAvailability> {
  if (!isRouterAvailable()) {
    return {
      available: false,
      reason: "this build has no router module (LODNARB_ENABLE_ROUTER=1 required)",
    };
  }

  const status = await routerStatus();
  if (!status) {
    return { available: false, reason: "the router host did not answer a status request" };
  }

  const hosted = status.hostedEngines;
  if (hosted === null) {
    return {
      available: false,
      reason: "the router host did not report which engines it hosts",
    };
  }
  if (!hosted.includes(DESCRIPTOR.engine)) {
    return {
      available: false,
      reason:
        `the router host does not host ${DESCRIPTOR.engine}; it reports ` +
        `${hosted.length > 0 ? hosted.join(", ") : "none"}. ` +
        "The router runtime has to provide that engine — see docs/router-backends.md",
    };
  }

  return { available: true, reason: null };
}

/**
 * Route one request.
 *
 * Note how little there is. The request goes to the host with this backend's
 * engine named, and what comes back is read by the SHARED normalized-envelope
 * reader (`lib/router/envelope.ts`), not by anything written for FunctionGemma.
 * That is the contract working: the host owns turning native output into
 * `{tool, parameters}`, so a change to FunctionGemma's output format is a change
 * to the router runtime and this file does not move.
 *
 * The one branch that IS FunctionGemma-shaped is the absence of one: there is no
 * raw-text parsing path here. A host that returns a `raw` blob and no `decision`
 * for this engine has not implemented the contract, and it is reported as that
 * rather than guessed at — LODNARB will not fall back to reading model text it has
 * no business reading.
 */
async function propose(request: RouterRequest): Promise<RouterProposal> {
  const availability = await probe();
  if (!availability.available) {
    return {
      backend: DESCRIPTOR.id,
      status: "unavailable",
      calls: [],
      withheldCalls: [],
      reason: availability.reason,
      // No host ran anything, so no engine is named. The backend id says what was selected.
      transport: { engine: null, code: null },
    };
  }

  const envelope = await completeRouter(DESCRIPTOR.engine, request.text, request.temporal);
  const transport: RouterTransport = {
    // Only what the host said. A rejection that never reached it (ERR_SERVICE_UNAVAILABLE)
    // carries no engine, and filling in the selected one would report it as host-observed.
    engine: typeof envelope.engine === "string" ? envelope.engine : null,
    code: envelope.code,
    roundTripMs: typeof envelope.roundTripMs === "number" ? envelope.roundTripMs : undefined,
    nativeMs: typeof envelope.nativeMs === "number" ? envelope.nativeMs : undefined,
    queuedMs: typeof envelope.queuedMs === "number" ? envelope.queuedMs : undefined,
    serialized: envelope.serialized === true,
    routerPid: typeof envelope.routerPid === "number" ? envelope.routerPid : undefined,
    // The host-control identity this answer was produced under, when it sent a readable one.
    ...executionField(envelope.hostControl),
  };

  if (envelope.code !== ROUTER_ERRORS.OK) {
    return {
      backend: DESCRIPTOR.id,
      status: "error",
      calls: [],
      withheldCalls: [],
      reason: envelope.error ?? explain(envelope.code) ?? envelope.code,
      transport,
    };
  }

  const decision = parseNormalizedDecision(envelope.decision);

  // A host that answered OK and sent nothing readable is a contract failure, and
  // it is reported as an error rather than as "the model proposed nothing". The
  // two are indistinguishable from the outside and only one of them is a bug.
  if (decision.problems.length > 0 && decision.calls.length === 0) {
    return {
      backend: DESCRIPTOR.id,
      status: "error",
      calls: [],
      withheldCalls: [],
      // Names where the evidence is rather than demanding it on the wire. The
      // host keeps the raw output, the parse status and the parse error in its own
      // debug record, correlated with the input; a copy dragged back here would be
      // a second, worse copy of something already recorded properly.
      reason:
        `the router host's normalized decision could not be read: ${decision.problems.join("; ")}` +
        " — the host's debug record has the raw output and parse status for this call",
      transport,
      // Carried only if the host volunteered it. Absent is the normal case.
      raw: typeof envelope.raw === "string" ? envelope.raw : undefined,
    };
  }

  return {
    backend: DESCRIPTOR.id,
    status: decision.calls.length > 0 ? "proposed" : "no-call",
    calls: decision.calls,
    withheldCalls: decision.withheldCalls,
    reason: null,
    transport,
    raw: request.includeRawOutput && typeof envelope.raw === "string" ? envelope.raw : undefined,
  };
}

export const functionGemmaBackend: RouterBackend = {
  descriptor: DESCRIPTOR,
  probe,
  propose,
};
