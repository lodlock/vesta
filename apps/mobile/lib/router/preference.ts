// Which routing backend the user chose, persisted.
//
// Follows the pattern `lib/models/download-retry.ts` and `lib/llm/perf-config.ts`
// already establish: one key in the `config` table, read at the moment a decision
// is needed rather than cached, and normalized on the way out so a stored value
// that no longer names anything cannot become a runtime surprise.
//
// READ LIVE, NOT AT STARTUP
//
// `getPreferredRouterBackend()` is called when a request is about to be routed.
// That is what makes the setting live: a user who changes backend is answered by
// the next request, with no reload and no restart. Caching it here would mean the
// Settings control and the thing it controls could disagree for the rest of the
// session.
//
// A STORED VALUE THAT NO LONGER EXISTS
//
// Preferences outlive the code that wrote them. A backend removed from a later
// build leaves its id behind in the database, and the honest answer there is the
// default — not a crash, and not a silent attempt to route to a backend that is
// not in the registry. `normalizePreferredRouterBackend` is exported so that
// behaviour is testable without a database.

import { getConfig, setConfig } from "../storage/database";
import { DEFAULT_ROUTER_BACKEND, isRouterBackendId } from "./registry";
import type { RouterBackendId } from "./types";

/**
 * The config key.
 *
 * Named for the concept rather than for a backend, so choosing FunctionGemma
 * does not write a row called `needle_something`.
 */
const KEY = "preferred_router";

/** Whatever is stored, read as a backend id this build actually has. */
export function normalizePreferredRouterBackend(raw: unknown): RouterBackendId {
  return isRouterBackendId(raw) ? raw : DEFAULT_ROUTER_BACKEND;
}

/**
 * The selected backend.
 *
 * A read that fails is the default, not a throw: routing is not the place to
 * surface a database fault, and a broken read must not stop a request being
 * routed by the backend that has always been there.
 */
export async function getPreferredRouterBackend(): Promise<RouterBackendId> {
  try {
    return normalizePreferredRouterBackend(await getConfig(KEY));
  } catch {
    return DEFAULT_ROUTER_BACKEND;
  }
}

/** Stores the choice. Plain string: the value is already the id. */
export async function setPreferredRouterBackend(id: RouterBackendId): Promise<void> {
  await setConfig(KEY, id);
}
