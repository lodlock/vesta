// One request in, one canonical decision out, whichever backend ran.
//
// This is the seam the whole module exists for:
//
//     user request
//       → selected router backend        (preference.ts + backends/)
//       → normalized proposal            (RouterProposal)
//       → Vesta's screen                 (screen.ts — shared, identical for all)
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
// and a build without `VESTA_ENABLE_ROUTER=1` returns `unavailable` from it with
// **no IPC and no database read**. That matters more than it looks: resolving the
// selected backend first would mean a SQLite read per message on every device that
// can never route, and the read would be for a preference nothing could act on.

import { routerBackend } from "./backends";
import { decide } from "./decide";
import { hostPresent } from "./host";
import { getPreferredRouterBackend } from "./preference";
import { DEFAULT_ROUTER_BACKEND, routerBackendDescriptor } from "./registry";
import type { RouterCallScreen } from "./screen";
import type { Language } from "../orchestrator/types";
import type { RouterBackendId, RouterDecision, RouterRequest } from "./types";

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
    return unavailableHere(
      options.backend ?? DEFAULT_ROUTER_BACKEND,
      "this build has no router module (VESTA_ENABLE_ROUTER=1 required)",
      lang,
    );
  }

  const id = options.backend ?? (await getPreferredRouterBackend());
  const proposal = await routerBackend(id).propose(request);
  return decide(proposal, request.text, lang, options.screen);
}

/**
 * The decision for "there is no host here", built without asking one.
 *
 * Goes through `decide` rather than hand-assembling a `RouterDecision`, so this
 * path cannot drift from the shape every other outcome has — including carrying
 * the backend and its label into diagnostics, which is what makes a log line say
 * WHICH backend was unavailable rather than just that one was.
 */
function unavailableHere(id: RouterBackendId, reason: string, lang: Language): RouterDecision {
  return decide(
    {
      backend: id,
      status: "unavailable",
      calls: [],
      withheldCalls: [],
      reason,
      transport: { engine: routerBackendDescriptor(id)?.engine ?? null, code: null },
    },
    "",
    lang,
  );
}

export { decide } from "./decide";
