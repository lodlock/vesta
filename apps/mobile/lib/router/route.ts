// One request in, one canonical decision out, whichever backend ran.
//
// This is the seam the whole module exists for:
//
//     user request
//       → selected router backend        (preference.ts + backends/)
//       → prepared session admits it     (session-gate.ts; refused → escalate)
//       → normalized proposal            (RouterProposal)
//       → LODNARB's screen                 (screen.ts — shared, identical for all)
//       → canonical decision             (RouterDecision)
//       → existing validation / permission / tool execution path
//
// Everything downstream of `RouterDecision` is shared. There is no per-backend
// dispatcher, no per-backend tool table and no per-backend guard, and there is
// nowhere to add one without editing this file — which is the point.
//
// The rules live in `decide.ts`, which is pure. This file is the part that has to
// reach a host, so it is also the part a test cannot run without one.
//
// THE COST OF ASKING, IN A BUILD THAT CANNOT ROUTE
//
// `processMessage` calls this on every chat turn, so the default-build path has to
// be free — not merely fast. `routerHostPresent()` is a synchronous module lookup,
// and a build without `LODNARB_ENABLE_ROUTER=1` returns `unavailable` from it with
// **no IPC and no database read**. That matters more than it looks: resolving the
// selected backend first would mean a SQLite read per message on every device that
// can never route, and the read would be for a preference nothing could act on.

import { routerBackend } from "./backends";
import { decide } from "./decide";
import { hostPresent } from "./host";
import { getPreferredRouterBackend } from "./preference";
import { ROUTER_ERRORS } from "../router-spike/errors";
import { DEFAULT_ROUTER_BACKEND } from "./registry";
import { routerSessionGate } from "./session-gate";
import { routerTemporalContextProblem } from "./temporal-context";
import type { RouterCallScreen } from "./screen";
import type { Language } from "../orchestrator/types";
import { isRouterDeveloperBypass, type RouterDeveloperBypass } from "./developer-bypass";
import type { RouterBackendId, RouterDecision, RouterProposal, RouterRequest } from "./types";

export interface RouteOptions {
  /**
   * Route through this backend instead of the user's choice.
   *
   * For the developer screen and for tests. A caller with no opinion omits it and
   * gets the persisted preference, read at this moment rather than cached — so a
   * user who changes backend is answered by the next request.
   */
  backend?: RouterBackendId;
  /** The language the grounding patterns are anchored in. */
  lang?: Language;
  /** Substituted screen, for tests and for a future tool-surface version. */
  screen?: RouterCallScreen;
  /**
   * Skips the router session gate. Omitted means the gate applies.
   *
   * For the developer screen and the on-device eval runner, which exercise whatever
   * the host holds right now — including a spike-initialized one — on purpose, with
   * a backend they name. A capability minted by `./developer-bypass.ts`, not a
   * string: anything else here, including an object that only looks like one, is
   * refused as not ready. The AST boundary test confines minting to those two
   * files; chat never passes it.
   */
  developerBypass?: RouterDeveloperBypass;
}

/**
 * Whether this build carries a router host at all.
 *
 * Synchronous and cheap, and it is NOT the same question as "can the selected
 * backend run". This one is about the APK; that one is about the host's state and
 * needs IPC (`RouterBackend.probe`). Callers on a hot path check this first.
 */
export function routerHostPresent(): boolean {
  return hostPresent();
}

/** Routes one request through the selected backend and screens the result. */
export async function routeRequest(
  request: RouterRequest,
  options: RouteOptions = {},
): Promise<RouterDecision> {
  const lang = options.lang ?? "en";

  if (!routerHostPresent()) {
    const decision = unavailableHere(
      options.backend ?? DEFAULT_ROUTER_BACKEND,
      "this build has no router module (LODNARB_ENABLE_ROUTER=1 required)",
      lang,
    );
    // No preference is read on this path, so without a caller-named backend the id is the
    // default only because `decide` needs one.
    return options.backend ? decision : { ...decision, backendPlaceholder: true };
  }

  // The stored choice, resolved three ways rather than two. A stored id this
  // build does not carry is NOT answered by the default — that would route the
  // turn through a backend the user did not pick and attribute it to one they
  // did, which is the fallback this lane refuses one layer further down. It is
  // reported as unavailable and the turn escalates to the model route, exactly
  // as an unhosted engine does.
  let id: RouterBackendId;
  if (options.backend) {
    id = options.backend;
  } else {
    const preference = await getPreferredRouterBackend();
    if (preference.kind === "unknown") {
      console.warn(
        `[Router] stored backend "${preference.stored}" is not in this build; escalating rather than substituting`,
      );
      return unknownBackendSelected(preference.stored, lang);
    }
    id = preference.id;
  }

  // Protocol 3: the request is validated HERE, before any IPC and before any
  // engine runs. A malformed temporal context is not a routing answer and it is
  // not an engine fault — it is a caller that sent something unusable, and the
  // only safe response is to send nothing and say why. Checked in the main
  // process even though the host checks again, for the same reason
  // ERR_ENGINE_UNSUPPORTED is: a client that skipped the check must not get
  // further than one that did not.
  //
  // In practice this firing at all is a LODNARB bug rather than a user-visible
  // condition — `captureRouterTemporalContext` cannot produce a context that
  // fails it — so it is logged loudly and the turn escalates unchanged.
  const problem = routerTemporalContextProblem(request.temporal);
  if (problem) {
    console.warn(`[Router] refusing to route an invalid request: ${problem}`);
    return invalidRequest(id, problem, lang);
  }

  if (options.developerBypass !== undefined) {
    if (!isRouterDeveloperBypass(options.developerBypass)) {
      return sessionNotReady(id, "the developer bypass offered is not one this build minted", lang);
    }
    const proposal = withoutCallsUnlessOk(await routerBackend(id).propose(request));
    return decide(proposal, request.text, lang, options.screen, request.temporal);
  }

  // The session gate. Only a prepared session that still matches the selected
  // backend, its active verified model and the live host process may be asked —
  // and asking it never loads anything, so a turn with no ready session escalates
  // now rather than after a load. See `session-gate.ts`.
  const gate = routerSessionGate();
  if (!gate) {
    return sessionNotReady(id, "no router session coordinator is registered in this process", lang);
  }
  const admission = await gate.admit(id);
  if (!admission.ok) {
    return sessionNotReady(id, `${admission.code}: ${admission.reason}`, lang);
  }

  const proposal = withoutCallsUnlessOk(await routerBackend(id).propose(request));
  const settled = gate.settle(admission.ticket, {
    code: proposal.transport.code,
    routerPid: proposal.transport.routerPid ?? null,
    execution: proposal.transport.execution ?? null,
  });
  if (!settled.ok) {
    // It ran, and what it said is discarded: the process or host state that
    // answered is not the session that was admitted. `error`, not `unavailable` —
    // something did run — and the host's own engine name and timings are kept,
    // because they are what was observed.
    return decide(
      {
        backend: id,
        status: "error",
        calls: [],
        withheldCalls: [],
        reason: `${settled.code}: ${settled.reason}`,
        transport: { ...proposal.transport, code: ROUTER_ERRORS.SESSION_STALE },
      },
      "",
      lang,
    );
  }
  return decide(proposal, request.text, lang, options.screen, request.temporal);
}

