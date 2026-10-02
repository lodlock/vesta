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
// Preferences outlive the code that wrote them, and this is where that used to
// be answered wrongly. The old rule was "anything that is not a known id becomes
// the default", which collapsed two completely different situations into one:
//
//   NOTHING STORED      the user has never chosen. The default is the right
//                       answer and the only answer.
//   A STORED ID THIS    the user DID choose, and this build cannot honour it.
//   BUILD DOES NOT HAVE Answering `needle3` there is a silent migration: the
//                       experiment ends, the user is not told, and the next
//                       request is routed and attributed to a backend they did
//                       not pick. It is the same defect as a routing fallback,
//                       arriving one layer earlier.
//
// So the resolution is a THREE-WAY value, not a `RouterBackendId`.
// `unset` → the default. `selected` → that backend. `unknown` → fail closed:
// the stored string is carried, nothing is routed, and the turn escalates to the
// ordinary model route exactly as an unavailable backend does.
//
// The stored row is never rewritten to repair itself, either. A build that
// dropped a backend may be a downgrade, and overwriting the choice would lose a
// preference the next build could honour again.
//
// `resolvePreferredRouterBackend` is exported so all of that is testable without
// a database. `normalizePreferredRouterBackend` is kept for the callers that
// genuinely only need "which backend, if any" and must state what they do with
// `unknown` themselves.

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

/**
 * What the stored value resolves to. Three cases, deliberately not two.
 *
 * `unknown` carries the raw string so a refusal can name what was stored, and a
 * developer screen can show "you selected `functiongemma`, this build does not
 * carry it" rather than silently displaying Needle as the selection.
 */
export type PreferredRouterBackend =
  | { kind: "unset"; id: RouterBackendId }
  | { kind: "selected"; id: RouterBackendId }
  | { kind: "unknown"; stored: string };

/** Whatever is stored, resolved without collapsing "never chose" into "chose something gone". */
export function resolvePreferredRouterBackend(raw: unknown): PreferredRouterBackend {
  if (isRouterBackendId(raw)) return { kind: "selected", id: raw };
  // Only genuine absence is the default. `null` is what `getConfig` returns for
  // a key that was never written; an empty or whitespace-only string is a row
  // that holds nothing and is treated the same way.
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    return { kind: "unset", id: DEFAULT_ROUTER_BACKEND };
  }
  // A non-empty value that is not a backend in this build. It was a choice once.
  return { kind: "unknown", stored: typeof raw === "string" ? raw : String(raw) };
}

/**
 * Whatever is stored, as a backend id — with `unknown` reported as null.
 *
 * Null rather than the default, so a caller cannot accidentally route an
 * unhonourable choice to Needle by using the convenient accessor. A caller that
 * wants the default for an unset preference gets it; a caller that wants to know
 * about a stale choice has to look at `resolvePreferredRouterBackend`.
 */
export function normalizePreferredRouterBackend(raw: unknown): RouterBackendId | null {
  const resolved = resolvePreferredRouterBackend(raw);
  return resolved.kind === "unknown" ? null : resolved.id;
}

/**
 * The selected backend, as the three-way value.
 *
 * A read that FAILS is `unset`, not a throw and not `unknown`: routing is not
 * the place to surface a database fault, a broken read is not evidence that the
 * user chose anything, and a request must still be routable by the backend that
 * has always been there.
 */
export async function getPreferredRouterBackend(): Promise<PreferredRouterBackend> {
  try {
    return resolvePreferredRouterBackend(await getConfig(KEY));
  } catch {
    return { kind: "unset", id: DEFAULT_ROUTER_BACKEND };
  }
}

/** Stores the choice. Plain string: the value is already the id. */
export async function setPreferredRouterBackend(id: RouterBackendId): Promise<void> {
  await setConfig(KEY, id);
}
