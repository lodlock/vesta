// The backend lookup. One place that knows which adapter serves which id.
//
// Separate from `registry.ts` on purpose. That module is pure data — labels,
// engine strings, artifact extensions — and is imported by Settings, by tests and
// by the manifest seam, none of which want a native module anywhere in their
// import graph. This module pulls in the adapters, and therefore the transport, so
// only the code that actually routes pays for it.

import { functionGemmaBackend } from "./functiongemma";
import { needle3Backend } from "./needle3";
import type { RouterBackend, RouterBackendId } from "../types";

const BACKENDS: Record<RouterBackendId, RouterBackend> = {
  needle3: needle3Backend,
  functiongemma: functionGemmaBackend,
};

/**
 * The adapter for an id.
 *
 * Total over `RouterBackendId`, so adding a member to that union is a type error
 * here until the adapter exists. That is the check that stops a third backend
 * being offerable in Settings before anything can run it.
 */
export function routerBackend(id: RouterBackendId): RouterBackend {
  return BACKENDS[id];
}

export { needle3Backend, functionGemmaBackend };
