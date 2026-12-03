// The Needle 3 routing backend.
//
// THIS IS THE ONLY FILE IN `lib/router/` THAT KNOWS WHAT NEEDLE IS.
//
// Everything Needle-shaped is here: the engine string on the wire, the `:router`
// transport, the JSON shape Needle emits (`function_calls`, `suppressed_calls`),
// its error vocabulary, and the fact that its output has to be parsed at all.
// `__tests__/isolation.test.ts` fails if the word appears anywhere else under
// `lib/router/`, which is what keeps a second backend from inheriting the first
// one's assumptions.
//
// WHAT IT DOES NOT DO
//
// It does not decide anything. It parses Needle's output into
// `RouterToolCall[]` and hands them to `routeRequest`, which runs LODNARB's screen.
// In particular:
//
//   - Needle's own `confidence` is read by the parser and DROPPED here. It is not
//     in `RouterProposal` and there is nowhere to put it. A fabricated 07:00
//     arrived at 1.00 on device.
//   - Needle's own suppression gate is recorded as `withheldCalls` and is not
//     treated as a guardrail. It withheld an invented duration and an invented
//     room, and then emitted an invented alarm time. It is evidence about the
//     engine, not a boundary LODNARB relies on.
//
// BEHAVIOUR IS UNCHANGED FROM THE SPIKE
//
// The transport call is the same `completeRouter` the router developer screen has
// always used, with the same defaults. This adapter adds a normalization step on
// the way out and takes nothing away — the Needle device procedure still runs
// exactly as it did.

import {
  completeRouter,
  isRouterAvailable,
  routerStatus,
} from "../../native/router-spike";
import { ROUTER_ERRORS, explain } from "../../router-spike/errors";
import { parseNeedleResponse } from "../../router-spike/envelope";
import { executionField } from "../host-control";
import { routerBackendDescriptor } from "../registry";
import type {
  RouterBackend,
  RouterBackendAvailability,
  RouterBackendDescriptor,
  RouterProposal,
  RouterRequest,
  RouterToolCall,
  RouterTransport,
} from "../types";

const DESCRIPTOR = routerBackendDescriptor("needle3") as RouterBackendDescriptor;

/**
 * Whether this build can host Needle, and why not.
 *
 * Capability, not session state. "The model is not loaded yet" is not an answer
 * to "can this backend run here" — it is an answer to "is it ready", which
 * `propose` reports through the host's own error codes (`ERR_NOT_LOADED`,
 * `ERR_NOT_INITIALIZED`). Collapsing the two would make a Settings row say the
 * backend is unavailable on a device where it works perfectly and simply has not
 * been asked to load anything yet.
 *
 * The hosted-engine check fails CLOSED. A host that does not report which engines
 * it hosts is not thereby assumed to host this one: this build ships the host and
 * the client together, so an absent list means something is wrong, and the
 * refusal says exactly that rather than guessing.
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
      reason: `the router host does not host ${DESCRIPTOR.engine}; it reports ${
        hosted.length > 0 ? hosted.join(", ") : "none"
      }`,
    };
  }

  return { available: true, reason: null };
}

/** The `raw` field is Needle's output; everything else is the router envelope. */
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

  if (envelope.code !== ROUTER_ERRORS.OK || typeof envelope.raw !== "string") {
    return {
      backend: DESCRIPTOR.id,
      status: "error",
      calls: [],
      withheldCalls: [],
      reason: envelope.error ?? explain(envelope.code) ?? envelope.code,
      transport,
    };
  }

  const response = parseNeedleResponse(envelope.raw);

  // Unparseable output from a grammar-constrained engine is a FINDING, and it is
  // reported as one rather than as an empty result. The spike's whole value was
  // being able to contradict the claim that the grammar makes output well-formed
  // by construction, so this path must never look like "the model had nothing to
  // say".
  if (response.parseError) {
    return {
      backend: DESCRIPTOR.id,
      status: "error",
      calls: [],
      withheldCalls: [],
      reason: `the engine's output did not parse: ${response.parseError}`,
      transport: { ...transport, code: ROUTER_ERRORS.MALFORMED_OUTPUT },
      // Kept even when the caller did not ask: output that broke the parser is
      // the one case where the bytes ARE the report, and there is no other record
      // of them.
      raw: envelope.raw,
    };
  }

  const calls = response.functionCalls.map(toRouterCall);
  const withheldCalls = response.suppressedCalls.map(toRouterCall);

  return {
    backend: DESCRIPTOR.id,
    status: calls.length > 0 ? "proposed" : "no-call",
    calls,
    withheldCalls,
    reason: null,
    transport,
    raw: request.includeRawOutput ? envelope.raw : undefined,
  };
}

/** Needle's `{name, arguments}` in LODNARB's `{tool, parameters}` terms. */
function toRouterCall(call: { name: string; arguments: Record<string, unknown> }): RouterToolCall {
  return { tool: call.name, parameters: call.arguments };
}

export const needle3Backend: RouterBackend = {
  descriptor: DESCRIPTOR,
  probe,
  propose,
};