/**
 * A proposal whose host code is not `OK` carries no calls, whatever the adapter said.
 *
 * Both adapters already return `calls: []` on a non-OK code, and the gate's `settle`
 * relies on it. This makes it a property of the one routing seam instead of a habit
 * of each adapter: a failed or unattributable call can never be screened, admitted
 * or dispatched, so a third backend — or a regression in one of these — cannot turn
 * an error envelope into an action. Withheld calls stay as evidence; nothing
 * admits a withheld call.
 */
function withoutCallsUnlessOk(proposal: RouterProposal): RouterProposal {
  if (proposal.transport.code === ROUTER_ERRORS.OK || proposal.calls.length === 0) return proposal;
  return {
    ...proposal,
    status: proposal.status === "unavailable" ? "unavailable" : "error",
    calls: [],
    reason:
      proposal.reason ??
      `the router host answered ${proposal.transport.code ?? "without a status code"}; its proposed calls were discarded`,
  };
}

/**
 * The decision for "no prepared session may answer this", built without asking one.
 *
 * `unavailable`, like an unhosted engine: nothing ran. Attributed to the backend
 * that was selected — never to another one — and carrying a code assigned in this
 * process, so a producer record cannot be read as the host having refused.
 */
function sessionNotReady(id: RouterBackendId, reason: string, lang: Language): RouterDecision {
  return decide(
    {
      backend: id,
      status: "unavailable",
      calls: [],
      withheldCalls: [],
      reason: `the router session is not ready (${reason}); nothing was sent to the router`,
      transport: { engine: null, code: ROUTER_ERRORS.SESSION_NOT_READY },
    },
    "",
    lang,
  );
}

/**
 * The decision for "there is no host here", built without asking one.
 *
 * Goes through `decide` rather than hand-assembling a `RouterDecision`, so this
 * path cannot drift from the shape every other outcome has — including carrying
 * the backend and its label into diagnostics, which is what makes a log line say
 * WHICH backend was unavailable rather than just that one was.
 */
/**
 * The decision for "this request cannot be sent", built without sending it.
 *
 * `error` rather than `unavailable`: nothing is wrong with the build or the
 * backend, so a Settings row must not start reporting one as missing because a
 * caller assembled a bad request. It carries `ERR_INVALID_REQUEST` in the transport
 * code so a diagnostics row and an eval report can tell this apart from an engine
 * that ran and failed.
 */
function invalidRequest(id: RouterBackendId, reason: string, lang: Language): RouterDecision {
  return decide(
    {
      backend: id,
      status: "error",
      calls: [],
      withheldCalls: [],
      reason,
      transport: {
        // Nothing was sent, so no host named an engine.
        engine: null,
        code: ROUTER_ERRORS.INVALID_REQUEST,
      },
    },
    "",
    lang,
  );
}

/**
 * The decision for "the selected backend is not in this build".
 *
 * `unavailable` and NOT attributed to the default: `decide` needs a
 * `RouterBackendId` for diagnostics, so the stored string is named in the reason
 * instead. The alternative — labelling it `needle3` — is precisely the silent
 * migration this path exists to avoid, and a diagnostics row claiming Needle was
 * unavailable when Needle is fine would send a reader the wrong way. The id is still
 * there for `decide`'s sake, so the decision says it is a placeholder.
 */
function unknownBackendSelected(stored: string, lang: Language): RouterDecision {
  const decision = decide(
    {
      backend: DEFAULT_ROUTER_BACKEND,
      status: "unavailable",
      calls: [],
      withheldCalls: [],
      reason:
        `the selected router backend "${stored}" is not available in this build; ` +
        "nothing was routed and the choice was left as it is",
      transport: { engine: null, code: null },
    },
    "",
    lang,
  );
  return { ...decision, backendPlaceholder: true };
}

function unavailableHere(id: RouterBackendId, reason: string, lang: Language): RouterDecision {
  return decide(
    {
      backend: id,
      status: "unavailable",
      calls: [],
      withheldCalls: [],
      reason,
      transport: { engine: null, code: null },
    },
    "",
    lang,
  );
}

export { decide } from "./decide";
